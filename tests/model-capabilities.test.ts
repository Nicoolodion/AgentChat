import { describe, expect, it } from "vitest";

import { parallelToolConcurrency, supportsParallelToolCalls } from "@/lib/agent/model-capabilities";

describe("supportsParallelToolCalls", () => {
  it("defaults to true for modern OpenAI-compatible tool-calling models", () => {
    expect(supportsParallelToolCalls("gpt-4o")).toBe(true);
    expect(supportsParallelToolCalls("Qwen/Qwen3-235B-A22B")).toBe(true);
    expect(supportsParallelToolCalls("moonshotai/kimi-k2.6:thinking")).toBe(true);
    expect(supportsParallelToolCalls("neuralwatt:kimi-k2.7-code-flex")).toBe(true);
  });

  it("returns false for models known not to support parallel tool calls", () => {
    expect(supportsParallelToolCalls("o1")).toBe(false);
    expect(supportsParallelToolCalls("o1-preview")).toBe(false);
    expect(supportsParallelToolCalls("o3-mini")).toBe(false);
    expect(supportsParallelToolCalls("neuralwatt:o3")).toBe(false);
  });

  it("honors the AGENT_PARALLEL_TOOL_CALLS env override", () => {
    const old = process.env.AGENT_PARALLEL_TOOL_CALLS;
    try {
      process.env.AGENT_PARALLEL_TOOL_CALLS = "off";
      expect(supportsParallelToolCalls("gpt-4o")).toBe(false);
      process.env.AGENT_PARALLEL_TOOL_CALLS = "on";
      expect(supportsParallelToolCalls("o1")).toBe(true);
    } finally {
      if (old === undefined) delete process.env.AGENT_PARALLEL_TOOL_CALLS;
      else process.env.AGENT_PARALLEL_TOOL_CALLS = old;
    }
  });
});

describe("parallelToolConcurrency", () => {
  it("defaults to 4", () => {
    const old = process.env.AGENT_PARALLEL_TOOL_CONCURRENCY;
    try {
      delete process.env.AGENT_PARALLEL_TOOL_CONCURRENCY;
      expect(parallelToolConcurrency()).toBe(4);
    } finally {
      if (old !== undefined) process.env.AGENT_PARALLEL_TOOL_CONCURRENCY = old;
    }
  });

  it("reads the env override", () => {
    const old = process.env.AGENT_PARALLEL_TOOL_CONCURRENCY;
    try {
      process.env.AGENT_PARALLEL_TOOL_CONCURRENCY = "2";
      expect(parallelToolConcurrency()).toBe(2);
      process.env.AGENT_PARALLEL_TOOL_CONCURRENCY = "0";
      expect(parallelToolConcurrency()).toBe(4); // invalid -> default
    } finally {
      if (old === undefined) delete process.env.AGENT_PARALLEL_TOOL_CONCURRENCY;
      else process.env.AGENT_PARALLEL_TOOL_CONCURRENCY = old;
    }
  });
});
