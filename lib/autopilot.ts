// The autopilot controller — the thing that walks an approved plan so the user
// doesn't have to.
//
// Everything in here is something the user could already do by hand today: start
// a task, run the tests, read the diff, merge the branch, open a PR. Autopilot
// just does them without being asked, and — this is the important half — stops
// the moment it can't. There are exactly two places a human is required: the
// plan approval that turns this on, and the PR it ends at.
//
// Driven by EVENTS, not a timer. subscribeGlobal() already broadcasts turn_end
// for every task in every project, and a turn ending is precisely the moment
// there is new work to consider; polling would burn cycles to learn nothing. A
// slow safety sweep (on the recap sweep's cadence) covers the one case events
// can't: a server restart with a queue mid-flight.
//
// sweep() is idempotent and serialized per project, so the two triggers
// overlapping is harmless.

import {
  syncFeaturesToBase,
  syncTasksToBase,
  catchUpWorktree,
  publishProjectBranch,
  fileLandResolutionTask,
  landResolutionTaskTitle,
  isResolutionTask,
  shipFeature,
  fileGateFixTask,
} from "./featureSync";
import {
  getProject,
  getFeature,
  getTask,
  listFeatures,
  listProjects,
  updateTask,
  updateFeature,
  addMessage,
  listMessages,
  recordTaskMerge,
  taskBaseBranch,
  featureMembers,
  readyMembers,
  getRateLimits,
  getTaskDeps,
} from "./store";
import { startInitialTurn, startResumeTurn } from "./runner";
import { runGate, gateIsAdvisory, runFeatureGate, featureGateFailure, runTestsIn, type FeatureGateResult } from "./gates";
import { mergeTask, fastForwardWorktree, worktreeSyncStatus, fetchOrigin, landBranch, prepareWorktreeMerge } from "./git";
import { createBranchPr, buildFeaturePrBody, prState } from "./github";
import { buildConflictPrompt } from "./agents/shared";
import { INTERRUPTED_REASON } from "./db";

/** The turn sent to a task whose last turn a restart cut off. */
const RESUME_PROMPT =
  "Operator restarted while your last turn was running, so that turn was cut off mid-way, along with any command " +
  "or test run it had going. Your worktree is exactly as it was left. Pick up where you stopped: check `git status` " +
  "and `git log` to see what is already done, re-run only what you still need, then finish the task.";
import { subscribeGlobal, publishGlobal, publish } from "./events";
import { hasTurn } from "./abort";
import { workStarted, workEnded } from "./idle";
import { resolveFeatures } from "./features";
import { AUTOPILOT_CONCURRENCY, AUTOPILOT_ATTEMPTS, GATE_TEST_TIMEOUT_MS } from "./config";
import type { Feature, GateVerdict, Project, Task } from "./types";
import { trace, traceWarn, secs } from "./trace";

/**
 * How long a task may sit with a gate that can't reach a verdict before
 * autopilot gives up waiting and escalates it. Derived from the project's own
 * test timeout rather than being a knob of its own: three whole gate windows
 * with nothing to show is not a slow suite, it's a reviewer that isn't coming
 * back.
 */
export const GATE_STALL_MS = GATE_TEST_TIMEOUT_MS * 3;

/**
 * How many times one sweep may re-loop on its own dirty flag before handing the
 * rest to the next sweep. Generous — a legitimate chain (a member lands, its
 * dependent starts, that one lands) re-loops a handful of times — and only ever
 * reached by a pass that keeps re-dirtying the project without making progress.
 */
const MAX_SWEEP_PASSES = 12;

/**
 * How long autopilot waits before picking up a task it parked on a TRANSIENT
 * failure — one about the machinery rather than the work (a reviewer that
 * couldn't run, an exhausted usage window, a worktree it couldn't claim).
 *
 * A parked task is invisible to BOTH halves of the loop: readyMembers skips it
 * and isSettledForGating skips it. So before this existed, a reviewer outage
 * lasting minutes cost the whole feature until a human noticed and typed
 * something — five members parked inside half an hour on one outage, and the
 * queue sat dead overnight. Long enough not to hammer a real outage, short
 * enough that a queue heals itself inside a coffee break.
 */
export const TRANSIENT_RETRY_MS = 10 * 60 * 1000;

/**
 * The backoff for a member parked behind a conflict RESOLVER task. Longer than
 * the generic one because what it is waiting for is another task's entire
 * lifecycle (start → work → gate → merge); retrying sooner just pays for a
 * fresh review to rediscover the same conflict.
 */
export const CONFLICT_HANDOFF_RETRY_MS = 30 * 60 * 1000;

/**
 * The subscription window that is currently refusing turns, if any.
 *
 * The driver already records every rate_limit_event it sees (recordRateLimit),
 * so this is a read of state we hold rather than a new probe. While a window is
 * shut, an autopilot pass can only convert quota it does not have into burnt
 * gate attempts and escalations that say "the review could not run" — so the
 * pass declines to run at all and the heartbeat picks it back up once the
 * window resets. That is what "moves whenever usage is available" means: the
 * queue waits for the reset instead of spending its retry budget on it.
 */
export function usageBlockedUntil(): number {
  let until = 0;
  for (const w of Object.values(getRateLimits())) {
    if (w.status !== "rejected") continue;
    // resetsAt is the provider's epoch SECONDS, not millis.
    const resets = (w.resetsAt ?? 0) * 1000;
    if (resets > Date.now()) until = Math.max(until, resets);
  }
  return until;
}

declare global {
  // eslint-disable-next-line no-var
  var __orchAutopilot:
    | {
        armed: boolean;
        running: Set<string>;
        again: Set<string>;
        usageNotedUntil: number;
        waiters: Map<string, (() => void)[]>;
        /** Per project, when the in-flight line was last emitted — see reportInFlight. */
        lastInFlight: Map<string, number>;
        /** Features whose feature gate is running in the background — see maybeOpenPr. */
        featureGating: Set<string>;
        /** Finished feature gates waiting for the next pass to act on them. */
        featureGateResults: Map<string, FeatureGateResult>;
      }
    | undefined;
}

// HMR-surviving controller state, same pattern as lib/events.ts / lib/abort.ts.
function state() {
  if (!global.__orchAutopilot)
    global.__orchAutopilot = {
      armed: false,
      running: new Set(),
      again: new Set(),
      usageNotedUntil: 0,
      waiters: new Map(),
      lastInFlight: new Map(),
      featureGating: new Set(),
      featureGateResults: new Map(),
    };
  // A dev HMR reload keeps the old object, which may predate these.
  global.__orchAutopilot.featureGating ??= new Set();
  global.__orchAutopilot.featureGateResults ??= new Map();
  return global.__orchAutopilot;
}

/**
 * Resolves when something happens that could give the IN-FLIGHT pass new work.
 *
 * The gating loop would otherwise only re-check for newly-settled members when
 * one of its own gates finished — so a task that handed back thirty seconds
 * into someone else's 20-minute review still waited out that review. A pass
 * already learns about new work (a concurrent sweep() marks the project dirty);
 * this just lets it be woken by that instead of discovering it later.
 */
function dirtySignal(projectId: string): Promise<"dirty"> {
  const st = state();
  return new Promise((resolve) => {
    const list = st.waiters.get(projectId) ?? [];
    list.push(() => resolve("dirty"));
    st.waiters.set(projectId, list);
  });
}

function wakeWaiters(projectId: string): void {
  const st = state();
  const waiting = st.waiters.get(projectId);
  if (!waiting?.length) return;
  st.waiters.delete(projectId);
  for (const w of waiting) w();
}

/**
 * Arm the event subscription. Idempotent and cheap, so every entry point that
 * could plausibly be the first thing to happen after a boot calls it: the
 * approve-plan route, the always-open /api/events stream, and the recap sweep.
 *
 * "Arm on first touch" rather than a boot hook because there isn't one available
 * to us — server.js is plain CommonJS and can't import this file.
 */
