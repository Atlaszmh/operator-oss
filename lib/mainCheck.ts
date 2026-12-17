// The full suite on the project branch, after a ship, without holding the ship.
//
// A project can gate tasks and features on their own tests (ORCH_TEST_SCOPE
// task / feature) and ship in minutes. What that skips is a change that breaks
// a test nobody would have picked for it. This catches it within one suite run
// of the ship that caused it, while the culprit is still the feature that just
// landed, instead of the next morning among a day's worth of them.
//
// One run per project at a time. Ships that land while it runs are folded into
// one more run on the newest tip, which names every feature shipped since the
// last finished check. Red files a "Fix main" feature with one fix task and arms
// it, the same way a red feature gate files its own fix. A run killed at its
// time limit files nothing. Never throws: a ship must not learn that its
// follow-up check had trouble.

import { getProject, listFeatures, createFeature, createTask } from "./store";
import { withTempWorktree, cleanTreeSha } from "./git";
import { runTestsIn, timedOut, type TestRun } from "./gates";
import { trace, traceWarn, secs } from "./trace";
import type { Project } from "./types";

export const MAIN_FIX_PREFIX = "Fix main: ";

interface Pending {
  running: boolean;
  shipped: string[]; // feature names shipped since the last finished check
}

const g = globalThis as { __orchMainChecks?: Map<string, Pending> };
const checks = (g.__orchMainChecks ??= new Map());

/** A feature just shipped on `project`: check the project branch, now or after the run in progress. */
export function scheduleMainCheck(project: Project, shippedFeature: string): void {
  const p = checks.get(project.id) ?? { running: false, shipped: [] };
  checks.set(project.id, p);
  p.shipped.push(shippedFeature);
  if (p.running) return;
  p.running = true;
  void (async () => {
    try {
      while (p.shipped.length) {
        const shipped = p.shipped.splice(0);
        await checkOnce(project.id, shipped);
      }
    } catch (e) {
      traceWarn("main-check", `MAIN-CHECK-ERROR project=${project.id} ${(e as Error).message}`);
    } finally {
      p.running = false;
    }
  })();
}

async function checkOnce(projectId: string, shipped: string[]): Promise<void> {
  const project = getProject(projectId);
  if (!project?.repo_path || !project.test_command?.trim()) return;
  const after = shipped.map((n) => `"${n}"`).join(", ");
  const t0 = Date.now();
  trace("main-check", `MAIN-CHECK-START project=${project.id} ${project.branch} after ${after}`);
  // `gate-` keeps the checkout under the name a project's test command already
  // recognises as a gate run (BSG's switches on it).
  const { run, sha } = await withTempWorktree(project.repo_path, project.branch, `gate-main-${project.id}`, async (dir) => ({
    run: await runTestsIn(project, dir, `main:${project.id}`),
    sha: await cleanTreeSha(dir),
  }));
  if (!run.ran || run.ok) {
    trace("main-check", `MAIN-CHECK-GREEN project=${project.id} ${project.branch} in ${secs(t0)}${run.cached ? " (cached)" : ""}`);
    return;
  }
  // Killed at the time limit: the suite did not finish, which is not a failing
  // test. Filing a fix for it sent agents hunting a bug that was not there
  // (BSG, 2026-12-17: a busy machine, and a night of self-filed speed-up work).
  if (timedOut(run)) {
    traceWarn("main-check", `MAIN-CHECK-TIMEOUT project=${project.id} ${project.branch} in ${secs(t0)} after ${after} — did not finish, nothing filed`);
    return;
  }
  const filed = await fileMainFix(project, shipped, run, sha ?? "");
  traceWarn(
    "main-check",
    `MAIN-CHECK-RED project=${project.id} ${project.branch} in ${secs(t0)} after ${after} — ${filed}`
  );
}

/** File (and arm) the feature that turns the project branch green again. Returns what it did, for the timeline. */
export async function fileMainFix(project: Project, shipped: string[], run: TestRun, sha: string): Promise<string> {
  const fixes = listFeatures(project.id).filter((f) => f.name.startsWith(MAIN_FIX_PREFIX));
  const open = fixes.find((f) => !f.archived);
  if (open) return `fix already open: "${open.name}"`;
  const checkedAt = sha ? `Checked at: \`${sha}\`` : "";
  if (checkedAt && fixes.some((f) => f.context.includes(checkedAt))) return "a fix for this commit already shipped; needs a human";

  const m = [...(run.failures ?? []), run.output].join("\n").match(/(\d+) tests?, (\d+) failing/);
  const summary = m ? `${m[2]} of ${m[1]} tests failing` : "test command failed";
  const names = shipped.join(", ");
  const full = `ORCH_TEST_SCOPE=main sh -c '${project.test_command.replace(/'/g, `'\\''`)}'`;
  const context = [
    `\`${project.branch}\` fails its full test suite after these features shipped: ${names}.`,
    `They passed their own tests; the full suite runs only on ${project.branch}, after a ship.`,
    `The full suite is \`${full}\`. The gate on this feature's own tasks runs only their tests,`,
    `so run the full suite yourself before you call the fix done.`,
    ``,
    `What the check saw (${summary}):`,
    ``,
    ...(run.failures?.length ? ["Failures:", ...run.failures.slice(0, 40).map((f) => `- ${f}`), ""] : []),
    "```",
    run.output.slice(-4000),
    "```",
    ...(checkedAt ? [``, checkedAt] : []),
  ].join("\n");

  const feature = createFeature({
    project_id: project.id,
    name: `${MAIN_FIX_PREFIX}full suite red after ${names}`.slice(0, 140),
    description: `${project.branch} went red (${summary}) after ${names} shipped.`,
    context,
  });
  createTask({
    project_id: project.id,
    feature_id: feature.id,
    title: `Make ${project.branch} pass its full test suite again (${summary})`,
    description: [
      `\`${project.branch}\` fails its full test suite after ${names} shipped. Your worktree is cut from it.`,
      ``,
      `1. Run the full suite ONCE: \`${full}\`. Keep the whole output in a file and read it there,`,
      `   rather than re-running the suite to look again.`,
      `2. List every failing test and every error (a script that fails to load, a parse error, a missing`,
      `   report, a crash), not just the first one.`,
      `3. Fix the root causes. The features named above are the likely cause; read what they changed.`,
      `   Do not delete, skip or weaken a test unless a shipped feature deliberately changed the behaviour`,
      `   it checks, and say so when you do.`,
      `4. Re-run the full suite. Done when it passes.`,
    ].join("\n"),
    priority: "hi",
    suggested: true,
    // Explicit, same as the gate fixes and resolvers, so it doesn't inherit the account default.
    model: "opus",
    reasoning: "think",
  });
  const { approvePlan } = await import("./approvePlan");
  const res = await approvePlan(feature, project);
  return res.ok ? `filed and armed "${feature.name}"` : `filed "${feature.name}" (not armed: ${res.error})`;
}
