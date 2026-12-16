import { landBranch, worktreeSyncStatus, fastForwardWorktree, prepareWorktreeMerge, branchTip, unlandedWorkCount, pushBranch, mergeFeature } from "./git";
import { listFeatures, listTasks, listProjects, createTask, getFeature, updateFeature, updateTask, taskBaseBranch } from "./store";
import { buildFeatureConflictTaskPrompt, buildTaskLandConflictPrompt } from "./agents/shared";
import { runFeatureGate, featureGateFailure, type FeatureGateResult } from "./gates";
import { resolveFeatures } from "./features";
import { hasTurn } from "./abort";
import { trace } from "./trace";
import { shipStepStarted, shipEnded } from "./liveWork";
import { scheduleMainCheck } from "./mainCheck";
import type { Feature, FeatureWithCounts, Project, Task } from "./types";

/**
 * Catch every live feature branch up with the project branch, the moment
 * anything lands there.
 *
 * WHY THIS EXISTS. A feature's integration branch forks once and is only
 * reconciled at ship time. Meanwhile every other feature that ships moves the
 * project branch underneath it. Nothing told it, so the divergence grew
 * unwatched until the user clicked Ship — and got a conflict built out of weeks
 * of work, on a branch whose sessions are long over.
 *
 * The real case this was written for: two features both added a render layer to
 * the same `app.stage.addChild(...)` call. One shipped; the other found out 7
 * commits and several days later. Reconciled at the moment of the landing it
 * would have been a one-line merge, against a diff the agent had just written.
 *
 * So: conflicts are not avoided, they are made SMALL and TIMELY. Every merge is
 * against one feature's worth of change instead of a release's worth.
 *
 * Cheap enough to run on every landing: `landBranch` merges at the object level
 * (`merge-tree --write-tree` + `commit-tree`) whenever git supports it, so a
 * clean catch-up never materializes a working tree. A feature already up to
 * date costs one `rev-list --count`.
 */

/** What one feature's catch-up did. `conflicts` is non-empty only when ok is false. */
export interface FeatureSyncResult {
  featureId: string;
  name: string;
  branch: string;
  ok: boolean;
  /** True when the branch was already up to date — nothing was merged. */
  alreadyMerged: boolean;
  conflicts: string[];
  error?: string;
}

/**
 * Which features a landing on the project branch should catch up.
 *
 * Excludes, in order: the feature that just shipped (its branch IS what landed);
 * features with no integration branch (their members already base off the
 * project branch, so there is nothing to catch up); shipped features (their
 * branch is history — re-merging it would resurrect a retired line); and
 * archived ones (deliberately out of the working set).
 */
export function featuresToSync(features: FeatureWithCounts[], exceptFeatureId?: string): FeatureWithCounts[] {
  return features.filter(
    (f) => f.branch !== "" && !f.archived && f.merged_at === 0 && f.id !== exceptFeatureId
  );
}

/**
 * Merge `project.branch` into every live feature branch. Never throws and never
 * fails its caller: a landing that already succeeded must not be reported as a
 * failure because a *different* feature could not be caught up.
 *
 * A conflict is parked on `features.sync_conflict` rather than resolved. There
 * is no worktree to resolve it in and no session that owns it (the whole point
 * is that this runs after someone else's merge), so it surfaces on the feature's
 * tile instead — where the person who owns that feature will see it. Any later
 * sync that succeeds clears it.
 */