export function ensureAutopilot(): void {
  const st = state();
  if (st.armed) return;
  st.armed = true;
  subscribeGlobal((taskId, ev) => {
    // Every event that can leave a dependent ready, not just turn_end.
    //
    // turn_end is the usual one. But a task stops blocking its dependents on
    // three OTHER events that were all being dropped here: a status set to done
    // or cancelled by hand, a hard delete (task_dependencies is ON DELETE
    // CASCADE, so deleting a blocker really does unblock what it blocked), and
    // — the expensive one — land()'s own task_updated when autopilot merges a
    // member. sweepOnce walks a project's features in order, so a task landing
    // in feature 3 cannot reach a dependent sitting in feature 1: that feature's
    // pass already happened this sweep. Nothing marked the project dirty, the
    // pass ended, and the dependent waited on the 60s heartbeat to be told about
    // work that had been ready since the merge.
    //
    // Sweeping on these makes the in-flight pass loop once more (sweep()'s
    // `again` set) — which IS the "your blocker is done" signal, delivered at
    // the moment the blocker finished rather than at the next tick. Bounded: a
    // pass with nothing left to do publishes nothing, so the loop stops.
    const type = (ev as { type?: string }).type;
    if (type !== "turn_end" && type !== "task_updated" && type !== "task_deleted") return;
    // A deleted task has no row left to read, so the event carries its project.
    const projectId =
      type === "task_deleted" ? (ev as { projectId: string }).projectId : getTask(taskId)?.project_id;
    // Any turn can be the one that files new work, not just a member's: a
    // planning task is normally ungrouped, and its suggest_task calls are
    // exactly what an armed feature is waiting for. Filtering on feature_id
    // meant a plan landed in the tray and nothing came to collect it. A sweep
    // for a project with no armed feature is one indexed query and a return.
    if (!projectId) return;
    // The wake itself is timeline-worthy: when a queue looks hung, the first
    // question is always "did the signal even arrive?", and only a line here
    // can answer it. Guarded so projects with nothing armed stay silent.
    if (hasArmedFeature(projectId)) trace("autopilot", `WAKE ${type} task=${taskId} project=${projectId}`);
    void sweep(projectId).catch(() => {});
  });
}

/** Cheap "is autopilot even watching this project" check, for log guards. */
function hasArmedFeature(projectId: string): boolean {
  return listFeatures(projectId).some((f) => f.autopilot && !f.archived);
}

/**
 * One idempotent pass over a project's autopilot features.
 *
 * Serialized per project: a second caller doesn't run concurrently (two passes
 * racing would both see the same task as "ready" and start it twice), it marks
 * the project dirty so the in-flight pass loops once more before returning.
 */
export async function sweep(projectId: string): Promise<void> {
  if (!resolveFeatures().autopilot) return;
  // Usage is shut: starting turns and running reviewers would both fail, and
  // failing them charges the tasks for an outage. Wait for the reset — the
  // heartbeat is already asking every minute, so nothing needs to schedule this.
  const shutUntil = usageBlockedUntil();
  if (shutUntil) {
    const st0 = state();
    if (st0.usageNotedUntil !== shutUntil) {
      st0.usageNotedUntil = shutUntil;
      trace("autopilot", `USAGE-PAUSED until ${new Date(shutUntil).toISOString()} — not starting or gating anything until then`);
    }
    return;
  }
  const st = state();
  if (st.usageNotedUntil) {
    st.usageNotedUntil = 0;
    trace("autopilot", "USAGE-OK — resuming");
  }
  if (st.running.has(projectId)) {
    // Piling up behind an in-flight pass is normal and safe (the pass re-loops),
    // but it IS the shape of "everything waited on one slow gate", so say it
    // once per in-flight sweep rather than for every event that lands.
    if (!st.again.has(projectId) && hasArmedFeature(projectId))
      trace("autopilot", `DEFERRED project=${projectId} — a sweep is already running; it will re-loop`);
    // …and then keep saying what that pass is DOING. This is the silence the
    // user kept reading as a hang: STATE only prints when a pass ends, and a
    // pass sitting in a 6-minute review or a feature gate prints nothing at all
    // for as long as it takes. Asked three times in one day whether a working
    // queue was stuck, which is the answer that a log has to be able to give.
    reportInFlight(projectId);
    st.again.add(projectId);
    // …and tell that pass now, so a member that just handed back is gated
    // immediately rather than when some other member's review happens to end.
    wakeWaiters(projectId);
    return;
  }
  st.running.add(projectId);
  // Count the queue as live work so the idle daemon can't stop the container
  // between two tasks of a running plan.
  workStarted();
  let cappedOut = false;
  try {
    // The re-loop is bounded because a pass can now dirty its OWN project:
    // autopilot's mutations publish task_updated for the UI, and that publish is
    // also the signal that tells dependents their blocker is done. Most re-loops
    // are exactly what we want. But a pass that isn't idempotent re-dirties the
    // project every time — maybeOpenPr re-escalating a feature gate that keeps
    // failing spun here 10k+ times — so cap it and let the heartbeat own whatever
    // is still outstanding. Never silently: a project that hits the cap says so.
    const t0 = Date.now();
    let passes = 1;
    do {
      st.again.delete(projectId);
      await sweepOnce(projectId);
    } while (st.again.has(projectId) && passes++ < MAX_SWEEP_PASSES);
    if (st.again.has(projectId)) {
      cappedOut = true;
      traceWarn(
        "autopilot",
        `SWEEP-CAP project=${projectId} still dirty after ${MAX_SWEEP_PASSES} passes — remainder handed to the heartbeat`
      );
    }
    // Only slow sweeps log — the no-op sweep that follows every event on every
    // project is single-digit milliseconds and would be pure noise.
    const took = Date.now() - t0;
    if (took > 1000) trace("autopilot", `SWEEP-END project=${projectId} passes=${passes} in ${(took / 1000).toFixed(1)}s`);
  } finally {
    st.running.delete(projectId);
    // A signal that landed while this pass was unwinding — after the loop's
    // last `again` check but before the slot was released — used to be thrown
    // away here, because a concurrent caller can only mark the project dirty
    // and this line then cleared the mark. The wake-ups are edge-triggered, so
    // a dropped one waits out the 60s heartbeat with everything it unblocked
    // sitting idle. Re-arm instead of dropping.
    //
    // Never after the cap fired, though: a pass that re-dirties its own project
    // every time would then loop forever with no bound (one did — see above).
    // That remainder stays the heartbeat's, which is exactly what the cap means.
    const pending = st.again.delete(projectId);
    workEnded();
    if (pending && !cappedOut) setTimeout(() => void sweep(projectId).catch(() => {}), 0).unref?.();
  }
}

async function sweepOnce(projectId: string): Promise<void> {
  const project = getProject(projectId);
  if (!project) return;
  for (const f of listFeatures(projectId)) {
    if (!f.autopilot || f.archived) continue;
    const feature = getFeature(f.id);
    if (!feature) continue;
    try {
      await driveFeature(project, feature);
    } catch (e) {
      // One wedged feature must never abort the sweep for the others — the same
      // best-effort rule sweepRecaps() follows.
      traceWarn("autopilot", `PASS-ERROR feature=${feature.id}: ${(e as Error).message}`);
    }
  }
}

