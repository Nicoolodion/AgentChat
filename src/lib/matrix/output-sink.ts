/**
 * Matrix integration — shared output-sink accessor.
 *
 * The bot registers a MatrixOutput (send/notice/typing/thoughtsRoom/controlRoom)
 * at startup; the scheduler, notify module and matrix-tool all reach it through
 * this indirection so there is exactly one place that owns the live bot client.
 */
import type { MatrixOutput } from "./modes";

let sink: MatrixOutput | null = null;

export function setOutputSink(out: MatrixOutput | null): void {
  sink = out;
}

export function getOutputSink(): MatrixOutput | null {
  return sink;
}
