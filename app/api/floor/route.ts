import { subscribeGlobal, type BusEvent } from "@/lib/events";
import { subscribeTrace } from "@/lib/trace";
import { sseOpened, sseClosed } from "@/lib/idle";
import { floorSnapshot, parseTrace, recentOps, type FloorEvent } from "@/lib/floor";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Bus events that change where a box stands (or whether it exists). Anything
// here re-sends the whole state rather than a delta: the picture is small, and
// "replace the world" can't drift the way a client-side patch can.
const MOVES = new Set(["user", "session", "ask", "ask_answered", "suggested", "turn_end", "task_updated", "task_deleted"]);

const clip = (s: unknown, n: number) => {
  const v = String(s ?? "").trim();
  return v.length > n ? `${v.slice(0, n - 1)}…` : v;
};

/**
 * The Floor's one stream (see lib/floor.ts): a `snapshot` on connect, a fresh
 * `state` whenever anything moves, and in between the live blips — each agent's
 * tool calls and words (`act`/`act_done`/`say`) and the autopilot timeline
 * (`op`). Reconnect-safe by construction: every connection starts from a
 * snapshot, so EventSource's own retry is the whole recovery story.
 */
export async function GET(req: Request) {
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream({
    start(controller) {
      const send = (ev: FloorEvent) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
        } catch {
          cleanup();
        }
      };

      // Coalesce bursts (a merge fires a task_updated, a MERGE line and a sweep's
      // worth of follow-ups within a few ms) into one state push.
      let pending: ReturnType<typeof setTimeout> | null = null;
      const pushState = () => {
        if (pending) return;
        pending = setTimeout(() => {
          pending = null;
          try {
            send({ type: "state", ...floorSnapshot() });
          } catch {
            // A failed read (DB busy) is not worth killing the stream for —
            // the refresh below sends the next one.
          }
        }, 250);
      };

      const unsubBus = subscribeGlobal((taskId, ev: BusEvent) => {
        if (ev.type === "tool") {
          send({
            type: "act",
            taskId,
            act: { id: ev.msgId ?? ev.id, title: clip(ev.title, 120), detail: clip(ev.detail, 400), done: false, err: false, at: Date.now() },
          });
        } else if (ev.type === "tool_result") {
          send({ type: "act_done", taskId, id: ev.msgId ?? ev.id, err: ev.isError });
        } else if (ev.type === "assistant") {
          send({ type: "say", taskId, text: clip(ev.content, 280) });
        }
        if (MOVES.has(ev.type)) pushState();
      });

      const unsubTrace = subscribeTrace((line) => {
        const op = parseTrace(line);
        if (op) send({ type: "op", op });
        // Feature rows change without any bus event (a PR opening, a ship), and
        // every one of those is on the timeline — so the timeline is the signal.
        pushState();
      });

      // Doubles as the keep-alive: a quiet floor still re-syncs, proxies don't
      // reap the stream, and a dead client is noticed (enqueue throws).
      const refresh = setInterval(pushState, 20_000);

      sseOpened();
      let done = false;
      cleanup = () => {
        if (done) return;
        done = true;
        sseClosed();
        unsubBus();
        unsubTrace();
        clearInterval(refresh);
        if (pending) clearTimeout(pending);
        try {
          controller.close();
        } catch {
          // already closed by the client
        }
      };

      send({ type: "snapshot", ...floorSnapshot(), ops: recentOps() });
      req.signal.addEventListener("abort", cleanup, { once: true });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