async function driveFeature(project: Project, feature: Feature): Promise<void> {
  // 0. On an armed feature a suggestion IS the plan, so accept it. Approving is
  //    an act with a duration, not an instant: the planner may still be filing,
  //    and a member that discovers follow-up work files it the same way. Left
  //    suggested, that work is invisible to BOTH halves of the loop —
  //    readyMembers skips suggestions and maybeOpenPr doesn't count them — so
  //    the feature would sail past it and open a PR with the work still in the
  //    tray. Accepting here is the one rule that makes plan → build → review one
  //    unbroken run.
  for (const t of featureMembers(feature.id)) {
    if (!t.suggested) continue;
    updateTask(t.id, { suggested: 0 });
    note(t, "✓ Autopilot accepted this suggested task — this feature's plan is already approved.");
    publishGlobal(t.id, { type: "task_updated" });
  }

  // 0.4 Resume a turn a restart cut off (lib/db.ts parks it at boot). Gating it
  //     instead would review, and merge, whatever half-done state it left.
  for (const t of featureMembers(feature.id)) {
    if (t.blocked_reason !== INTERRUPTED_REASON || t.running || hasTurn(t.id)) continue;
    updateTask(t.id, { blocked_reason: "", awaiting_input: 0 });
    trace("autopilot", `RESUME task=${t.id} — its turn was cut off by a restart`);
    await sendTurn(project, t, RESUME_PROMPT);
  }

  // 0.45 Close out a member whose conflict RESOLVER has landed its work — the
  //      "closes itself out" that handOffConflict promises. It has to happen
  //      here, not at the member's next merge: the only road to that merge runs
  //      through the gate, and a branch that is already on its base has an empty
  //      diff, which the gate fails as NO-WORK after a full test run, charged to
  //      a task that is out of attempts by definition. Two members of one
  //      feature blocked for a human exactly that way. Checked every pass rather
  //      than when the backoff elapses, so whatever depends on the member starts
  //      when the resolver merges instead of half an hour later.
  const members = featureMembers(feature.id);
  for (const t of members) {
    if (!(await landedByResolver(project, members, t))) continue;
    // Re-read: that was a git round trip, and a human answering the parked
    // task in the meantime has taken it back — their turn is not ours to close.
    if (!getTask(t.id)?.blocked_reason) continue;
    const base = taskBaseBranch(t, project);
    updateTask(t.id, {
      status: "done",
      awaiting_input: 0,
      blocked_reason: "",
      gate_retry_at: 0,
      gate_attempts: 0,
      merged_at: Date.now(),
    });
    trace("autopilot", `CLOSED-OUT task=${t.id} — its resolver landed this work on ${base}`);
    note(t, `✓ This work reached ${base} through its resolver task, so autopilot closed this one out.`);
    publishGlobal(t.id, { type: "task_updated" });
  }

  // 0.5 Un-park anything autopilot stopped for a TRANSIENT reason whose backoff
  //     has elapsed. A parked task is invisible to both halves of the loop, so
  //     an outage that has since cleared would otherwise hold the feature until
  //     a human typed something. Terminal blocks (gate_retry_at 0) are a
  //     judgement about the WORK and stay the human's — untouched here.
  for (const t of featureMembers(feature.id)) {
    if (!t.blocked_reason || !t.gate_retry_at || t.gate_retry_at > Date.now()) continue;
    updateTask(t.id, { blocked_reason: "", awaiting_input: 0, gate_retry_at: 0 });
    trace("autopilot", `UNPARK task=${t.id} — backoff elapsed, retrying`);
    note(t, "↻ Autopilot is picking this back up — what stopped it was a temporary failure, not the work.");
    publishGlobal(t.id, { type: "task_updated" });
  }

  // 0.6 Lift any feature-gate block left by the code before maybeOpenPr filed
  //     fix tasks. That block sat on whichever member finished last, and once
  //     the member was resumed it could never land its own commits (blocked
  //     means never settled) while the feature gate — which only runs with
  //     every member done — never ran to clear it. A red gate is now a fix task.
  for (const t of featureMembers(feature.id)) {
    if (!isFeatureGateBlock(t.blocked_reason)) continue;
    updateTask(t.id, { blocked_reason: "", awaiting_input: 0, gate_retry_at: 0 });
    trace("autopilot", `UNBLOCK task=${t.id} — a feature-gate failure is the fix task's job now, not this member's`);
    publishGlobal(t.id, { type: "task_updated" });
  }

  // 1 + 2. Start what can start, then gate what has finished — CONTINUOUSLY,
  //        not as two batched phases.
  //
  //        Starting is the cheap half (claim + worktree + title); a gate is
  //        minutes of tests plus a reviewer turn. Gating first meant a task
  //        whose blocker landed on a previous pass sat startable behind every
  //        other member's gate — 16 minutes of dead air with free slots the
  //        whole time, measured. And collecting the settled set ONCE meant a
  //        task that finished thirty seconds into a pass waited for every gate
  //        already in flight to drain before its own could even begin; with
  //        reviews running 8-20 minutes on a real project, that is most of the
  //        latency the user actually feels.
  //
  //        So: gates are launched as members settle, each verdict is applied
  //        the moment it arrives (landings stay serial — they share the
  //        integration branch), and starting is re-checked right after every
  //        verdict, so a merge that unblocks a dependent starts it immediately
  //        rather than on the next pass.
  await startReady(project, feature);

  // Gated once per pass each: applyVerdict deliberately leaves an inconclusive
  // task untouched (so it retries on the NEXT sweep, uncharged), which without
  // this would make it instantly re-eligible and spin the loop forever.
  const gatedThisPass = new Set<string>();
  const inFlight = new Map<string, Promise<readonly [Task, GateVerdict]>>();
  for (;;) {
    for (const t of featureMembers(feature.id).filter(isSettledForGating)) {
      if (inFlight.has(t.id) || gatedThisPass.has(t.id)) continue;
      gatedThisPass.add(t.id);
      inFlight.set(t.id, gateOne(project, feature, t));
    }
    if (!inFlight.size) break;
    // Woken by whichever comes first: a verdict, or news that the project has
    // new work worth re-scanning for.
    const winner = await Promise.race([...inFlight.values(), dirtySignal(project.id)]);
    if (winner === "dirty") continue;
    const [t, verdict] = winner;
    inFlight.delete(t.id);
    await applyVerdict(project, feature, t, verdict);
    await startReady(project, feature);
  }

  // 3. Everything landed → hand the feature back to the user as a PR.
  await maybeOpenPr(project, feature);

  // 4. Say where the feature now stands. A hang is BY DEFINITION the absence of
  //    events, so a log that only records actions can never explain one — this
  //    is the line that does, and when nothing can move it names every
  //    outstanding member and what it is waiting for.
  reportDisposition(feature);
}

/**
 * What the IN-FLIGHT pass is doing, while it is doing it.
 *
 * Every other line in this timeline is emitted when something HAPPENS. That is
 * exactly wrong for the case a user actually worries about — a pass that is
 * working correctly and slowly (a 6-minute review, a feature gate running the
 * whole suite, a ship) — because the correct behaviour and a hang produce the
 * identical output: nothing. Derived entirely from rows and the live turn set,
 * so it needs no bookkeeping to go stale.
 *
 * Rate-limited to roughly the heartbeat, not per call: event-driven sweeps can
 * arrive in bursts, and the point is a steady "still working, here's what on",
 * not one line per event.
 */
const IN_FLIGHT_LOG_MS = 45_000;

