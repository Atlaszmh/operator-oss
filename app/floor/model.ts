// The Floor's pure half: how stream events fold into state, how a timeline op
// reads in plain words, and where everything stands in the scene. No React and
// no DOM, so tests/floor.test.ts can drive it (and the demo) directly.

import type { FloorAct, FloorEvent, FloorFeature, FloorOp, FloorSnapshot, FloorTask } from "@/lib/floor";

// ---------- state ----------

/** What a live turn's worker is doing: recent tool calls + last words. */
export interface Live {
  acts: FloorAct[];
  say: string;
}

export interface FloorState {
  snap: FloorSnapshot | null;
  live: Record<string, Live>;
  ops: FloorOp[];
}

export const EMPTY: FloorState = { snap: null, live: {}, ops: [] };

const ACTS_KEPT = 10;
const OPS_KEPT = 150;

export function apply(s: FloorState, ev: FloorEvent): FloorState {
  switch (ev.type) {
    case "snapshot":
    case "state": {
      // The server's transcript-derived acts replace ours (they're the persisted
      // truth); a task that stopped building simply drops out.
      const live: Record<string, Live> = {};
      for (const t of ev.tasks) {
        if (t.phase !== "building") continue;
        const prev = s.live[t.id];
        live[t.id] = { acts: t.acts ?? prev?.acts ?? [], say: t.say || prev?.say || "" };
      }
      return { snap: ev, live, ops: ev.type === "snapshot" ? ev.ops : s.ops };
    }
    case "act": {
      const cur = s.live[ev.taskId] ?? { acts: [], say: "" };
      const acts = cur.acts.some((a) => a.id === ev.act.id)
        ? cur.acts.map((a) => (a.id === ev.act.id ? ev.act : a))
        : [...cur.acts, ev.act].slice(-ACTS_KEPT);
      return { ...s, live: { ...s.live, [ev.taskId]: { ...cur, acts } } };
    }
    case "act_done": {
      const cur = s.live[ev.taskId];
      if (!cur) return s;
      const acts = cur.acts.map((a) => (a.id === ev.id ? { ...a, done: true, err: ev.err } : a));
      return { ...s, live: { ...s.live, [ev.taskId]: { ...cur, acts } } };
    }
    case "say": {
      const cur = s.live[ev.taskId] ?? { acts: [], say: "" };
      return { ...s, live: { ...s.live, [ev.taskId]: { ...cur, say: ev.text } } };
    }
    case "op":
      return { ...s, ops: [...s.ops, ev.op].slice(-OPS_KEPT) };
  }
}

// ---------- the cast ----------

// Operator's machinery, as people. Each one IS a process in lib/ — the `kinds`
// are the timeline lines that process emits, which is how an op finds its face.
export type StaffId = "otto" | "tess" | "lint" | "stash" | "dot";