export async function syncFeaturesToBase(
  project: Project,
  opts: { except?: string } = {}
): Promise<FeatureSyncResult[]> {
  if (!project.repo_path) return [];
  const targets = featuresToSync(listFeatures(project.id), opts.except);
  const results: FeatureSyncResult[] = [];

  for (const f of targets) {
    const base = { featureId: f.id, name: f.name, branch: f.branch };
    try {
      // Arguments swapped versus a ship: the FEATURE branch is the target here.
      const res = await landBranch({
        repoPath: project.repo_path,
        workBranch: project.branch,
        baseBranch: f.branch,
        message: `Merge ${project.branch} into ${f.branch}`,
      });

      // landBranch falls back to the repo's CURRENT branch when the target
      // doesn't exist, so a feature naming a deleted branch would merge main
      // into main and report a cheerful no-op. Catch it by what it actually
      // targeted: anything other than this feature's branch means the branch is
      // gone, and a feature that can never be caught up must say so rather than
      // report success forever.
      if (res.ok && res.targetBranch !== f.branch) {
        const note = `${f.branch} no longer exists in this repo, so it cannot be caught up with ${project.branch}.`;
        updateFeature(f.id, { sync_conflict: note });
        results.push({ ...base, ok: false, alreadyMerged: false, conflicts: [], error: note });
        continue;
      }

      if (res.ok) {
        // Clear a stale conflict note only when there was one — every write here
        // bumps updated_at, and a no-op sync should not look like activity.
        if (f.sync_conflict) updateFeature(f.id, { sync_conflict: "" });
        results.push({ ...base, ok: true, alreadyMerged: !!res.alreadyMerged, conflicts: [] });
        continue;
      }

      const conflicts = res.conflicts ?? [];
      const note = conflicts.length
        ? `${project.branch} conflicts with ${f.branch} in ${conflicts.length} file(s): ${conflicts.join(", ")}`
        : res.error || `could not merge ${project.branch} into ${f.branch}`;
      updateFeature(f.id, { sync_conflict: note });
      // A real conflict gets more than a note: file the resolution task, so on
      // an autopilot feature it is adopted and resolved unattended, and on a
      // manual one it sits in the tray as a one-click Start. Deduped inside.
      if (conflicts.length) fileConflictResolutionTask(project, f, conflicts);
      results.push({ ...base, ok: false, alreadyMerged: false, conflicts, error: note });
    } catch (e) {
      // A git failure on one feature must not abort the rest of the sweep.
      const note = `could not merge ${project.branch} into ${f.branch}: ${(e as Error).message}`;
      updateFeature(f.id, { sync_conflict: note });
      results.push({ ...base, ok: false, alreadyMerged: false, conflicts: [], error: note });
    }
  }
  return results;
}

/**
 * One line for the response text of whatever just landed, or "" when there was
 * nothing to say. Deliberately quiet about branches that were already current —
 * the useful signal is what MOVED and what is now stuck.
 */
