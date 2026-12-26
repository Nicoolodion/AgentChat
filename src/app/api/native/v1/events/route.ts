import {
  NATIVE_EVENTS_HEARTBEAT_MS,
  NATIVE_EVENTS_POLL_MS,
  type NativeEvent,
} from "@native-protocol";
import { prisma } from "@/lib/prisma";

import { requireNativeRequest } from "@/lib/native/http";
import { listNativeEvents, subscribeDeviceEvents } from "@/lib/native/events";
import {
  safeCloseStream,
  sseResponseHeaders,
  writeSseComment,
  writeSseSync,
} from "@/lib/native/sse";

export const dynamic = "force-dynamic";

const MAX_STREAM_DURATION_MS = 15 * 60 * 1000;
const AUTH_RECHECK_MS = 15 * 1000;

/**
 * GET /api/native/v1/events?after=<cursor>
 *
 * Durable SSE inbox for one device. Replays every stored NativeEvent after
 * `after`, then streams new events live. Heartbeats every 15s; the connection
 * is capped at 15 minutes (the client reconnects with its last id). Token
 * expiry/revocation is re-validated periodically and a revoke closes the
 * stream after flushing any pending `device.revoked` event.
 */
export async function GET(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;

  const { ctx } = guard;
  const url = new URL(request.url);
  const afterParsed = Number.parseInt(url.searchParams.get("after") ?? "0", 10);
  const after = Number.isFinite(afterParsed) && afterParsed > 0 ? afterParsed : 0;

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let cursor = after;
      let draining = false;
      let drainAgain = false;

      const timers: Array<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>> = [];
      let unsubscribe: (() => void) | undefined;

      const clearTimers = () => {
        for (const timer of timers) {
          clearTimeout(timer as ReturnType<typeof setTimeout>);
          clearInterval(timer as ReturnType<typeof setInterval>);
        }
        timers.length = 0;
        unsubscribe?.();
        unsubscribe = undefined;
      };

      const close = () => {
        if (closed) return;
        closed = true;
        clearTimers();
        safeCloseStream(controller);
      };

      const drain = async () => {
        if (closed) return;
        if (draining) {
          drainAgain = true;
          return;
        }
        draining = true;
        try {
          // Loop while a full page came back so a backlog > limit drains in
          // one pass without waiting for the next notify.
          for (;;) {
            if (closed) break;
            const events: NativeEvent[] = await listNativeEvents({
              deviceId: ctx.device.id,
              userKey: ctx.auth.userKey,
              after: cursor,
              limit: 100,
            });
            if (events.length === 0) break;
            for (const event of events) {
              if (closed) break;
              cursor = Math.max(cursor, event.id);
              writeSseSync(controller, "native_event", event);
              if (event.type === "device.revoked") {
                close();
                return;
              }
            }
            if (events.length < 100) break;
          }
        } catch {
          // Transient DB error: the poll timer retries; never break the socket
          // over one failed read.
        } finally {
          draining = false;
          if (drainAgain && !closed) {
            drainAgain = false;
            void drain();
          }
        }
      };

      request.signal.addEventListener("abort", close, { once: true });

      // Subscribe before the first drain so no event created during the query
      // is missed (list + notify idempotent).
      unsubscribe = subscribeDeviceEvents(ctx.device.id, () => {
        void drain();
      });

      timers.push(
        setInterval(() => {
          if (!closed) writeSseComment(controller, "ping");
        }, NATIVE_EVENTS_HEARTBEAT_MS),
      );

      timers.push(
        setInterval(() => {
          void drain();
        }, NATIVE_EVENTS_POLL_MS),
      );

      timers.push(
        setInterval(() => {
          void (async () => {
            if (closed) return;
            try {
              const token = await prisma.nativeToken.findUnique({
                where: { id: ctx.tokenId },
                select: {
                  revokedAt: true,
                  accessExpiresAt: true,
                  device: { select: { revokedAt: true } },
                },
              });
              const invalid =
                !token ||
                token.revokedAt !== null ||
                token.device.revokedAt !== null ||
                token.accessExpiresAt.getTime() <= Date.now();
              if (!invalid) return;
              // Flush pending events (e.g. device.revoked) before disconnecting.
              await drain();
              close();
            } catch {
              // keep the stream open; next recheck retries
            }
          })();
        }, AUTH_RECHECK_MS),
      );

      timers.push(
        setTimeout(() => {
          close();
        }, MAX_STREAM_DURATION_MS),
      );

      void drain();
    },
  });

  return new Response(stream, {
    headers: sseResponseHeaders({ "X-AgentChat-Device-Id": ctx.device.id }),
  });
}