export const STAFF: Record<StaffId, { name: string; role: string; about: string; x: number; y: number; kinds: string[] }> = {
  otto: {
    name: "Otto",
    role: "Dispatcher",
    about:
      "Autopilot's scheduler. Walks every approved plan: starts whatever is ready, un-parks what can retry, hands conflicts to a resolver, and pauses the whole floor when the usage window shuts.",
    x: 118,
    y: 750,
    kinds: ["START", "RESUME", "UNPARK", "USAGE-PAUSED", "USAGE-OK", "STALLED", "CHAIN-START", "CHAIN-FAILED", "CONFLICT-HANDOFF", "CLOSED-OUT", "PASS-ERROR"],
  },
  tess: {
    name: "Tess",
    role: "Test rig",
    about: "The first half of the gate: the project's test command, run inside the task's own worktree. A red suite sends the box straight back to its bench.",
    x: 1126,
    y: 166,
    kinds: ["TESTS-START", "TESTS-RED", "NO-WORK", "MAIN-CHECK-START", "MAIN-CHECK-GREEN", "MAIN-CHECK-RED", "MAIN-CHECK-TIMEOUT", "MAIN-CHECK-ERROR"],
  },
  lint: {
    name: "Inspector Lint",
    role: "Reviewer",
    about:
      "The second half of the gate: a separate reviewer agent reads the diff against the task. Pass and the box is merged; fail and the feedback goes back to the agent as its next turn.",
    x: 918,
    y: 292,
    kinds: ["REVIEW-START", "REVIEW-DONE", "REVIEW-ERROR", "GATE-DONE", "GATE-FAIL", "GATE-INCONCLUSIVE", "GATE-THREW", "NO-CHANGES-CLAIM"],
  },
  stash: {
    name: "Stash",
    role: "Git clerk",
    about: "Every automated commit and merge: committing a task's worktree, landing it on its branch, and catching the other branches up afterwards.",
    x: 1198,
    y: 104,
    kinds: ["COMMIT", "MERGE"],
  },
  dot: {
    name: "Dot",
    role: "Dock chief",
    about: "The end of the line: proves the assembled feature branch runs, opens its PR, merges it into the project branch, and waves the truck off.",
    x: 1440,
    y: 104,
    kinds: ["PR-OPENED", "PR-MERGED", "PR-SKIPPED", "PR-FAILED", "SHIP-STEP", "SHIP-FAILED", "SHIPPED", "FEATURE-PARKED"],
  },
};

const STAFF_BY_KIND = new Map<string, StaffId>(
  (Object.keys(STAFF) as StaffId[]).flatMap((id) => STAFF[id].kinds.map((k) => [k, id] as [string, StaffId]))
);

export interface OpLine {
  icon: string;
  text: string;
  who: StaffId | null;
  tone: "ok" | "bad" | "info";
}

