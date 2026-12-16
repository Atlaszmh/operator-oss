import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The controller, end to end: the REAL runner, the REAL git, the REAL store.
// Only the two things that reach outside the box are scripted — the agent's turn
// and the gate's verdict — so what's actually under test is whether the
// scheduler starts, gates, merges and hands back correctly.
//
// lib/gates is mocked here, which is exactly why the gate's own tests live in
// tests/autopilot.test.ts: a file can't both replace a module and test it.
const { runTurnMock } = vi.hoisted(() => ({ runTurnMock: vi.fn() }));
vi.mock("@/lib/agents/claude/driver", () => ({
  claudeDriver: {
    id: "claude",
    label: "Scripted Fake",
    runTurn: (task: unknown, project: unknown, userText: string, ac?: unknown) =>
      runTurnMock(task, project, userText, ac),
  },
}));

const { gateMock, advisoryMock, featureGateMock, testsMock } = vi.hoisted(() => ({
  gateMock: vi.fn(),
  advisoryMock: vi.fn(),
  featureGateMock: vi.fn(),
  testsMock: vi.fn(),
}));
vi.mock("@/lib/gates", () => ({
  runGate: (...a: unknown[]) => gateMock(...a),
  gateIsAdvisory: () => advisoryMock(),
  runFeatureGate: (...a: unknown[]) => featureGateMock(...a),
  runTestsIn: (...a: unknown[]) => testsMock(...a),
  // Not mocked — it's pure string assembly and the message is what the
  // assertions read.
  featureGateFailure: (feature: { branch: string }, project: { test_command: string }, r: { output: string; inconclusive?: boolean }) =>
    r.inconclusive
      ? `The feature gate could not run: ${r.output}`
      : `\`${project.test_command}\` fails on ${feature.branch}, so this feature was not shipped.\n\n${r.output}`,
}));

// `gh` isn't reachable from the suite, and the PR is the one step that genuinely
// leaves the machine. buildFeaturePrBody stays real (it has its own test).
const { prMock, prStateMock } = vi.hoisted(() => ({ prMock: vi.fn(), prStateMock: vi.fn() }));
vi.mock("@/lib/github", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github")>()),
  createBranchPr: (...a: unknown[]) => prMock(...a),
  // github.com's opinion of a PR is the one fact the suite cannot produce
  // locally. Everything downstream of it — the fetch, the merge, the stamp, the
  // chain — runs for real against a real origin.
  prState: (...a: unknown[]) => prStateMock(...a),
}));

import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { ensureAutopilot, sweep, GATE_STALL_MS } from "@/lib/autopilot";
import { isResolutionTask } from "@/lib/featureSync";
import { startInitialTurn } from "@/lib/runner";
import { getDb, INTERRUPTED_REASON, parkLiveTurns } from "@/lib/db";
import { claimTurn, unregisterTurn } from "@/lib/abort";
import { createFeatureBranch } from "@/lib/git";
import { AUTOPILOT_CONCURRENCY, AUTOPILOT_ATTEMPTS } from "@/lib/config";
import { makeRepo, tmpDir, git as gitCmd } from "./helpers";
import {
  createProject,
  createFeature,
  createTask,
  updateFeature,
  updateProject,
  getFeature,
  getTask,
  setTaskDeps,
  setFeatureDeps,
  updateTask,
  setSetting,
  featureMembers,
  listMessages,
} from "@/lib/store";
import { publishGlobal } from "@/lib/events";

beforeEach(() => {
  gateMock.mockReset();
  gateMock.mockResolvedValue({ ok: true, feedback: "", testsRan: true, reviewRan: true });
  advisoryMock.mockReset();
  advisoryMock.mockReturnValue(false);
  featureGateMock.mockReset();
  featureGateMock.mockResolvedValue({ ok: true, ran: true, output: "" });
  testsMock.mockReset();
  testsMock.mockResolvedValue({ ran: true, ok: true, output: "" });
  prMock.mockReset();
  prMock.mockResolvedValue({ ok: true, url: "https://example/pull/7" });
  prStateMock.mockReset();
  // Default: nothing has been merged upstream, so the poll is a no-op for every
  // test that isn't about it.
  prStateMock.mockResolvedValue("OPEN");
  setSetting("rate_limit_info", "{}");
  runTurnMock.mockReset();
  // Default scripted turn: write a file into the worktree so there is something
  // real to merge, then end. The runner settles it to awaiting_input=1, which is
  // the "handed back to the user" state autopilot gates on.
  runTurnMock.mockImplementation(async function* (task: { id: string; worktree_path: string }) {
    yield { type: "session", sessionId: `s-${task.id}` };
    if (task.worktree_path) fs.writeFileSync(`${task.worktree_path}/${task.id}.txt`, "work\n");
    yield { type: "assistant", content: "done" };
    yield { type: "done", sessionId: `s-${task.id}` };
  });
  process.env.ORCH_FEATURE_AUTOPILOT = "1";
});

afterEach(() => {
  delete process.env.ORCH_FEATURE_AUTOPILOT;
});

/** A project on a real repo with an autopilot feature on its own integration
 *  branch, plus `n` committed member tasks. Nothing is started yet. */
async function planFixture(n: number, opts: { autopilot?: boolean } = {}) {
  const repo = await makeRepo();
  const project = updateProject(createProject({ name: `P-${Math.random().toString(36).slice(2, 8)}` }).id, {
    repo_path: repo,
    branch: "main",
  })!;
  const created = createFeature({ project_id: project.id, name: `Feat-${Math.random().toString(36).slice(2, 8)}` });
  const branch = `feature/${created.id}`;
  await createFeatureBranch(repo, branch, "main");
  // Re-read: updateFeature returns the fresh row, and `created` still carries
  // the empty branch it was made with.
  const feature = updateFeature(created.id, { branch, autopilot: opts.autopilot === false ? 0 : 1 })!;
  const tasks = Array.from({ length: n }, (_, i) =>
    createTask({
      project_id: project.id,
      title: `Task ${i + 1}`,
      description: `do thing ${i + 1}`,
      feature_id: feature.id,
    })
  );
  return { repo, project, feature, tasks };
}

/** Which member tasks the scheduler has actually launched a turn for. */
const launchedIds = () => runTurnMock.mock.calls.map((c) => (c[0] as { id: string }).id);

