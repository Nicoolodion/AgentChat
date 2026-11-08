import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendLiveContent,
  appendLiveReasoning,
  beginLiveRun,
  endLiveRun,
  flushLiveSegments,
  getLiveSnapshot,
  markLiveToolStarted,
  resetLiveRunStateForTests,
  subscribeLiveRun,
  truncateLiveContent,
} from "@/lib/agent/live-state";

describe("agent live run snapshots", () => {
  beforeEach(() => {
    resetLiveRunStateForTests();
  });

  it("returns null before a run starts", () => {
    expect(getLiveSnapshot("s1")).toBeNull();
  });

  it("materializes in-progress content/reasoning as tail segments", () => {
    beginLiveRun("s1");
    appendLiveReasoning("s1", "thinking...");
    appendLiveContent("s1", "Hello");
    appendLiveContent("s1", " world");

    const snapshot = getLiveSnapshot("s1");
    expect(snapshot).not.toBeNull();
    expect(snapshot!.content).toBe("Hello world");
    expect(snapshot!.reasoning).toBe("thinking...");
    expect(snapshot!.contentSegments).toEqual([{ text: "Hello world", beforeToolIndex: 0 }]);
    expect(snapshot!.reasoningSegments).toEqual([{ text: "thinking...", beforeToolIndex: 0 }]);
  });

  it("orders flushed segments around tool calls", () => {
    beginLiveRun("s1");
    appendLiveContent("s1", "before");
    flushLiveSegments("s1");
    markLiveToolStarted("s1");
    appendLiveContent("s1", "after");

    const snapshot = getLiveSnapshot("s1")!;
    expect(snapshot.startedToolCount).toBe(1);
    expect(snapshot.contentSegments).toEqual([
      { text: "before", beforeToolIndex: 0 },
      { text: "after", beforeToolIndex: 1 },
    ]);
  });

  it("truncates rolled-back content", () => {
    beginLiveRun("s1");
    appendLiveContent("s1", "keep this then drop this");
    truncateLiveContent("s1", 9);
    expect(getLiveSnapshot("s1")!.content).toBe("keep this");
  });

  it("notifies subscribers and stops after unsubscribe", () => {
    const listener = vi.fn();
    beginLiveRun("s1");
    const unsubscribe = subscribeLiveRun("s1", listener);
    appendLiveContent("s1", "token");
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    listener.mockClear();
    appendLiveContent("s1", "more");
    expect(listener).not.toHaveBeenCalled();
  });

  it("clears state when the run ends", () => {
    beginLiveRun("s1");
    endLiveRun("s1");
    expect(getLiveSnapshot("s1")).toBeNull();
  });
});