function reportInFlight(projectId: string): void {
  const st = state();
  if (Date.now() - (st.lastInFlight.get(projectId) ?? 0) < IN_FLIGHT_LOG_MS) return;

  for (const f of listFeatures(projectId)) {
    if (!f.autopilot || f.archived) continue;
    const feature = getFeature(f.id);
    if (!feature) continue;
    const members = featureMembers(feature.id);
    const running = members.filter((t) => t.running || hasTurn(t.id));
    const gating = members.filter(isSettledForGating);
    const outstanding = members.filter((t) => t.status !== "done" && t.status !== "cancelled" && !t.suggested);

    // "since it settled" / "since it started" — the gate keeps no clock of its
    // own, and the row's updated_at is the honest answer to "how long has this
    // been going". Not a duration OF the review, a duration of the wait.
    const withAge = (t: Task) => `task=${t.id} "${t.title}" ${relAge(t.updated_at)}`;

    if (gating.length) {
      trace("autopilot", `IN-FLIGHT feature="${feature.name}" gating ${gating.map(withAge).join(" · ")}`);
    } else if (running.length) {
      trace("autopilot", `IN-FLIGHT feature="${feature.name}" ${running.length} turn(s) running: ${running.map(withAge).join(" · ")}`);
    } else if (st.featureGating.has(feature.id)) {
      // Runs in the background now (see maybeOpenPr), so it outlives the pass.
      trace("autopilot", `IN-FLIGHT feature="${feature.name}" feature gate running on ${feature.branch}`);
    } else if (!outstanding.length && members.length) {
      // Every member landed and the pass hasn't returned: it is inside the tail
      // of maybeOpenPr — the PR, then (if this instance finishes plans) the
      // ship. Minutes of real work that used to look like a finished feature
      // sitting still.
      const last = members.reduce((a, b) => (a.updated_at > b.updated_at ? a : b));
      trace(
        "autopilot",
        `IN-FLIGHT feature="${feature.name}" all ${members.length} members landed ${relAge(last.updated_at)} — ` +
          `finishing: ${feature.pr_url ? "" : "PR → "}${resolveFeatures().autopilotShip ? "ship" : "done"}`
      );
    }
  }
  st.lastInFlight.set(projectId, Date.now());
}

