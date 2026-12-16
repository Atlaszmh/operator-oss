// What the gate and the dock are doing right this second, for the Floor.
//
// The timeline (lib/trace.ts) says when a test run or a ship STARTED, not
// whether it is still going: a half-hour suite prints nothing in between, the
// ring drops old lines, and a restart kills the run without a closing line. The
// Floor used to guess from line age, and a long suite read as a stall. This is
// the answer instead: set while the work runs, cleared when it ends, and empty
// after a restart because the work died with the process. On globalThis so dev
// HMR can't hand two module instances two maps (same as lib/trace.ts).

interface LiveWork {
  tests: Map<string, number>; // "task:<id>" / "feature:<id>" → when the suite started
  ships: Map<string, { step: string; since: number }>; // feature id → the step it is on
}

const g = globalThis as { __orchLiveWork?: LiveWork };
const live = (g.__orchLiveWork ??= { tests: new Map(), ships: new Map() });

/** Run `fn` with `who` marked as having its test suite running. */
export async function whileTesting<T>(who: string, fn: () => Promise<T>): Promise<T> {
  live.tests.set(who, Date.now());
  try {
    return await fn();
  } finally {
    live.tests.delete(who);
  }
}

/** When `who`'s suite started, or 0 when none is running. */
export const testingSince = (who: string): number => live.tests.get(who) ?? 0;

export function shipStepStarted(featureId: string, step: string): void {
  live.ships.set(featureId, { step, since: Date.now() });
}

export function shipEnded(featureId: string): void {
  live.ships.delete(featureId);
}

/** The step a feature's ship is on right now, or undefined when it isn't shipping. */
export const shipNow = (featureId: string) => live.ships.get(featureId);
