/** Shared SSE writing helpers for native streaming routes. */
import { NATIVE_SSE_HEADERS } from "@native-protocol";

const encoder = new TextEncoder();

export function sseResponseHeaders(extra?: Record<string, string>): Record<string, string> {
  return { ...NATIVE_SSE_HEADERS, ...(extra ?? {}) };
}

export function writeSse(
  controller: ReadableStreamDefaultController,
  event: string,
  data: unknown,
): void {
  const encoded = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  try {
    if (controller.desiredSize !== null && controller.desiredSize <= 0) {
      // Backpressure-safe enqueue for non-terminal frames. Callers that send a
      // terminal frame right before close() should prefer writeSseSync.
      void Promise.resolve().then(() => {
        try {
          controller.enqueue(encoded);
        } catch {
          /* stream closed */
        }
      });
      return;
    }
    controller.enqueue(encoded);
  } catch {
    /* controller closed — ignore */
  }
}

/** Write a frame synchronously (never deferred). Returns false if closed. */
export function writeSseSync(
  controller: ReadableStreamDefaultController,
  event: string,
  data: unknown,
): boolean {
  const encoded = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  try {
    controller.enqueue(encoded);
    return true;
  } catch {
    return false;
  }
}

export function writeSseComment(
  controller: ReadableStreamDefaultController,
  comment: string,
): void {
  const encoded = encoder.encode(`: ${comment}\n\n`);
  try {
    controller.enqueue(encoded);
  } catch {
    /* stream closed */
  }
}

export function safeCloseStream(controller: ReadableStreamDefaultController): void {
  try {
    controller.close();
  } catch {
    /* already closed */
  }
}