/** "3m12s ago", for a log line a human is reading to answer "is this stuck?". */
function relAge(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 60 ? `${s}s ago` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s ago`;
}

/**
 * One timeline line per feature per pass, and the full reason when it's stuck.
 *
 * "Stalled" is deliberately about MOVEMENT, not completeness: outstanding work
 * with nothing running, nothing gating and nothing startable. That is the state
 * the user experiences as "it just hung", and every cause of it (a member
 * blocked on a human, a dependency that never landed, a plan still sitting in
 * the tray unapproved) is named per member so the next question is answerable
 * from the log alone.
 */
function reportDisposition(feature: Feature): void {
  const members = featureMembers(feature.id);
  const isDone = (t: Task) => t.status === "done" || t.status === "cancelled";
  const running = members.filter((t) => t.running || hasTurn(t.id));
  const gating = members.filter(isSettledForGating);
  const parked = members.filter((t) => t.blocked_reason && t.gate_retry_at);
  const blocked = members.filter((t) => t.blocked_reason && !t.gate_retry_at);
  const suggested = members.filter((t) => t.suggested);
  const ready = readyMembers(feature.id).filter((t) => !t.started);
  const done = members.filter(isDone);

  const summary =
    `feature="${feature.name}" ${members.length} members: ${done.length} done, ${running.length} running, ` +
    `${gating.length} gating, ${ready.length} ready, ${parked.length} parked(auto-retry), ` +
    `${blocked.length} blocked(needs you), ${suggested.length} suggested` +
    (state().featureGating.has(feature.id) ? ", feature gate running" : "");

  const outstanding = members.filter((t) => !isDone(t) && !t.suggested);
  const moving = running.length + gating.length + ready.length;
  if (!outstanding.length || moving > 0) {
    trace("autopilot", `STATE ${summary}`);
    return;
  }

  // Nothing can move. Name every outstanding member and why.
  traceWarn("autopilot", `STALLED ${summary} — nothing can move; reasons follow`);
  for (const t of outstanding) {
    if (t.blocked_reason && !t.gate_retry_at) {
      traceWarn("autopilot", `  task=${t.id} "${t.title}" NEEDS-YOU: ${t.blocked_reason.split("\n")[0]}`);
    } else if (t.blocked_reason) {
      traceWarn("autopilot", `  task=${t.id} "${t.title}" PARKED until ${new Date(t.gate_retry_at).toISOString()}`);
    } else {
      // Not blocked and not startable can only mean an unsatisfied dependency —
      // print the blockers with their statuses, which is the whole diagnosis.
      const blockers = getTaskDeps(t.id)
        .map((id) => getTask(id))
        .filter((d): d is Task => !!d)
        .filter((d) => !isDone(d))
        .map((d) => `${d.title}=${d.status}${d.blocked_reason ? "/blocked" : ""}`);
      traceWarn(
        "autopilot",
        `  task=${t.id} "${t.title}" WAITING on ${blockers.length ? blockers.join(", ") : "(nothing — status " + t.status + ", started=" + t.started + ")"}`
      );
    }
  }
  if (suggested.length)
    traceWarn("autopilot", `  ${suggested.length} suggested task(s) need Approve plan before autopilot will run them`);
}

/**
 * Launch every member that can start right now, up to the concurrency cap.
 *
 * Settled members count as live: each is mid-pipeline (its gate is running, or
 * about to), and a failed gate becomes a feedback turn — ignoring them would
 * overshoot the cap by one per member in flight.
 */
async function startReady(project: Project, feature: Feature): Promise<void> {
  const live = featureMembers(feature.id).filter((t) => t.running || hasTurn(t.id) || isSettledForGating(t)).length;
  let slots = Math.max(0, AUTOPILOT_CONCURRENCY - live);
  if (slots <= 0) return;
  for (const t of readyMembers(feature.id)) {
    if (slots <= 0) break;
    // A started task belongs to the gating path, not to launching.
    if (t.started) continue;
    const res = await startInitialTurn(t, project);
    if (!res.ok && res.status !== 409) {
      // Launch failures are usually about the machine, not the plan (a worktree
      // that couldn't be cut, a busy repo), so this one retries itself too.
      block(t, `Autopilot could not start this task: ${res.error}`, { retryInMs: TRANSIENT_RETRY_MS });
      continue;
    }
    trace("autopilot", `START task=${t.id} "${t.title}" model=${t.model ?? "default"} feature="${feature.name}"`);
    slots--;
  }
}

/**
 * One member's gate, resolving to its verdict rather than throwing — the race
 * loop above must never be taken down by one task's failure, and a gate that
 * died tells us nothing about the diff, which is exactly `inconclusive`.
 */
async function gateOne(project: Project, feature: Feature, t: Task): Promise<readonly [Task, GateVerdict]> {
  const t0 = Date.now();
  try {
    const verdict = await runGate(t, project, feature);
    const word = verdict.inconclusive ? "inconclusive" : verdict.ok ? "pass" : "fail";
    trace("autopilot", `GATE-DONE task=${t.id} verdict=${word} in ${secs(t0)}`);
    return [t, verdict] as const;
  } catch (e) {
    traceWarn("autopilot", `GATE-THREW task=${t.id} after ${secs(t0)}: ${(e as Error).message}`);
    return [
      t,
      { ok: false, inconclusive: true, testsRan: false, reviewRan: false, feedback: `The gate threw: ${(e as Error).message}` },
    ] as const;
  }
}

/**
 * A task the gate should look at: it ran, its turn ended, nothing is working it,
 * it hasn't been escalated, and it isn't finished.
 *
 * Deliberately NOT keyed on awaiting_input any more. That flag now means "a
 * human is needed" and nothing else (see autopilotOwns in lib/store.ts) — an
 * autopilot member's turn ends with it clear, which is the whole point. The
 * facts above are what "settled" always actually meant; awaiting_input was a
 * proxy for them. Dropping the proxy also makes restart recovery strictly
 * safer: a task whose gate was interrupted is still recognisable from the row.
 */
function isSettledForGating(t: Task): boolean {
  return (
    !!t.started &&
    !t.suggested &&
    !t.running &&
    !hasTurn(t.id) &&
    !t.blocked_reason &&
    t.status !== "done" &&
    t.status !== "cancelled" &&
    t.status !== "on_hold"
  );
}

/**
 * Act on one finished task's gate verdict and, if it passed, land it. A failure
 * is a follow-up turn rather than an error: the task keeps its session and is
 * told what to fix, which is what a human reviewer would have done with the
 * same finding. (The gate itself ran in driveFeature's parallel step — this
 * half is serial because landings share the integration branch.)
 */
async function applyVerdict(project: Project, feature: Feature, task: Task, verdict: GateVerdict): Promise<void> {
  // The gate reached no verdict about the work — the reviewer itself couldn't
  // run (usage limit, no connected utility agent, a turn that died). Leave the
  // task exactly as it is: no attempt charged, no turn sent, still settled, so
  // the next sweep gates it again once the reviewer is back. Charging an outage
  // to the task blocked finished work behind it AND sent the agent an error
  // string as if it were review feedback to act on.
  //
  // Silent only while the outage is plausibly an outage. Past that the task has
  // stopped waiting for a reviewer and started being stranded — invisible, with
  // finished work in it — so it goes in front of the user with the reason. The
  // clock is the row's own updated_at, which an inconclusive pass never touches,
  // so no counter has to be stored anywhere.
  if (verdict.inconclusive) {
    if (Date.now() - task.updated_at > GATE_STALL_MS) {
      // Transient by construction: the reviewer couldn't run, which says nothing
      // about the diff. Surface it, but keep a way back that doesn't need the
      // user — the outage usually ends before they read the notice.
      block(
        task,
        `The gate has been unable to run for over ${Math.round(GATE_STALL_MS / 60000)} minutes, so autopilot stopped waiting for it. ` +
          `It will try again by itself in ${Math.round(TRANSIENT_RETRY_MS / 60000)} minutes — answering here also resumes it immediately.\n\n${verdict.feedback}`,
        { retryInMs: TRANSIENT_RETRY_MS }
      );
      return;
    }
    traceWarn(
      "autopilot",
      `GATE-INCONCLUSIVE task=${task.id} (no attempt charged, will retry): ${verdict.feedback.split("\n")[0]}`
    );
    return;
  }

  if (!verdict.ok) {
    const attempts = task.gate_attempts + 1;
    if (attempts > AUTOPILOT_ATTEMPTS) {
      block(task, `The gate failed ${AUTOPILOT_ATTEMPTS} times, so autopilot stopped retrying.\n\n${verdict.feedback}`);
      return;
    }
    updateTask(task.id, { gate_attempts: attempts });
    trace("autopilot", `GATE-FAIL task=${task.id} attempt=${attempts}/${AUTOPILOT_ATTEMPTS} — sending feedback turn`);
    await sendTurn(project, task, verdict.feedback);
    return;
  }

  // Shadow mode: the verdict is the product, the merge isn't. Record it and hand
  // back to the user rather than landing code on an uncalibrated reviewer.
  if (gateIsAdvisory()) {
    block(
      task,
      `✓ The gate PASSED, but autopilot is in shadow mode, so nothing was merged — review and merge it yourself.` +
        (verdict.feedback ? `\n\nReviewer said:\n${verdict.feedback}` : "")
    );
    return;
  }

  await land(project, feature, task);
}

async function land(project: Project, feature: Feature, task: Task): Promise<void> {
  const t0 = Date.now();
  const base = taskBaseBranch(task, project);

  if (!task.worktree_path || !task.work_branch) {
    // Nothing isolated to merge — the task ran directly in the repo (non-git or
    // empty repo), so its work is already on the base branch. Just close it out.
    updateTask(task.id, { status: "done", awaiting_input: 0, gate_attempts: 0 });
    return;
  }

  // Catch up to the branch's current tip first, so the merge is a fast-forward
  // wherever it can be.
  //
  // If the base MOVED since this task was gated, re-run the tests against the
  // caught-up tree before landing. Only the tests: the diff didn't change, the
  // ground under it did, so the reviewer has nothing new to read and the
  // expensive half is the half that can actually catch this. A no-op when the
  // base held still, and free even when it moved back to a tree already tested
  // — runTestsIn memoises on the tree sha.
  //
  // This is the "surfaces at the PR, not at the merge" bet, called in. Two
  // independently-green tasks CAN assemble into a red branch with no git
  // conflict anywhere, and when nothing runs CI on the far side, "the PR will
  // catch it" means nothing catches it.
  // The shared ladder, NOT a bare fast-forward. This was `fastForwardWorktree`
  // with its boolean dropped on the floor — which meant it did nothing at all
  // for any task that had committed work while its base moved, i.e. every task
  // in a feature running siblings concurrently. The task then gated against a
  // tree that had never seen its siblings' work and conflicted at the merge.
  const preSync = await catchUpWorktree(project, task, base);

  // Predicted or materialised conflicts: hand it to the task's OWN agent now,
  // with the base fresh, instead of gating a stale tree and discovering the same
  // conflict one merge later. Same escalation budget as a merge conflict.
  if (preSync.conflicts.length) {
    // "clean": merge-tree was wrong at the margin and the merge just went in, so
    // the tree is caught up and landing carries on.
    if ((await askToResolve(project, feature, task, base, preSync.conflicts, `catching up to ${base}`)) !== "clean") return;
  }

  if (preSync.behind > 0) {
    const retest = await runTestsIn(project, task.worktree_path, `task:${task.id}`);
    if (retest.ran && !retest.ok) {
      const attempts = task.gate_attempts + 1;
      if (attempts > AUTOPILOT_ATTEMPTS) {
        block(task, `\`${project.test_command}\` broke once ${base} moved underneath this task, and it was not fixed in ${AUTOPILOT_ATTEMPTS} attempts.\n\n\`\`\`\n${retest.output}\n\`\`\``);
        return;
      }
      updateTask(task.id, { gate_attempts: attempts });
      await sendTurn(
        project,
        task,
        `\`${base}\` moved while this task was waiting, and \`${project.test_command}\` now fails against the ` +
          `caught-up tree. Your own changes were green before the move, so look at what landed on ${base} ` +
          `and reconcile — do not weaken or skip the failing test.\n\n\`\`\`\n${retest.output}\n\`\`\``
      );
      return;
    }
  }

  const result = await mergeTask({
    repoPath: project.repo_path,
    worktreePath: task.worktree_path,
    workBranch: task.work_branch,
    baseBranch: base,
    message: `${task.title} (orchestrator task ${task.id})`,
  });

  if (!result.ok) {
    if (result.conflicts?.length) {
      // A "clean" re-merge in the worktree re-gates on the next pass.
      await askToResolve(project, feature, task, base, result.conflicts, `merging into ${base}`);
      return;
    }
    block(task, `Merging into ${base} failed: ${result.error ?? "unknown error"}`);
    return;
  }

  updateTask(task.id, {
    status: "done",
    awaiting_input: 0,
    gate_attempts: 0,
    merged_at: Date.now(),
    ...(result.mergedSha ? { base_sha: result.mergedSha } : {}),
  });
  // Insights: line stats die with the worktree, so merge time is the only
  // chance to record them. Re-merges that landed nothing don't record.
  if (!result.alreadyMerged)
    recordTaskMerge({
      project_id: project.id,
      task_id: task.id,
      agent: task.agent,
      additions: result.additions ?? 0,
      deletions: result.deletions ?? 0,
    });
  if (!result.alreadyMerged) {
    // Sibling tasks first: they share this base and are the ones racing it.
    // Catching them up HERE is what stops the next one hitting a conflict the
    // size of the whole race rather than the size of this merge.
    await syncTasksToBase(project, base, { except: task.id });
    // Then, if what landed was the PROJECT branch, every live feature follows —
    // unattended work is exactly where silent divergence is worst, because
    // nobody is watching the branches while autopilot walks the plan.
    if (result.targetBranch === project.branch) {
      await syncFeaturesToBase(project, { except: task.feature_id ?? undefined });
      // Unattended work publishes on the same rule as a hand-clicked ship —
      // otherwise an autopilot run's commits sit local while everything else
      // about the flow looks finished.
      await publishProjectBranch(project);
    }
  }
  trace("autopilot", `MERGED task=${task.id} into ${base} in ${secs(t0)}`);
  note(task, `✓ Autopilot merged this into ${base}.`);
  publishGlobal(task.id, { type: "task_updated" });
}

