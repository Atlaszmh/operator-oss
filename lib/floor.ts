// The Floor — the data behind the warehouse view at /floor.
//
// A read-only projection of what the rest of the app already knows, shaped for
// a picture instead of a list: every task gets a PHASE (which part of the
// building its box is standing in), running tasks get their last few tool
// calls (what the worker at that bench is doing), and the autopilot timeline
// (lib/trace.ts) becomes a feed of "ops" — the machinery between the agents:
// tests, reviews, commits, merges, PRs, ships.
//
// Nothing here writes, and nothing here is load-bearing for the scheduler. It
// queries the DB directly rather than through lib/store.ts because the store's
// list functions are per-project and carry usage rollups a fleet-wide picture
// doesn't need (one project here holds ~2,000 done tasks).

import { getDb } from "./db";
import { hasTurn } from "./abort";
import { displayKey } from "./keys";
import { resolveFeatures } from "./features";
import { recentTraces, type TraceLine } from "./trace";
import { shipNow, testingSince } from "./liveWork";
import type { Priority, Status, ToolData } from "./types";

/** Where a task's box is standing.
 *  proposed  — suggested by an agent, not accepted yet
 *  queued    — accepted, not started
 *  hold      — on hold
 *  building  — a turn is live (there is a worker at the bench)
 *  idle      — started, nothing running, nobody asked for (manual task between turns)
 *  review    — an autopilot member whose turn ended: it is at the gate (tests → reviewer)
 *  parked    — autopilot stopped it for a transient reason and will retry by itself
 *  needs_you — waiting on the human (a question, a block, or a manual turn handed back)
 *  done      — finished */
export type Phase = "proposed" | "queued" | "hold" | "building" | "idle" | "review" | "parked" | "needs_you" | "done";

/** One tool call by a task's agent — the unit of "what is this worker doing". */
export interface FloorAct {
  id: string; // the persisted tool message id
  title: string; // describeToolUse()'s one-liner ("❯ npm test", "✎ Edit store.ts")
  detail: string;
  done: boolean;
  err: boolean;
  at: number;
}

export interface FloorTask {
  id: string;
  key: string; // "CH-T12"
  projectId: string;
  featureId: string | null;
  title: string;
  description: string; // clipped
  priority: Priority;
  status: Status;
  phase: Phase;
  asking: boolean; // a live turn parked on a question
  agent: string;
  model: string | null;
  outcome: string;
  blocked: string; // why autopilot stopped it ("" = it didn't)
  retryAt: number; // when a parked task un-parks itself (0 = never)
  attempts: number; // gate retries used
  merged: boolean;
  prUrl: string;
  since: number; // when it entered its current state
  testingSince: number; // its test suite is running right now, since then (0 = it isn't)
  acts?: FloorAct[]; // building tasks only: the last few tool calls, oldest first
  say?: string; // building tasks only: the agent's last words
}

export interface FloorFeature {
  id: string;
  key: string; // "CH-F3"
  projectId: string;
  name: string;
  description: string;
  context: string; // clipped
  color: string;
  branch: string;
  prUrl: string;
  autopilot: boolean;
  shippedAt: number; // 0 = not shipped
  archived: boolean;
  note: string; // features.sync_conflict — the tile-level "something is wrong"
  total: number;
  done: number;
  merged: number;
  running: number;
  suggested: number;
  awaiting: number;
  blocked: number;
  testingSince: number; // the assembled branch's suite is running, since then (0 = it isn't)
  shipStep: string; // the ship step running right now ("" = not shipping)
  shipStepSince: number;
}

export interface FloorProject {
  id: string;
  key: string;
  name: string;
  icon: string;
  color: string;
}

/** One line of the autopilot timeline, parsed. `kind` is the line's first word
 *  (START, TESTS-START, REVIEW-DONE, MERGE, SHIPPED, …); `text` is the rest. */
export interface FloorOp {
  id: number;
  at: number;
  kind: string;
  text: string;
  taskId?: string;
  feature?: string; // feature NAME (that is what the timeline carries)
  warn: boolean;
}

export interface FloorTotals {
  tasksDone: number;
  doneToday: number;
  featuresShipped: number;
}

export interface FloorSnapshot {
  at: number;
  projects: FloorProject[];
  tasks: FloorTask[]; // everything not done/cancelled, plus each project's most recent done
  features: FloorFeature[]; // everything live, plus the recently shipped
  // Fleet-wide, plus the same three per project id so a floor filtered to some
  // projects can count only its own (optional: the demo has no use for it).
  totals: FloorTotals & { byProject?: Record<string, FloorTotals> };
}