describe("autopilot scheduler", () => {
  it("does nothing when the feature's switch is off", async () => {
    const { project, tasks } = await planFixture(2, { autopilot: false });
    await sweep(project.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(tasks.every((t) => getTask(t.id)!.started === 0)).toBe(true);
    expect(runTurnMock).not.toHaveBeenCalled();
  });

  it("starts ready members up to the concurrency cap", async () => {
    const { project } = await planFixture(AUTOPILOT_CONCURRENCY + 2);
    // Park the gate so the event-driven loop can't race ahead and free slots
    // while we're counting. Don't await the sweep: a scripted turn ends
    // instantly, so the sweep itself can reach the parked gate and (correctly)
    // sit in it until a verdict arrives that never will.
    gateMock.mockImplementation(() => new Promise(() => {}));
    void sweep(project.id);
    await vi.waitFor(() => expect(launchedIds()).toHaveLength(AUTOPILOT_CONCURRENCY), { timeout: 5_000 });
    // A beat for the loop to (wrongly) start more — settled-but-ungated members
    // hold their slots, so the count must not move.
    await new Promise((r) => setTimeout(r, 300));
    expect(launchedIds()).toHaveLength(AUTOPILOT_CONCURRENCY);
  });

  it("will not start a task whose dependency has not landed", async () => {
    const { project, tasks } = await planFixture(2);
    setTaskDeps(tasks[1].id, [tasks[0].id]);
    gateMock.mockImplementation(() => new Promise(() => {}));
    await sweep(project.id);
    expect(launchedIds()).toEqual([tasks[0].id]);
  });

  // The unblock signal. A dependency can stop blocking without any turn ending —
  // a status set by hand, a cancel, or autopilot's own land() publishing a member
  // as merged from a feature this pass had already walked. Only turn_end woke the
  // scheduler, so those dependents sat until the 60s heartbeat noticed work that
  // had been ready all along.
  it("starts a dependent as soon as its blocker is marked done, with no sweep of its own", async () => {
    const { project, tasks } = await planFixture(2);
    setTaskDeps(tasks[1].id, [tasks[0].id]);
    // Parked so the blocker is never launched by the sweep below — the only
    // thing that may start tasks[1] is the completion signal.
    updateTask(tasks[0].id, { status: "on_hold" });
    ensureAutopilot();
    await sweep(project.id);
    expect(launchedIds()).toEqual([]);

    // Exactly what PATCH /api/tasks/[id] and land() do, and nothing else.
    updateTask(tasks[0].id, { status: "done" });
    publishGlobal(tasks[0].id, { type: "task_updated" });

    await vi.waitFor(() => expect(launchedIds()).toEqual([tasks[1].id]), { timeout: 5_000 });
  }, 15_000);

  it("merges a passing task into the feature branch and marks it done", async () => {
    const { repo, project, feature, tasks } = await planFixture(1);
    ensureAutopilot();
    await sweep(project.id);
    await vi.waitFor(() => expect(getTask(tasks[0].id)!.status).toBe("done"), { timeout: 15_000 });

    const t = getTask(tasks[0].id)!;
    expect(t.merged_at).toBeGreaterThan(0);
    expect(t.blocked_reason).toBe("");
    // The work is really on the integration branch, not merely flagged as done.
    const files = execFileSync("git", ["-C", repo, "ls-tree", "--name-only", feature.branch], { encoding: "utf8" });
    expect(files).toContain(`${tasks[0].id}.txt`);
  }, 30_000);

  it("feeds a failing gate back as a turn, then blocks at the attempt cap", async () => {
    const { project, tasks } = await planFixture(1);
    gateMock.mockResolvedValue({ ok: false, feedback: "You left a TODO.", testsRan: true, reviewRan: true });
    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(() => expect(getTask(tasks[0].id)!.blocked_reason).not.toBe(""), { timeout: 15_000 });
    const t = getTask(tasks[0].id)!;
    expect(t.status).not.toBe("done");
    expect(t.awaiting_input).toBe(1);
    expect(t.blocked_reason).toContain("You left a TODO.");
    // The initial turn plus at most one retry per allowed attempt — bounded, not
    // an agent looping through the user's quota.
    expect(launchedIds()).toHaveLength(AUTOPILOT_ATTEMPTS + 1);
  }, 30_000);

  // An unrunnable reviewer (usage limit, no connected utility agent, a died
  // turn) is a statement about the reviewer, not about the diff. Charging it to
  // the task burned both retries on an outage and then blocked finished work
  // behind it — and sent the agent the error string as if it were review
  // feedback to act on.
  it("does not charge an inconclusive gate to the task, and lands it once the reviewer is back", async () => {
    const { project, tasks } = await planFixture(1);
    gateMock.mockResolvedValue({
      ok: false,
      inconclusive: true,
      feedback: "The review could not run: usage limit reached",
      testsRan: true,
      reviewRan: false,
    });
    ensureAutopilot();
    await sweep(project.id);
    await vi.waitFor(() => expect(gateMock).toHaveBeenCalled(), { timeout: 15_000 });

    const during = getTask(tasks[0].id)!;
    expect(during.blocked_reason).toBe("");
    expect(during.gate_attempts).toBe(0); // full retry budget intact for a real review
    expect(during.status).not.toBe("done");
    // Settled and re-gatable, but NOT flagged for the user: an outage the gate
    // will retry on its own is not something a human has to come and do.
    expect(during.awaiting_input).toBe(0);
    expect(during.running).toBe(0);
    expect(during.started).toBe(1);
    // The outage was never sent into the task as work to do.
    expect(launchedIds()).toEqual([tasks[0].id]);
    expect(runTurnMock.mock.calls.some((c) => /could not run/.test(String(c[2])))).toBe(false);

    gateMock.mockResolvedValue({ ok: true, feedback: "", testsRan: true, reviewRan: true });
    await sweep(project.id);

    await vi.waitFor(() => expect(getTask(tasks[0].id)!.status).toBe("done"), { timeout: 15_000 });
    expect(getTask(tasks[0].id)!.merged_at).toBeGreaterThan(0);
  }, 40_000);

  it("keeps working an independent sibling while one member is blocked", async () => {
    const { project, tasks } = await planFixture(2);
    const [bad, good] = tasks;
    gateMock.mockImplementation(async (task: { id: string }) =>
      task.id === bad.id
        ? { ok: false, feedback: "nope", testsRan: true, reviewRan: true }
        : { ok: true, feedback: "", testsRan: true, reviewRan: true }
    );
    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(
      () => {
        expect(getTask(bad.id)!.blocked_reason).not.toBe("");
        expect(getTask(good.id)!.status).toBe("done");
      },
      { timeout: 20_000 }
    );
  }, 40_000);

  it("hands the finished feature back as one PR, exactly once", async () => {
    const { project, feature, tasks } = await planFixture(2);
    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(() => expect(getFeature(feature.id)!.pr_url).toBe("https://example/pull/7"), { timeout: 20_000 });
    expect(tasks.every((t) => getTask(t.id)!.status === "done")).toBe(true);
    // A later sweep must not open a second PR for the same feature.
    await sweep(project.id);
    expect(prMock).toHaveBeenCalledTimes(1);
    expect(prMock.mock.calls[0][0]).toMatchObject({ branch: feature.branch, baseBranch: "main" });
  }, 40_000);

  // Plan → build → review as ONE run: work filed after the approval (a planner
  // still filing, or a member discovering follow-up work) is accepted and run,
  // not left in the tray for the feature to sail past.
  it("accepts tasks suggested into an armed feature and runs them", async () => {
    const { project, feature } = await planFixture(0);
    const late = createTask({
      project_id: project.id,
      title: "Filed by the planner after approval",
      feature_id: feature.id,
      suggested: true,
    });
    // Park the TURN, not the gate: accepting a suggestion publishes task_updated,
    // which marks the project dirty and makes sweep() loop once more — a gate
    // mock that never resolves would hang that second pass forever, and with it
    // the await below. A turn that never ends parks the member just as firmly
    // (it is never settled, so it is never gated) without blocking the sweep.
    runTurnMock.mockImplementation(async function* (task: { id: string }) {
      yield { type: "session", sessionId: `s-${task.id}` };
      await new Promise(() => {});
    });

    await sweep(project.id);

    expect(getTask(late.id)!.suggested).toBe(0);
    expect(launchedIds()).toEqual([late.id]);
    // The feature must not have been called finished while that task was in flight.
    expect(prMock).not.toHaveBeenCalled();
  });

  // Each member passed its own gate in its own worktree, which proves nothing
  // about the branch they were all merged into. A green-in-isolation set CAN
  // assemble into a red branch with no git conflict anywhere to warn anyone —
  // that is exactly how a feature shipped and broke cross-platform determinism.
  //
  // A red assembled branch files ONE fix task in the feature and blocks nobody.
  // The fix lands, every member is done again, the gate re-runs — and here it is
  // still red at the SAME sha, which must not file a second fix (a fix that left
  // the commit red would only go round again): it goes to the human instead.
  it("refuses to open the PR when the assembled branch fails, and files exactly one fix task", async () => {
    const { project, feature, tasks } = await planFixture(2);
    featureGateMock.mockResolvedValue({
      ok: false,
      ran: true,
      output: "determinism BROKEN\n1434 tests, 8 failing",
      sha: "a".repeat(40),
    });
    ensureAutopilot();
    await sweep(project.id);

    // The second red verdict for the same sha parks the feature.
    await vi.waitFor(() => expect(getFeature(feature.id)!.sync_conflict).toMatch(/still red/), { timeout: 20_000 });
    expect(featureGateMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(prMock).not.toHaveBeenCalled();
    expect(getFeature(feature.id)!.pr_url).toBe("");

    const members = featureMembers(feature.id);
    const fixes = members.filter((t) => t.title.startsWith("Feature gate: fix the assembled"));
    expect(fixes).toHaveLength(1);
    const fix = fixes[0];
    expect(fix.title).toBe(`Feature gate: fix the assembled ${feature.name} branch (8 of 1434 tests failing)`);
    expect(fix).toMatchObject({ priority: "hi", suggested: 0, model: "opus", reasoning: "think" });
    expect(fix.description).toContain("determinism BROKEN");
    expect(fix.description).toContain("a".repeat(40));
    expect(fix.status).toBe("done"); // accepted, run and landed unattended

    // Nobody is blocked for it — a block here is what deadlocked the feature.
    expect(members.every((t) => !t.blocked_reason && !t.awaiting_input)).toBe(true);
    // The member that finished last is told, once, in its transcript.
    const notes = tasks.flatMap((t) => listMessages(t.id)).filter((m) => m.content.includes(fix.title));
    expect(notes).toHaveLength(1);
  }, 40_000);

  it("re-runs the feature gate once the fix task lands, and opens the PR when it is green", async () => {
    const { project, feature } = await planFixture(1);
    featureGateMock
      .mockResolvedValueOnce({ ok: false, ran: true, output: "boom", sha: "b".repeat(40) })
      .mockResolvedValue({ ok: true, ran: true, output: "", sha: "c".repeat(40) });
    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(() => expect(getFeature(feature.id)!.pr_url).toBe("https://example/pull/7"), { timeout: 20_000 });
    const fix = featureMembers(feature.id).find((t) => t.title.startsWith("Feature gate: fix the assembled"))!;
    expect(fix.title).toContain("(test command failed)");
    expect(fix.status).toBe("done");
    expect(featureGateMock).toHaveBeenCalledTimes(2);
  }, 40_000);

  // Written by the code before fix tasks: featureGateFailure's text as a block
  // on the last member. Resumed by a message, that member could never land its
  // own commits (blocked = never settled) while the gate that would clear it
  // only runs with every member done. Lifted on the next pass.
  it("lifts a feature-gate block left by the old code, so the member lands", async () => {
    const { project, feature, tasks } = await planFixture(1);
    updateTask(tasks[0].id, {
      started: 1,
      status: "in_progress",
      awaiting_input: 1,
      blocked_reason: `\`npm test\` fails on ${feature.branch}, so this feature was not shipped.\n\nEvery task passed…`,
    });
    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(() => expect(getTask(tasks[0].id)!.status).toBe("done"), { timeout: 20_000 });
    expect(getTask(tasks[0].id)!).toMatchObject({ blocked_reason: "", awaiting_input: 0 });
  }, 40_000);

  // The feature gate is the whole suite — 10-30 minutes on a real project — and
  // sweepOnce walks features in order, so awaiting it held every other feature
  // behind one feature's test run.
  it("a feature gate in flight does not hold up another feature in the same sweep", async () => {
    const { project, feature, tasks } = await planFixture(1);
    updateTask(tasks[0].id, { started: 1, status: "done" });
    featureGateMock.mockImplementation((_p: unknown, f: { id: string }) =>
      f.id === feature.id ? new Promise(() => {}) : Promise.resolve({ ok: true, ran: true, output: "" })
    );
    const other = updateFeature(createFeature({ project_id: project.id, name: "Second" }).id, { autopilot: 1 })!;
    const late = createTask({ project_id: project.id, feature_id: other.id, title: "Filed late", suggested: true });
    runTurnMock.mockImplementation(async function* (task: { id: string }) {
      yield { type: "session", sessionId: `s-${task.id}` };
      await new Promise(() => {});
    });

    await sweep(project.id); // returns — it would never have, awaiting that gate
    expect(featureGateMock).toHaveBeenCalled();
    expect(getTask(late.id)!.suggested).toBe(0);
  }, 20_000);

  // Finishing the plan. Approving a seven-feature chain and then being asked to
// click Merge between every pair of features is latency, not safety — there is
// no question for a human between one feature landing and the next starting.
describe("autopilot finishes the plan when ORCH_FEATURE_AUTOPILOT_SHIP is on", () => {
  afterEach(() => { delete process.env.ORCH_FEATURE_AUTOPILOT_SHIP; });

  it("stops at the PR when the flag is off", async () => {
    const { project, feature } = await planFixture(1);
    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(() => expect(getFeature(feature.id)!.pr_url).toBeTruthy(), { timeout: 20_000 });
    // The default is unchanged: an approved plan builds one feature and waits.
    expect(getFeature(feature.id)!.merged_at).toBe(0);
    expect(getFeature(feature.id)!.archived).toBe(0);
  }, 40_000);

  it("opens the PR AND ships it, in that order, and starts what was chained behind it", async () => {
    process.env.ORCH_FEATURE_AUTOPILOT_SHIP = "1";
    const { repo, project, feature } = await planFixture(1);
    const next = createFeature({ project_id: project.id, name: "Next in the plan" });
    createTask({ project_id: project.id, feature_id: next.id, title: "Later work", suggested: true });
    setFeatureDeps(next.id, [feature.id]);

    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(() => expect(getFeature(feature.id)!.merged_at).toBeGreaterThan(0), { timeout: 20_000 });
    const shipped = getFeature(feature.id)!;
    // The PR still exists: it is the artifact, and opening it BEFORE the merge
    // is the only order in which it can exist at all — ship first and
    // createBranchPr correctly finds nothing to open.
    expect(shipped.pr_url).toBe("https://example/pull/7");
    expect(shipped.archived).toBe(1);
    // Exactly one PR for THIS feature — no duplicate on a later sweep. (Counted
    // per branch: the chain runs on, and the next feature opens its own.)
    expect(prMock.mock.calls.filter((c) => (c[0] as { branch: string }).branch === feature.branch)).toHaveLength(1);
    // The work really is on the project branch, not just flagged as shipped.
    const log = execFileSync("git", ["-C", repo, "log", "--oneline", "main"], { encoding: "utf8" });
    expect(log).toContain(feature.branch);

    // …and the plan moved on by itself: the dependent armed, cut its branch from
    // a base containing its predecessor, ran, and shipped — the whole point.
    await vi.waitFor(() => expect(getFeature(next.id)!.merged_at).toBeGreaterThan(0), { timeout: 20_000 });
    expect(featureMembers(next.id)[0].suggested).toBe(0);
    expect(getFeature(next.id)!.branch).toBeTruthy();
  }, 60_000);

  it("never ships a feature whose assembled branch is red", async () => {
    process.env.ORCH_FEATURE_AUTOPILOT_SHIP = "1";
    const { project, feature } = await planFixture(1);
    featureGateMock.mockResolvedValue({ ok: false, ran: true, output: "determinism BROKEN", sha: "d".repeat(40) });
    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(() => expect(featureGateMock).toHaveBeenCalled(), { timeout: 20_000 });
    expect(getFeature(feature.id)!.merged_at).toBe(0);
    expect(prMock).not.toHaveBeenCalled();
  }, 40_000);

  // The flag can be turned on while a feature is already sitting at its PR —
  // which is exactly how it gets turned on. That feature must not need a nudge.
  it("picks up a feature already parked at its PR", async () => {
    const { project, feature, tasks } = await planFixture(1);
    ensureAutopilot();
    await sweep(project.id);
    await vi.waitFor(() => expect(getTask(tasks[0].id)!.status).toBe("done"), { timeout: 20_000 });
    expect(getFeature(feature.id)!.merged_at).toBe(0); // parked at the PR

    process.env.ORCH_FEATURE_AUTOPILOT_SHIP = "1";
    await sweep(project.id);

    await vi.waitFor(() => expect(getFeature(feature.id)!.merged_at).toBeGreaterThan(0), { timeout: 20_000 });
  }, 60_000);
});

// Gate 2's other end. Without this the gate is a full stop: merged_at is only
// written when Operator itself merges, so a PR merged on github.com is
// invisible here and everything chained behind it waits forever.
describe("a PR merged upstream resumes the chain", () => {
  /** A project whose repo has a real `origin` holding the merged result. */
  async function shippedUpstream() {
    const { repo, project, feature, tasks } = await planFixture(1);
    // Land the member so the feature is at the PR gate, exactly as a real run
    // leaves it, then record the PR the way maybeOpenPr would have.
    ensureAutopilot();
    await sweep(project.id);
    await vi.waitFor(() => expect(getTask(tasks[0].id)!.status).toBe("done"), { timeout: 15_000 });
    updateFeature(feature.id, { pr_url: "https://github.com/x/y/pull/9" });

    // A bare origin that already contains the feature branch merged into main —
    // i.e. what the repo looks like the instant someone clicks Merge on GitHub.
    const origin = tmpDir("origin-");
    await gitCmd(origin, "init", "--bare", "-b", "main");
    await gitCmd(repo, "remote", "add", "origin", origin);
    const upstream = tmpDir("upstream-");
    await gitCmd(upstream, "clone", repo, ".");
    // In the clone the feature branch exists only as a remote-tracking ref.
    await gitCmd(upstream, "merge", "--no-ff", "-m", "Merge PR #9", `origin/${feature.branch}`);
    await gitCmd(upstream, "remote", "add", "up", origin);
    await gitCmd(upstream, "push", "up", "main");
    return { repo, project, feature };
  }

  it("catches the base up to origin, stamps the ship, and starts the dependent", async () => {
    const { repo, project, feature } = await shippedUpstream();
    const dependent = createFeature({ project_id: project.id, name: "Waits for it" });
    createTask({ project_id: project.id, feature_id: dependent.id, title: "Later work", suggested: true });
    setFeatureDeps(dependent.id, [feature.id]);
    prStateMock.mockResolvedValue("MERGED");

    await sweep(project.id);

    // The ship is recorded, and the base really did move — not just the row.
    await vi.waitFor(() => expect(getFeature(feature.id)!.merged_at).toBeGreaterThan(0), { timeout: 15_000 });
    expect(getFeature(feature.id)!.archived).toBe(1);
    const log = execFileSync("git", ["-C", repo, "log", "--oneline", "main"], { encoding: "utf8" });
    expect(log).toContain("Merge PR #9");

    // …and the queue moved on by itself: the dependent is armed, its branch cut
    // from a base that now contains its predecessor.
    const armed = getFeature(dependent.id)!;
    expect(armed.autopilot).toBe(1);
    expect(armed.branch).toBeTruthy();
    expect(featureMembers(dependent.id)[0].suggested).toBe(0);
  }, 40_000);

  it("leaves everything alone while the PR is still open", async () => {
    const { project, feature } = await shippedUpstream();
    prStateMock.mockResolvedValue("OPEN");

    await sweep(project.id);

    expect(getFeature(feature.id)!.merged_at).toBe(0);
    expect(getFeature(feature.id)!.archived).toBe(0);
  }, 40_000);

  // gh missing, logged out, offline: the question couldn't be asked, which is
  // not the same as "not merged" and must never be acted on.
  it("changes nothing when the PR state can't be read", async () => {
    const { project, feature } = await shippedUpstream();
    prStateMock.mockResolvedValue("UNKNOWN");

    await sweep(project.id);

    expect(getFeature(feature.id)!.merged_at).toBe(0);
  }, 40_000);
});

// A finished feature is finished. Nine of them landed every task, got merged
  // into main by a hand-clicked Ship that beat this step, and were then flagged
  // "needs you" because gh — correctly — refused to open a PR for a branch main
  // already contained. The PR is an artifact of the ship, not a gate on it.
  it("does not flag a finished feature when there is nothing left to open a PR for", async () => {
    const { project, feature, tasks } = await planFixture(2);
    prMock.mockResolvedValue({
      ok: false,
      nothingToOpen: true,
      error: `${feature.branch} is already merged into main — there are no commits left to open a pull request for`,
    });
    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(() => expect(prMock).toHaveBeenCalled(), { timeout: 20_000 });
    const rows = tasks.map((t) => getTask(t.id)!);
    expect(rows.every((t) => t.status === "done")).toBe(true);
    expect(rows.every((t) => t.awaiting_input === 0)).toBe(true);
    expect(rows.every((t) => t.blocked_reason === "")).toBe(true);
  }, 40_000);

  // A PR that genuinely couldn't be opened (no gh, dead login, rejected push)
  // is still not unfinished work — it is a missing artifact, said once.
  it("reports a failed PR in the transcript without blocking the feature", async () => {
    const { project, tasks } = await planFixture(1);
    prMock.mockResolvedValue({ ok: false, error: "gh is not logged in to GitHub" });
    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(() => expect(prMock).toHaveBeenCalled(), { timeout: 20_000 });
    const t = getTask(tasks[0].id)!;
    expect(t.status).toBe("done");
    expect(t.awaiting_input).toBe(0);
    expect(t.blocked_reason).toBe("");
    const said = () =>
      listMessages(t.id).filter((m) => m.role === "system" && m.content.includes("could not open the feature PR"));
    expect(said()).toHaveLength(1);
    // Said ONCE: maybeOpenPr runs again on every sweep of a finished feature.
    await sweep(project.id);
    expect(said()).toHaveLength(1);
  }, 40_000);

  it("opens the PR once the feature branch is green", async () => {
    const { project, feature } = await planFixture(1);
    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(() => expect(getFeature(feature.id)!.pr_url).toBe("https://example/pull/7"), { timeout: 20_000 });
    expect(featureGateMock).toHaveBeenCalled();
  }, 40_000);

  it("in shadow mode it gates but never merges", async () => {
    advisoryMock.mockReturnValue(true);
    const { project, tasks } = await planFixture(1);
    ensureAutopilot();
    await sweep(project.id);

    await vi.waitFor(() => expect(getTask(tasks[0].id)!.blocked_reason).not.toBe(""), { timeout: 15_000 });
    const t = getTask(tasks[0].id)!;
    expect(gateMock).toHaveBeenCalled();
    expect(t.status).not.toBe("done");
    expect(t.merged_at).toBe(0);
    expect(t.blocked_reason).toMatch(/shadow mode/i);
  }, 30_000);

  // The complaint this came from: every task in an unattended run lit up the
  // "needs you" pill (and fired a desktop notification) the moment its turn
  // ended, for the whole length of the gate — minutes on a real project — and
  // then merged itself with nobody having done anything. A turn ending under
  // autopilot hands off to the gate, not to the user.
  it("a member's turn ending does not flag the user, but a hand-driven task's does", async () => {
    // Hold the gate open so the settled-but-not-yet-judged window is observable.
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    gateMock.mockImplementation(async () => {
      await held;
      return { ok: true, feedback: "", testsRan: true, reviewRan: true };
    });

    const { project, tasks } = await planFixture(1);
    ensureAutopilot();
    // Not awaited: the held gate is (correctly) allowed to run inside this very
    // sweep once the instant scripted turn settles, and awaiting it would
    // deadlock against the release below.
    void sweep(project.id);

    await vi.waitFor(() => expect(gateMock).toHaveBeenCalled(), { timeout: 15_000 });
    const mid = getTask(tasks[0].id)!;
    expect(mid.running).toBe(0); // the turn is over…
    expect(mid.awaiting_input).toBe(0); // …and it is autopilot's problem, not yours

    release();
    await vi.waitFor(() => expect(getTask(tasks[0].id)!.status).toBe("done"), { timeout: 15_000 });

    // Same runner, same turn, feature switch off: still the user's to pick up.
    const solo = await planFixture(1, { autopilot: false });
    await startInitialTurn(getTask(solo.tasks[0].id)!, solo.project);
    await vi.waitFor(() => expect(getTask(solo.tasks[0].id)!.running).toBe(0), { timeout: 15_000 });
    expect(getTask(solo.tasks[0].id)!.awaiting_input).toBe(1);
  }, 40_000);

  // Suppressing the flag can't mean suppressing the task: a gate that never
  // reaches a verdict has to surface eventually, or finished work sits in an
  // invisible row forever.
  it("escalates a gate that has been inconclusive for too long", async () => {
    const { project, tasks } = await planFixture(1);
    gateMock.mockResolvedValue({
      ok: false,
      inconclusive: true,
      feedback: "The review could not run: usage limit reached",
      testsRan: true,
      reviewRan: false,
    });
    ensureAutopilot();
    await sweep(project.id);
    await vi.waitFor(() => expect(gateMock).toHaveBeenCalled(), { timeout: 15_000 });
    expect(getTask(tasks[0].id)!.blocked_reason).toBe(""); // still inside the grace

    // Backdate the row past the grace — the same thing a long outage does, and
    // the reason the check needs no stored counter.
    getDb()
      .prepare("UPDATE tasks SET updated_at = ? WHERE id = ?")
      .run(Date.now() - GATE_STALL_MS - 1000, tasks[0].id);
    await sweep(project.id);

    await vi.waitFor(() => expect(getTask(tasks[0].id)!.blocked_reason).not.toBe(""), { timeout: 15_000 });
    const t = getTask(tasks[0].id)!;
    expect(t.awaiting_input).toBe(1); // back in front of the user, with a reason
    expect(t.blocked_reason).toMatch(/unable to run/i);
    expect(t.gate_attempts).toBe(0); // an outage still isn't the task's fault
  }, 40_000);
});

// The sweep's wall-clock. Gates are minutes of tests + review; nothing that is
// already startable should ever queue behind one, and simultaneous finishers
// should not pay for each other's gates. Measured before these existed: a task
// with free slots and a landed blocker waited 16 minutes for an unrelated gate.
describe("gate/start ordering", () => {
  it("starts ready members even while another member's gate is still running", async () => {
    const { project, tasks } = await planFixture(2);
    // Task 1 finished its turn and is settled, waiting on a gate that never
    // resolves. Task 2 is ready with a free slot — it must start anyway.
    updateTask(tasks[0].id, { started: 1, status: "in_progress" });
    gateMock.mockImplementation(() => new Promise(() => {}));
    void sweep(project.id);
    await vi.waitFor(() => expect(launchedIds()).toContain(tasks[1].id), { timeout: 5_000 });
  });

  it("gates settled members in parallel, landing them serially", async () => {
    const { project, tasks } = await planFixture(2);
    for (const t of tasks) updateTask(t.id, { started: 1, status: "in_progress" });
    const windows: Array<{ start: number; end: number }> = [];
    gateMock.mockImplementation(async () => {
      const w = { start: Date.now(), end: 0 };
      windows.push(w);
      await new Promise((r) => setTimeout(r, 300));
      w.end = Date.now();
      return { ok: true, feedback: "", testsRan: true, reviewRan: true };
    });
    await sweep(project.id);
    expect(windows).toHaveLength(2);
    // Overlapping windows = the second gate began before the first finished.
    expect(Math.max(windows[0].start, windows[1].start)).toBeLessThan(
      Math.min(windows[0].end, windows[1].end)
    );
    // Both landed (no worktree → land closes them out directly).
    expect(tasks.every((t) => getTask(t.id)!.status === "done")).toBe(true);
  }, 20_000);
});

// Self-healing. A parked task is invisible to BOTH halves of the loop, so a
// transient outage — a reviewer that couldn't run, an exhausted usage window —
// used to cost the whole feature until a human noticed and typed something.
// Observed: five members parked inside 30 minutes on one reviewer outage, and
// the queue sat dead until morning.
describe("self-healing", () => {
  it("retries a task parked on a transient gate outage once its backoff elapses", async () => {
    const { project, tasks } = await planFixture(1);
    gateMock.mockResolvedValue({
      ok: false, inconclusive: true, testsRan: true, reviewRan: false,
      feedback: "The review could not run: usage limit reached",
    });
    ensureAutopilot();
    await sweep(project.id);
    await vi.waitFor(() => expect(gateMock).toHaveBeenCalled(), { timeout: 15_000 });

    // Age it past the stall grace so autopilot parks it.
    getDb().prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(Date.now() - GATE_STALL_MS - 1000, tasks[0].id);
    await sweep(project.id);
    await vi.waitFor(() => expect(getTask(tasks[0].id)!.blocked_reason).not.toBe(""), { timeout: 15_000 });
    // Parked, but with its own way back — no human required.
    expect(getTask(tasks[0].id)!.gate_retry_at).toBeGreaterThan(Date.now());

    // The reviewer comes back and the backoff elapses. Nobody touches the task.
    gateMock.mockResolvedValue({ ok: true, feedback: "", testsRan: true, reviewRan: true });
    getDb().prepare("UPDATE tasks SET gate_retry_at = ? WHERE id = ?").run(Date.now() - 1, tasks[0].id);
    await sweep(project.id);
    await vi.waitFor(() => expect(getTask(tasks[0].id)!.status).toBe("done"), { timeout: 15_000 });
    expect(getTask(tasks[0].id)!.blocked_reason).toBe("");
  }, 45_000);

  it("leaves a task blocked on a real review failure for the human", async () => {
    const { project, tasks } = await planFixture(1);
    gateMock.mockResolvedValue({ ok: false, feedback: "the diff does not do what the brief says", testsRan: true, reviewRan: true });
    ensureAutopilot();
    for (let i = 0; i <= AUTOPILOT_ATTEMPTS + 1; i++) {
      await sweep(project.id);
      await new Promise((r) => setTimeout(r, 60));
    }
    await vi.waitFor(() => expect(getTask(tasks[0].id)!.blocked_reason).toMatch(/stopped retrying/i), { timeout: 20_000 });
    // A verdict about the WORK is the human's call — no self-retry.
    expect(getTask(tasks[0].id)!.gate_retry_at).toBe(0);
  }, 45_000);

  it("waits out an exhausted usage window instead of burning the task's retries", async () => {
    const { project, tasks } = await planFixture(1);
    updateTask(tasks[0].id, { started: 1, status: "in_progress" });
    const secs = (ms: number) => Math.floor((Date.now() + ms) / 1000);
    setSetting("rate_limit_info", JSON.stringify({ five_hour: { status: "rejected", resetsAt: secs(60 * 60_000) } }));

    await sweep(project.id);
    expect(gateMock).not.toHaveBeenCalled(); // nothing spent while the window is shut
    expect(getTask(tasks[0].id)!.blocked_reason).toBe(""); // and nothing escalated
    expect(getTask(tasks[0].id)!.gate_attempts).toBe(0);

    // The window resets: the queue picks itself back up with no human input.
    setSetting("rate_limit_info", JSON.stringify({ five_hour: { status: "rejected", resetsAt: secs(-10_000) } }));
    await sweep(project.id);
    await vi.waitFor(() => expect(gateMock).toHaveBeenCalled(), { timeout: 15_000 });
  }, 30_000);
});

// The two ways a pass used to make everyone wait: an unresolvable merge that
// dead-ended the feature, and a settled task that couldn't be gated until every
// gate already in flight had drained.
describe("conflict hand-off", () => {
  it("files a resolver task instead of dead-ending, and parks the member behind it", async () => {
    const { repo, project, feature, tasks } = await planFixture(1);
    const t = tasks[0];
    // Out of retries already, so the first conflict is the one that decides.
    updateTask(t.id, { gate_attempts: AUTOPILOT_ATTEMPTS });
    ensureAutopilot();

    // Let it start and write its file, but hold the gate so we can plant a
    // genuinely conflicting commit on the feature branch underneath it.
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    gateMock.mockImplementation(async () => { await held; return { ok: true, feedback: "", testsRan: true, reviewRan: true }; });
    const pass = sweep(project.id);
    await vi.waitFor(() => expect(gateMock).toHaveBeenCalled(), { timeout: 15_000 });

    // Same path, different content, committed on the feature branch: the task's
    // merge into it can only conflict.
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe" });
    git("checkout", feature.branch);
    fs.writeFileSync(`${repo}/${t.id}.txt`, "theirs\n");
    git("add", "-A");
    git("commit", "-m", "conflicting change");
    git("checkout", "main");

    release();
    await pass;

    // The member is parked with its own way back, NOT dead-ended…
    const parked = getTask(t.id)!;
    expect(parked.blocked_reason).toMatch(/could not resolve it/i);
    expect(parked.gate_retry_at).toBeGreaterThan(Date.now());
    // …and a resolver was filed into the same feature, briefed the other way round.
    const resolver = featureMembers(feature.id).find((m) => m.title.startsWith("Resolve: land"));
    expect(resolver).toBeTruthy();
    expect(resolver!.priority).toBe("hi");
    // Filed as a suggestion, then adopted by this armed feature on the re-loop —
    // so on autopilot the conflict gets resolved with nobody clicking anything.
    expect(resolver!.suggested).toBe(0);
    expect(resolver!.description).toContain(parked.work_branch);
  }, 60_000);

  it("opens the conflicting merge in the worktree before asking the agent to resolve it", async () => {
    const { repo, project, feature, tasks } = await planFixture(1);
    const t = tasks[0];
    ensureAutopilot();

    // The resolution turn records what it finds, then resolves the file in place
    // (no commit, as the prompt asks). Every other turn writes its work file.
    const seen: { mergeOpen: boolean; markers: boolean }[] = [];
    runTurnMock.mockImplementation(async function* (task: { id: string; worktree_path: string }, _p: unknown, userText: string) {
      yield { type: "session", sessionId: `s-${task.id}` };
      const file = `${task.worktree_path}/${task.id}.txt`;
      if (/hit merge conflicts/.test(userText)) {
        let mergeOpen = true;
        try {
          execFileSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: task.worktree_path, stdio: "pipe" });
        } catch {
          mergeOpen = false;
        }
        seen.push({ mergeOpen, markers: fs.readFileSync(file, "utf8").includes("<<<<<<<") });
        fs.writeFileSync(file, "resolved\n");
      } else {
        fs.writeFileSync(file, "work\n");
      }
      yield { type: "assistant", content: "done" };
      yield { type: "done", sessionId: `s-${task.id}` };
    });

    // Hold the first gate, plant a conflicting commit on the feature branch under
    // it (ALLO-T806's shape: two lanes editing one file), then let it land.
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let first = true;
    gateMock.mockImplementation(async () => {
      if (first) { first = false; await held; }
      return { ok: true, feedback: "", testsRan: true, reviewRan: true };
    });
    const pass = sweep(project.id);
    await vi.waitFor(() => expect(gateMock).toHaveBeenCalled(), { timeout: 15_000 });
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe" }).toString();
    git("checkout", feature.branch);
    fs.writeFileSync(`${repo}/${t.id}.txt`, "theirs\n");
    git("add", "-A");
    git("commit", "-m", "conflicting change");
    git("checkout", "main");
    release();
    await pass;

    // The agent was asked once, and found the merge it was told about.
    await vi.waitFor(() => expect(seen.length).toBe(1), { timeout: 15_000 });
    expect(seen[0]).toEqual({ mergeOpen: true, markers: true });

    // Its resolution then lands on the feature branch, and no resolver was filed.
    await vi.waitFor(
      async () => {
        await sweep(project.id);
        expect(getTask(t.id)!.status).toBe("done");
      },
      { timeout: 30_000, interval: 250 }
    );
    expect(git("show", `${feature.branch}:${t.id}.txt`)).toBe("resolved\n");
    expect(featureMembers(feature.id).some((m) => m.title.startsWith("Resolve: land"))).toBe(false);
  }, 60_000);

  /**
   * One member, out of retries, parked behind a resolver whose turn is `resolve`.
   * The member's first gate is held while a conflicting commit is planted under
   * it; any later gate of the member answers the way the real one does for a
   * branch that is already on its base — an empty diff is NO-WORK, a failure.
   */
  async function handOff(
    resolve: (resolver: { id: string; title: string; worktree_path: string }, member: { id: string }) => void
  ) {
    const { repo, project, feature, tasks } = await planFixture(1);
    const t = tasks[0];
    updateTask(t.id, { gate_attempts: AUTOPILOT_ATTEMPTS });
    ensureAutopilot();
    runTurnMock.mockImplementation(async function* (task: { id: string; title: string; worktree_path: string }) {
      yield { type: "session", sessionId: `s-${task.id}` };
      if (task.id === t.id) fs.writeFileSync(`${task.worktree_path}/${t.id}.txt`, "work\n");
      else resolve(task, t);
      yield { type: "assistant", content: "done" };
      yield { type: "done", sessionId: `s-${task.id}` };
    });

    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const passed = { ok: true, feedback: "", testsRan: true, reviewRan: true };
    let memberGates = 0;
    gateMock.mockImplementation(async (task: { id: string }) => {
      if (task.id !== t.id) return passed;
      if (memberGates++ === 0) { await held; return passed; }
      return { ok: false, feedback: "This task has no changes at all", testsRan: true, reviewRan: false };
    });

    const first = sweep(project.id);
    await vi.waitFor(() => expect(gateMock).toHaveBeenCalled(), { timeout: 15_000 });
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe" }).toString();
    git("checkout", feature.branch);
    fs.writeFileSync(`${repo}/${t.id}.txt`, "theirs\n");
    git("add", "-A");
    git("commit", "-m", "conflicting change");
    git("checkout", "main");
    release();
    await first;

    const resolverLanded = () =>
      vi.waitFor(
        async () => {
          await sweep(project.id);
          expect(featureMembers(feature.id).find((m) => m.title.startsWith("Resolve: land"))?.status).toBe("done");
        },
        { timeout: 30_000, interval: 250 }
      );
    return { project, feature, t, git, resolverLanded, memberGates: () => memberGates };
  }

  // Two members of one feature, 2026-12-11: each resolver merged, each member
  // was un-parked half an hour later, gated on a diff its resolver had already
  // landed, failed NO-WORK at 3/3 and blocked for a human.
  it("closes the member out when its resolver lands, without gating it again", async () => {
    const { project, feature, t, git, resolverLanded, memberGates } = await handOff((resolver, member) => {
      // What the brief asks for: merge the member's branch, settle the conflict,
      // leave the commit to the normal merge flow.
      const wt = { cwd: resolver.worktree_path, stdio: "pipe" as const };
      try {
        execFileSync("git", ["merge", "--no-edit", resolver.title.slice("Resolve: land ".length)], wt);
      } catch {}
      fs.writeFileSync(`${resolver.worktree_path}/${member.id}.txt`, "resolved\n");
    });
    await resolverLanded();

    // No backoff to wait out: the member is done on the pass after the merge.
    await vi.waitFor(
      async () => {
        await sweep(project.id);
        expect(getTask(t.id)!.status).toBe("done");
      },
      { timeout: 20_000, interval: 250 }
    );
    const closed = getTask(t.id)!;
    expect(closed.blocked_reason).toBe("");
    expect(closed.gate_retry_at).toBe(0);
    expect(closed.gate_attempts).toBe(0);
    expect(closed.merged_at).toBeGreaterThan(0);
    expect(memberGates()).toBe(1);
    expect(git("show", `${feature.branch}:${t.id}.txt`)).toBe("resolved\n");
  }, 90_000);

  it("leaves the member parked when its resolver finished without landing its branch", async () => {
    // A resolver that did something else entirely: the member's commits are
    // still nowhere on the feature branch, so "done" must not be believed.
    const { project, t, resolverLanded } = await handOff((resolver) => {
      fs.writeFileSync(`${resolver.worktree_path}/${resolver.id}.txt`, "unrelated\n");
    });
    await resolverLanded();
    await sweep(project.id);

    const still = getTask(t.id)!;
    expect(still.status).not.toBe("done");
    expect(still.blocked_reason).toMatch(/could not resolve it/i);
    expect(still.gate_retry_at).toBeGreaterThan(Date.now());
  }, 90_000);

  it("never files a resolver for a resolver — that is an unbounded task factory", () => {
    expect(isResolutionTask("Resolve: land orch/task-9")).toBe(true);
    expect(isResolutionTask("Add the settings page")).toBe(false);
  });
});