/**
 * Hand a conflict to the task's OWN agent, charged against the same retry budget
 * as a merge conflict, with the merge actually OPEN in its worktree first.
 *
 * Both callers learn of a conflict without leaving one where the agent works:
 * `catchUpWorktree` only predicts it (merge-tree) and never touches a
 * conflicting tree, and `landBranch` aborts its failed merge in the repo. The
 * prompt says "I merged … and hit conflicts", so asking over a clean tree sent
 * the agent hunting for markers that weren't there, turn after turn, until the
 * hand-off (ALLO-T788, ALLO-T806 on 2026-10-29). `prepareWorktreeMerge` opens the
 * merge and leaves its markers; once the agent has edited them, the next land
 * commits the open merge (`mergeTask` → `commitWorktree`), which concludes it.
 *
 * "asked": the agent has the conflict. "handedOff": out of retries, or the merge
 * couldn't be opened or holds only binary conflicts, so a resolver has it.
 * "clean": the merge went in without conflicts after all.
 */
async function askToResolve(
  project: Project,
  feature: Feature,
  task: Task,
  base: string,
  conflicts: string[],
  what: string
): Promise<"asked" | "handedOff" | "clean"> {
  const attempts = task.gate_attempts + 1;
  if (attempts > AUTOPILOT_ATTEMPTS) {
    handOffConflict(project, feature, task, base, conflicts, what);
    return "handedOff";
  }
  const open = await prepareWorktreeMerge({
    repoPath: project.repo_path,
    worktreePath: task.worktree_path,
    baseBranch: base,
    message: `Sync ${base} into ${task.title} (orchestrator task ${task.id})`,
  });
  if (open.ok && open.clean) return "clean";
  if (!open.ok || !open.conflicts.length) {
    // Nothing the agent can edit (a git failure, or binary files only): don't
    // spend its turns on it.
    handOffConflict(project, feature, task, base, open.ok ? open.binaryConflicts : conflicts, what);
    return "handedOff";
  }
  updateTask(task.id, { gate_attempts: attempts });
  // An ordinary message, the path the client takes for a manual conflict. It
  // re-gates when that turn ends.
  await sendTurn(project, task, buildConflictPrompt(base, open.conflicts));
  return "asked";
}

/**
 * A member's merge is out of retries. Hand it to a fresh resolver task instead
 * of dead-ending the feature.
 *
 * The old behaviour terminal-blocked here, and a terminal block is invisible to
 * both halves of the scheduler — so one unresolvable merge stopped everything
 * downstream until a human intervened. Observed twice in a single run, same six
 * files, both tasks eventually marked done by hand.
 *
 * The member is parked TRANSIENTLY rather than blocked outright: when the
 * resolver lands, the member's commits are already on the base, and
 * driveFeature closes it out on the next pass (see landedByResolver) with no
 * human in the loop. The backoff only matters while the resolver is still open
 * or came back without the work, and it is long because the thing it is waiting
 * for is another task's whole lifecycle — a short one would just re-gate (and
 * re-review) into the same conflict every few minutes.
 */
function handOffConflict(
  project: Project,
  feature: Feature,
  task: Task,
  base: string,
  conflicts: string[],
  what: string
): void {
  const detail = `${what} conflicts in ${conflicts.length} file(s), and the agent could not resolve it`;
  // A resolver that conflicts must not file a resolver for itself, and a task
  // with no branch of its own has nothing for a resolver to merge.
  if (isResolutionTask(task.title) || !task.work_branch) {
    block(task, `${detail}. This one needs you.`);
    return;
  }
  const { task: resolver, existing } = fileLandResolutionTask(project, feature, task, base, conflicts);
  trace(
    "autopilot",
    `CONFLICT-HANDOFF task=${task.id} → resolver=${resolver.id} "${resolver.title}"${existing ? " (already filed)" : ""}`
  );
  if (!existing) publishGlobal(resolver.id, { type: "task_updated" });
  block(
    task,
    `${detail}.\n\nAutopilot filed "${resolver.title}" to land this work from the other side — ` +
      `it merges \`${task.work_branch}\` into \`${base}\` in its own worktree, and once it lands this task ` +
      `closes itself out. Answering here takes it back by hand instead.`,
    { retryInMs: CONFLICT_HANDOFF_RETRY_MS }
  );
}

/**
 * Is this member parked behind a conflict resolver that has finished, with
 * nothing left on its own branch for the base to gain?
 *
 * Git cannot answer this alone, which is why the resolver's row is asked first.
 * The sibling sweep fast-forwards an idle worktree the moment anything lands and
 * moves its base_sha along, so a member whose commits a resolver merged and a
 * task whose turn died before it wrote a line look identical afterwards: branch
 * inside the base, base_sha at its tip, empty diff. The second one must keep
 * failing NO-WORK. What tells them apart is that a resolver exists at all —
 * handOffConflict only files one for a task that passed its gate and then could
 * not merge.
 *
 * And the resolver's "done" is not believed without git: one that finished some
 * other way leaves the member's commits off the base, and that member has to go
 * back through the gate when its backoff elapses.
 */
async function landedByResolver(project: Project, members: Task[], t: Task): Promise<boolean> {
  if (!t.blocked_reason || !t.gate_retry_at || !t.work_branch) return false;
  const title = landResolutionTaskTitle(t.work_branch);
  if (!members.some((r) => r.title === title && r.status === "done")) return false;
  const s = await worktreeSyncStatus({
    repoPath: project.repo_path,
    worktreePath: t.worktree_path,
    workBranch: t.work_branch,
    baseBranch: taskBaseBranch(t, project),
  });
  // An empty baseTip means a branch is missing, which is not the same as landed.
  return !!s.baseTip && s.ahead === 0 && !s.isDirty;
}

/**
 * Finish the plan: ship the feature and start whatever was chained behind it,
 * with nobody in the loop.
 *
 * WHY THIS IS A SEPARATE FLAG FROM AUTOPILOT ITSELF. Approving a plan says "run
 * this"; it does not by itself say "and land every feature in it on my project
 * branch without showing me". With ORCH_FEATURE_AUTOPILOT_SHIP off, an approved
 * plan builds ONE feature and stops at its PR — right when you intend to read
 * each one. Turning it on is the statement that the plan itself was the
 * decision: a seven-feature chain then runs to the end, because there is no
 * question left for a human to answer between one feature landing and the next
 * one starting, and stopping to ask is just latency wearing a safety costume.
 *
 * Ordering matters and is deliberate: the PR is opened FIRST and shipped
 * second. Ship first and `createBranchPr` would correctly find nothing to open
 * (the base already contains the branch) and the artifact would never exist.
 * This way the PR is created, then the same commits reach the base and GitHub
 * closes it as merged — which is exactly what every hand-shipped feature on
 * this project already looked like.
 *
 * Everything it does routes through shipFeature(), the same call the Ship
 * button makes, gate included: nothing merges a red integration branch, whoever
 * asked. `force` is never passed — that override belongs to a human who has
 * looked at a failure and disagreed.
 */
async function maybeAutoShip(project: Project, featureId: string): Promise<void> {
  if (!resolveFeatures().autopilotShip) return;
  // Re-read: opening the PR took a network round trip, and this decides a merge.
  const feature = getFeature(featureId);
  if (!feature || feature.merged_at || !feature.branch) return;

  const t0 = Date.now();
  const res = await shipFeature(project, feature);
  if (!res.ok) {
    // The work is safe on the integration branch; what failed is the landing.
    // On the FEATURE, not a member task — and never as "needs you" on work that
    // succeeded (see the PR-failure rule above).
    parkFeature(
      feature,
      res.conflicts?.length
        ? `Autopilot could not ship this: ${feature.branch} conflicts with ${project.branch} in ${res.conflicts.length} file(s). Sync the feature, or land it by hand — the work itself is fine.`
        : `Autopilot could not ship this: ${res.error ?? "unknown error"}`
    );
    return;
  }

  trace(
    "autopilot",
    `SHIPPED feature="${feature.name}" into ${res.targetBranch ?? project.branch} in ${secs(t0)}` +
      `${res.pushed ? " (pushed)" : ""}${res.alreadyMerged ? " (already merged)" : ""}`
  );
  // A push that failed is not a failed ship — the merge is committed locally and
  // the next successful push carries it — but unattended, nobody reads a return
  // value, so it goes on the tile.
  if (res.pushNote && !res.pushed) parkFeature(feature, res.pushNote);
  for (const k of res.chained)
    trace("autopilot", k.ok ? `CHAIN-START feature="${k.name}"` : `CHAIN-FAILED feature="${k.name}": ${k.error}`);
}