/** What GET /api/floor sends. `snapshot` opens the stream (state + recent ops);
 *  `state` replaces the world whenever something changes; the rest are the live
 *  blips that drive the animation between two states. */
export type FloorEvent =
  | ({ type: "snapshot"; ops: FloorOp[] } & FloorSnapshot)
  | ({ type: "state" } & FloorSnapshot)
  | { type: "act"; taskId: string; act: FloorAct }
  | { type: "act_done"; taskId: string; id: string; err: boolean }
  | { type: "say"; taskId: string; text: string }
  | { type: "op"; op: FloorOp };

// ---------- phase ----------

/** The facts floorPhase() needs — a subset of the task row, so it's testable
 *  without a database. */
export interface PhaseInput {
  suggested: number;
  status: Status;
  started: number;
  running: number;
  awaiting_input: number;
  blocked_reason: string;
  gate_retry_at: number;
}

/**
 * Which part of the building a task is in.
 *
 * `live` is lib/abort's hasTurn — the row's `running` can lag a launch by a
 * beat. `armed` is "autopilot is driving this task's feature": only then does
 * a started-but-idle task mean "at the gate" (the same facts autopilot's
 * isSettledForGating reads); on a manual task the same row is just idle.
 */
export function floorPhase(t: PhaseInput, live: boolean, armed: boolean): Phase {
  if (t.suggested) return "proposed";
  if (t.status === "done") return "done";
  if (t.status === "on_hold") return "hold";
  if (t.running || live) return "building";
  if (t.blocked_reason) return t.gate_retry_at ? "parked" : "needs_you";
  if (t.awaiting_input) return "needs_you";
  if (!t.started) return "queued";
  return armed ? "review" : "idle";
}

// ---------- the timeline, parsed ----------

// Bookkeeping lines: true and useful in `docker logs`, noise on a floor.
// MERGED is autopilot's echo of the git-level MERGE line, which already ran.
const QUIET = new Set(["WAKE", "DEFERRED", "STATE", "IN-FLIGHT", "SWEEP-END", "SWEEP-CAP", "MERGED"]);

/** A timeline line as a floor op, or null for bookkeeping. STALLED's indented
 *  per-member reason lines fail the leading-capital match and drop out too. */
export function parseTrace(line: TraceLine): FloorOp | null {
  const m = /^([A-Z][A-Z-]+)\s*([\s\S]*)$/.exec(line.msg);
  if (!m || QUIET.has(m[1])) return null;
  const kind = m[1];
  const text = m[2];
  // `task=<id>` everywhere except git's MERGE, which names the task's branch.
  const taskId = (/\btask=([\w-]+)/.exec(text) ?? /\borch\/([\w-]+)/.exec(text))?.[1];
  const feature = (/\bfeature="([^"]*)"/.exec(text) ?? (kind === "FEATURE-PARKED" ? /^"([^"]*)"/.exec(text) : null))?.[1];
  return { id: line.id, at: line.at, kind, text, taskId, feature, warn: line.warn };
}

export function recentOps(limit = 120): FloorOp[] {
  return recentTraces()
    .map(parseTrace)
    .filter((o): o is FloorOp => !!o)
    .slice(-limit);
}

// ---------- snapshot ----------

const clip = (s: string | null | undefined, n: number) => {
  const v = (s ?? "").trim();
  return v.length > n ? `${v.slice(0, n - 1)}…` : v;
};

const RECENT_DONE = 20; // per project
const SHIPPED_WINDOW_MS = 36 * 3600_000;
const ACTS_KEPT = 10;

type TaskRow = PhaseInput & {
  id: string;
  project_id: string;
  feature_id: string | null;
  title: string;
  description: string;
  priority: Priority;
  agent: string;
  model: string | null;
  resolved_model: string | null;
  outcome: string;
  gate_attempts: number;
  merged_at: number;
  pr_url: string;
  seq: number;
  state_since: number;
  updated_at: number;
  project_key: string;
};

const TASK_COLS = `t.id, t.project_id, t.feature_id, t.title, t.description, t.priority, t.status, t.suggested,
  t.agent, t.model, t.resolved_model, t.outcome, t.blocked_reason, t.gate_attempts, t.gate_retry_at, t.merged_at,
  t.pr_url, t.seq, t.started, t.running, t.awaiting_input, t.state_since, t.updated_at, p.key AS project_key`;