// A redeploy kills every live turn. The boot reset cleared `running`, which made a
// cut-off turn look finished, so the first sweep gated and merged the half-done
// state it left (Alloy's Multiplayer 5 C9, 2026-10-29). Boot now parks such a turn under
// INTERRUPTED_REASON, and autopilot resumes it instead of gating it.
describe("restart recovery", () => {
  it("parks every live turn as interrupted when a stop arrives, and nothing else", async () => {
    const { tasks } = await planFixture(3);
    const [live, idle, finished] = tasks;
    for (const t of tasks) updateTask(t.id, { started: 1, status: "in_progress" });
    updateTask(finished.id, { status: "done" });
    const a = claimTurn(live.id)!;
    const b = claimTurn(finished.id)!;
    try {
      // The registry is process-wide, so other tests' live turns may be parked
      // too: assert on these three rows, not the count.
      expect(parkLiveTurns(getDb())).toBeGreaterThanOrEqual(1);
      expect(getTask(live.id)!.blocked_reason).toBe(INTERRUPTED_REASON);
      expect(getTask(idle.id)!.blocked_reason).toBe("");
      expect(getTask(finished.id)!.blocked_reason).toBe("");
      // getDb hands server.js the same function through a global; a second park
      // leaves an already-parked task as it is.
      updateTask(live.id, { blocked_reason: "" });
      global.__orchParkLiveTurns?.();
      expect(getTask(live.id)!.blocked_reason).toBe(INTERRUPTED_REASON);
    } finally {
      unregisterTurn(live.id, a);
      unregisterTurn(finished.id, b);
    }
  });

  it("resumes a turn a restart cut off, and gates it only after that turn ends", async () => {
    const { project, tasks } = await planFixture(1);
    const t = tasks[0];
    // Started and part-way through, as the boot reset leaves a killed turn.
    updateTask(t.id, { started: 1, status: "in_progress", running: 0, blocked_reason: INTERRUPTED_REASON });
    const order: string[] = [];
    gateMock.mockImplementation(async () => {
      order.push("gate");
      return { ok: true, feedback: "", testsRan: true, reviewRan: true };
    });
    runTurnMock.mockImplementation(async function* (task: { id: string; worktree_path: string }, _p: unknown, userText: string) {
      order.push(/restarted while your last turn was running/.test(userText) ? "resume" : "turn");
      yield { type: "session", sessionId: `s-${task.id}` };
      if (task.worktree_path) fs.writeFileSync(`${task.worktree_path}/${task.id}.txt`, "finished\n");
      yield { type: "done", sessionId: `s-${task.id}` };
    });
    ensureAutopilot();

    await vi.waitFor(
      async () => {
        await sweep(project.id);
        expect(getTask(t.id)!.status).toBe("done");
      },
      { timeout: 30_000, interval: 250 }
    );
    // Resumed first, never gated mid-way.
    expect(order[0]).toBe("resume");
    expect(order).toContain("gate");
    expect(order.indexOf("gate")).toBeGreaterThan(0);
    expect(getTask(t.id)!.blocked_reason).toBe("");
  }, 60_000);
});