/**
 * The other end of gate 2: the PR we opened has been merged on github.com, so
 * the human said yes and the queue may move again.
 *
 * Without this the gate is not a gate but a full stop. Autopilot's model of the
 * world is entirely local — `merged_at` is written when Operator itself merges,
 * and `reconcileFeatureBranch` compares LOCAL refs — so a PR merged upstream is
 * invisible here forever, and every feature chained behind it waits on a
 * `merged_at` that nothing will ever write. Observed: six features and fifteen
 * tasks queued behind one merged-looking feature, with nothing running and
 * nothing to say so. (Specified in the original autopilot design — "the sweep's
 * `gh pr view` poll notices the merge, sets merged_at, and reaps the worktrees"
 * — and never built.)
 *
 * Lives on the autopilot sweep rather than beside the lost-stamp heal in
 * featureSync BECAUSE of the unattended case: `sweepFeatureHealth` rides the
 * recap cadence, which the CLIENT drives, so with no browser open it never
 * runs. This path is the server.js heartbeat, which needs nobody watching.
 */
async function landMergedPr(project: Project, feature: Feature): Promise<void> {
  if (feature.merged_at || !feature.pr_url || !project.repo_path) return;

  const state = await prState(project.repo_path, feature.pr_url);
  // OPEN is the normal answer and says itself on the tile; UNKNOWN means the
  // question couldn't be asked (no gh, logged out, offline) and is not news.
  // Neither is worth a line every 60 seconds — only the transition is.
  if (state !== "MERGED") return;

  trace("autopilot", `PR-MERGED feature="${feature.name}" ${feature.pr_url} — catching ${project.branch} up to origin`);

  // The merge happened on the remote, so the local base has to be brought to it
  // before anything else is true: a dependent cut now would fork a base without
  // the work it was chained behind, and the ship stamp would be a lie about a
  // branch this clone can't see. An ordinary merge, not a fast-forward — this
  // clone usually has local landings origin hasn't got.
  const fetched = await fetchOrigin(project.repo_path);
  if (!fetched.ok) {
    parkFeature(feature, `Could not reach origin to confirm the merged PR: ${fetched.error}. Retrying.`);
    return;
  }
  const pulled = await landBranch({
    repoPath: project.repo_path,
    workBranch: `origin/${project.branch}`,
    baseBranch: project.branch,
    message: `Merge origin/${project.branch} into ${project.branch} (${feature.name}'s PR merged upstream)`,
  });
  if (!pulled.ok) {
    parkFeature(
      feature,
      pulled.conflicts?.length
        ? `${feature.name}'s PR was merged on GitHub, but catching ${project.branch} up to origin conflicts in ${pulled.conflicts.length} file(s) — reconcile it in your own checkout, and the queue resumes on its own.`
        : `${feature.name}'s PR was merged on GitHub, but catching ${project.branch} up to origin failed: ${pulled.error ?? "unknown error"}`
    );
    return;
  }

  // ponytail: assumes a merge-commit merge, which is what Operator's own PRs
  // get. A squash or rebase merge lands the same TREE under different shas, so
  // the stamp is still right (the work is on the base) but reconcile may later
  // count the originals as "commits that landed after it shipped". Compare
  // trees instead of ancestry if that ever becomes a real complaint.
  updateFeature(feature.id, { merged_at: Date.now(), archived: 1, sync_conflict: "" });
  trace("autopilot", `SHIPPED feature="${feature.name}" via merged PR — ${project.branch} now carries it`);

  // Exactly what the ship route does after it lands, and for the same reasons:
  // every other live branch is now behind by this feature, and a dependent that
  // was waiting on it can start from a base that finally contains it.
  await syncFeaturesToBase(project, { except: feature.id });
  // Dynamic import for the same reason reconcileFeatureBranch uses one: a
  // static approvePlan edge closes a cycle back through this module.
  const { kickoffDependents } = await import("./approvePlan");
  for (const k of await kickoffDependents(feature.id))
    trace("autopilot", k.ok ? `CHAIN-START feature="${k.name}"` : `CHAIN-FAILED feature="${k.name}": ${k.error}`);
}

/** Every member landed → push the integration branch and open the PR (gate 2). */
async function maybeOpenPr(project: Project, feature: Feature): Promise<void> {
  if (!feature.branch) return;
  // A feature with a PR is past this gate's opening half. Two ways it can move:
  // somebody merged the PR upstream, or this instance finishes plans itself.
  // Both re-read the row and no-op when they don't apply, so running both is
  // safe — and it means a feature already parked at its PR when the flag was
  // turned on gets picked up on the next sweep rather than waiting forever.
  if (feature.pr_url) {
    await landMergedPr(project, feature);
    await maybeAutoShip(project, feature.id);
    return;
  }
  const members = featureMembers(feature.id);
  if (!members.length) return;
  const st = state();
  const outstanding = members.filter(
    (t) => !t.suggested && t.status !== "done" && t.status !== "cancelled"
  );
  if (outstanding.length) {
    // A verdict about a branch that has since gained work is about nothing.
    st.featureGateResults.delete(feature.id);
    return;
  }

  // Every member passed its own gate in its own worktree. That says nothing
  // about the branch they were all merged into, and a green-in-isolation set
  // CAN assemble into a red branch with no git conflict to warn anyone. Prove
  // the integration branch runs before handing it over as finished work.
  //
  // In the BACKGROUND. The gate is the whole suite (10-30 minutes on a real
  // project) and sweepOnce drives features one after another, so awaiting it
  // here held every other feature — accepting suggestions, starting ready
  // tasks, gating finished ones — behind one feature's test run. Start it,
  // return, and act on the result in the pass its completion triggers: the
  // acting stays inside a serialized sweep, so it can't race another pass's
  // PR or ship. A pass that finds it still running simply moves on.
  const gate = st.featureGateResults.get(feature.id);
  if (!gate) {
    if (st.featureGating.has(feature.id)) return;
    st.featureGating.add(feature.id);
    trace("autopilot", `FEATURE-GATE-START feature="${feature.name}" ${feature.branch}`);
    const t0 = Date.now();
    void runFeatureGate(project, feature)
      .catch((e): FeatureGateResult => ({ ok: false, ran: false, inconclusive: true, output: (e as Error).message }))
      .then((r) => {
        trace("autopilot", `FEATURE-GATE-DONE feature="${feature.name}" ${r.ok ? "green" : r.inconclusive ? "inconclusive" : "red"} in ${secs(t0)}`);
        st.featureGateResults.set(feature.id, r);
      })
      .finally(() => {
        st.featureGating.delete(feature.id);
        void sweep(project.id).catch(() => {});
      });
    return;
  }
  st.featureGateResults.delete(feature.id);
  if (!gate.ok) {
    featureGateRed(project, feature, members, gate);
    return;
  }

  const res = await createBranchPr({
    cwd: project.repo_path,
    branch: feature.branch,
    baseBranch: project.branch,
    title: feature.name,
    body: buildFeaturePrBody({
      context: feature.context,
      description: feature.description,
      outcomes: members
        .filter((t) => t.status === "done")
        .map((t) => ({ title: t.title, outcome: t.outcome })),
      featureId: feature.id,
    }),
  });

  if (res.ok && res.url) {
    updateFeature(feature.id, { pr_url: res.url });
    trace("autopilot", `PR-OPENED feature="${feature.name}" ${res.url}`);
    // The PR is open; on an instance that lets autopilot finish, that is the
    // artifact rather than the stopping point.
    await maybeAutoShip(project, feature.id);
    return;
  }

  // EVERY MEMBER LANDED, SO THE FEATURE SUCCEEDED. Whatever happened here, the
  // work is on the integration branch and the plan is finished — a PR that
  // could not be opened is a missing artifact, not unfinished work. This used
  // to block() the last member, which set awaiting_input and put a fully-landed
  // feature in the "N need you" pill; nine of them accumulated on one project
  // and every one had to be dismissed by hand. Reported, never escalated.
  //
  // Not a failure at all: the branch is already contained in the project
  // branch, so there is nothing left to review. Usually a Ship that beat this
  // step — the two are independent and race whenever a feature is shipped by
  // hand while its last member is still gating. The finish line, reached early.
  if (res.nothingToOpen) {
    trace("autopilot", `PR-SKIPPED feature="${feature.name}" — ${res.error}`);
    return;
  }

  traceWarn("autopilot", `PR-FAILED feature="${feature.name}" — ${res.error ?? "unknown error"}`);
  const last = members[members.length - 1];
  if (last)
    noteOnce(
      last,
      `⚠ Every task landed, so this feature is finished and its work is safe on \`${feature.branch}\` — ` +
        `but autopilot could not open the feature PR: ${res.error ?? "unknown error"}\n\n` +
        `Nothing here needs redoing. Use "Open PR" on the feature once that is fixed.`
    );
}