/** A building task's recent tool calls + last assistant words, from the
 *  persisted transcript — so a viewer who connects mid-turn sees what the
 *  worker is doing right away instead of waiting for its next tool call. */
function recentActivity(taskId: string): { acts: FloorAct[]; say: string } {
  // rowid, not created_at: messages are append-only, so the two orders agree,
  // and rowid lets SQLite walk idx_messages_task backwards and stop at the
  // limit instead of sorting the task's whole transcript (26x on a 1,000-
  // message task) — this runs per building task on every state push.
  const rows = getDb()
    .prepare(
      `SELECT id, role, content, created_at FROM messages
       WHERE task_id = ? AND role IN ('tool', 'assistant')
       ORDER BY rowid DESC LIMIT ?`
    )
    .all(taskId, ACTS_KEPT + 4) as { id: string; role: string; content: string; created_at: number }[];
  const acts: FloorAct[] = [];
  let say = "";
  for (const r of rows) {
    if (r.role === "assistant") {
      if (!say) say = clip(r.content, 280);
      continue;
    }
    if (acts.length >= ACTS_KEPT) continue;
    try {
      const d = JSON.parse(r.content) as ToolData;
      acts.push({
        id: r.id,
        title: clip(d.title, 120),
        detail: clip(d.detail, 400),
        done: d.ask ? !!d.ask.answers : d.result !== undefined,
        err: !!d.isError,
        at: r.created_at,
      });
    } catch {
      // not a ToolData row — nothing to show for it
    }
  }
  return { acts: acts.reverse(), say };
}

