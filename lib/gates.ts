// Autopilot's done gate: what must be true for a task to merge without anyone
// reading its transcript.
//
// Two halves, both required. The tests prove the change RUNS; the reviewer
// proves it's the RIGHT THING. Neither alone is enough to merge on — a green
// suite says nothing about whether the task was understood, and a reviewer
// reading a diff can happily approve code that doesn't execute. This is the
// judgement being automated, so it is the piece most worth being strict about.
//
// A failure here is never fatal: it comes back as `feedback` phrased as
// instructions, which lib/autopilot.ts sends into the task as an ordinary turn.

import { spawn } from "node:child_process";
import { taskDiff, cleanTreeSha, withTempWorktree } from "./git";
import { reviewTask } from "./agents/oneshots";
import { buildReviewPrompt, parseVerdict, clip, extractNoChangesClaim } from "./agents/shared";
import { listMessages } from "./store";
import { resolveFeatures } from "./features";
import { GATE_TEST_TIMEOUT_MS, MAIN_CHECK_TIMEOUT_MS } from "./config";
import type { Feature, GateVerdict, Project, Task } from "./types";
import { trace, traceWarn, secs } from "./trace";
import { whileTesting } from "./liveWork";

declare global {
  // eslint-disable-next-line no-var
  var __orchTestCache: Map<string, CachedRun> | undefined;
}

/**
 * Results of the project's test command, keyed by the exact tree it ran against.
 *
 * The same suite is now asked for several times per task — the done gate, each
 * retry, the pre-merge re-check when the base moves, and the feature gate — and
 * on a real project it is the expensive half by a wide margin (a Rust + wasm
 * gate is minutes). Re-running it against a tree that has not moved one byte
 * buys nothing.
 *
 * Keyed on a CLEAN tree's HEAD sha (see cleanTreeSha): a dirty worktree gets no
 * key and is always re-run, because a commit sha says nothing about uncommitted
 * edits. Kept on globalThis so it survives dev HMR, same as lib/events.ts.
 *
 * ponytail: in-memory and per-process, so a restart re-runs everything once.
 * Persist to the DB if cold-start cost ever shows up.
 */
const TEST_CACHE_MAX = 64;

type CachedRun = { ok: boolean; output: string; failures?: string[] };

function testCache(): Map<string, CachedRun> {
  if (!global.__orchTestCache) global.__orchTestCache = new Map();
  return global.__orchTestCache;
}

function rememberTestRun(key: string, value: CachedRun): void {
  const cache = testCache();
  cache.delete(key);
  cache.set(key, value);
  // Insertion-ordered Map — the first key is the least recently written.
  while (cache.size > TEST_CACHE_MAX) cache.delete(cache.keys().next().value as string);
}

/** Drop every cached run for a project whose test command changed under us. */
export function clearTestCache(): void {
  testCache().clear();
}

// Cap on captured test output. The reviewer reads this, and a 200k-line suite
// log would crowd the diff out of its context window. Kept as a TAIL, not a
// head: every runner puts its failure summary at the bottom.
const TEST_OUTPUT_CHARS = 6000;

// Cap on the diff handed to the reviewer. Past this the reviewer's own Read/Grep
// tools are the better instrument anyway — it's running in the worktree.
const DIFF_CHARS = 60_000;

// Failure-looking lines, collected from the WHOLE run as it streams. The output
// above is only a tail, and a long suite prints its failing test names (and
// stderr-only causes such as a script that failed to load) far above it — the
// feature gate's report leads with these. Matched per line on both streams,
// ANSI colour stripped first because runners colour exactly these lines.
const FAILURE_LINE =
  /FAILED|Failed|failing|Parse Error|no test report|killed|Godot exited|Error:|✗|×|Test Files .*failed/;
const FAILURE_LINES_MAX = 60;

export interface TestRun {
  ran: boolean;
  ok: boolean;
  output: string;
  failures?: string[]; // de-duplicated FAILURE_LINE matches from the full output, capped
  cached?: boolean; // memoised result — the suite did not actually run this time
}