/** One timeline op in plain words. `keyOf` turns a task id into "CH-T12". */
export function describeOp(op: FloorOp, keyOf: (taskId?: string) => string): OpLine {
  const k = keyOf(op.taskId);
  const f = op.feature ? `“${op.feature}”` : "a feature";
  const who = STAFF_BY_KIND.get(op.kind) ?? null;
  const line = (icon: string, text: string, tone: OpLine["tone"] = "info"): OpLine => ({ icon, text, who, tone });
  switch (op.kind) {
    case "START":
      return line("🚦", `Dispatched ${k}`);
    case "TURN-START":
      return line("🔨", `${k} — agent clocked in`);
    case "TURN-END": {
      const m = /in ([\d.]+)s → (.+)$/.exec(op.text);
      const dur = m ? fmtDur(Number(m[1]) * 1000) : "";
      return line("⏹", `${k} — turn finished${dur ? ` in ${dur}` : ""}${m ? `, off to ${m[2] === "autopilot gate" ? "inspection" : "your desk"}` : ""}`);
    }
    case "TESTS-START":
      return line("🧪", `Running tests on ${k}`);
    case "TESTS-RED":
      return line("🧪", `Tests RED on ${k} — sent back to the bench`, "bad");
    case "MAIN-CHECK-START":
      return line("🧪", `Full suite running on ${/ (\S+) after /.exec(op.text)?.[1] ?? "main"} after ${op.text.split(" after ").slice(1).join(" after ") || "a ship"}`);
    case "MAIN-CHECK-GREEN":
      return line("🧪", `Full suite green on ${/ (\S+) in /.exec(op.text)?.[1] ?? "main"}`, "ok");
    case "MAIN-CHECK-RED":
      return line("🧪", `Full suite RED on ${/ (\S+) in /.exec(op.text)?.[1] ?? "main"} — ${op.text.split(" — ").pop()}`, "bad");
    case "MAIN-CHECK-TIMEOUT":
      return line("⏱", "The full suite on main ran out of time — not a failure, nothing filed", "bad");
    case "MAIN-CHECK-ERROR":
      return line("⚠", "The full-suite check on main couldn't run", "bad");
    case "NO-WORK":
      return line("📭", `${k} arrived empty — sent back`, "bad");
    case "NO-CHANGES-CLAIM":
      return line("🔍", `${k} says no changes needed — checking the claim`);
    case "REVIEW-START":
      return line("🔍", `Reviewing ${k}`);
    case "REVIEW-DONE":
      return /review pass/.test(op.text) ? line("🔍", `Review passed — ${k}`, "ok") : line("🔍", `Review failed — ${k}`, "bad");
    case "GATE-DONE": {
      const v = /verdict=(\w+)/.exec(op.text)?.[1];
      return v === "pass"
        ? line("✅", `${k} cleared the gate`, "ok")
        : v === "fail"
          ? line("❌", `${k} failed the gate`, "bad")
          : line("❔", `Gate couldn't decide on ${k} — will retry`);
    }
    case "GATE-FAIL":
      return line("↩", `${k} sent back for rework (${/attempt=(\S+)/.exec(op.text)?.[1] ?? "retry"})`, "bad");
    case "GATE-INCONCLUSIVE":
    case "REVIEW-ERROR":
    case "GATE-THREW":
      return line("⚠", `Reviewer couldn't run on ${k} — will retry`, "bad");
    case "COMMIT":
      return line("💾", `Committed ${k}${quoted(op.text)}`);
    case "MERGE": {
      const m = /^(\S+) → (\S+)/.exec(op.text);
      if (op.taskId) return line("📦", `Merged ${k} into ${m?.[2] ?? "its branch"}`, "ok");
      return line("🔀", m ? `Merged ${m[1]} into ${m[2]}` : `Merge ${op.text}`);
    }
    case "PR-OPENED":
      return line("🏷", `PR opened for ${f}`, "ok");
    case "PR-MERGED":
      return line("🏷", `PR for ${f} was merged upstream`, "ok");
    case "PR-SKIPPED":
      return line("🏷", `No PR needed for ${f} — already landed`);
    case "PR-FAILED":
      return line("⚠", `Couldn't open a PR for ${f}`, "bad");
    case "SHIP-STEP":
      // The gate step's label carries the project's whole test command in
      // parentheses — the step is the news, not the command.
      return line("🚛", `Shipping ${f}: ${(op.text.split(" — ")[1] ?? op.text).split(" (")[0].slice(0, 90)}`);
    case "SHIP-FAILED":
      return line("⚠", `Couldn't ship ${f}: ${(op.text.split(" — ")[1] ?? "").slice(0, 110)}`, "bad");
    case "SHIPPED":
      return line("🚚", `Shipped ${f}!`, "ok");
    case "CHAIN-START":
      return line("⛓", `Next in the chain started: ${f}`, "ok");
    case "CHAIN-FAILED":
      return line("⛓", `Couldn't start the next feature: ${f}`, "bad");
    case "USAGE-PAUSED":
      return line("⏸", "Usage window shut — the floor is paused until it resets", "bad");
    case "USAGE-OK":
      return line("▶", "Usage window open again — resuming", "ok");
    case "UNPARK":
      return line("↻", `${k} un-parked — retrying`);
    case "RESUME":
      return line("↻", `${k} resumed after a restart`);
    case "CONFLICT-HANDOFF":
      return line("🧩", `${k} hit a merge conflict — resolver task filed`, "bad");
    case "CLOSED-OUT":
      return line("🧩", `${k} closed out — its resolver landed the work`, "ok");
    case "FEATURE-PARKED":
      return line("🚧", `${f} parked: ${op.text.replace(/^"[^"]*":?\s*/, "").slice(0, 90)}`, "bad");
    case "STALLED":
      return line("🛑", `Stalled — ${f} can't move without you`, "bad");
    default:
      return line("·", `${op.kind} ${op.text}`.slice(0, 110), op.warn ? "bad" : "info");
  }
}

const quoted = (text: string) => {
  const m = /"([^"]*)"/.exec(text);
  return m ? `: ${m[1].slice(0, 60)}` : "";
};