export function floorSnapshot(): FloorSnapshot {
  const db = getDb();
  const now = Date.now();

  const projects = db
    .prepare("SELECT id, key, name, icon, color FROM projects WHERE deprecated = 0 ORDER BY position ASC, created_at ASC")
    .all() as FloorProject[];

  const features = (
    db
      .prepare(
        `SELECT f.id, f.project_id, f.name, f.description, f.context, f.color, f.branch, f.pr_url, f.autopilot,
           f.merged_at, f.archived, f.sync_conflict, f.seq, p.key AS project_key,
           COALESCE(c.total, 0) AS total, COALESCE(c.done, 0) AS done, COALESCE(c.merged, 0) AS merged,
           COALESCE(c.running, 0) AS running, COALESCE(c.suggested, 0) AS suggested,
           COALESCE(c.awaiting, 0) AS awaiting, COALESCE(c.blocked, 0) AS blocked
         FROM features f
         JOIN projects p ON p.id = f.project_id
         LEFT JOIN (
           SELECT feature_id,
             SUM(CASE WHEN suggested = 0 AND status != 'cancelled' THEN 1 ELSE 0 END) AS total,
             SUM(CASE WHEN suggested = 0 AND status  = 'done'      THEN 1 ELSE 0 END) AS done,
             SUM(CASE WHEN suggested = 0 AND status != 'cancelled' AND merged_at > 0 THEN 1 ELSE 0 END) AS merged,
             SUM(CASE WHEN running = 1   THEN 1 ELSE 0 END) AS running,
             SUM(CASE WHEN suggested = 1 THEN 1 ELSE 0 END) AS suggested,
             SUM(CASE WHEN status = 'in_progress' AND awaiting_input = 1 THEN 1 ELSE 0 END) AS awaiting,
             SUM(CASE WHEN blocked_reason != '' THEN 1 ELSE 0 END) AS blocked
           FROM tasks WHERE feature_id IS NOT NULL GROUP BY feature_id
         ) c ON c.feature_id = f.id
         WHERE p.deprecated = 0 AND (f.archived = 0 OR f.merged_at > ?)
         ORDER BY f.position ASC, f.created_at ASC`
      )
      .all(now - SHIPPED_WINDOW_MS) as (Record<string, number | string> & { id: string })[]
  ).map(
    (f): FloorFeature => ({
      id: f.id,
      key: displayKey(String(f.project_key), Number(f.seq), "F"),
      projectId: String(f.project_id),
      name: String(f.name),
      description: clip(String(f.description), 300),
      context: clip(String(f.context), 600),
      color: String(f.color),
      branch: String(f.branch),
      prUrl: String(f.pr_url),
      autopilot: !!f.autopilot,
      shippedAt: Number(f.merged_at),
      archived: !!f.archived,
      note: clip(String(f.sync_conflict), 400),
      total: Number(f.total),
      done: Number(f.done),
      merged: Number(f.merged),
      running: Number(f.running),
      suggested: Number(f.suggested),
      awaiting: Number(f.awaiting),
      blocked: Number(f.blocked),
      testingSince: testingSince(`feature:${f.id}`),
      shipStep: shipNow(f.id)?.step ?? "",
      shipStepSince: shipNow(f.id)?.since ?? 0,
    })
  );

  const autopilotOn = resolveFeatures().autopilot;
  const armed = new Set(features.filter((f) => autopilotOn && f.autopilot && !f.archived).map((f) => f.id));

  const open = db
    .prepare(
      `SELECT ${TASK_COLS} FROM tasks t JOIN projects p ON p.id = t.project_id
       WHERE p.deprecated = 0 AND t.status NOT IN ('done', 'cancelled')
       ORDER BY t.position ASC, t.created_at ASC`
    )
    .all() as TaskRow[];
  // The most recent done PER PROJECT, not fleet-wide: the floor can be filtered
  // to one project, and a busy neighbour must not be able to push every one of
  // its finished boxes out of the snapshot.
  const done = db
    .prepare(
      `SELECT ${TASK_COLS} FROM (
         SELECT id, ROW_NUMBER() OVER (
           PARTITION BY project_id ORDER BY COALESCE(NULLIF(state_since, 0), updated_at) DESC
         ) AS rn FROM tasks WHERE status = 'done'
       ) r JOIN tasks t ON t.id = r.id JOIN projects p ON p.id = t.project_id
       WHERE p.deprecated = 0 AND r.rn <= ?`
    )
    .all(RECENT_DONE) as TaskRow[];

  const tasks = [...open, ...done].map((t): FloorTask => {
    const live = hasTurn(t.id);
    const phase = floorPhase(t, live, !!t.feature_id && armed.has(t.feature_id));
    return {
      id: t.id,
      key: displayKey(t.project_key, t.seq, "T"),
      projectId: t.project_id,
      featureId: t.feature_id,
      title: t.title,
      description: clip(t.description, 500),
      priority: t.priority,
      status: t.status,
      phase,
      asking: phase === "building" && !!t.awaiting_input,
      agent: t.agent,
      model: t.resolved_model ?? t.model,
      outcome: t.outcome,
      blocked: clip(t.blocked_reason, 500),
      retryAt: t.gate_retry_at,
      attempts: t.gate_attempts,
      merged: t.merged_at > 0,
      prUrl: t.pr_url,
      since: t.state_since || t.updated_at,
      testingSince: testingSince(`task:${t.id}`),
      ...(phase === "building" ? recentActivity(t.id) : {}),
    };
  });

  // Counted per project and summed, so the fleet figure and a filtered floor's
  // figure can't disagree. Rows for deprecated projects have no entry and drop.
  const byProject: Record<string, FloorTotals> = Object.fromEntries(
    projects.map((p) => [p.id, { tasksDone: 0, doneToday: 0, featuresShipped: 0 }])
  );
  const doneRows = db
    .prepare(
      `SELECT project_id AS id, COUNT(*) AS done,
         SUM(CASE WHEN COALESCE(NULLIF(state_since, 0), updated_at) > ? THEN 1 ELSE 0 END) AS today
       FROM tasks WHERE status = 'done' GROUP BY project_id`
    )
    .all(now - 24 * 3600_000) as { id: string; done: number; today: number }[];
  for (const r of doneRows) {
    const p = byProject[r.id];
    if (p) Object.assign(p, { tasksDone: r.done, doneToday: r.today });
  }
  const shippedRows = db
    .prepare("SELECT project_id AS id, COUNT(*) AS n FROM features WHERE merged_at > 0 GROUP BY project_id")
    .all() as { id: string; n: number }[];
  for (const r of shippedRows) {
    const p = byProject[r.id];
    if (p) p.featuresShipped = r.n;
  }
  const totals = { tasksDone: 0, doneToday: 0, featuresShipped: 0, byProject };
  for (const p of Object.values(byProject)) {
    totals.tasksDone += p.tasksDone;
    totals.doneToday += p.doneToday;
    totals.featuresShipped += p.featuresShipped;
  }

  return { at: now, projects, tasks, features, totals };
}
