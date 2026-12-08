import { describe, it, expect } from "vitest";
import { floorPhase, parseTrace, type FloorEvent, type PhaseInput } from "@/lib/floor";
import { trace, recentTraces, subscribeTrace } from "@/lib/trace";
import { EMPTY, apply, describeOp, layoutScene, stationFor, isSubagent, type FloorState } from "@/app/floor/model";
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
  const step = (ops: ReturnType<typeof op>[]) => layoutScene([], [], {}, ops, Date.now()).shipStep.get("Tide tables");

  it("shows the step it is on, and stops when the ship lands or fails", () => {
    const gate = op(1, "SHIP-STEP", 'feature="Tide tables" gate — Checking feature/tide-tables runs (npm test -- --run)');
    const merge = op(2, "SHIP-STEP", 'feature="Tide tables" merge — Merging into main');
    expect(step([gate])).toBe("gate");
    expect(step([gate, merge])).toBe("merge");
    expect(step([gate, merge, op(3, "SHIPPED", 'feature="Tide tables" into main (by hand)')])).toBeUndefined();
    expect(step([gate, op(3, "SHIP-FAILED", 'feature="Tide tables" — the feature gate is red')])).toBeUndefined();
  });

  it("gives up on a ship that went quiet", () => {
    const stale = { ...op(1, "SHIP-STEP", 'feature="Tide tables" gate — Checking'), at: Date.now() - 3600_000 };
    expect(step([stale])).toBeUndefined();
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