/**
 * Run the project's test command in the TASK'S WORKTREE.
 *
 * Deliberately not lib/services.ts, which spawns with `cwd: project.repo_path`
 * (services.ts) — gating the shared tree would prove nothing whatsoever about
 * the isolated branch we're about to merge. This is a one-shot child with a hard
 * timeout, not a supervised service, so there's nothing for the supervisor to own.
 */
async function runTests(project: Project, task: Task): Promise<TestRun> {
  return runTestsIn(project, task.worktree_path, `task:${task.id}`);
}

/**
 * The project's test command against an arbitrary checkout, memoised on the
 * tree it ran against. Shared by the per-task done gate, the pre-merge re-check
 * and the feature gate, so all three agree on what "the tests pass" means and
 * none of them pays for a run another already did. `who` ("task:<id>",
 * "feature:<id>", "main:<project id>") is what the Floor shows as testing while
 * the suite runs, and its kind reaches the command as ORCH_TEST_SCOPE, so a
 * project can test a task, a feature branch and its main branch differently.
 * The scope is part of the memo key for the same reason.
 */
export async function runTestsIn(project: Project, dir: string, who?: string): Promise<TestRun> {
  const cmd = project.test_command?.trim();
  if (!cmd || !dir) return { ran: false, ok: true, output: "" };

  const scope = who?.split(":")[0] ?? "";
  const key = await cleanTreeSha(dir).then((sha) => (sha ? `${sha} ${scope} ${cmd}` : ""));
  if (key) {
    const hit = testCache().get(key);
    if (hit) return { ran: true, ...hit, cached: true };
  }

  const result = await (who ? whileTesting(who, () => spawnTests(cmd, dir, project, scope)) : spawnTests(cmd, dir, project, scope));
  // Only a run that actually completed is worth remembering — a suite killed by
  // the timeout says nothing repeatable about the tree.
  if (key && !timedOut(result)) {
    rememberTestRun(key, { ok: result.ok, output: result.output, failures: result.failures });
  }
  return result;
}

/** Was this run killed at the time limit? Then it says nothing about the tree: not green, and not red either. */
export const timedOut = (run: { output: string }): boolean => /exceeded .* and was killed/.test(run.output);

function spawnTests(cmd: string, dir: string, project: Project, scope: string): Promise<TestRun> {
  const limit = scope === "main" ? MAIN_CHECK_TIMEOUT_MS : GATE_TEST_TIMEOUT_MS;
  return new Promise<TestRun>((resolveRun) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, {
        cwd: dir,
        shell: true,
        detached: true, // own process group, so the timeout can kill the whole tree
        env: { ...process.env, CI: "1", ORCH_TEST_SCOPE: scope, ...(project.port ? { PORT: String(project.port) } : {}) },
      });
    } catch (e) {
      resolveRun({ ran: true, ok: false, output: `[gate] could not start the test command: ${(e as Error).message}` });
      return;
    }

    let out = "";
    const take = (b: Buffer) => {
      out += b.toString();
      // Keep memory bounded on a chatty suite; we only ever report the tail.
      if (out.length > TEST_OUTPUT_CHARS * 4) out = out.slice(-TEST_OUTPUT_CHARS * 2);
    };
    // Per stream, so a line split across two chunks is still read whole and
    // stdout and stderr never splice into each other's lines.
    const failures = new Set<string>();
    const scan = (line: string) => {
      const clean = line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
      if (failures.size < FAILURE_LINES_MAX && FAILURE_LINE.test(clean)) failures.add(clean.slice(0, 400));
    };
    const lineReader = () => {
      let rest = "";
      return {
        push(b: Buffer) {
          const parts = (rest + b.toString()).split("\n");
          rest = parts.pop() ?? "";
          parts.forEach(scan);
        },
        flush() {
          if (rest) scan(rest);
        },
      };
    };
    const outLines = lineReader();
    const errLines = lineReader();
    child.stdout?.on("data", (b: Buffer) => {
      take(b);
      outLines.push(b);
    });
    child.stderr?.on("data", (b: Buffer) => {
      take(b);
      errLines.push(b);
    });

    let done = false;
    const settle = (ok: boolean, text: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      outLines.flush();
      errLines.flush();
      resolveRun({ ran: true, ok, output: text.slice(-TEST_OUTPUT_CHARS), failures: [...failures] });
    };

    const timer = setTimeout(() => {
      // Negative pid kills the whole process group — a test command is usually a
      // shell wrapping a runner wrapping workers, and killing only the shell
      // leaves the workers holding the port.
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      settle(false, `${out}\n[gate] the test command exceeded ${Math.round(limit / 1000)}s and was killed`);
    }, limit);

    child.on("error", (e) => settle(false, `${out}\n[gate] could not run the test command: ${e.message}`));
    child.on("close", (code) => settle(code === 0, out));
  });
}