/**
 * A red feature gate becomes a fix task, never a blocked member.
 *
 * Blocking the last member was a dead end twice over: nothing ever fixed the
 * branch (the batch fix was filed by hand, five times in one night), and a
 * blocked member that a message then resumed could not land its own commits
 * while the gate that would clear it never re-ran. The fix task is an ordinary
 * member, so the feature is outstanding until it lands, and then maybeOpenPr
 * gates the branch again by itself.
 */
function featureGateRed(project: Project, feature: Feature, members: Task[], gate: FeatureGateResult): void {
  const last = members[members.length - 1];
  // "I could not check" is not "this is broken": nothing to fix, and every
  // member is done, so the next sweep simply gates again. Said once.
  if (gate.inconclusive) {
    traceWarn("autopilot", `FEATURE-GATE-INCONCLUSIVE feature="${feature.name}": ${gate.output.split("\n")[0]}`);
    if (last) noteOnce(last, `⚠ ${featureGateFailure(feature, project, gate)}\n\nAutopilot tries again on its next pass.`);
    return;
  }
  const res = fileGateFixTask(project, feature, gate);
  if (!res.filed) {
    // Only reachable for a sha that already had its fix: an open fix makes the
    // feature outstanding, so maybeOpenPr never gets here. That fix closed and
    // left this exact commit red — another lap would end the same way.
    parkFeature(
      feature,
      `The assembled branch is still red at ${gate.sha?.slice(0, 10) ?? "its tip"}, and the fix task autopilot filed for ` +
        `that commit closed without fixing it. This one needs you: fix ${feature.branch}, or file a task in this feature.`
    );
    return;
  }
  trace("autopilot", `FEATURE-GATE-RED feature="${feature.name}" → fix=${res.task.id} "${res.task.title}"`);
  publishGlobal(res.task.id, { type: "task_updated" });
  if (last)
    noteOnce(
      last,
      `⚠ The assembled \`${feature.branch}\` failed the feature gate, so this feature was not shipped. ` +
        `Autopilot filed "${res.task.title}" to fix it; once that lands the gate runs again by itself. ` +
        `Nothing here needs you.`
    );
}

/** A block the pre-fix-task maybeOpenPr wrote — featureGateFailure's wording. */
function isFeatureGateBlock(reason: string): boolean {
  return /^`[^\n]*` fails on \S+, so this feature was not shipped\./.test(reason) || reason.startsWith("The feature gate could not run: ");
}

// ---------- small helpers ----------

/** Send text into a task as an ordinary turn — the same path a typed message
 *  takes, so there is no second launch implementation to keep in step. */
async function sendTurn(project: Project, task: Task, text: string): Promise<void> {
  const fresh = getTask(task.id);
  if (!fresh || fresh.running || hasTurn(fresh.id)) return;
  try {
    await startResumeTurn(fresh, project, text);
  } catch (e) {
    block(task, `Autopilot could not start the follow-up turn: ${(e as Error).message}`);
  }
}

/**
 * note(), but only the first time.
 *
 * maybeOpenPr re-runs on every sweep of a finished feature (its members are all
 * done, so nothing else stops it), and a line the user has already read is
 * noise on a 60-second heartbeat. Same idempotence block() gets for free from
 * comparing blocked_reason — this is the version for a notice that deliberately
 * doesn't set one.
 */
function noteOnce(task: Task, text: string): void {
  if (listMessages(task.id).some((m) => m.role === "system" && m.content === text)) return;
  note(task, text);
}

/**
 * Say something about the FEATURE rather than about a member task.
 *
 * `features.sync_conflict` is the existing tile-level notice — rendered on the
 * feature, cleared by reconcileFeatureBranch once it stops being true — and a
 * problem with the base branch belongs to the feature, not to whichever member
 * happened to finish last. Idempotent for the same reason block() is: this runs
 * on every sweep until the condition clears.
 */
function parkFeature(feature: Feature, note: string): void {
  if (getFeature(feature.id)?.sync_conflict === note) return;
  updateFeature(feature.id, { sync_conflict: note });
  traceWarn("autopilot", `FEATURE-PARKED "${feature.name}": ${note}`);
}

/** A quiet system line in the transcript: what autopilot did, in the user's view. */
function note(task: Task, text: string): void {
  const m = addMessage(task.id, task.generation, "system", text);
  publish(task.id, { type: "notice", content: text, msgId: m.id, generation: task.generation });
}

/**
 * Stop working this task and put it in front of the user.
 *
 * Uses the durable-notice pattern of lib/promptLimits.ts / lib/authFailure.ts —
 * a persisted transcript line plus awaiting_input — so an escalation lights up
 * the existing "N need you" pill and project badges with no new notification
 * surface to build. Cleared by any human message into the task (see the messages
 * route): answering it IS how you resume it.
 */
function block(task: Task, reason: string, opts: { retryInMs?: number } = {}): void {
  // Idempotent. A task already escalated for this exact reason gains nothing from
  // being escalated again — it just gets a duplicate transcript line — and since
  // the publish below is a scheduling signal, re-blocking would re-dirty the
  // project on every pass. maybeOpenPr re-escalates a failing feature gate on
  // each pass, which is precisely that loop.
  if (getTask(task.id)?.blocked_reason === reason) return;
  // A transient park still raises the flag — the queue IS stopped right now,
  // and saying so is honest — but it also carries its own way back, so the
  // recovery doesn't depend on the user seeing it. If the retry fails the task
  // simply re-parks, still visible; there is no silent loop to get lost in.
  console.warn(
    `[autopilot] blocked task ${task.id}${opts.retryInMs ? ` (retrying in ${Math.round(opts.retryInMs / 60000)}m)` : ""}: ${reason.split("\n")[0]}`
  );
  updateTask(task.id, {
    blocked_reason: reason,
    awaiting_input: 1,
    running: 0,
    gate_retry_at: opts.retryInMs ? Date.now() + opts.retryInMs : 0,
  });
  note(task, `⏸ Autopilot stopped here.\n\n${reason}`);
  publishGlobal(task.id, { type: "task_updated" });
}

/** The slow safety net: resume any project whose queue was mid-flight at restart. */
export async function sweepAutopilot(): Promise<void> {
  if (!resolveFeatures().autopilot) return;
  ensureAutopilot();
  for (const p of listProjects()) await sweep(p.id).catch(() => {});
}
