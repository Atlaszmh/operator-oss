import { describe, it, expect } from "vitest";
import { floorPhase, parseTrace, type FloorEvent, type FloorFeature, type FloorTask, type PhaseInput } from "@/lib/floor";
import { trace, recentTraces, subscribeTrace } from "@/lib/trace";
import { shipEnded, shipNow, shipStepStarted, testingSince, whileTesting } from "@/lib/liveWork";
import { EMPTY, RECV, TAG_H, WALL, apply, describeOp, layoutScene, stationFor, isSubagent, type FloorState } from "@/app/floor/model";
import { createDemo } from "@/app/floor/demo";

const row = (over: Partial<PhaseInput> = {}): PhaseInput => ({
  suggested: 0, status: "in_progress", started: 1, running: 0, awaiting_input: 0, blocked_reason: "", gate_retry_at: 0, ...over,
});

describe("floorPhase", () => {
  it("places a task by the same facts the scheduler reads", () => {
    expect(floorPhase(row({ suggested: 1, status: "not_started", started: 0 }), false, false)).toBe("proposed");
    expect(floorPhase(row({ status: "not_started", started: 0 }), false, true)).toBe("queued");
    expect(floorPhase(row({ status: "on_hold" }), false, true)).toBe("hold");
    expect(floorPhase(row({ running: 1 }), false, true)).toBe("building");
    // The row's `running` lags a launch; the live-turn registry doesn't.
    expect(floorPhase(row(), true, true)).toBe("building");
    expect(floorPhase(row({ awaiting_input: 1 }), false, false)).toBe("needs_you");
    expect(floorPhase(row({ blocked_reason: "gate failed 3 times" }), false, true)).toBe("needs_you");
    expect(floorPhase(row({ blocked_reason: "reviewer outage", gate_retry_at: 123 }), false, true)).toBe("parked");
    expect(floorPhase(row({ status: "done" }), false, true)).toBe("done");
  });

  it("only calls a settled task 'in review' when autopilot is driving its feature", () => {
    expect(floorPhase(row(), false, true)).toBe("review");
    expect(floorPhase(row(), false, false)).toBe("idle");
  });
});

describe("the timeline as floor ops", () => {
  const line = (msg: string) => ({ id: 1, at: 0, scope: "autopilot", msg, warn: false });

  it("pulls the task and feature out of real timeline lines", () => {
    expect(parseTrace(line('START task=abc_1-Z "Add scoring" model=sonnet feature="Leaderboards"'))).toMatchObject({
      kind: "START", taskId: "abc_1-Z", feature: "Leaderboards",
    });
    // git's MERGE names the task's branch, not its id.
    expect(parseTrace(line("MERGE orch/abc_1-Z → feature/leaderboards"))).toMatchObject({ kind: "MERGE", taskId: "abc_1-Z" });
    expect(parseTrace(line("MERGE feature/leaderboards → main"))?.taskId).toBeUndefined();
    expect(parseTrace(line('FEATURE-PARKED "Leaderboards": could not ship'))?.feature).toBe("Leaderboards");
  });

  it("drops bookkeeping, and STALLED's indented per-member lines", () => {
    expect(parseTrace(line("WAKE turn_end task=a project=p"))).toBeNull();
    expect(parseTrace(line('STATE feature="x" 3 members: 1 done'))).toBeNull();
    expect(parseTrace(line("MERGED task=a into main in 1.2s"))).toBeNull();
    expect(parseTrace(line('  task=a "title" NEEDS-YOU: something'))).toBeNull();
  });

  it("trace() feeds the ring and its subscribers", () => {
    const seen: string[] = [];
    const off = subscribeTrace((l) => seen.push(l.msg));
    trace("test", "REVIEW-START task=ring-1");
    off();
    trace("test", "REVIEW-START task=ring-2");
    expect(seen).toEqual(["REVIEW-START task=ring-1"]);
    expect(recentTraces().slice(-2).map((l) => l.msg)).toEqual(["REVIEW-START task=ring-1", "REVIEW-START task=ring-2"]);
  });

  it("reads in plain words, with the right staff member attached", () => {
    const d = describeOp({ id: 1, at: 0, kind: "GATE-FAIL", text: "task=a attempt=2/3 — sending feedback turn", taskId: "a", warn: false }, () => "CH-T12");
    expect(d).toMatchObject({ who: "lint", tone: "bad", text: "CH-T12 sent back for rework (2/3)" });
    expect(describeOp({ id: 2, at: 0, kind: "SHIPPED", text: 'feature="X"', feature: "X", warn: false }, () => "").who).toBe("dot");
  });
});