export function fmtDur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d`;
}

// ---------- acts ----------

export type Station = "library" | "terminal" | "comms" | "bench";

/** Where a tool call takes the worker. Keyed on describeToolUse()'s title
 *  glyphs (lib/agents/shared.ts) — the one vocabulary every driver shares. */
export function stationFor(title: string): Station {
  if (/^(📖|🔎)/u.test(title)) return "library";
  if (/^❯/u.test(title)) return "terminal";
  if (/^🔌/u.test(title) || /^⚙ (Web|mcp__|ToolSearch|Skill)/u.test(title)) return "comms";
  return "bench";
}

/** The ship's four steps, in order (lib/featureSync.ts shipFeature). */
export const SHIP_STEPS = ["gate", "merge", "sync", "push"] as const;

/** Which step a SHIP-STEP line announces: `feature="…" merge — Merging into main`. */
export const shipStepOf = (op: FloorOp): string => /"\s+(\w+)\s+—/.exec(op.text)?.[1] ?? "gate";

export const isSubagent = (title: string) => /^🤖/u.test(title) || /^⚙ (Agent|Task)\b/u.test(title);

export const subagentName = (a: FloorAct) =>
  a.title.replace(/^🤖 Subagent:\s*/u, "").replace(/^⚙ (Agent|Task)\s*/u, "") || "sub-agent";

// ---------- scene geometry ----------

export const W = 1500;
export const H = 840;
export const WALL = 92;

export const ZONES = [
  { id: "recv", x: 14, w: 268, name: "RECEIVING", sub: "PENDING" },
  { id: "shop", x: 296, w: 596, name: "WORKSHOP", sub: "IN PROGRESS" },
  { id: "qa", x: 906, w: 268, name: "INSPECTION", sub: "IN REVIEW" },
  { id: "ship", x: 1188, w: 298, name: "SHIPPING", sub: "DONE" },
] as const;

export const STATIONS: Record<Exclude<Station, "bench">, { x: number; w: number; name: string; hint: string }> = {
  library: { x: 316, w: 170, name: "LIBRARY", hint: "reading & searching code" },
  terminal: { x: 510, w: 170, name: "TERMINALS", hint: "running commands" },
  comms: { x: 704, w: 170, name: "COMMS", hint: "web, MCP & other tools" },
};

export const PALLET = { x: 1194, y: 178, w: 286, h: 64, gap: 8, cap: 6 };

// RECEIVING's racks, top to bottom: queue, proposals, on hold. The first two
// are shelved by feature, so each is as tall as its stock and the next starts
// `gap` below it (its name sits in the gap); `bottom` is where the last one
// has to end — the dispatch desk is under it.
export const RECV = { x: 24, w: 252, top: 126, bottom: 708, gap: 32, pad: 6 };
export const TAG_H = 13; // a shelf's name tag
export const ROW_H = 40; // one row of boxes
const PER_ROW = 6;
const MORE_H = 16; // the "+N more features" line

export interface Rack {
  id: "queued" | "proposed" | "hold";
  name: string;
  y: number;
  h: number;
}
/** One feature's shelf in a rack: its tag at (x, y), `rows` rows of boxes under it. */
export interface Shelf {
  id: string;
  y: number;
  rows: number; // 0 = the "+N more features" line, which has no boxes of its own
  featureId: string | null; // null = tasks filed under no feature (or the "+N more" line)
  label: string;
  taskIds: string[];
}

export interface Pos {
  x: number;
  y: number;
  s?: number;
}
export interface Chip {
  id: string;
  x: number;
  y: number;
  label: string;
  title: string;
  taskIds: string[];
}
export interface BenchCell {
  cx: number;
  cy: number;
  task?: FloorTask;
}
export interface WorkerPos {
  task: FloorTask;
  x: number;
  y: number;
  act?: FloorAct; // the call it's showing in its bubble (fresh enough to matter)
  subs: { act: FloorAct; x: number; y: number }[];
  station?: Exclude<Station, "bench">; // set while it is away from its bench
  row?: number; // at a crowded station: 0 = back row, 1 = the row in front
  // At a station, bubbles don't float over each worker — they would cover one
  // another — they stack as one list on the wall above the station. `x`/`y`
  // are this worker's line in SCENE coordinates (fixed to the station, so it
  // doesn't fly around while the worker walks over); `tagged` prefixes its
  // task number when it shares the list; `more` turns the line into "+N more";
  // null hides it (it's behind that "+N more").
  bubble?: { x: number; y: number; tagged: boolean; more?: number } | null;
}
export type FeatureStatus = "plan" | "queued" | "building" | "landed" | "pr" | "parked" | "shipped";
export interface PalletPos {
  f: FloorFeature;
  x: number;
  y: number;
  status: FeatureStatus;
}
export interface Scene {
  boxes: Map<string, Pos>; // tasks that are drawn (the rest sit behind a +N chip)
  racks: Rack[];
  shelves: Shelf[];
  benches: BenchCell[];
  workers: WorkerPos[];
  pallets: PalletPos[];
  quietFeatures: FloorFeature[]; // live features that didn't get a pallet
  chips: Chip[];
  stage: Map<string, "tests" | "review">; // which half of the gate a reviewed box is in
  shipStep: Map<string, string>; // feature NAME → the ship step it is on right now
}

export function featureStatus(f: FloorFeature): FeatureStatus {
  if (f.shippedAt) return "shipped";
  if (f.note) return "parked";
  if (f.prUrl) return "pr";
  if (f.total > 0 && f.done >= f.total) return "landed";
  if (f.running > 0 || f.done > 0 || f.awaiting > 0 || f.blocked > 0) return "building";
  if (f.total === 0 && f.suggested > 0) return "plan";
  return "queued";
}

export const FEATURE_STATUS_LABEL: Record<FeatureStatus, string> = {
  plan: "plan awaiting approval",
  queued: "queued",
  building: "being built",
  landed: "all landed — finishing",
  pr: "PR open",
  parked: "needs attention",
  shipped: "shipped",
};

const grid = (x0: number, y0: number, cols: number, dx: number, dy: number, s?: number) => (i: number): Pos => ({
  x: x0 + (i % cols) * dx,
  y: y0 + Math.floor(i / cols) * dy,
  s,
});

/** Stable small number from an id — spreads workers along a station. */
const hash = (id: string) => {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h;
};

// A worker walks to the station for a call and lingers this long after it
// returns — most calls finish in well under a second, and a worker that
// teleports home between every `grep` reads as jitter, not work.
const DWELL_MS = 3500;
const BENCH_CAP = 12;
// A station's bubble list: this many lines fit between the workers' heads and
// the top of the wall; past that the last line reads "+N more".
const STATION_LINES = 5;
const STATION_LINE_H = 17;
const STATION_ROW_DY = 26;

export function layoutScene(tasks: FloorTask[], features: FloorFeature[], live: Record<string, Live>, ops: FloorOp[], now: number): Scene {
  const boxes = new Map<string, Pos>();
  const chips: Chip[] = [];
  const by = (...phases: FloorTask["phase"][]) => tasks.filter((t) => phases.includes(t.phase));

  // Fill an area's slots; past the cap, the last slot becomes a "+N" chip that
  // opens the whole list in the side panel.
  const fill = (id: string, title: string, list: FloorTask[], cap: number, at: (i: number) => Pos) => {
    const shown = list.length > cap ? cap - 1 : list.length;
    list.slice(0, shown).forEach((t, i) => boxes.set(t.id, at(i)));
    if (list.length > shown) {
      const p = at(cap - 1);
      chips.push({ id, x: p.x, y: p.y, label: `+${list.length - shown}`, title, taskIds: list.map((t) => t.id) });
    }
  };

  // Which half of the gate each reviewed task is in — the latest phase line wins.
  const stage = new Map<string, "tests" | "review">();
  for (const op of ops) {
    if (!op.taskId) continue;
    if (op.kind === "TESTS-START" || op.kind === "TURN-END") stage.set(op.taskId, "tests");
    else if (op.kind === "REVIEW-START") stage.set(op.taskId, "review");
  }
  for (const t of tasks) if (t.testingSince) stage.set(t.id, "tests");

  // Which features are mid-ship, and on which step. The server knows (lib/
  // liveWork.ts); guessing from the timeline called a long gate suite a stall.
  const shipStep = new Map(features.filter((f) => f.shipStep).map((f) => [f.name, f.shipStep]));

  // RECEIVING — the queue and the proposals each get a shelf per feature, in
  // plan order, with the tasks filed under no feature on a last shelf of their
  // own. Within a shelf, boxes stand in task-number order.
  type Group = { featureId: string | null; label: string; tasks: FloorTask[] };
  const planOrder = new Map(features.map((f, i) => [f.id, { i, name: f.name }]));
  const seq = (t: FloorTask) => Number(/(\d+)$/.exec(t.key)?.[1] ?? 0);
  const shelved = (list: FloorTask[]): Group[] => {
    const groups = new Map<string, Group>();
    for (const t of [...list].sort((a, b) => seq(a) - seq(b) || a.id.localeCompare(b.id))) {
      const f = t.featureId ? planOrder.get(t.featureId) : undefined;
      const key = f ? t.featureId! : "";
      if (!groups.has(key)) groups.set(key, { featureId: key || null, label: f?.name ?? "No feature", tasks: [] });
      groups.get(key)!.tasks.push(t);
    }
    const at = (g: Group) => (g.featureId ? planOrder.get(g.featureId)!.i : Infinity);
    return [...groups.values()].sort((a, b) => at(a) - at(b));
  };
  const need = (groups: Group[]) =>
    Math.max(ROW_H, groups.reduce((h, g) => h + TAG_H + Math.ceil(g.tasks.length / PER_ROW) * ROW_H, 0));

  const racks: Rack[] = [];
  const shelves: Shelf[] = [];
  // Lay a rack's shelves into `budget` px from `y0`; returns the height used.
  // Every feature gets one row before anyone gets a second; features that
  // don't fit at all fold into a "+N more features" line.
  const shelve = (rack: Rack["id"], name: string, what: string, groups: Group[], y0: number, budget: number): number => {
    const unit = TAG_H + ROW_H;
    const shown = groups.length * unit <= budget ? groups.length : Math.max(0, Math.floor((budget - MORE_H) / unit));
    let spare = budget - shown * unit - (shown < groups.length ? MORE_H : 0);
    let y = y0;
    for (const g of groups.slice(0, shown)) {
      let rows = 1;
      while (rows * PER_ROW < g.tasks.length && spare >= ROW_H) {
        rows++;
        spare -= ROW_H;
      }
      const id = `${rack}:${g.featureId ?? "loose"}`;
      shelves.push({ id, y, rows, featureId: g.featureId, label: g.label, taskIds: g.tasks.map((t) => t.id) });
      fill(id, `${g.label} — ${what}`, g.tasks, rows * PER_ROW, grid(RECV.x + RECV.pad, y + TAG_H + RECV.pad, PER_ROW, 40, ROW_H));
      y += TAG_H + rows * ROW_H;
    }
    if (shown < groups.length) {
      const rest = groups.slice(shown).flatMap((g) => g.tasks);
      const n = groups.length - shown;
      const label = `+${n} more feature${n === 1 ? "" : "s"} · ${rest.length} task${rest.length === 1 ? "" : "s"}`;
      shelves.push({ id: `${rack}:more`, y, rows: 0, featureId: null, label, taskIds: rest.map((t) => t.id) });
      y += MORE_H;
    }
    const used = Math.max(ROW_H, y - y0);
    racks.push({ id: rack, name, y: y0, h: used + RECV.pad });
    return used;
  };

  // The two racks share one column of floor. Each takes what it needs; when
  // that's more than there is, each is good for half and the rest goes to
  // whichever needs it.
  const HOLD_H = ROW_H + RECV.pad;
  const room = RECV.bottom - RECV.top - 2 * RECV.gap - 2 * RECV.pad - HOLD_H;
  const queue = shelved(by("queued"));
  const proposals = shelved(by("proposed"));
  const qNeed = need(queue);
  const qRoom = qNeed + need(proposals) <= room || qNeed <= room / 2 ? qNeed : Math.max(room / 2, room - need(proposals));
  const qUsed = shelve("queued", "QUEUE", "queued", queue, RECV.top, qRoom);
  const pTop = RECV.top + qUsed + RECV.pad + RECV.gap;
  const pUsed = shelve("proposed", "PROPOSALS", "proposed, awaiting approval", proposals, pTop, room - qUsed);
  const hTop = pTop + pUsed + RECV.pad + RECV.gap;
  racks.push({ id: "hold", name: "ON HOLD", y: hTop, h: HOLD_H });
  fill("hold", "On hold", by("hold"), PER_ROW, grid(RECV.x + RECV.pad, hTop + RECV.pad, PER_ROW, 40, ROW_H));

  // WORKSHOP — one bench per task with a turn live (or idling between turns).
  const atBench = [...by("building"), ...by("idle")].sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
  const benched = atBench.slice(0, BENCH_CAP);
  const cols = benched.length <= 6 ? 3 : 4;
  const rows = cols === 3 ? 2 : 3;
  const cellW = 596 / cols;
  const top = 176;
  const cellH = (H - 18 - top) / rows;
  const benches: BenchCell[] = [];
  const workers: WorkerPos[] = [];
  const away: Record<Exclude<Station, "bench">, WorkerPos[]> = { library: [], terminal: [], comms: [] };
  for (let i = 0; i < cols * rows; i++) {
    const cx = 296 + cellW * ((i % cols) + 0.5);
    const cy = top + cellH * (Math.floor(i / cols) + 0.5);
    const task = benched[i];
    benches.push({ cx, cy, task });
    if (!task) continue;
    boxes.set(task.id, { x: cx - 4, y: cy - 30 });
    if (task.phase !== "building") continue;
    const acts = live[task.id]?.acts ?? [];
    const last = [...acts].reverse().find((a) => !isSubagent(a.title));
    const fresh = last && (!last.done || now - last.at < DWELL_MS) ? last : undefined;
    const st = fresh && !task.asking ? stationFor(fresh.title) : "bench";
    const subs = acts
      .filter((a) => isSubagent(a.title) && !a.done)
      .slice(0, 4)
      .map((act, j) => ({ act, x: cx - 26 + j * 26, y: cy + 40 }));
    if (st === "bench") workers.push({ task, x: cx - 70, y: cy - 24, act: fresh, subs });
    else away[st].push({ task, x: 0, y: 0, act: fresh, subs });
  }

  // Everyone at a station gets a spot of their own. Each worker prefers a slot
  // derived from its id and takes the next free one if that's occupied, so two
  // can never stand on top of each other and nobody shuffles sideways just
  // because someone else left. Up to five stand in a row; more than that and
  // they close up into two staggered rows.
  for (const key of Object.keys(away) as (keyof typeof away)[]) {
    const group = away[key].sort((a, b) => a.task.id.localeCompare(b.task.id));
    if (!group.length) continue;
    const crowded = group.length > 5;
    const perRow = crowded ? 6 : 5;
    const slots = crowded ? 12 : 5; // BENCH_CAP workers at most, so 12 always fits
    const gap = crowded ? 25 : 32;
    const taken = new Set<number>();
    const placed = group
      .map((w) => {
        let s = hash(w.task.id) % slots;
        while (taken.has(s)) s = (s + 1) % slots;
        taken.add(s);
        return { w, s };
      })
      .sort((a, b) => a.s - b.s);
    // The bubble list reads top-to-bottom in the order the workers stand
    // left-to-right, anchored to the station's left edge.
    const lines = Math.min(placed.length, STATION_LINES);
    const overflow = placed.length - lines;
    placed.forEach(({ w, s }, i) => {
      const row = Math.floor(s / perRow);
      w.x = STATIONS[key].x + 5 + (s % perRow) * gap + (row ? 10 : 0);
      w.y = WALL + 2 + row * STATION_ROW_DY;
      w.row = row;
      w.station = key;
      const at = (line: number) => ({ x: STATIONS[key].x + 3, y: WALL - 19 - (lines - 1 - line) * STATION_LINE_H });
      if (i < lines - (overflow ? 1 : 0)) w.bubble = { ...at(i), tagged: placed.length > 1 };
      else if (i === lines - 1) w.bubble = { ...at(i), tagged: false, more: overflow + 1 };
      else w.bubble = null;
      workers.push(w);
    });
  }
  if (atBench.length > BENCH_CAP)
    chips.push({ id: "bench", x: 842, y: 132, label: `+${atBench.length - BENCH_CAP}`, title: "Also at work", taskIds: atBench.map((t) => t.id) });

  // INSPECTION
  const review = by("review");
  fill("tests", "At the test rig", review.filter((t) => stage.get(t.id) !== "review"), 8, grid(928, 152, 4, 46, 42));
  fill("review", "With the reviewer", review.filter((t) => stage.get(t.id) === "review"), 8, grid(972, 300, 4, 46, 42));
  fill("parked", "Parked — autopilot will retry these by itself", by("parked"), 5, grid(926, 420, 5, 46, 42));
  fill("needs", "Your desk — waiting on you", by("needs_you"), 25, grid(926, 536, 5, 46, 44));

  // SHIPPING — a pallet per live feature, busiest first.
  const liveFeatures = features.filter((f) => !f.archived && !f.shippedAt);
  const heat = (f: FloorFeature) => f.running * 100 + (f.awaiting + f.blocked) * 50 + (f.prUrl ? 40 : 0) + (f.done > 0 ? 10 : 0) + (f.total > 0 ? 2 : 0);
  const ranked = liveFeatures.map((f, i) => ({ f, i })).sort((a, b) => heat(b.f) - heat(a.f) || a.i - b.i);
  const pallets: PalletPos[] = ranked
    .slice(0, PALLET.cap)
    .map(({ f }, i) => ({ f, x: PALLET.x, y: PALLET.y + i * (PALLET.h + PALLET.gap), status: featureStatus(f) }));
  const quietFeatures = ranked.slice(PALLET.cap).map((r) => r.f);

  // Finished boxes ride on their feature's pallet while it's on the floor;
  // everything else stacks by the dock door.
  const palletOf = new Map(pallets.map((p) => [p.f.id, p]));
  const onPallet = new Map<string, number>();
  const outbound: FloorTask[] = [];
  for (const t of by("done")) {
    const p = t.featureId ? palletOf.get(t.featureId) : undefined;
    const n = p ? (onPallet.get(p.f.id) ?? 0) : 0;
    if (p && n < 4) {
      onPallet.set(p.f.id, n + 1);
      boxes.set(t.id, { x: p.x + PALLET.w - 36 - n * 25, y: p.y + 30, s: 0.62 });
    } else if (!p) outbound.push(t);
  }
  outbound.sort((a, b) => b.since - a.since || a.id.localeCompare(b.id)); // newest by the door
  fill("outbound", "Recently finished", outbound, 18, grid(1200, 672, 6, 46, 37, 0.9));

  return { boxes, racks, shelves, benches, workers, pallets, quietFeatures, chips, stage, shipStep };
}
