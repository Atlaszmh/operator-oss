// A simulated shift for the Floor — the same FloorEvent stream GET /api/floor
// sends, generated in the browser. An idle fleet is an empty building, so this
// is how you see the place working without spending a token (and how the scene
// gets exercised end to end in tests/floor.test.ts). Nothing here touches the
// server; every id starts with "demo-".

import type { FloorAct, FloorEvent, FloorFeature, FloorOp, FloorProject, FloorSnapshot, FloorTask } from "@/lib/floor";

const PROJECTS: FloorProject[] = [
  { id: "demo-kite", key: "KITE", name: "Paper Kite", icon: "🪁", color: "#f5a623" },
  { id: "demo-tide", key: "TIDE", name: "Tidewater", icon: "🌊", color: "#38d39f" },
  { id: "demo-lamp", key: "LAMP", name: "Lanternfish", icon: "🐟", color: "#b98cff" },
];

const PLANS: { name: string; description: string; tasks: string[] }[] = [
  { name: "Offline mode", description: "Notes keep working with no connection and sync when it returns.", tasks: ["Queue writes while offline", "Merge notes without conflicts", "Sync status indicator", "Retry with backoff"] },
  { name: "Tide table import", description: "Pull harbour tide tables nightly and chart them per station.", tasks: ["Station list endpoint", "Nightly import job", "Tide chart component", "Low-tide alerts"] },
  { name: "Leaderboards", description: "Weekly and all-time rankings, with a friends-only view.", tasks: ["Score submission endpoint", "Weekly reset job", "Friends filter", "Leaderboard screen", "Anti-cheat sanity checks"] },
  { name: "Onboarding tour", description: "A three-step first-run tour that can be skipped and replayed.", tasks: ["Tour step engine", "Highlight overlay", "Replay from settings"] },
  { name: "Receipt scanner", description: "Photograph a receipt, get line items and a total.", tasks: ["Camera capture flow", "Line-item parser", "Totals reconciliation", "Manual correction UI"] },
  { name: "Depth map export", description: "Export a dive's depth profile as CSV and GPX.", tasks: ["CSV exporter", "GPX exporter", "Export sheet UI"] },
];

const IDEAS = ["Haptics on catch", "Compress photo uploads", "Keyboard shortcuts sheet", "Trim cold-start time", "Empty-state illustrations"];

// Titles in describeToolUse()'s vocabulary, so the demo walks workers to the
// same stations real tool calls do.
const ACTS: [string, string][] = [
  ["📖 Read store.ts", "src/lib/store.ts"],
  ["🔎 Grep useSync", '{"pattern":"useSync","glob":"src/**/*.ts"}'],
  ["❯ npm test -- sync", "npm test -- sync"],
  ["✎ Edit sync.ts", "src/lib/sync.ts"],
  ["✎ Write queue.test.ts", "tests/queue.test.ts"],
  ["❯ git status --short", "git status --short"],
  ["🔎 Glob src/**/*.tsx", "src/**/*.tsx"],
  ["⚙ WebFetch", '{"url":"https://developer.mozilla.org/docs/Web/API/Background_Synchronization_API"}'],
  ["☑ Updated todos", ""],
  ["📖 Read README.md", "README.md"],
  ["❯ npx tsc --noEmit", "npx tsc --noEmit"],
  ["✎ Edit route.ts", "src/app/api/route.ts"],
  ["📖 Read schema.sql", "db/schema.sql"],
  ["❯ npm run lint", "npm run lint"],
];
const SUBS = ["Map the call sites", "Hunt the flaky test", "Audit error handling", "Survey similar components"];
const SAYS = [
  "The queue has to survive a reload, so I'm persisting it first.",
  "Tests are green locally — tightening the edge cases now.",
  "Found the existing helper; reusing it instead of writing a second one.",
  "That type was wider than it needed to be. Narrowing it.",
  "One more pass over the error paths, then I'm done.",
];

const DONE_KEPT = 40;

interface Sim {
  left: number; // ticks left in the current step
  stage: number; // review: 0 arriving · 1 tests · 2 reviewer
  cur: string | null; // open tool call
  sub: { id: string; left: number } | null;
  askLeft: number;
  asked: boolean;
}