describe("continuous gating", () => {
  it("gates a task that settles mid-pass without waiting for the in-flight gate", async () => {
    const { project, tasks } = await planFixture(2);
    const [a, b] = tasks;
    // A is settled and its gate is slow. B hands back only after the pass is
    // already under way — it used to wait for A's whole review.
    updateTask(a.id, { started: 1, status: "in_progress" });
    let releaseA!: () => void;
    const heldA = new Promise<void>((r) => { releaseA = r; });
    gateMock.mockImplementation(async (task: { id: string }) => {
      if (task.id === a.id) await heldA;
      return { ok: true, feedback: "", testsRan: true, reviewRan: true };
    });
    ensureAutopilot();

    const pass = sweep(project.id);
    await vi.waitFor(() => expect(gateMock).toHaveBeenCalled(), { timeout: 10_000 });

    // B settles the way a real turn ending settles it: row first, then publish.
    updateTask(b.id, { started: 1, status: "in_progress", running: 0 });
    publishGlobal(b.id, { type: "task_updated" });

    // Gated while A is still held — the entire point.
    await vi.waitFor(
      () => expect(gateMock.mock.calls.some((c) => (c[0] as { id: string }).id === b.id)).toBe(true),
      { timeout: 10_000 }
    );
    releaseA();
    await pass;
  }, 40_000);
});