/** The task's changes as one patch, for the reviewer. Best-effort: a diff we
 *  can't produce becomes an empty diff, which the prompt treats as a FAIL. */
async function diffText(project: Project, task: Task, baseBranch: string): Promise<string> {
  try {
    const d = await taskDiff(project.repo_path, task.worktree_path, task.base_sha, baseBranch);
    return d.files
      .map((f) => `--- ${f.path} (${f.status}, +${f.additions}/-${f.deletions})\n${f.binary ? "(binary)" : f.patch}`)
      .join("\n\n");
  } catch {
    return "";
  }
}

/**
 * The full gate for one finished task.
 *
 * Short-circuits on a red suite: there is nothing useful a reviewer can say
 * about code that doesn't pass its own tests, and the review is the expensive
 * half. A project with no test command doesn't fail the gate — it just doesn't
 * get that half, and the reviewer is told so explicitly rather than being left
 * to assume the change was proven to run.
 */
export async function runGate(task: Task, project: Project, feature: Feature | undefined): Promise<GateVerdict> {
  const t0 = Date.now();
  // Phase starts are timeline-worthy too: without them a gate is silent from
  // TURN-END until its verdict, which is minutes in which the Floor view (and
  // anyone reading the log) can't tell tests from review.
  if (project.test_command) trace("gate", `TESTS-START task=${task.id} ${project.test_command}`);
  const tests = await runTests(project, task);
  const testsLabel = !tests.ran
    ? "skipped (no test command)"
    : `${tests.ok ? "green" : "red"} in ${((Date.now() - t0) / 1000).toFixed(1)}s${tests.cached ? " (cached)" : ""}`;
  if (tests.ran && !tests.ok) {
    trace("gate", `TESTS-RED task=${task.id} ${testsLabel} — review skipped, feedback goes back to the task`);
    return {
      ok: false,
      testsRan: true,
      reviewRan: false,
      feedback:
        `The test command \`${project.test_command}\` failed in your worktree, so this task was not merged. ` +
        `Fix it — that means making the code correct, not deleting, skipping, or weakening the failing test.\n\n` +
        `\`\`\`\n${tests.output}\n\`\`\``,
    };
  }

  const baseBranch = feature?.branch || project.branch;
  const diff = clip(await diffText(project, task, baseBranch), DIFF_CHARS);

  // NOTHING TO GRADE. A task whose turn was interrupted — a restart, a killed
  // process — settles with `running` cleared (lib/db.ts does that on boot) and
  // is then indistinguishable from one that finished: started, not running, not
  // blocked. So it reaches the gate carrying an empty diff.
  //
  // Never send that to a reviewer. Two reasons, and the second is the one that
  // matters: it costs a full review one-shot (minutes, and real tokens) to be
  // told there is nothing there — and a reviewer asked to judge nothing MIGHT
  // PASS it, at which point autopilot merges a no-op and marks the task done
  // having done none of it. Silent wrong completion is the worst outcome this
  // gate can produce, and this is the only place it can enter.
  //
  // Handled as an ordinary failure so the task gets its turn back and carries on
  // (the observed case self-healed exactly this way). It does spend one of the
  // task's attempts, which is the honest cost of not being able to tell an
  // interrupted turn from an idle one — deliberately not special-cased, because
  // every "free retry" rule that doesn't increment something is a loop waiting
  // to happen.
  //
  // The one way past: the agent's latest turn says, on a marked line, that the
  // task needs no changes. An interrupted turn can't say that, so the two cases
  // finally come apart — and the claim goes to the reviewer, never straight to
  // a merge.
  const noChangesClaim = diff.trim() ? "" : latestNoChangesClaim(task.id);
  if (!diff.trim() && !noChangesClaim) {
    trace("gate", `NO-WORK task=${task.id} — empty diff, review skipped`);
    return {
      ok: false,
      testsRan: tests.ran,
      reviewRan: false,
      feedback:
        `This task has no changes at all — nothing differs from \`${baseBranch}\`, so there was nothing to review. ` +
        `Either the previous turn was interrupted before it wrote anything, or the work was never started. ` +
        `Pick it up from the task description and do it now. If you genuinely believe there is nothing to change, ` +
        `explain why and end your reply with a line \`NO CHANGES NEEDED: <reason>\` — a reviewer will check that ` +
        `claim against the task instead of sending it back again.`,
    };
  }
  if (noChangesClaim) trace("gate", `NO-CHANGES-CLAIM task=${task.id} — empty diff by the agent's account, reviewing the claim`);

  const prompt = buildReviewPrompt({
    taskTitle: task.title,
    taskDescription: task.description,
    featureContext: feature?.context ?? "",
    projectContext: project.context,
    diff,
    noChangesClaim,
    testOutput: tests.ran
      ? `The project's test command passed.\n${tests.output}`
      : "(this project has no test command, so nothing proved the change runs)",
  });

  const r0 = Date.now();
  trace("gate", `REVIEW-START task=${task.id} tests ${testsLabel}`);
  let raw: string;
  try {
    raw = await reviewTask(prompt, task.worktree_path || project.repo_path);
  } catch (e) {
    traceWarn(
      "gate",
      `REVIEW-ERROR task=${task.id} tests ${testsLabel}, review died after ${secs(r0)}: ${(e as Error).message}`
    );
    // No connected utility agent, or the review turn died. Fail closed and say
    // why: an unrunnable reviewer must not become an automatic merge.
    //
    // But fail closed INCONCLUSIVE, not FAIL. This is a statement about the
    // reviewer, not about the diff — usually a usage limit or a dropped turn,
    // both of which pass on their own. Charging it to the task burned its
    // retries and blocked finished work behind an outage.
    return {
      ok: false,
      inconclusive: true,
      testsRan: tests.ran,
      reviewRan: false,
      feedback: `The review could not run: ${(e as Error).message}`,
    };
  }

  const verdict = parseVerdict(raw);
  trace(
    "gate",
    `REVIEW-DONE task=${task.id} tests ${testsLabel}, review ${verdict.ok ? "pass" : "fail"} in ${secs(r0)}`
  );
  const noTests = tests.ran
    ? ""
    : "\n\n(Note: this project has no test command configured, so nothing proved the change actually runs.)";

  return {
    ok: verdict.ok,
    testsRan: tests.ran,
    reviewRan: true,
    feedback: verdict.ok
      ? verdict.notes
      : `The review did not pass, so this task was not merged. Address the following, then finish the work:\n\n${verdict.notes}${noTests}`,
  };
}