const pick = <T,>(xs: T[]): T => xs[Math.floor(Math.random() * xs.length)];
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** The simulation, steppable by hand (tests) — startDemo() below runs it on a timer. */
/** `crowd` is how many benches the demo keeps busy at once (the page's `?demo=N`). */
export function createDemo(emit: (ev: FloorEvent) => void, crowd = 4) {
  const tasks: FloorTask[] = [];
  const sim = new Map<string, Sim>();
  const features: (FloorFeature & { ship: number })[] = [];
  const totals = { tasksDone: 1284, doneToday: 0, featuresShipped: 97 };
  let nTask = 0;
  let nFeature = 0;
  let nOp = 0;
  let nAct = 0;
  let warm: FloorOp[] | null = [];

  const op = (kind: string, text: string, extra: { taskId?: string; feature?: string } = {}) => {
    const o: FloorOp = { id: ++nOp, at: Date.now(), kind, text, warn: false, ...extra };
    if (warm) warm.push(o);
    else emit({ type: "op", op: o });
  };
  const send = (ev: FloorEvent) => {
    if (!warm) emit(ev);
  };

  const addTask = (f: FloorFeature, title: string, phase: FloorTask["phase"]): FloorTask => {
    const p = PROJECTS.find((x) => x.id === f.projectId)!;
    const t: FloorTask = {
      id: `demo-t${++nTask}`,
      key: `${p.key}-T${nTask}`,
      projectId: p.id,
      featureId: f.id,
      title,
      description: `${title} — part of “${f.name}”. ${f.description}`,
      priority: pick(["hi", "med", "med", "lo"] as const),
      status: "not_started",
      phase,
      asking: false,
      agent: "claude",
      model: pick(["sonnet", "sonnet", "opus", "haiku"]),
      outcome: "",
      blocked: "",
      retryAt: 0,
      attempts: 0,
      merged: false,
      prUrl: "",
      since: Date.now(),
      testingSince: 0,
    };
    tasks.push(t);
    sim.set(t.id, { left: 0, stage: 0, cur: null, sub: null, askLeft: 0, asked: false });
    return t;
  };

  const addFeature = (plan: { name: string; description: string; tasks: string[] }, phase: FloorTask["phase"], autopilot: boolean) => {
    const p = PROJECTS[nFeature % PROJECTS.length];
    const f: FloorFeature & { ship: number } = {
      id: `demo-f${++nFeature}`,
      key: `${p.key}-F${nFeature}`,
      projectId: p.id,
      name: plan.name,
      description: plan.description,
      context: `${plan.description}\n\nShared rules for every task in this feature live here — the agents all read it.`,
      color: "",
      branch: `feature/${slug(plan.name)}`,
      prUrl: "",
      autopilot,
      shippedAt: 0,
      archived: false,
      note: "",
      total: 0,
      done: 0,
      merged: 0,
      running: 0,
      suggested: 0,
      awaiting: 0,
      blocked: 0,
      testingSince: 0,
      shipStep: "",
      shipStepSince: 0,
      ship: 0,
    };
    features.push(f);
    for (const title of plan.tasks) addTask(f, title, phase);
    return f;
  };

  // The next plan in rotation that isn't already on the floor — the timeline
  // names features, so two live ones must not share a name.
  const planNext = () => {
    const live = new Set(features.filter((f) => !f.shippedAt).map((f) => f.name));
    const from = (nFeature - 1 + PLANS.length) % PLANS.length;
    const plan = Array.from({ length: PLANS.length }, (_, i) => PLANS[(from + i) % PLANS.length]).find((p) => !live.has(p.name));
    return addFeature(plan ?? { ...PLANS[from], name: `${PLANS[from].name} ${nFeature + 1}` }, "queued", true);
  };

  const snapshot = (): FloorSnapshot => {
    for (const f of features) {
      const mine = tasks.filter((t) => t.featureId === f.id);
      f.total = mine.filter((t) => t.phase !== "proposed").length;
      f.done = f.merged = mine.filter((t) => t.phase === "done").length;
      f.running = mine.filter((t) => t.phase === "building").length;
      f.suggested = mine.filter((t) => t.phase === "proposed").length;
      f.awaiting = mine.filter((t) => t.phase === "needs_you").length;
      f.blocked = mine.filter((t) => t.phase === "parked").length;
    }
    return {
      at: Date.now(),
      projects: PROJECTS,
      tasks: tasks.map((t) => ({ ...t })),
      features: features.map(({ ship: _ship, ...f }) => f),
      totals: { ...totals },
    };
  };

  const act = (t: FloorTask, title: string, detail: string): string => {
    const a: FloorAct = { id: `demo-a${++nAct}`, title, detail, done: false, err: false, at: Date.now() };
    send({ type: "act", taskId: t.id, act: a });
    return a.id;
  };

  const startTurn = (t: FloorTask, ticks: number) => {
    Object.assign(t, { phase: "building", status: "in_progress", since: Date.now(), blocked: "", retryAt: 0 });
    Object.assign(sim.get(t.id)!, { left: ticks, cur: null, sub: null, askLeft: 0 });
    op("TURN-START", `task=${t.id} gen=1 ${t.attempts ? "resume" : "fresh"} agent=claude`, { taskId: t.id });
  };

  const land = (t: FloorTask, f: FloorFeature) => {
    op("COMMIT", `task=${t.id} "${t.title}"`, { taskId: t.id });
    op("MERGE", `orch/${t.id} → ${f.branch}`, { taskId: t.id });
    Object.assign(t, { phase: "done", status: "done", merged: true, since: Date.now(), blocked: "", outcome: `${t.title} is in and covered by tests.` });
    totals.tasksDone++;
    totals.doneToday++;
  };

  const rework = (t: FloorTask) => {
    t.attempts++;
    op("GATE-FAIL", `task=${t.id} attempt=${t.attempts}/3 — sending feedback turn`, { taskId: t.id });
    startTurn(t, 6 + Math.floor(Math.random() * 5));
  };

  function stepBuilding(t: FloorTask, s: Sim) {
    if (s.askLeft > 0) {
      if (--s.askLeft === 0) {
        t.asking = false;
        send({ type: "say", taskId: t.id, text: "Got the answer — carrying on." });
      }
      return;
    }
    if (s.cur) {
      send({ type: "act_done", taskId: t.id, id: s.cur, err: false });
      s.cur = null;
    }
    if (s.sub && --s.sub.left <= 0) {
      send({ type: "act_done", taskId: t.id, id: s.sub.id, err: false });
      s.sub = null;
    }
    if (--s.left <= 0) {
      if (s.sub) send({ type: "act_done", taskId: t.id, id: s.sub.id, err: false });
      s.sub = null;
      op("TURN-END", `task=${t.id} gen=1 in ${(40 + Math.random() * 300).toFixed(1)}s → autopilot gate`, { taskId: t.id });
      Object.assign(t, { phase: "review", since: Date.now() });
      Object.assign(s, { stage: 0, left: 0 });
      return;
    }
    const r = Math.random();
    if (r < 0.12 && !s.sub) s.sub = { id: act(t, `🤖 Subagent: ${pick(SUBS)}`, "Look through the codebase and report back what you find."), left: 4 };
    else if (r < 0.135 && !s.asked) {
      s.asked = true;
      s.askLeft = 5;
      t.asking = true;
      send({ type: "say", taskId: t.id, text: "Two ways to do this — which do you prefer?" });
    } else if (r < 0.86) s.cur = act(t, ...pick(ACTS));
    else send({ type: "say", taskId: t.id, text: pick(SAYS) });
  }

  function stepReview(t: FloorTask, s: Sim, f: FloorFeature) {
    if (s.stage === 0) {
      op("TESTS-START", `task=${t.id} npm test`, { taskId: t.id });
      t.testingSince = Date.now();
      Object.assign(s, { stage: 1, left: 4 });
    } else if (--s.left > 0) {
      return;
    } else if (s.stage === 1) {
      t.testingSince = 0;
      if (Math.random() < 0.12 && t.attempts < 2) {
        op("TESTS-RED", `task=${t.id} red in 41.3s — review skipped, feedback goes back to the task`, { taskId: t.id });
        return rework(t);
      }
      op("REVIEW-START", `task=${t.id} tests green in 38.2s`, { taskId: t.id });
      Object.assign(s, { stage: 2, left: 6 });
    } else {
      const r = Math.random();
      if (r < 0.14 && t.attempts < 2) {
        op("REVIEW-DONE", `task=${t.id} tests green in 38.2s, review fail in 212.0s`, { taskId: t.id });
        op("GATE-DONE", `task=${t.id} verdict=fail in 250.2s`, { taskId: t.id });
        return rework(t);
      }
      if (r < 0.2) {
        op("GATE-INCONCLUSIVE", `task=${t.id} (no attempt charged, will retry): The review could not run`, { taskId: t.id });
        Object.assign(t, { phase: "parked", since: Date.now(), retryAt: Date.now() + 600_000, blocked: "The reviewer hit a usage limit. Autopilot will try again by itself in 10 minutes." });
        s.left = 6;
        return;
      }
      op("REVIEW-DONE", `task=${t.id} tests green in 38.2s, review pass in 187.5s`, { taskId: t.id });
      op("GATE-DONE", `task=${t.id} verdict=pass in 225.7s`, { taskId: t.id });
      if (r < 0.28) {
        Object.assign(t, { phase: "needs_you", since: Date.now(), blocked: "✓ The gate PASSED, but this one changes the data model — have a look before it merges." });
        s.left = 8;
        return;
      }
      land(t, f);
    }
  }

  // The tail of a feature: gate the assembled branch, open the PR, merge, catch
  // the others up, ship — one step every other tick.
  function stepShip(f: FloorFeature & { ship: number }) {
    f.ship++;
    const at = (n: number) => f.ship === n * 2 - 1;
    const stepTo = (step: string) => Object.assign(f, { shipStep: step, shipStepSince: Date.now(), testingSince: step === "gate" ? Date.now() : 0 });
    if (at(1)) {
      op("SHIP-STEP", `feature="${f.name}" gate — Checking ${f.branch} runs (npm test)`, { feature: f.name });
      stepTo("gate");
    } else if (at(2)) {
      f.prUrl = "#demo";
      op("PR-OPENED", `feature="${f.name}" https://github.com/demo/${slug(f.name)}/pull/${10 + nFeature}`, { feature: f.name });
    } else if (at(3)) {
      op("SHIP-STEP", `feature="${f.name}" merge — Merging into main`, { feature: f.name });
      stepTo("merge");
      op("MERGE", `${f.branch} → main`);
    } else if (at(4)) {
      op("SHIP-STEP", `feature="${f.name}" sync — Catching up the other feature branches`, { feature: f.name });
      stepTo("sync");
    } else if (at(5)) {
      Object.assign(f, { shippedAt: Date.now(), archived: true, shipStep: "" });
      totals.featuresShipped++;
      op("SHIPPED", `feature="${f.name}" into main in 96.4s`, { feature: f.name });
      const next = planNext();
      op("CHAIN-START", `feature="${next.name}"`, { feature: next.name });
    }
  }

  function tick() {
    // Keep the queue from running dry between ships, so there's always a bench in use.
    const armed = features.filter((f) => f.autopilot && !f.shippedAt);
    if (armed.length < (crowd > 4 ? 6 : 4) && tasks.filter((t) => t.phase === "queued").length < Math.max(2, crowd / 2)) planNext();
    for (const f of features) {
      if (!f.autopilot || f.shippedAt) continue;
      const mine = tasks.filter((t) => t.featureId === f.id);
      if (mine.length && mine.every((t) => t.phase === "done")) stepShip(f);
    }
    for (const t of tasks) {
      if (tasks.filter((x) => x.phase === "building").length >= crowd) break;
      const f = features.find((x) => x.id === t.featureId);
      if (t.phase !== "queued" || !f?.autopilot) continue;
      op("START", `task=${t.id} "${t.title}" model=${t.model} feature="${f.name}"`, { taskId: t.id, feature: f.name });
      startTurn(t, 12 + Math.floor(Math.random() * 12));
    }
    for (const t of [...tasks]) {
      const s = sim.get(t.id)!;
      const f = features.find((x) => x.id === t.featureId)!;
      if (t.phase === "building") stepBuilding(t, s);
      else if (t.phase === "review") stepReview(t, s, f);
      else if (t.phase === "parked" && --s.left <= 0) {
        op("UNPARK", `task=${t.id} — backoff elapsed, retrying`, { taskId: t.id });
        Object.assign(t, { phase: "review", since: Date.now(), blocked: "", retryAt: 0 });
        s.stage = 0;
      } else if (t.phase === "needs_you" && --s.left <= 0) land(t, f); // the demo answers itself
    }
    // Keep the building from filling up: old finished boxes and long-gone
    // features leave, exactly as the real snapshot only carries the recent ones.
    const done = tasks.filter((t) => t.phase === "done");
    for (const t of done.slice(0, Math.max(0, done.length - DONE_KEPT))) {
      tasks.splice(tasks.indexOf(t), 1);
      sim.delete(t.id);
    }
    const shipped = features.filter((f) => f.shippedAt);
    for (const f of shipped.slice(0, Math.max(0, shipped.length - 5))) features.splice(features.indexOf(f), 1);
    send({ type: "state", ...snapshot() });
  }

  // Open mid-shift: two plans on the floor, a plan and a tray of ideas nobody
  // approved yet, one thing on hold — then run a few silent ticks so benches
  // are already busy.
  addFeature(PLANS[0], "queued", true);
  addFeature(PLANS[1], "queued", true);
  addFeature({ name: "Dark mode", description: "A dark theme that follows the system setting.", tasks: ["Theme tokens", "Dark palette", "Follow the system setting"] }, "proposed", false);
  const ideas = addFeature({ name: "Polish backlog", description: "Small things agents noticed along the way.", tasks: IDEAS }, "proposed", false);
  Object.assign(addTask(ideas, "Migrate to the new router", "hold"), { status: "on_hold" });
  for (let i = 0; i < 9; i++) tick();
  const ops = warm;
  warm = null;
  emit({ type: "snapshot", ...snapshot(), ops });

  return { tick, snapshot };
}

/** Run the demo on a timer. Returns the stop function. */
export function startDemo(emit: (ev: FloorEvent) => void, tickMs = 1100, crowd = 4): () => void {
  const demo = createDemo(emit, crowd);
  const iv = setInterval(demo.tick, tickMs);
  return () => clearInterval(iv);
}
