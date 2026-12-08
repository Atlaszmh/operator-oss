/**
 * Timestamped scheduler logging — the autopilot timeline.
 *
 * `docker logs -t` can stamp lines from outside, but the timestamp then lives
 * on the stream rather than in the text: paste an excerpt into an issue and the
 * times are gone, and a line captured through anything but docker never had
 * them. A hang is diagnosed by ordering and gaps, so the timestamp belongs to
 * the line.
 *
 * Format: `2026-08-09T00:36:41.185Z [autopilot] message` — one event per line,
 * always carrying the task/feature id it is about, so a single task's whole
 * lifecycle is `docker logs -t orch-u-<you> | grep <task-id>`.
 *
 * The same lines are also kept in a small in-memory ring and fanned out to
 * subscribers, which is how the Floor view (lib/floor.ts) shows the machinery —
 * gates, merges, ships — without a second set of instrumentation to keep in
 * step with this one. On globalThis for the usual reason (survives dev HMR).
 */
export interface TraceLine {
  id: number; // monotonic within this process
  at: number; // ms epoch
  scope: string;
  msg: string;
  warn: boolean;
}

type TraceListener = (line: TraceLine) => void;

declare global {
  // eslint-disable-next-line no-var
  var __orchTrace: { seq: number; lines: TraceLine[]; listeners: Set<TraceListener> } | undefined;
}

const TRACE_KEEP = 400;

function ring() {
  if (!global.__orchTrace) global.__orchTrace = { seq: 0, lines: [], listeners: new Set() };
  return global.__orchTrace;
}

function record(scope: string, msg: string, warn: boolean): void {
  const r = ring();
  const line: TraceLine = { id: ++r.seq, at: Date.now(), scope, msg, warn };
  r.lines.push(line);
  if (r.lines.length > TRACE_KEEP) r.lines.splice(0, r.lines.length - TRACE_KEEP);
  for (const fn of r.listeners) {
    try {
      fn(line);
    } catch {
      // A dead viewer must never break logging, let alone the scheduler.
    }
  }
}

/** The last TRACE_KEEP timeline lines, oldest first. */
export function recentTraces(): TraceLine[] {
  return ring().lines;
}

/** Live tail of the timeline. Returns an unsubscribe function. */
export function subscribeTrace(fn: TraceListener): () => void {
  const { listeners } = ring();
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function trace(scope: string, msg: string): void {
  console.log(`${new Date().toISOString()} [${scope}] ${msg}`);
  record(scope, msg, false);
}

export function traceWarn(scope: string, msg: string): void {
  console.warn(`${new Date().toISOString()} [${scope}] ${msg}`);
  record(scope, msg, true);
}

/** Seconds, one decimal — every duration in the timeline reads the same way. */
export function secs(sinceMs: number): string {
  return `${((Date.now() - sinceMs) / 1000).toFixed(1)}s`;
}