/**
 * The NO CHANGES NEEDED reason from the task's latest turn — the assistant
 * messages after its last user message — or "". Scoped to that turn so a claim
 * made before a "you're not done" message can't be replayed past it.
 */
function latestNoChangesClaim(taskId: string): string {
  const msgs = listMessages(taskId);
  for (let i = msgs.length - 1; i >= 0 && msgs[i].role !== "user"; i--) {
    if (msgs[i].role !== "assistant") continue;
    const claim = extractNoChangesClaim(msgs[i].content);
    if (claim) return claim;
  }
  return "";
}

export interface FeatureGateResult {
  ok: boolean;
  ran: boolean; // false = nothing to prove with (no test command, or no branch)
  output: string;
  inconclusive?: boolean; // the gate could not run — a git failure, not a red suite
  failures?: string[]; // failure-looking lines from the full output (see FAILURE_LINE)
  sha?: string; // the commit gated — autopilot files at most one fix task per red sha
}

/**
 * The done gate for an assembled FEATURE branch.
 *
 * Every member is gated in its own worktree against its own base, which proves
 * each change works in isolation and nothing whatsoever about the members
 * together. That gap is not theoretical: a feature whose members were each green
 * merged into the project branch with zero git conflicts and broke the project's
 * cross-platform determinism check — git had no reason to report anything, and
 * nothing ran the suite against the assembled result.
 *
 * So: run the project's test command against a throwaway checkout of the
 * integration branch, before the feature ships or opens a PR. Read-only with
 * respect to every branch involved — the checkout is detached and removed after.
 *
 * A git failure comes back `inconclusive` rather than as a red suite: "I could
 * not check" and "this is broken" are different claims, and only the second one
 * should read as the feature being at fault.
 */