export function summarizeSync(results: FeatureSyncResult[]): string {
  const moved = results.filter((r) => r.ok && !r.alreadyMerged);
  const stuck = results.filter((r) => !r.ok);
  const parts: string[] = [];
  if (moved.length) parts.push(`Caught up ${moved.map((r) => r.name).join(", ")}.`);
  if (stuck.length)
    parts.push(
      `${stuck.map((r) => r.name).join(", ")} now conflict${stuck.length === 1 ? "s" : ""} with the project branch — ` +
        `resolve ${stuck.length === 1 ? "it" : "them"} before shipping.`
    );
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// The same rule, one level down: a TASK branch following ITS base.
//
// Features drift from the project branch; sibling tasks drift from the feature
// branch, and for the identical reason — each forks once and only reconciles at
// merge time, while everything its siblings land moves the base underneath it.
// This half is where it hurts most: a feature runs several tasks at once by
// design (AUTOPILOT_CONCURRENCY), so the racing is not incidental, it IS the
// execution model.
// ---------------------------------------------------------------------------

/** What one worktree's catch-up did. `conflicts` non-empty ⇒ it could not be caught up. */
export interface CatchUpResult {
  caughtUp: boolean;
  behind: number;
  baseTip: string;
  conflicts: string[];
  /** The tree had uncommitted work, so it was deliberately left alone. */
  skippedDirty: boolean;
}

/**
 * Catch one task's worktree up to its base, by the only two routes that are
 * safe without a human: a fast-forward when the task has no divergent work, and
 * an ordinary merge when it does but `merge-tree` predicts no conflict.
 *
 * THE SECOND TIER IS THE WHOLE POINT, and the reason this is a shared function
 * rather than an inlined `fastForwardWorktree`. Fast-forward-only stops working
 * the instant a task commits anything — which is immediately — so a task drifts
 * one commit further behind for every sibling that lands while it works. The
 * conflict it eventually hits is the size of the whole race, not the size of
 * the change. `lib/runner.ts` learned this at turn start; autopilot's pre-gate
 * catch-up was still fast-forward-only, and silently discarded the boolean
 * saying it had failed, which is how a task reached its merge un-caught-up and
 * conflicted anyway.
 *
 * A dirty tree is left alone: prepareWorktreeMerge would commit an agent's
 * half-finished edits to get a clean tree, and that is not this function's call.
 */
export async function catchUpWorktree(project: Project, task: Task, base: string): Promise<CatchUpResult> {
  const none: CatchUpResult = { caughtUp: false, behind: 0, baseTip: "", conflicts: [], skippedDirty: false };
  if (!task.worktree_path || !task.work_branch || !project.repo_path) return none;
  try {
    const s = await worktreeSyncStatus({
      repoPath: project.repo_path,
      worktreePath: task.worktree_path,
      workBranch: task.work_branch,
      baseBranch: base,
    });
    if (s.behind === 0) return { ...none, baseTip: s.baseTip };
    if (s.isDirty) return { ...none, behind: s.behind, baseTip: s.baseTip, skippedDirty: true };

    if (s.canFastForward) {
      const ok = await fastForwardWorktree(task.worktree_path, base);
      return { caughtUp: ok, behind: s.behind, baseTip: s.baseTip, conflicts: [], skippedDirty: false };
    }
    if (s.clean) {
      const prep = await prepareWorktreeMerge({
        repoPath: project.repo_path,
        worktreePath: task.worktree_path,
        baseBranch: base,
        message: `Sync ${base} into ${task.title} (orchestrator task ${task.id})`,
      });
      // prep.ok && !prep.clean means merge-tree's prediction was wrong at the
      // margin and the worktree now holds markers — report them rather than
      // pretending the catch-up worked.
      return {
        caughtUp: prep.ok && prep.clean,
        behind: s.behind,
        baseTip: s.baseTip,
        conflicts: prep.ok && prep.clean ? [] : prep.conflicts ?? [],
        skippedDirty: false,
      };
    }
    // merge-tree already predicts a conflict — don't touch the tree at all.
    return { caughtUp: false, behind: s.behind, baseTip: s.baseTip, conflicts: s.conflicts ?? [], skippedDirty: false };
  } catch {
    // A git hiccup must never break the caller — the catch-up is best effort.
    return none;
  }
}

export interface TaskSyncResult {
  taskId: string;
  title: string;
  caughtUp: boolean;
  behind: number;
  conflicts: string[];
}

/**
 * After a task lands on `baseBranch`, catch every OTHER idle worktree on that
 * same base up to it — immediately, rather than at each sibling's next turn.
 *
 * Skips anything with a live turn: the agent is editing those files right now,
 * and moving the tree underneath it would corrupt work in progress. Those catch
 * up at their next turn start (lib/runner.ts) and again before their gate
 * (lib/autopilot.ts), both of which now use the same ladder as this.
 *
 * A sibling that genuinely conflicts is left untouched and reported, not forced:
 * there IS a session that owns it, so the existing conflict flow can hand it to
 * that agent with full context — unlike a feature-level conflict, which has
 * nobody.
 */
export async function syncTasksToBase(
  project: Project,
  baseBranch: string,
  opts: { except?: string } = {}
): Promise<TaskSyncResult[]> {
  if (!project.repo_path || !baseBranch) return [];
  const siblings = listTasks(project.id).filter(
    (t) =>
      t.id !== opts.except &&
      !!t.worktree_path &&
      !!t.work_branch &&
      !t.running &&
      !hasTurn(t.id) &&
      t.status !== "done" &&
      t.status !== "cancelled" &&
      taskBaseBranch(t, project) === baseBranch
  );

  const results: TaskSyncResult[] = [];
  for (const t of siblings) {
    const r = await catchUpWorktree(project, t, baseBranch);
    if (r.caughtUp && r.baseTip) updateTask(t.id, { base_sha: r.baseTip });
    results.push({ taskId: t.id, title: t.title, caughtUp: r.caughtUp, behind: r.behind, conflicts: r.conflicts });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Conflict RESOLUTION as a task, and branch-truth reconciliation.
// ---------------------------------------------------------------------------

/** Deterministic title — it doubles as the dedupe key, so one conflict never
 *  files twice however many landings re-detect it. */
export const resolutionTaskTitle = (featureBranch: string, baseBranch: string): string =>
  `Resolve: catch ${featureBranch} up with ${baseBranch}`;

/**
 * File the task that resolves a feature-level conflict, reusing the ENTIRE
 * existing machine instead of building a second merge flow: the task is an
 * ordinary feature member, so its worktree is cut from the feature branch
 * (taskBaseBranch), its transcript is reviewable, its diff is a diff, and its
 * merge lands through the same gates as any other work. When it merges, the
 * feature branch contains the project branch — so the next sync succeeds and
 * clears the parked note without anyone doing anything else.
 *
 * Filed as a SUGGESTION on purpose: an armed autopilot feature auto-adopts
 * suggested members (driveFeature un-suggests them), so on autopilot the
 * conflict is resolved unattended; on a manual feature it sits in the tray as
 * a visible, dismissible, one-click Start — never silent work the user didn't
 * ask for. The explicit "Resolve with AI" button un-suggests and starts it.
 */
export function fileConflictResolutionTask(
  project: Project,
  feature: FeatureWithCounts | (Pick<FeatureWithCounts, "id" | "branch"> & { name?: string }),
  conflicts: string[]
): { task: Task; existing: boolean } {
  const title = resolutionTaskTitle(feature.branch, project.branch);
  const open = listTasks(project.id).find(
    (t) => t.feature_id === feature.id && t.title === title && t.status !== "done" && t.status !== "cancelled"
  );
  if (open) return { task: open, existing: true };
  const task = createTask({
    project_id: project.id,
    feature_id: feature.id,
    title,
    description: buildFeatureConflictTaskPrompt(feature.branch, project.branch, conflicts),
    priority: "hi",
    suggested: true,
    // Explicit, so it doesn't inherit the account default (Fable).
    model: "opus",
    reasoning: "think",
  });
  return { task, existing: false };
}

/** Deterministic title for the task-level resolver — dedupe key, same as above. */
export const landResolutionTaskTitle = (workBranch: string): string => `Resolve: land ${workBranch}`;

/** Is this task itself a resolver? A resolver that conflicts must never file a
 *  resolver for itself — that is an unbounded task factory, and the second one
 *  would be briefed to merge a branch whose own merge is what's broken. */
export const isResolutionTask = (title: string): boolean => title.startsWith("Resolve: ");

/** Title prefix of the task autopilot files for a red feature gate — its dedupe key. */
export const GATE_FIX_TITLE = "Feature gate: fix the assembled ";

/**
 * File the ONE task that turns a red feature gate green again, so a feature
 * whose members were each green but assembled into a red branch recovers by
 * itself. Before this the gate blocked the feature's last member and nothing
 * fixed it: the batch fix was filed by hand every time (five in one night), and
 * a blocked member that was then resumed could never land its own commits.
 *
 * An ordinary member, cut from the feature branch by taskBaseBranch like any
 * other, so it lands through the normal gate — and once it does every member is
 * done again and maybeOpenPr re-runs the feature gate with no extra wiring.
 *
 * Accepted at once rather than suggested: only autopilot calls this, and only
 * on an armed feature, where a suggestion would be accepted next pass anyway.
 * Idempotent twice over — never while a fix is still open, and never twice for
 * the same gated sha (recorded in the brief), so a fix that closed without
 * turning that commit green goes to a human instead of round again.
 */
export function fileGateFixTask(
  project: Project,
  feature: Feature,
  gate: FeatureGateResult
): { task: Task; filed: true } | { task?: Task; filed: false } {
  const fixes = listTasks(project.id).filter((t) => t.feature_id === feature.id && t.title.startsWith(GATE_FIX_TITLE));
  const open = fixes.find((t) => t.status !== "done" && t.status !== "cancelled");
  if (open) return { task: open, filed: false };
  const gatedAt = gate.sha ? `Gated at: \`${gate.sha}\`` : "";
  if (gatedAt && fixes.some((t) => t.description.includes(gatedAt))) return { filed: false };

  // "8 of 1434 tests failing" when the runner prints a "N tests, M failing" line.
  const m = [...(gate.failures ?? []), gate.output].join("\n").match(/(\d+) tests?, (\d+) failing/);
  const summary = m ? `${m[2]} of ${m[1]} tests failing` : "test command failed";
  const cmd = project.test_command;
  const task = createTask({
    project_id: project.id,
    feature_id: feature.id,
    title: `${GATE_FIX_TITLE}${feature.name} branch (${summary})`,
    description: [
      `Every task in this feature passed its own tests in its own worktree, but the assembled integration`,
      `branch \`${feature.branch}\` fails \`${cmd}\`. Your worktree is cut from that branch; make it pass.`,
      ``,
      `1. Sync with the base branch: \`git merge ${feature.branch}\`, so you start from what the gate tested.`,
      `2. Run the full test command (\`${cmd}\`) ONCE, keeping the whole output in a file, and read it there`,
      `   rather than re-running the suite to look again.`,
      `3. List every failing test and every error — a script that fails to load, a parse error, a missing`,
      `   test report, a crash — not just the first one.`,
      `4. Fix the root causes. Do not delete, skip or weaken a test unless this feature deliberately changed`,
      `   the behaviour it checks, and say so when you do.`,
      `5. Re-run the full test command. Done when it passes.`,
      ``,
      `What the gate saw:`,
      ``,
      featureGateFailure(feature, project, gate),
      ...(gatedAt ? [``, gatedAt] : []),
    ].join("\n"),
    priority: "hi",
    // Explicit, same as the resolvers, so it doesn't inherit the account default.
    model: "opus",
    reasoning: "think",
  });
  return { task, filed: true };
}

/**
 * File the task that lands a MEMBER's branch when the member's own agent could
 * not reconcile the merge — the same escape hatch feature-level conflicts get,
 * for the level below, and for the same reason: a conflict that dead-ends stops
 * a whole feature, and observed twice in one run (two members, same six files,
 * both parked until a human marked them done by hand).
 *
 * The difference from the feature-level filer is the merge DIRECTION. This
 * resolver's worktree is cut from the base, and it merges the member's work
 * branch in — which is exactly the landing that failed — so when the resolver
 * merges through the normal gate, the member's work is on the base branch and
 * the member's own next merge attempt is a no-op that closes it out.
 *
 * Suggested, hi priority, deduped by title: identical semantics to
 * fileConflictResolutionTask, so an armed feature adopts it unattended and a
 * manual one shows a one-click Start.
 */
export function fileLandResolutionTask(
  project: Project,
  feature: Pick<FeatureWithCounts, "id">,
  task: Pick<Task, "work_branch">,
  baseBranch: string,
  conflicts: string[]
): { task: Task; existing: boolean } {
  const title = landResolutionTaskTitle(task.work_branch);
  const open = listTasks(project.id).find(
    (t) => t.feature_id === feature.id && t.title === title && t.status !== "done" && t.status !== "cancelled"
  );
  if (open) return { task: open, existing: true };
  const created = createTask({
    project_id: project.id,
    feature_id: feature.id,
    title,
    description: buildTaskLandConflictPrompt(task.work_branch, baseBranch, conflicts),
    priority: "hi",
    suggested: true,
    model: "opus",
    reasoning: "think",
  });
  return { task: created, existing: false };
}

/**
 * Reconcile one feature's recorded state with what git actually says about its
 * branch. Two drifts, both observed in production before this existed:
 *
 * - **A lost ship stamp.** The merge commit was on the project branch but
 *   `merged_at` stayed 0, so the tile kept offering Ship and never archived
 *   (CH-31, CH-41 — cause never established). Rule: the branch's tip moved off
 *   its fork point, everything on it is reachable from the project branch, and
 *   the feature has done members ⇒ it landed; stamp it. The done-members guard
 *   stops an empty branch someone fast-forwarded from reading "shipped".
 *
 * - **Post-ship commits.** Shipping doesn't freeze a branch: a member task can
 *   merge into it afterwards, and once the feature is archived nobody ever
 *   looks again (CH-30 gained 5 commits that way). A shipped feature ahead of
 *   the project branch gets the note parked on its tile; landing the work (or
 *   the branch catching up any other way) clears it.
 *
 * Derived-from-git on purpose, same argument as the feature status rollup: a
 * stored fact with one writer drifts the first time that writer is bypassed —
 * and the whole reason this function exists is that it WAS bypassed, somehow.
 */
export async function reconcileFeatureBranch(project: Project, f: FeatureWithCounts): Promise<void> {
  if (!project.repo_path || !f.branch) return;
  try {
    const s = await worktreeSyncStatus({ repoPath: project.repo_path, workBranch: f.branch, baseBranch: project.branch });
    if (!s.baseTip) return; // branch or base missing — the landing-time sync reports that case

    // MEASURED AS WORK, not raw ahead: the auto catch-up leaves merge commits
    // on every live branch that are unreachable from the project branch, so raw
    // ahead grows by one per landing while the tree gains nothing. Counting
    // those made the heal unreachable the moment any landing beat this function
    // to a lost-stamp feature — an absorbing state (see unlandedWorkCount).
    const unlanded = await unlandedWorkCount(project.repo_path, f.branch, project.branch);

    if (f.merged_at === 0) {
      if (!f.base_sha || f.done === 0 || unlanded > 0) return;
      const tip = await branchTip(project.repo_path, f.branch);
      if (!tip || tip === f.base_sha) return;
      // Re-read before stamping: the snapshot may be minutes old (the sweep
      // ages per-feature while it awaits git), and the branch can be detached /
      // re-attached concurrently — POST /branch resets merged_at and base_sha,
      // and a stale stamp merged over that would mark a brand-new branch
      // "born shipped" with no path back. Only write if the row still
      // describes exactly what was measured.
      const cur = getFeature(f.id);
      if (!cur || cur.merged_at !== 0 || cur.branch !== f.branch || cur.base_sha !== f.base_sha) return;
      updateFeature(f.id, { merged_at: Date.now(), sync_conflict: "" });
      // The stamp IS the ship event for chaining purposes — without this, a
      // healed predecessor stalls its chain silently while the UI shows every
      // dep shipped. Dynamic import: featureSync ← autopilot ← (this heal) would
      // otherwise be a static cycle. Never throws (kickoffDependents guarantees
      // it), and the enclosing try swallows a failed import with the rest.
      const { kickoffDependents } = await import("./approvePlan");
      await kickoffDependents(f.id);
      return;
    }

    if (unlanded > 0) {
      const note =
        `${unlanded} commit${unlanded === 1 ? "" : "s"} landed on ${f.branch} after it shipped — ` +
        `open the feature and Ship again to land ${unlanded === 1 ? "it" : "them"} on ${project.branch}.`;
      const cur = getFeature(f.id);
      if (cur && cur.merged_at > 0 && cur.branch === f.branch && cur.sync_conflict !== note)
        updateFeature(f.id, { sync_conflict: note });
    } else if (f.sync_conflict) {
      const cur = getFeature(f.id);
      if (cur && cur.merged_at > 0 && cur.branch === f.branch && cur.sync_conflict)
        updateFeature(f.id, { sync_conflict: "" });
    }
  } catch {
    // Best effort — reconciliation must never break the surface that asked.
  }
}

/**
 * Every feature of every project, archived ones INCLUDED — CH-30's stranded
 * commits were on an archived feature, which is precisely why nobody saw them.
 * Rides the recap sweep's cadence (the same piggyback autopilot's safety sweep
 * uses, for the same reason: there is no boot hook in a plain-Node server).
 */
export async function sweepFeatureHealth(): Promise<void> {
  for (const p of listProjects()) {
    if (p.deprecated || !p.repo_path) continue;
    for (const f of listFeatures(p.id)) {
      await reconcileFeatureBranch(p, f);
    }
  }
}

// ---------------------------------------------------------------------------
// Shipping a feature — the one implementation.
// ---------------------------------------------------------------------------

/** Announce a step, run it, announce how long it took. The ship route wraps this
 *  to stream NDJSON; every other caller just runs the work. */
export type ShipStepRunner = <T>(key: string, label: string, fn: () => Promise<T>) => Promise<T>;
const runDirect: ShipStepRunner = (_key, _label, fn) => fn();

export interface ShipFeatureResult {
  ok: boolean;
  error?: string;
  conflicts?: string[];
  /** The gate refused — distinguished so the caller can say WHY it refused. */
  gateFailed?: boolean;
  gateInconclusive?: boolean;
  alreadyMerged?: boolean;
  targetBranch?: string;
  synced: FeatureSyncResult[];
  chained: { featureId: string; name: string; ok: boolean; error?: string }[];
  pushed: boolean;
  pushNote: string;
}

/**
 * Land a feature on the project branch as one unit: gate the assembled branch,
 * merge it, catch every other live branch up, kick off whatever was chained
 * behind it, and publish.
 *
 * EXTRACTED because there are now two callers and there must not be two
 * implementations — the same argument that put approvePlan() in its own module
 * for feature chaining. `POST /api/features/[id]/ship` is the button; autopilot
 * calls this directly when ORCH_FEATURE_AUTOPILOT_SHIP lets it finish a plan
 * without stopping. A second copy in the scheduler would drift from the one the
 * button uses, and the divergence would show up as "shipping by hand does
 * something subtly different", which is the worst kind of bug to chase.
 *
 * The gate is INSIDE, not the caller's job: nothing should ever merge a red
 * integration branch, whoever asked. Re-running it costs nothing when the
 * caller already gated (runTestsIn memoises on the tree sha, and the tree can't
 * have moved — this is the same branch, moments later).
 */
export async function shipFeature(
  project: Project,
  feature: Feature,
  opts: { force?: boolean; step?: ShipStepRunner } = {}
): Promise<ShipFeatureResult> {
  let res: ShipFeatureResult;
  try {
    res = await shipSteps(project, feature, opts);
  } finally {
    shipEnded(feature.id);
  }
  // The steps announce themselves as they start; without this a ship that stops
  // at a red gate or a conflict just goes quiet, and reads as still shipping.
  if (!res.ok) trace("ship", `SHIP-FAILED feature="${feature.name}" — ${(res.error ?? "unknown error").split("\n")[0].slice(0, 200)}`);
  // The full suite on the project branch, in the background (lib/mainCheck.ts).
  else if (!res.alreadyMerged && resolveFeatures().mainCheck) scheduleMainCheck(project, feature.name);
  return res;
}

async function shipSteps(
  project: Project,
  feature: Feature,
  opts: { force?: boolean; step?: ShipStepRunner }
): Promise<ShipFeatureResult> {
  const inner = opts.step ?? runDirect;
  // Every step goes on the timeline whoever asked for the ship (the button or
  // autopilot) — a ship is minutes of gate + merge + catch-ups that otherwise
  // print nothing until SHIPPED.
  const step: ShipStepRunner = (key, label, fn) => {
    trace("ship", `SHIP-STEP feature="${feature.name}" ${key} — ${label}`);
    shipStepStarted(feature.id, key);
    return inner(key, label, fn);
  };
  const empty = { synced: [], chained: [], pushed: false, pushNote: "" };

  // Prove the ASSEMBLED branch runs before it touches the project branch. Every
  // member passed its own gate in its own worktree, which says nothing about the
  // branch they were all merged into. `force` is the deliberate override for a
  // user who has looked and disagrees — never available to autopilot.
  if (!opts.force) {
    const gate = await step("gate", `Checking ${feature.branch} runs${project.test_command ? ` (${project.test_command})` : ""}`, () =>
      runFeatureGate(project, feature)
    );
    if (!gate.ok)
      return { ...empty, ok: false, gateFailed: true, gateInconclusive: !!gate.inconclusive, error: featureGateFailure(feature, project, gate) };
  }

  const res = await step("merge", `Merging into ${project.branch}`, () =>
    mergeFeature({
      repoPath: project.repo_path,
      featureBranch: feature.branch,
      baseBranch: project.branch,
      message: `Merge feature ${feature.name} (${feature.branch}) into ${project.branch}`,
    })
  );
  if (!res.ok) return { ...empty, ok: false, error: res.error, conflicts: res.conflicts ?? [] };

  // Only stamp merged_at when commits actually landed — a re-ship of an
  // already-merged branch shouldn't reset the date it originally shipped, and
  // must not un-do a deliberate Restore.
  if (!res.alreadyMerged) updateFeature(feature.id, { merged_at: Date.now(), archived: 1 });

  // The project branch just moved, so every other live feature is now behind by
  // exactly this feature. Catch them up HERE, while the conflict (if any) is one
  // feature wide and the sessions that caused it are still warm.
  const synced = res.alreadyMerged
    ? []
    : await step("sync", "Catching up the other feature branches", () => syncFeaturesToBase(project, { except: feature.id }));

  // This landing may be what a dependent was waiting for. Cut its branch NOW,
  // from a base that already contains this feature's work, and arm it.
  let chained: { featureId: string; name: string; ok: boolean; error?: string }[] = [];
  if (!res.alreadyMerged) {
    const { kickoffDependents } = await import("./approvePlan");
    chained = await kickoffDependents(feature.id);
  }

  // Publish what landed, when the instance is configured to. After the local
  // catch-ups: a push that hangs must not delay reconciling the branches this
  // merge just moved underneath.
  const published =
    res.alreadyMerged || !resolveFeatures().pushOnShip
      ? { pushed: false, note: "" }
      : await step("push", `Pushing ${project.branch} to origin`, () => publishProjectBranch(project));

  return {
    ok: true,
    alreadyMerged: !!res.alreadyMerged,
    targetBranch: res.targetBranch,
    synced,
    chained,
    pushed: published.pushed,
    pushNote: published.note,
  };
}

// ---------------------------------------------------------------------------
// Publishing what landed.
// ---------------------------------------------------------------------------

/**
 * Push the project branch to origin after something landed on it.
 *
 * WHY IT IS A FLAG AND OFF BY DEFAULT. Every other step in the flow is local and
 * reversible; this one leaves the machine, and a tool that publishes without
 * being asked is one you have to remember to distrust. Turning it on
 * (ORCH_FEATURE_PUSH_ON_SHIP=1) is the statement "this remote is mine and I push
 * to it directly" — true of a personal fork, false of anything with review.
 *
 * WHY IT NEVER FAILS ITS CALLER. The merge already succeeded and is committed
 * locally; the remote being unreachable does not un-merge it. So a failure is
 * reported and surfaced, never thrown — offline shipping still works, and the
 * next successful landing pushes the backlog along with it, because `git push`
 * sends every commit the remote is missing rather than only the newest.
 */
export async function publishProjectBranch(project: Project): Promise<{ pushed: boolean; note: string }> {
  if (!resolveFeatures().pushOnShip || !project.repo_path) return { pushed: false, note: "" };
  const res = await pushBranch(project.repo_path, project.branch);
  if (res.ok) return { pushed: true, note: `Pushed ${project.branch} to origin.` };
  // A missing remote is configuration, not a fault — say it once, plainly, and
  // don't dress it up as a failure the user has to act on urgently.
  const why = res.skipped ? res.error : `could not push ${project.branch} to origin: ${res.error}`;
  return { pushed: false, note: `${why} — the merge landed locally and will push with the next successful one.` };
}