describe("a ship in progress", () => {
  const op = (id: number, kind: string, text: string) => ({ id, at: Date.now(), kind, text, feature: "Tide tables", warn: false });
  const tide = (shipStep: string): FloorFeature => ({
    id: "f1", key: "CH-F1", projectId: "p", name: "Tide tables", description: "", context: "", color: "", branch: "", prUrl: "",
    autopilot: true, shippedAt: 0, archived: false, note: "", total: 1, done: 1, merged: 1, running: 0, suggested: 0, awaiting: 0, blocked: 0,
    testingSince: 0, shipStep, shipStepSince: 0,
  });

  it("shows the step the server says it is on, however long ago the timeline last spoke", () => {
    const hourOld = { ...op(1, "SHIP-STEP", 'feature="Tide tables" gate — Checking'), at: Date.now() - 3600_000 };
    expect(layoutScene([], [tide("gate")], {}, [hourOld], Date.now()).shipStep.get("Tide tables")).toBe("gate");
    expect(layoutScene([], [tide("")], {}, [hourOld], Date.now()).shipStep.get("Tide tables")).toBeUndefined();
  });

  it("is live while the work runs and forgets it when the work ends, even on a throw", async () => {
    let release = () => {};
    const run = whileTesting("feature:f1", () => new Promise<void>((r) => (release = r)));
    expect(testingSince("feature:f1")).toBeGreaterThan(0);
    release();
    await run;
    expect(testingSince("feature:f1")).toBe(0);
    await expect(whileTesting("task:t1", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(testingSince("task:t1")).toBe(0);

    shipStepStarted("f1", "gate");
    shipStepStarted("f1", "merge");
    expect(shipNow("f1")?.step).toBe("merge");
    shipEnded("f1");
    expect(shipNow("f1")).toBeUndefined();
  });

  it("keeps the project's test command out of the radio line", () => {
    const d = describeOp(op(1, "SHIP-STEP", 'feature="Tide tables" gate — Checking feature/tide-tables runs (export CI=1 && pnpm install && pnpm test)'), () => "");
    expect(d.text).toBe("Shipping “Tide tables”: Checking feature/tide-tables runs");
  });
});

describe("workers and stations", () => {
  it("sends each kind of tool call to its station", () => {
    expect(stationFor("📖 Read store.ts")).toBe("library");
    expect(stationFor("🔎 Grep useSync")).toBe("library");
    expect(stationFor("❯ npm test")).toBe("terminal");
    expect(stationFor("⚙ WebFetch")).toBe("comms");
    expect(stationFor("✎ Edit sync.ts")).toBe("bench");
    expect(isSubagent("🤖 Subagent: map the call sites")).toBe(true);
    expect(isSubagent("⚙ Agent")).toBe(true);
    expect(isSubagent("⚙ AgentThing")).toBe(false);
  });
});

describe("several workers at one station", () => {
  const task = (id: string): FloorTask => ({
    id, key: `CH-T${id}`, projectId: "p", featureId: null, title: id, description: "", priority: "med", status: "in_progress",
    phase: "building", asking: false, agent: "claude", model: null, outcome: "", blocked: "", retryAt: 0, attempts: 0,
    merged: false, prUrl: "", since: 0, testingSince: 0,
  });
  // Everyone mid-`npm test`, so everyone is at the terminals.
  const atTerminals = (n: number) => {
    const tasks = Array.from({ length: n }, (_, i) => task(String(i + 1)));
    const live = Object.fromEntries(tasks.map((t) => [t.id, { say: "", acts: [{ id: `a${t.id}`, title: "❯ npm test", detail: "", done: false, err: false, at: Date.now() }] }]));
    return layoutScene(tasks, [], live, [], Date.now()).workers;
  };

  it("never stands two of them on the same spot, at any head-count", () => {
    for (let n = 1; n <= 12; n++) {
      const spots = atTerminals(n).map((w) => `${w.x},${w.y}`);
      expect(new Set(spots).size).toBe(n);
    }
  });

  it("stacks their bubbles as one list, a line each, labelled once it is shared", () => {
    const alone = atTerminals(1);
    expect(alone[0].bubble).toMatchObject({ tagged: false });

    const three = atTerminals(3);
    expect(three.every((w) => w.bubble?.tagged)).toBe(true);
    // One column on the wall: same x, a line-height apart, all above the floor.
    expect(new Set(three.map((w) => w.bubble!.x)).size).toBe(1);
    const ys = three.map((w) => w.bubble!.y).sort((a, b) => a - b);
    expect(ys[1] - ys[0]).toBe(17);
    expect(ys[2] - ys[1]).toBe(17);
    expect(ys[2] + 16).toBeLessThanOrEqual(WALL);
    // …in the order the workers stand, leftmost on top.
    const byX = [...three].sort((a, b) => a.x - b.x);
    expect(byX.map((w) => w.bubble!.y)).toEqual(ys);
  });

  it("closes up into two rows past five, and folds the overflow into a +N line", () => {
    const eight = atTerminals(8);
    expect(new Set(eight.map((w) => w.row)).size).toBe(2);
    const lines = eight.filter((w) => w.bubble);
    expect(lines).toHaveLength(5);
    expect(lines.filter((w) => w.bubble!.more).map((w) => w.bubble!.more)).toEqual([4]); // 4 named + "+4 more" = 8
    // Five lines, five different heights, none off the top of the scene.
    expect(new Set(lines.map((w) => w.bubble!.y)).size).toBe(5);
    expect(Math.min(...lines.map((w) => w.bubble!.y))).toBeGreaterThanOrEqual(0);
  });
});

describe("receiving, shelved by feature", () => {
  const feature = (id: string): FloorFeature => ({
    id, key: `CH-F${id}`, projectId: "p", name: `Feature ${id}`, description: "", context: "", color: "", branch: "", prUrl: "",
    autopilot: false, shippedAt: 0, archived: false, note: "", total: 0, done: 0, merged: 0, running: 0, suggested: 0, awaiting: 0, blocked: 0,
    testingSince: 0, shipStep: "", shipStepSince: 0,
  });
  let n = 0;
  const task = (featureId: string | null, phase: FloorTask["phase"] = "queued", key = ++n): FloorTask => ({
    id: `t${key}`, key: `CH-T${key}`, projectId: "p", featureId, title: "", description: "", priority: "med", status: "not_started",
    phase, asking: false, agent: "claude", model: null, outcome: "", blocked: "", retryAt: 0, attempts: 0, merged: false, prUrl: "", since: 0,
    testingSince: 0,
  });
  const lay = (tasks: FloorTask[], features: FloorFeature[]) => layoutScene(tasks, features, {}, [], 0);

  it("gives each feature its own shelf, in plan order, loose tasks last, boxes in task order", () => {
    const tasks = [task("B", "queued", 3), task(null, "queued", 9), task("B", "queued", 1), task("A", "queued", 2), task("A", "proposed", 5)];
    const s = lay(tasks, [feature("A"), feature("B")]);
    expect(s.shelves.map((x) => x.id)).toEqual(["queued:A", "queued:B", "queued:loose", "proposed:A"]);
    expect(s.shelves.map((x) => x.label)).toEqual(["Feature A", "Feature B", "No feature", "Feature A"]);
    // A shelf's boxes stand in one row right under its tag, lowest number first.
    const b = s.shelves[1];
    expect(b.taskIds).toEqual(["t1", "t3"]);
    expect(b.taskIds.map((id) => s.boxes.get(id)!.y)).toEqual([b.y + TAG_H + RECV.pad, b.y + TAG_H + RECV.pad]);
    expect(s.boxes.get("t1")!.x).toBeLessThan(s.boxes.get("t3")!.x);
    // Racks stack: queue, then proposals under it, then on hold.
    const [q, p, h] = s.racks;
    expect(s.racks.map((r) => r.id)).toEqual(["queued", "proposed", "hold"]);
    expect(p.y).toBe(q.y + q.h + RECV.gap);
    expect(h.y).toBe(p.y + p.h + RECV.gap);
  });

  it("gives a big feature more rows while there is room, and a +N box once there isn't", () => {
    const roomy = lay(Array.from({ length: 14 }, () => task("A")), [feature("A")]);
    expect(roomy.shelves[0].rows).toBe(3);
    expect(roomy.boxes.size).toBe(14);
    expect(roomy.chips).toHaveLength(0);

    // Seven features share the column, so the big one (15 tasks, three rows'
    // worth) gets the one row that's spare: 11 boxes and a "+4".
    const features = Array.from({ length: 7 }, (_, i) => feature(String(i)));
    const tight = lay([...features.map((f) => task(f.id)), ...Array.from({ length: 14 }, () => task("0"))], features);
    expect(tight.shelves).toHaveLength(7);
    expect(tight.shelves[0].rows).toBe(2);
    expect(tight.chips).toMatchObject([{ id: "queued:0", label: "+4" }]);
  });

  it("folds features that don't fit into one line, and never runs under the dispatch desk", () => {
    const features = Array.from({ length: 24 }, (_, i) => feature(String(i)));
    const tasks = features.map((f, i) => task(f.id, i % 2 ? "proposed" : "queued"));
    const s = lay(tasks, features);
    for (const rack of ["queued", "proposed"]) {
      const mine = s.shelves.filter((x) => x.id.startsWith(rack));
      const more = mine.find((x) => x.rows === 0)!;
      expect(more.label).toMatch(/^\+\d+ more features · \d+ tasks$/);
      // Every task is either on a shelf of its own feature or behind that line.
      expect(mine.flatMap((x) => x.taskIds)).toHaveLength(12);
      expect(mine.length - 1 + more.taskIds.length).toBe(12);
    }
    const hold = s.racks[2];
    expect(hold.y + hold.h).toBeLessThanOrEqual(RECV.bottom);
    const spots = [...s.boxes.values()].map((p) => `${p.x},${p.y}`);
    expect(new Set(spots).size).toBe(spots.length);
  });
});

describe("a demo shift, end to end", () => {
  it("moves boxes through every phase, ships features, and never leaves the scene inconsistent", () => {
    let st: FloorState = EMPTY;
    const kinds = new Set<string>();
    const phases = new Set<string>();
    const demo = createDemo((ev: FloorEvent) => {
      st = apply(st, ev);
      if (ev.type === "op") kinds.add(ev.op.kind);
    });
    expect(st.snap).not.toBeNull();

    for (let i = 0; i < 600; i++) {
      demo.tick();
      const { tasks, features } = st.snap!;
      for (const t of tasks) phases.add(t.phase);
      const scene = layoutScene(tasks, features, st.live, st.ops, Date.now());
      // Every live turn has exactly one worker, standing somewhere real.
      const building = tasks.filter((t) => t.phase === "building");
      expect(scene.workers.map((w) => w.task.id).sort()).toEqual(building.map((t) => t.id).sort());
      for (const w of scene.workers) expect(Number.isFinite(w.x) && Number.isFinite(w.y)).toBe(true);
      // No two drawn boxes share a slot.
      const spots = [...scene.boxes.values()].map((p) => `${p.x},${p.y}`);
      expect(new Set(spots).size).toBe(spots.length);
      // Only building tasks carry live activity.
      expect(Object.keys(st.live).sort()).toEqual(building.map((t) => t.id).sort());
    }

    for (const p of ["proposed", "queued", "hold", "building", "review", "parked", "needs_you", "done"]) expect(phases).toContain(p);
    for (const k of ["START", "TURN-START", "TURN-END", "TESTS-START", "REVIEW-START", "GATE-DONE", "COMMIT", "MERGE", "PR-OPENED", "SHIP-STEP", "SHIPPED", "CHAIN-START"])
      expect(kinds).toContain(k);
    expect(st.snap!.totals.featuresShipped).toBeGreaterThan(97);
    expect(st.ops.length).toBeLessThanOrEqual(150);
  });
});