// Two callers gate the same feature — the ship route and autopilot's
// maybeOpenPr — and the throwaway worktree is named `.tmp-gate-<featureId>`,
// one deterministic path per feature. When both run at once the second one's
// pre-add cleanup (withTempWorktree) deletes the directory the first one is
// still testing in, and that run dies wherever its suite next touches the
// filesystem: observed as cargo failing to spawn rustdoc with ENOENT after
// every test had already passed, reported to the user as "this feature was not
// shipped" while the other run shipped it. Sharing one in-flight run fixes the
// race and skips a duplicate full test suite. On globalThis so dev HMR can't
// hand two module instances two separate maps (same pattern as lib/events.ts).
const inFlight: Map<string, Promise<FeatureGateResult>> =
  ((globalThis as Record<string, unknown>).__orchFeatureGates as Map<string, Promise<FeatureGateResult>>) ??
  ((globalThis as Record<string, unknown>).__orchFeatureGates = new Map());

export async function runFeatureGate(project: Project, feature: Feature): Promise<FeatureGateResult> {
  const cmd = project.test_command?.trim();
  if (!cmd) return { ok: true, ran: false, output: "" };
  if (!feature.branch || !project.repo_path) return { ok: true, ran: false, output: "" };

  const existing = inFlight.get(feature.id);
  if (existing) return existing;

  const run = (async () => {
    try {
      return await withTempWorktree(project.repo_path, feature.branch!, `gate-${feature.id}`, async (dir) => {
        const r = await runTestsIn(project, dir, `feature:${feature.id}`);
        return { ok: r.ok, ran: r.ran, output: r.output, failures: r.failures, sha: await cleanTreeSha(dir) };
      });
    } catch (e) {
      return {
        ok: false,
        ran: false,
        inconclusive: true,
        output: `could not check out ${feature.branch} to test it: ${(e as Error).message}`,
      };
    } finally {
      inFlight.delete(feature.id);
    }
  })();
  inFlight.set(feature.id, run);
  return run;
}

/** The message a failed feature gate should put in front of the user. */
export function featureGateFailure(feature: Feature, project: Project, result: FeatureGateResult): string {
  if (result.inconclusive) return `The feature gate could not run: ${result.output}`;
  return (
    `\`${project.test_command}\` fails on ${feature.branch}, so this feature was not shipped.\n\n` +
    `Every task passed in its own worktree — this is the assembled branch failing, which is exactly ` +
    `what a per-task gate cannot see.\n\n\`\`\`\n${gateExcerpt(result)}\n\`\`\``
  );
}

/**
 * The failing lines first, then a short tail. The tail alone is what this used
 * to report, and on a long suite it routinely cut off the failing test names —
 * while every stderr-only cause (a script that failed to load, a missing test
 * report) sat far above it — so whoever read it had to re-run the suite to
 * learn what the gate already knew.
 */
const EXCERPT_TAIL_LINES = 30;

export function gateExcerpt(result: Pick<FeatureGateResult, "output" | "failures">): string {
  const tail = result.output.trimEnd().split("\n").slice(-EXCERPT_TAIL_LINES).join("\n");
  if (!result.failures?.length) return tail;
  return `${result.failures.join("\n")}\n\n… last ${EXCERPT_TAIL_LINES} lines:\n${tail}`;
}

/**
 * Shadow mode: run the whole gate and record the verdict, but never merge on it.
 * The point is to calibrate the reviewer against real work before trusting it to
 * land code unattended — a reviewer that rubber-stamps has automated a rubber
 * stamp, and you only find that out by watching it judge things you also judged.
 */
export const gateIsAdvisory = (): boolean => resolveFeatures().autopilotShadow;
