"use client";

// The Floor — Operator's fleet as a warehouse you can watch.
//
// Tasks are boxes that travel RECEIVING → WORKSHOP → INSPECTION → SHIPPING;
// every live turn is a worker at a bench who walks to the library / terminals /
// comms desk as its agent reads, runs and fetches; sub-agents are the small
// helpers at its feet; features are the pallets the finished boxes stack on;
// and the machinery between the agents (autopilot's dispatcher, the test rig,
// the reviewer, git, the dock) is the staff. Everything is clickable.
//
// All of it is one EventSource on GET /api/floor (lib/floor.ts) folded by
// model.ts — or, in demo mode, the same events from demo.ts. Positions are
// computed in JS and animated by CSS transitions on `transform`; there is no
// game loop, just a one-second tick.

import { Fragment, useCallback, useEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import type { FloorAct, FloorEvent, FloorFeature, FloorOp, FloorProject, FloorTask, Phase } from "@/lib/floor";
import { LS } from "../orchestrator/persist";
import {
  EMPTY, FEATURE_STATUS_LABEL, H, PALLET, RECV, ROW_H, SHIP_STEPS, STAFF, STATIONS, TAG_H, W, WALL, ZONES,
  apply, describeOp, featureStatus, fmtDur, isSubagent, layoutScene, shipStepOf, subagentName,
  type FeatureStatus, type FloorState, type Live, type StaffId,
} from "./model";
import { startDemo } from "./demo";
import "./floor.css";

type Sel =
  | { kind: "task"; id: string }
  | { kind: "sub"; taskId: string; actId: string }
  | { kind: "feature"; id: string }
  | { kind: "staff"; id: StaffId }
  | { kind: "tasks"; title: string; ids: string[] }
  | { kind: "features"; title: string; ids: string[] };

interface Fx {
  id: number;
  text: string;
  tone: "ok" | "bad" | "info";
  taskId?: string;
  feature?: string;
  until: number;
}

const PHASE_TEXT: Record<Phase, string> = {
  proposed: "Proposal — suggested by an agent, not accepted yet",
  queued: "Queued — waiting for a free bench",
  hold: "On hold",
  building: "On the bench — an agent is working on it",
  idle: "On the bench — idle between turns",
  review: "At the gate",
  parked: "Parked — autopilot will retry it by itself",
  needs_you: "On your desk — waiting on you",
  done: "Done",
};
const PHASE_SHORT: Record<Phase, string> = {
  proposed: "proposal", queued: "queued", hold: "on hold", building: "building", idle: "idle",
  review: "in review", parked: "parked", needs_you: "needs you", done: "done",
};

const AGENT_COLOR: Record<string, string> = { claude: "#d97757", codex: "#19a37f", gemini: "#5b8def" };
const STAFF_COLOR: Record<StaffId, string> = { otto: "#4d8cff", tess: "#f5a623", lint: "#f5a623", stash: "#38d39f", dot: "#38d39f" };

const reduce = (s: FloorState, a: { ev: FloorEvent } | { reset: true }): FloorState => ("reset" in a ? EMPTY : apply(s, a.ev));

// Which projects are on the floor is remembered per browser (ids, not names).
const PICKED_LS = "orch.floor.projects";
const savedPick = (): string[] => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(PICKED_LS) || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** The transient stamp an op leaves on the thing it happened to. */
function fxFor(op: FloorOp): Pick<Fx, "text" | "tone" | "taskId" | "feature"> | null {
  const t = { taskId: op.taskId };
  const f = { feature: op.feature };
  switch (op.kind) {
    case "START": return { text: "▶ GO", tone: "info", ...t };
    case "COMMIT": return { text: "💾 COMMIT", tone: "info", ...t };
    case "MERGE": return op.taskId ? { text: "✓ MERGED", tone: "ok", ...t } : null;
    case "TESTS-RED": return { text: "🧪 RED", tone: "bad", ...t };
    case "REVIEW-DONE": return /review pass/.test(op.text) ? { text: "🔍 PASS", tone: "ok", ...t } : { text: "🔍 FAIL", tone: "bad", ...t };
    case "GATE-FAIL": return { text: "↩ REWORK", tone: "bad", ...t };
    case "UNPARK": return { text: "↻ RETRY", tone: "info", ...t };
    case "PR-OPENED": return { text: "🏷 PR OPEN", tone: "ok", ...f };
    case "SHIP-STEP": return { text: `🚛 ${shipStepOf(op).toUpperCase()}`, tone: "info", ...f };
    case "SHIP-FAILED": return { text: "⚠ SHIP FAILED", tone: "bad", ...f };
    case "FEATURE-PARKED": return { text: "🚧 PARKED", tone: "bad", ...f };
    default: return null;
  }
}

const stop = (fn: () => void) => (e: MouseEvent) => {
  e.stopPropagation();
  fn();
};
const at = (x: number, y: number, s?: number): CSSProperties => ({ transform: `translate(${x}px, ${y}px)${s ? ` scale(${s})` : ""}` });
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// ---------- sprites ----------

function Person({ hat, body, robot }: { hat: string; body: string; robot?: boolean }) {
  return (
    <svg className="fl-person" viewBox="0 0 32 46" aria-hidden>
      <ellipse className="p-shadow" cx="16" cy="43.5" rx="10" ry="2.6" />
      <rect className="p-leg l" x="10" y="31" width="5" height="11" rx="2.2" />
      <rect className="p-leg r" x="17" y="31" width="5" height="11" rx="2.2" />
      <rect className="p-arm a" x="4.5" y="19" width="4.5" height="12" rx="2.2" fill={body} />
      <rect x="8" y="17" width="16" height="17" rx="5" fill={body} />
      <rect className="p-arm b" x="23" y="19" width="4.5" height="12" rx="2.2" fill={body} />
      {robot ? (
        <>
          <line x1="16" y1="4" x2="16" y2="1" stroke="#8d99ab" strokeWidth="1.4" />
          <circle className="p-antenna" cx="16" cy="1.4" r="1.7" fill={hat} />
          <rect x="7.5" y="3.5" width="17" height="14" rx="4.5" fill="#b9c3d1" />
          <rect x="10" y="7.5" width="12" height="5.5" rx="2.75" fill="#10151d" />
          <circle className="p-eye" cx="13.5" cy="10.2" r="1.2" fill={hat} />
          <circle className="p-eye" cx="18.5" cy="10.2" r="1.2" fill={hat} />
          <rect x="13" y="22" width="6" height="4" rx="1.5" fill={hat} />
        </>
      ) : (
        <>
          <rect x="11" y="21" width="10" height="10" rx="2" fill="rgba(0,0,0,.18)" />
          <circle cx="16" cy="11.5" r="7.2" fill="#f1c9a5" />
          <circle cx="13.6" cy="12.8" r="1.05" fill="#1b2029" />
          <circle cx="18.6" cy="12.8" r="1.05" fill="#1b2029" />
          <path d="M8 10.2a8 8 0 0 1 16 0z" fill={hat} />
          <rect x="6" y="9.4" width="20" height="2.4" rx="1.2" fill={hat} />
          <rect x="14.6" y="2.8" width="2.8" height="5.6" rx="1.4" fill="rgba(255,255,255,.4)" />
        </>
      )}
    </svg>
  );
}

/** True for the second after (x, y) changes — the walk cycle — plus which way. */
function useWalk(x: number, y: number) {
  const prev = useRef({ x, y });
  const [walk, setWalk] = useState({ on: false, flip: false });
  useEffect(() => {
    const p = prev.current;
    if (p.x === x && p.y === y) return;
    setWalk({ on: true, flip: x < p.x });
    prev.current = { x, y };
    const t = setTimeout(() => setWalk((w) => ({ ...w, on: false })), 950);
    return () => clearTimeout(t);
  }, [x, y]);
  return walk;
}

function Worker({ task, x, y, row, hat, bubble, atStation, busy, selected, onClick }: {
  task: FloorTask; x: number; y: number; row?: number; hat: string; bubble: string; atStation: boolean;
  busy: boolean; selected: boolean; onClick: () => void;
}) {
  const walk = useWalk(x, y);
  const cls = `fl-ent fl-worker${walk.on ? " walking" : busy ? " working" : ""}${walk.flip ? " flip" : ""}${task.asking ? " asking" : ""}${selected ? " sel" : ""}`;
  const tag = task.key.split("-").pop();
  return (
    <button className={cls} style={{ ...at(x, y), zIndex: 6 + (row ?? 0) }} onClick={stop(onClick)} title={`${task.key} · ${task.title}`}>
      <span className="fl-sprite"><Person hat={hat} body={AGENT_COLOR[task.agent] ?? AGENT_COLOR.claude} /></span>
      <span className="fl-tag">{tag}</span>
      {/* At a station the bubble is a line in the station's list instead (see the page). */}
      {!atStation && <span className={`fl-bubble${task.asking ? " ask" : ""}`}>{bubble}</span>}
    </button>
  );
}

function Box({ t, x, y, s, color, stage, now, selected, onClick }: {
  t: FloorTask; x: number; y: number; s?: number; color: string; stage?: "tests" | "review"; now: number; selected: boolean; onClick: () => void;
}) {
  // At the rig a box is either under test (a live clock) or waiting its turn.
  const gate = stage === "review" ? "review" : t.testingSince ? "tests" : "wait";
  const badge =
    t.phase === "needs_you" ? "!" : t.asking ? "?" : t.phase === "parked" ? "⏳" : t.phase === "hold" ? "⏸"
      : t.phase === "done" ? "✓" : t.phase === "idle" ? "z" : t.phase === "review" && gate === "review" ? "🔍" : null;
  return (
    <button
      className={`fl-ent fl-box ph-${t.phase}${t.phase === "review" ? ` st-${gate}` : ""}${t.asking ? " asking" : ""}${selected ? " sel" : ""}`}
      style={{ ...at(x, y, s), "--pc": color } as CSSProperties}
      onClick={stop(onClick)}
      title={`${t.key} · ${t.title} — ${t.phase === "review" ? GATE_TEXT[gate] : PHASE_SHORT[t.phase]}`}
    >
      <i className="fl-box-body">
        <i className="fl-box-tape" />
        <b>{t.key.split("-").pop()}</b>
      </i>
      {badge && <em className="fl-badge">{badge}</em>}
      {t.phase === "review" && gate === "tests" && <em className="fl-timer">🧪 {fmtDur(now - t.testingSince)}</em>}
    </button>
  );
}

const GATE_TEXT = { tests: "tests running", wait: "waiting for the test rig", review: "with the reviewer" } as const;

// ---------- the building itself (static) ----------

function Decor({ testing, reviewing, ringing, leaving, totals }: {
  testing: boolean; reviewing: boolean; ringing: boolean; leaving: boolean; totals: { tasksDone: number; featuresShipped: number };
}) {
  const label = (x: number, y: number, text: string) => <span className="fl-label" style={{ left: x, top: y }}>{text}</span>;
  return (
    <>
      <div className="fl-wall" style={{ height: WALL }} />
      {ZONES.map((z) => (
        <div key={z.id} className={`fl-zone z-${z.id}`} style={{ left: z.x, width: z.w, top: WALL + 8, height: H - WALL - 16 }} />
      ))}
      {ZONES.map((z) => (
        <div key={z.id} className={`fl-sign z-${z.id}`} style={{ left: z.x + 8, top: 3 }}>
          {z.name} <small>{z.sub}</small>
        </div>
      ))}

      {(Object.keys(STATIONS) as (keyof typeof STATIONS)[]).map((id) => (
        <div key={id} className={`fl-station s-${id}`} style={{ left: STATIONS[id].x, width: STATIONS[id].w, top: 24, height: WALL - 28 }} title={STATIONS[id].hint}>
          <i className="art" />
          <b>{STATIONS[id].name}</b>
        </div>
      ))}

      {/* RECEIVING's racks are sized by what's on them — the page draws those. */}
      {label(30, 728, "DISPATCH")}
      <div className="fl-console" style={{ left: 30, top: 750, width: 78, height: 44 }} />

      {label(926, 124, "TEST RIG")}
      <div className={`fl-rig${testing ? " busy" : ""}`} style={{ left: 918, top: 140, width: 196, height: 98 }}><i className="beam" /></div>
      {label(926, 272, "REVIEW DESK")}
      <div className={`fl-desk${reviewing ? " busy" : ""}`} style={{ left: 960, top: 290, width: 204, height: 92 }} />
      {label(926, 398, "RETRY RACK")}
      <div className="fl-rack" style={{ left: 918, top: 414, width: 246, height: 46 }} />
      {label(926, 508, "YOUR DESK")}
      <div className="fl-desk you" style={{ left: 918, top: 526, width: 246, height: 262 }}>
        <span className={`bell${ringing ? " ring" : ""}`}>🛎</span>
      </div>

      <div className="fl-dock" style={{ left: 1304, top: 22, width: 172, height: WALL - 22 }}>
        <div className={`fl-truck${leaving ? " leaving" : ""}`}>
          <i className="t-box">OPERATOR</i>
          <i className="t-cab" />
          <i className="t-wheel w1" /><i className="t-wheel w2" /><i className="t-wheel w3" />
        </div>
      </div>
      {label(PALLET.x, 162, "FEATURES ON THE FLOOR")}
      {label(1200, 652, "OUTBOUND")}
      <div className="fl-odometer" style={{ left: 1194, top: 792, width: 286 }}>
        <b>{totals.tasksDone.toLocaleString()}</b> tasks · <b>{totals.featuresShipped.toLocaleString()}</b> features shipped
      </div>
    </>
  );
}

// ---------- side panel ----------

function Row({ k, children }: { k: string; children: ReactNode }) {
  return <div className="fl-row"><span>{k}</span><div>{children}</div></div>;
}

function TaskCard({ t, project, feature, live, stage, ops, now, demo, keyOf, onSelect }: {
  t: FloorTask; project?: FloorProject; feature?: FloorFeature; live?: Live; stage?: "tests" | "review"; ops: FloorOp[];
  now: number; demo: boolean; keyOf: (id?: string) => string; onSelect: (s: Sel) => void;
}) {
  const where = t.phase === "review" && t.testingSince && stage !== "review"
    ? `At the gate — 🧪 tests running for ${fmtDur(now - t.testingSince)}, still going`
    : t.phase === "review" ? `At the gate — ${GATE_TEXT[stage === "review" ? "review" : "wait"]} · ${fmtDur(now - t.since)}`
    : `${t.asking ? "On the bench — the agent is waiting on your answer" : PHASE_TEXT[t.phase]} · ${fmtDur(now - t.since)}`;
  const trail = ops.filter((o) => o.taskId === t.id).slice(-6).reverse();
  const acts = [...(live?.acts ?? [])].reverse();
  return (
    <div className="fl-card">
      <div className="fl-chips">
        <span className="fl-key">{t.key}</span>
        <span className={`fl-pill ph-${t.phase}`}>{PHASE_SHORT[t.phase]}</span>
        {project && <span className="fl-pill" style={{ color: project.color }}>{project.icon} {project.name}</span>}
      </div>
      <h2>{t.title}</h2>
      <p className="fl-where">{where}</p>
      {t.blocked && <p className="fl-warn">{t.blocked}</p>}
      {t.outcome && <p className="fl-outcome">“{t.outcome}”</p>}
      {feature && <Row k="feature"><button className="fl-link" onClick={() => onSelect({ kind: "feature", id: feature.id })}>{feature.name}</button></Row>}
      <Row k="agent">{t.agent}{t.model ? ` · ${t.model}` : ""}{t.attempts ? ` · gate attempt ${t.attempts}` : ""}</Row>
      {t.description && <p className="fl-desc">{t.description}</p>}
      {t.phase === "building" && (
        <>
          <h3>What it&apos;s doing</h3>
          {live?.say && <p className="fl-say">💭 {live.say}</p>}
          <ul className="fl-acts">
            {acts.length === 0 && <li className="dim">thinking…</li>}
            {acts.map((a) => (
              <li key={a.id} className={a.err ? "err" : a.done ? "done" : "live"}>
                <i />
                {isSubagent(a.title)
                  ? <button className="fl-link" onClick={() => onSelect({ kind: "sub", taskId: t.id, actId: a.id })}>🤖 {subagentName(a)}</button>
                  : <span title={a.detail}>{a.title}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {trail.length > 0 && (
        <>
          <h3>Paper trail</h3>
          <ul className="fl-trail">
            {trail.map((o) => { const d = describeOp(o, keyOf); return <li key={o.id} className={d.tone}><time>{clock(o.at)}</time>{d.icon} {d.text}</li>; })}
          </ul>
        </>
      )}
      <div className="fl-actions">
        {!demo && <a className="fl-btn" href={`/?project=${t.projectId}&task=${t.id}`}>Open in Operator →</a>}
        {!demo && t.prUrl && <a className="fl-btn ghost" href={t.prUrl} target="_blank" rel="noreferrer">PR ↗</a>}
      </div>
    </div>
  );
}

function FeatureCard({ f, project, members, status, shipStep, ops, now, demo, keyOf, onSelect }: {
  f: FloorFeature; project?: FloorProject; members: FloorTask[]; status: FeatureStatus; shipStep?: string; ops: FloorOp[];
  now: number; demo: boolean; keyOf: (id?: string) => string; onSelect: (s: Sel) => void;
}) {
  const pct = f.total ? Math.round((f.done / f.total) * 100) : 0;
  const trail = ops.filter((o) => o.feature === f.name).slice(-6).reverse();
  return (
    <div className="fl-card">
      <div className="fl-chips">
        <span className="fl-key">{f.key}</span>
        <span className={`fl-pill fs-${status}`}>{FEATURE_STATUS_LABEL[status]}</span>
        {f.autopilot && <span className="fl-pill">autopilot</span>}
        {project && <span className="fl-pill" style={{ color: project.color }}>{project.icon} {project.name}</span>}
      </div>
      <h2>{f.name}</h2>
      {f.description && <p className="fl-desc">{f.description}</p>}
      <div className="fl-progress"><i style={{ width: `${pct}%` }} /></div>
      <p className="fl-where">
        {f.done}/{f.total} landed{f.running ? ` · ${f.running} being built` : ""}{f.awaiting ? ` · ${f.awaiting} need you` : ""}
        {f.suggested ? ` · ${f.suggested} proposed` : ""}{f.shippedAt ? ` · shipped ${fmtDur(now - f.shippedAt)} ago` : ""}
      </p>
      {shipStep && <p className="fl-shipping">🚛 Shipping now — {SHIP_STEPS.map((s) => <span key={s} className={s === shipStep ? "now" : ""}>{s}</span>)} · {fmtDur(now - f.shipStepSince)}</p>}
      {!!f.testingSince && <p className="fl-shipping">🧪 Full test suite running on the assembled branch for {fmtDur(now - f.testingSince)}, still going</p>}
      {f.note && <p className="fl-warn">{f.note}</p>}
      {f.branch && <Row k="branch"><code>{f.branch}</code></Row>}
      {f.prUrl && !demo && <Row k="PR"><a className="fl-link" href={f.prUrl} target="_blank" rel="noreferrer">{f.prUrl.replace(/^https:\/\/github\.com\//, "")} ↗</a></Row>}
      {members.length > 0 && (
        <>
          <h3>On the floor</h3>
          <TaskList tasks={members} onSelect={onSelect} />
        </>
      )}
      {trail.length > 0 && (
        <>
          <h3>Paper trail</h3>
          <ul className="fl-trail">
            {trail.map((o) => { const d = describeOp(o, keyOf); return <li key={o.id} className={d.tone}><time>{clock(o.at)}</time>{d.icon} {d.text}</li>; })}
          </ul>
        </>
      )}
      {f.context && <details className="fl-context"><summary>Shared context</summary><p>{f.context}</p></details>}
      <div className="fl-actions">
        {!demo && <a className="fl-btn" href={`/?project=${f.projectId}&feature=${f.id}`}>Open in Operator →</a>}
      </div>
    </div>
  );
}

function TaskList({ tasks, onSelect }: { tasks: FloorTask[]; onSelect: (s: Sel) => void }) {
  return (
    <ul className="fl-list">
      {tasks.map((t) => (
        <li key={t.id}>
          <button onClick={() => onSelect({ kind: "task", id: t.id })}>
            <span className="fl-key">{t.key}</span>
            <span className="t">{t.title}</span>
            <span className={`fl-pill ph-${t.phase}`}>{PHASE_SHORT[t.phase]}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

// ---------- the page ----------

export default function Floor() {
  const [st, dispatch] = useReducer(reduce, EMPTY);
  const [demo, setDemo] = useState(false);
  const [conn, setConn] = useState<"connecting" | "live" | "lost">("connecting");
  const [only, setOnly] = useState<string[]>([]); // the projects picked in the HUD; none = all of them
  const [sel, setSel] = useState<Sel | null>(null);
  const [fx, setFx] = useState<Fx[]>([]);
  const [shipped, setShipped] = useState<{ name: string; until: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [fit, setFit] = useState({ s: 1, x: 0, y: 0 });
  const stage = useRef<HTMLDivElement>(null);
  const fxSeq = useRef(0);
  const crowd = useRef(4);

  // Follow Operator's theme, and honour ?demo=1 (after mount — the server
  // render can't see either).
  useEffect(() => {
    try {
      const theme = JSON.parse(localStorage.getItem(LS) || "{}")?.appearance?.theme;
      if (theme) document.documentElement.setAttribute("data-theme", theme);
    } catch { /* default theme */ }
    // ?demo=1 is the ordinary demo; ?demo=9 keeps nine benches busy at once.
    const n = new URLSearchParams(window.location.search).get("demo");
    if (n) {
      crowd.current = Number(n) > 1 ? Math.min(12, Math.floor(Number(n))) : 4;
      setDemo(true);
    }
  }, []);

  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, []);

  const onEvent = useCallback((ev: FloorEvent) => {
    dispatch({ ev });
    if (ev.type !== "op") return;
    const t = Date.now();
    if (ev.op.kind === "SHIPPED" && ev.op.feature) setShipped({ name: ev.op.feature, until: t + 5200 });
    const f = fxFor(ev.op);
    if (f) setFx((prev) => [...prev.filter((x) => x.until > t), { ...f, id: ++fxSeq.current, until: t + 2300 }]);
  }, []);

  useEffect(() => {
    dispatch({ reset: true });
    setSel(null);
    setFx([]);
    setOnly(demo ? [] : savedPick());
    if (demo) return startDemo(onEvent, 1100, crowd.current);
    setConn("connecting");
    const es = new EventSource("/api/floor");
    es.onopen = () => setConn("live");
    es.onerror = () => setConn("lost"); // EventSource retries by itself; every reconnect opens with a snapshot
    es.onmessage = (e) => {
      try { onEvent(JSON.parse(e.data) as FloorEvent); } catch { /* a malformed frame is not worth dying for */ }
    };
    return () => es.close();
  }, [demo, onEvent]);

  // Scale the fixed-size scene to whatever room the stage has.
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => {
      const s = Math.min(el.clientWidth / W, el.clientHeight / H);
      setFit({ s, x: (el.clientWidth - W * s) / 2, y: (el.clientHeight - H * s) / 2 });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setSel(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const snap = st.snap;
  const projects = useMemo(() => snap?.projects ?? [], [snap]);
  const projById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const allTasks = useMemo(() => snap?.tasks ?? [], [snap]);
  const allFeatures = useMemo(() => snap?.features ?? [], [snap]);
  const taskById = useMemo(() => new Map(allTasks.map((t) => [t.id, t])), [allTasks]);
  const featById = useMemo(() => new Map(allFeatures.map((f) => [f.id, f])), [allFeatures]);
  // Sorted by id, not by state: a keyed node that changes position in the list
  // is re-inserted, and re-insertion cancels the transition that moves it.
  const featByName = useMemo(() => new Map(allFeatures.map((f) => [f.name, f])), [allFeatures]);

  // The floor shows the picked projects — or, with none picked (or only ids
  // that no longer exist), the whole fleet. Everything below reads the
  // filtered lists, so a picked floor is that project's floor and nothing else.
  const picked = useMemo(() => {
    const ids = only.filter((id) => projById.has(id));
    return ids.length ? new Set(ids) : null;
  }, [only, projById]);
  const pick = (id: string | null) => {
    let next = id === null ? [] : picked?.has(id) ? [...picked].filter((x) => x !== id) : [...(picked ?? []), id];
    if (next.length === projects.length) next = []; // every one picked IS all
    setOnly(next);
    if (!demo) try { localStorage.setItem(PICKED_LS, JSON.stringify(next)); } catch { /* storage is off — the pick just won't outlive the tab */ }
  };
  const tasks = useMemo(() => allTasks.filter((t) => !picked || picked.has(t.projectId)).sort((a, b) => a.id.localeCompare(b.id)), [allTasks, picked]);
  const features = useMemo(() => allFeatures.filter((f) => !picked || picked.has(f.projectId)), [allFeatures, picked]);
  // An op belongs to its task's (or feature's) project; one that names neither
  // — the usage window shutting, say — is everybody's.
  const ops = useMemo(() => {
    if (!picked) return st.ops;
    return st.ops.filter((o) => {
      const pid = (o.taskId && taskById.get(o.taskId)?.projectId) || (o.feature && featByName.get(o.feature)?.projectId);
      return !pid || picked.has(pid);
    });
  }, [st.ops, picked, taskById, featByName]);
  const totals = useMemo(() => {
    const all = snap?.totals ?? { tasksDone: 0, doneToday: 0, featuresShipped: 0 };
    if (!picked || !all.byProject) return all;
    const sum = { tasksDone: 0, doneToday: 0, featuresShipped: 0 };
    for (const id of picked) {
      const p = all.byProject[id];
      if (!p) continue;
      sum.tasksDone += p.tasksDone;
      sum.doneToday += p.doneToday;
      sum.featuresShipped += p.featuresShipped;
    }
    return sum;
  }, [snap, picked]);
  const scene = useMemo(() => layoutScene(tasks, features, st.live, ops, now), [tasks, features, st.live, ops, now]);
  const keyOf = useCallback((id?: string) => (id ? (taskById.get(id)?.key ?? "a task") : "a task"), [taskById]);
  const colorOf = (t: FloorTask) => projById.get(t.projectId)?.color || "#8fa3bd";

  const count = (p: Phase) => tasks.filter((t) => t.phase === p).length;
  const needs = count("needs_you") + tasks.filter((t) => t.asking).length;
  const testingNow = tasks.filter((t) => t.testingSince).length + features.filter((f) => f.testingSince).length;
  const stats: [string, string, number, string][] = [
    ["🔨", "working", count("building"), "shop"],
    ["🔍", "in review", count("review") + count("parked"), "qa"],
    ["🧪", "testing", testingNow, "qa"],
    ["🛎", "need you", needs, "alert"],
    ["📥", "queued", count("queued"), "recv"],
    ["🚚", "done · 24h", totals.doneToday, "ship"],
  ];
  const quiet = !!snap && !demo && count("building") + count("review") === 0;

  // What each staff member last said (shown for a few seconds) and whether
  // their process is running right now.
  const staffSay = (id: StaffId): string | null => {
    for (let i = ops.length - 1; i >= 0; i--) {
      const o = ops[i];
      if (now - o.at > 9000) return null;
      if (STAFF[id].kinds.includes(o.kind)) return describeOp(o, keyOf).text;
    }
    return null;
  };
  const reviewing = tasks.filter((t) => t.phase === "review");
  const testing = testingNow > 0;
  const withLint = reviewing.some((t) => scene.stage.get(t.id) === "review");
  const lastShip = [...ops].reverse().find((o) => o.kind === "SHIP-STEP" || o.kind === "SHIPPED");
  const staffBusy: Record<StaffId, boolean> = {
    otto: !!staffSay("otto"),
    tess: testing,
    lint: withLint,
    stash: !!staffSay("stash"),
    dot: !!lastShip && lastShip.kind === "SHIP-STEP" && now - lastShip.at < 600_000,
  };
  const shippedFrom = shipped ? featByName.get(shipped.name)?.projectId : undefined;
  const leaving = !!shipped && shipped.until > now && (!picked || !shippedFrom || picked.has(shippedFrom));

  const fxPos = (f: Fx) => {
    if (f.taskId) {
      const p = scene.boxes.get(f.taskId);
      return p ? { x: Math.min(p.x + 2, W - 96), y: p.y - 14 } : null;
    }
    const p = scene.pallets.find((x) => x.f.name === f.feature);
    return p ? { x: p.x + 120, y: p.y + 6 } : null;
  };

  const selTask = sel?.kind === "task" ? taskById.get(sel.id) : sel?.kind === "sub" ? taskById.get(sel.taskId) : undefined;
  const selFeature = sel?.kind === "feature" ? featById.get(sel.id) : undefined;
  const selAct: FloorAct | undefined = sel?.kind === "sub" ? st.live[sel.taskId]?.acts.find((a) => a.id === sel.actId) : undefined;
  const isSel = (id: string) => sel?.kind === "task" && sel.id === id;

  return (
    <div className="fl-root">
      <link rel="stylesheet" precedence="default" href="https://fonts.googleapis.com/css2?family=Saira+Stencil+One&display=swap" />

      <header className="fl-hud">
        <a className="fl-back" href="/" title="Back to Operator">← Operator</a>
        <h1>THE FLOOR</h1>
        <span className={`fl-conn ${demo ? "demo" : conn}`}>{demo ? "demo shift" : conn === "live" ? "live" : conn === "lost" ? "reconnecting…" : "connecting…"}</span>
        <div className={`fl-filters${picked ? " some" : ""}`}>
          <button className={!picked ? "on" : ""} aria-pressed={!picked} onClick={() => pick(null)} title="Every project on one floor">All</button>
          {projects.map((p) => (
            <button
              key={p.id} className={picked?.has(p.id) ? "on" : ""} aria-pressed={!!picked?.has(p.id)} style={{ "--pc": p.color } as CSSProperties}
              onClick={() => pick(p.id)} title={picked?.has(p.id) ? `Take ${p.name} off the floor` : picked ? `Add ${p.name} to the floor` : `Show only ${p.name}`}
            >
              <i /> {p.name}
            </button>
          ))}
        </div>
        <div className="fl-stats">
          {stats.map(([icon, name, n, tone]) => (
            <span key={name} className={`fl-stat t-${tone}${n ? " lit" : ""}`}><b>{n}</b>{icon} {name}</span>
          ))}
        </div>
        <button className={`fl-demo${demo ? " on" : ""}`} onClick={() => setDemo((d) => !d)} title="Simulated activity — nothing real runs, nothing is spent">
          {demo ? "■ End demo" : "▶ Demo shift"}
        </button>
      </header>

      <div className="fl-stage" ref={stage}>
        <div className="fl-scene" style={{ width: W, height: H, transform: `translate(${fit.x}px, ${fit.y}px) scale(${fit.s})` }} onClick={() => setSel(null)}>
          <Decor
            testing={testing} reviewing={withLint} ringing={needs > 0} leaving={leaving}
            totals={totals}
          />

          {/* RECEIVING: a rack each for the queue, the proposals and what's on
              hold; the first two carry a shelf per feature. */}
          {scene.racks.map((r) => {
            const shelved = scene.shelves.some((s) => s.id.startsWith(`${r.id}:`));
            return (
              <Fragment key={r.id}>
                <span className="fl-label fl-mv" style={{ left: RECV.x + 6, top: r.y - 16 }}>{r.name}</span>
                <div className={`fl-rack fl-mv${r.id === "proposed" ? " ghost" : ""}${shelved ? " frame" : ""}`} style={{ left: RECV.x, top: r.y, width: RECV.w, height: r.h }} />
              </Fragment>
            );
          })}
          {scene.shelves.map((s) => {
            const f = s.featureId ? featById.get(s.featureId) : undefined;
            const n = s.taskIds.length;
            const what = s.id.startsWith("queued") ? "queued" : "proposed";
            return (
              <Fragment key={s.id}>
                {s.rows > 0 && (
                  <div className={`fl-rack bay fl-mv${what === "proposed" ? " ghost" : ""}`} style={{ left: RECV.x + 2, top: s.y + TAG_H, width: RECV.w - 4, height: s.rows * ROW_H }} />
                )}
                <button
                  className={`fl-shelf fl-mv${s.rows ? "" : " more"}${f && sel?.kind === "feature" && sel.id === f.id ? " sel" : ""}`}
                  style={{ left: RECV.x + 6, top: s.y, width: RECV.w - 12, "--pc": f ? f.color || projById.get(f.projectId)?.color : undefined } as CSSProperties}
                  title={f ? `${f.key} · ${f.name} — ${n} ${what}` : `${s.label} — ${n} ${what}`}
                  onClick={stop(() => setSel(f ? { kind: "feature", id: f.id } : { kind: "tasks", title: s.rows ? `No feature — ${what}` : `More ${what} features`, ids: s.taskIds }))}
                >
                  {s.rows > 0 && <i />}<span>{s.label}</span>{s.rows > 0 && <em>{n}</em>}
                </button>
              </Fragment>
            );
          })}

          {scene.benches.map((b, i) => (
            <div key={i} className={`fl-bench${b.task ? "" : " free"}`} style={{ left: b.cx - 30, top: b.cy - 4 }} />
          ))}
          {scene.benches.map((b, i) => b.task && (
            <button key={b.task.id} className={`fl-bench-label${isSel(b.task.id) ? " sel" : ""}`} style={{ left: b.cx - 72, top: b.cy - 94 }} onClick={stop(() => setSel({ kind: "task", id: b.task!.id }))}>
              <b style={{ color: colorOf(b.task) }}>{b.task.key}</b> {b.task.title}
              <small>{b.task.phase === "idle" ? "idle" : b.task.asking ? "waiting on you" : "working"} · {fmtDur(now - b.task.since)}</small>
            </button>
          ))}

          {scene.pallets.map((p) => {
            const pc = projById.get(p.f.projectId)?.color || "#8fa3bd";
            const step = scene.shipStep.get(p.f.name);
            const stepAt = SHIP_STEPS.findIndex((s) => s === step);
            return (
              <button
                key={p.f.id} className={`fl-pallet fs-${p.status}${step ? " shipping" : ""}${p.f.testingSince ? " testing" : ""}${sel?.kind === "feature" && sel.id === p.f.id ? " sel" : ""}`}
                style={{ left: p.x, top: p.y, "--pc": p.f.color || pc } as CSSProperties}
                onClick={stop(() => setSel({ kind: "feature", id: p.f.id }))} title={`${p.f.key} · ${p.f.name}`}
              >
                <span className="n">{p.f.name}</span>
                <span className="m">
                  {step ? `🚛 shipping — ${step}${p.f.testingSince ? ` · 🧪 tests ${fmtDur(now - p.f.testingSince)}` : ` · ${fmtDur(now - p.f.shipStepSince)}`}`
                    : p.f.testingSince ? `🧪 testing the branch · ${fmtDur(now - p.f.testingSince)}` : p.status === "plan" ? `${p.f.suggested} proposed — awaiting approval`
                    : `${p.status === "pr" ? "🏷 PR open · " : p.status === "parked" ? "🚧 " : ""}${p.f.done}/${p.f.total} landed${p.f.running ? ` · ${p.f.running} building` : ""}`}
                </span>
                {step
                  ? <span className="steps">{SHIP_STEPS.map((s, i) => <i key={s} className={i < stepAt ? "on" : i === stepAt ? "on now" : ""} />)}</span>
                  : <span className="bar"><i style={{ width: `${p.f.total ? (p.f.done / p.f.total) * 100 : 0}%` }} /></span>}
              </button>
            );
          })}
          {scene.quietFeatures.length > 0 && (
            <button className="fl-more" style={{ left: PALLET.x, top: PALLET.y + PALLET.cap * (PALLET.h + PALLET.gap) - 2, width: PALLET.w }}
              onClick={stop(() => setSel({ kind: "features", title: "Quieter features", ids: scene.quietFeatures.map((f) => f.id) }))}>
              +{scene.quietFeatures.length} more feature{scene.quietFeatures.length === 1 ? "" : "s"} waiting their turn
            </button>
          )}

          {tasks.map((t) => {
            const p = scene.boxes.get(t.id);
            return p && <Box key={t.id} t={t} x={p.x} y={p.y} s={p.s} color={colorOf(t)} stage={scene.stage.get(t.id)} now={now} selected={isSel(t.id)} onClick={() => setSel({ kind: "task", id: t.id })} />;
          })}
          {scene.chips.map((c) => (
            <button key={c.id} className="fl-ent fl-chip" style={at(c.x, c.y)} title={c.title} onClick={stop(() => setSel({ kind: "tasks", title: c.title, ids: c.taskIds }))}>{c.label}</button>
          ))}

          {[...scene.workers].sort((a, b) => a.task.id.localeCompare(b.task.id)).map((w) => {
            const say = st.live[w.task.id]?.say;
            const bubble = w.task.asking ? "❓ needs your answer" : w.act ? w.act.title : say ? `💭 ${say}` : "💭 thinking…";
            return (
              <Worker key={w.task.id} task={w.task} x={w.x} y={w.y} row={w.row} hat={colorOf(w.task)} bubble={bubble} atStation={!!w.station} busy={!!w.act && !w.act.done}
                selected={isSel(w.task.id)} onClick={() => setSel({ kind: "task", id: w.task.id })} />
            );
          })}
          {/* Each station's list: what everyone standing there is doing, a line
              apiece — bubbles over the workers themselves would cover each other. */}
          {[...scene.workers].sort((a, b) => a.task.id.localeCompare(b.task.id)).map((w) => w.bubble && (
            <button
              key={w.task.id} className={`fl-bubble line${isSel(w.task.id) ? " sel" : ""}`} style={{ left: w.bubble.x, top: w.bubble.y }}
              title={w.bubble.more ? "Everyone at this station" : `${w.task.key} · ${w.task.title}`}
              onClick={stop(() => setSel(w.bubble?.more
                ? { kind: "tasks", title: `At the ${STATIONS[w.station!].name.toLowerCase()}`, ids: scene.workers.filter((x) => x.station === w.station).map((x) => x.task.id) }
                : { kind: "task", id: w.task.id }))}
            >
              {w.bubble.more ? `+${w.bubble.more} more here` : <>{w.bubble.tagged && <b>{w.task.key.split("-").pop()}</b>}{w.act?.title ?? "…"}</>}
            </button>
          ))}
          {scene.workers.flatMap((w) => w.subs.map((s) => (
            <button key={s.act.id} className={`fl-ent fl-sub${sel?.kind === "sub" && sel.actId === s.act.id ? " sel" : ""}`} style={at(s.x, s.y)}
              title={`Sub-agent of ${w.task.key}: ${subagentName(s.act)}`} onClick={stop(() => setSel({ kind: "sub", taskId: w.task.id, actId: s.act.id }))}>
              <span className="fl-sprite"><Person hat="#b98cff" body="#7c6bb0" /></span>
            </button>
          )))}

          {(Object.keys(STAFF) as StaffId[]).map((id) => {
            const say = staffSay(id);
            return (
              <button key={id} className={`fl-ent fl-staff${staffBusy[id] ? " busy" : ""}${sel?.kind === "staff" && sel.id === id ? " sel" : ""}`} style={at(STAFF[id].x, STAFF[id].y)}
                title={`${STAFF[id].name} — ${STAFF[id].role}`} onClick={stop(() => setSel({ kind: "staff", id }))}>
                <span className="fl-sprite"><Person robot hat={STAFF_COLOR[id]} body="#56627a" /></span>
                <span className="fl-nameplate">{STAFF[id].name.split(" ").pop()}</span>
                {say && <span className={`fl-bubble staff${id === "tess" || id === "dot" ? " r" : ""}`}>{say}</span>}
              </button>
            );
          })}

          {fx.filter((f) => f.until > now).map((f) => {
            const p = fxPos(f);
            return p && <span key={f.id} className={`fl-fx ${f.tone}`} style={{ left: p.x, top: p.y }}>{f.text}</span>;
          })}
          {leaving && shipped && (
            <div className="fl-shipped" key={shipped.until}>
              {Array.from({ length: 18 }, (_, i) => <i key={i} style={{ "--i": i } as CSSProperties} />)}
              <small>SHIPPED</small>
              {shipped.name}
            </div>
          )}

          {!snap && <div className="fl-empty">Opening the shutters…</div>}
          {quiet && (
            <div className="fl-empty">
              The floor is quiet — nothing is being built right now.
              <button onClick={stop(() => setDemo(true))}>▶ Watch a demo shift</button>
            </div>
          )}
        </div>
      </div>

      <aside className="fl-panel">
        {selTask && sel?.kind === "task" && (
          <TaskCard t={selTask} project={projById.get(selTask.projectId)} feature={selTask.featureId ? featById.get(selTask.featureId) : undefined}
            live={st.live[selTask.id]} stage={scene.stage.get(selTask.id)} ops={ops} now={now} demo={demo} keyOf={keyOf} onSelect={setSel} />
        )}
        {sel?.kind === "sub" && selTask && (
          <div className="fl-card">
            <div className="fl-chips"><span className="fl-pill ph-building">sub-agent</span><span className="fl-key">{selTask.key}</span></div>
            <h2>🤖 {selAct ? subagentName(selAct) : "Sub-agent"}</h2>
            <p className="fl-where">{selAct ? (selAct.done ? "Reported back" : `Out on an errand · ${fmtDur(now - selAct.at)}`) : "Finished and gone"}</p>
            {selAct?.detail && <><h3>Its brief</h3><p className="fl-desc">{selAct.detail}</p></>}
            <Row k="working for"><button className="fl-link" onClick={() => setSel({ kind: "task", id: selTask.id })}>{selTask.title}</button></Row>
          </div>
        )}
        {selFeature && (
          <FeatureCard f={selFeature} project={projById.get(selFeature.projectId)} members={allTasks.filter((t) => t.featureId === selFeature.id)}
            status={featureStatus(selFeature)} shipStep={scene.shipStep.get(selFeature.name)} ops={ops} now={now} demo={demo} keyOf={keyOf} onSelect={setSel} />
        )}
        {sel?.kind === "staff" && (
          <div className="fl-card">
            <div className="fl-chips"><span className="fl-pill">{STAFF[sel.id].role}</span>{staffBusy[sel.id] && <span className="fl-pill ph-building">busy</span>}</div>
            <h2>{STAFF[sel.id].name}</h2>
            <p className="fl-desc">{STAFF[sel.id].about}</p>
            <h3>Lately</h3>
            <ul className="fl-trail">
              {ops.filter((o) => STAFF[sel.id].kinds.includes(o.kind)).slice(-10).reverse().map((o) => {
                const d = describeOp(o, keyOf);
                return <li key={o.id} className={d.tone}><time>{clock(o.at)}</time>{d.icon} {d.text}</li>;
              })}
              {!ops.some((o) => STAFF[sel.id].kinds.includes(o.kind)) && <li className="dim">Nothing yet this shift.</li>}
            </ul>
          </div>
        )}
        {sel?.kind === "tasks" && (
          <div className="fl-card">
            <h2>{sel.title}</h2>
            <TaskList tasks={sel.ids.map((id) => taskById.get(id)).filter((t): t is FloorTask => !!t)} onSelect={setSel} />
          </div>
        )}
        {sel?.kind === "features" && (
          <div className="fl-card">
            <h2>{sel.title}</h2>
            <ul className="fl-list">
              {sel.ids.map((id) => featById.get(id)).filter((f): f is FloorFeature => !!f).map((f) => (
                <li key={f.id}><button onClick={() => setSel({ kind: "feature", id: f.id })}>
                  <span className="fl-key">{f.key}</span><span className="t">{f.name}</span><span className="fl-pill">{f.done}/{f.total}</span>
                </button></li>
              ))}
            </ul>
          </div>
        )}
        {!sel && (
          <div className="fl-card fl-intro">
            <h2>Click anyone. Click anything.</h2>
            <p className="fl-desc">
              <b>Boxes</b> are tasks, moving left to right as they&apos;re built. <b>Hard hats</b> are agents mid-turn — watch them walk to the
              library, the terminals and the comms desk. <b>Little purple helpers</b> are their sub-agents. <b>Robots</b> are Operator itself:
              dispatch, tests, review, git and the dock. <b>Pallets</b> are features filling up until the truck takes them.
            </p>
          </div>
        )}

        <div className="fl-radio">
          <h3>Floor radio</h3>
          <ul>
            {ops.length === 0 && <li className="dim">Quiet so far. Every start, test, review, commit, merge and ship shows up here.</li>}
            {[...ops].reverse().slice(0, 80).map((o) => {
              const d = describeOp(o, keyOf);
              const target: Sel | null = o.taskId && taskById.has(o.taskId) ? { kind: "task", id: o.taskId }
                : o.feature ? ((f) => (f ? { kind: "feature" as const, id: f.id } : null))(featByName.get(o.feature))
                : d.who ? { kind: "staff", id: d.who } : null;
              return (
                <li key={o.id} className={d.tone}>
                  <button disabled={!target} onClick={() => target && setSel(target)}>
                    <time>{clock(o.at)}</time><span>{d.icon}</span><span className="t">{d.text}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </aside>
    </div>
  );
}
