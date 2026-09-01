import { describe, expect, it } from "vitest";

import { parseToolArgs, repairToolArgs, safeParseArgs } from "@/lib/agent/parse-args";

describe("safeParseArgs", () => {
  it("parses valid json", () => {
    expect(safeParseArgs('{"a":1,"b":"x"}')).toEqual({ a: 1, b: "x" });
  });
  it("recovers from trailing commas", () => {
    expect(safeParseArgs('{"a":1,}')).toEqual({ a: 1 });
    expect(safeParseArgs("[1,2,]")).toEqual([1, 2]);
  });
  it("extracts the first balanced object from noisy surrounding text", () => {
    expect(safeParseArgs('prefix {"a":2} suffix')).toEqual({ a: 2 });
  });
  it("returns empty object when nothing parses", () => {
    expect(safeParseArgs("totally not json")).toEqual({});
  });
});

describe("repairToolArgs", () => {
  it("handles markdown-fenced arguments", () => {
    expect(repairToolArgs('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(repairToolArgs('```\n{"path": "output/x.docx", "code": "x=1"}\n```')).toEqual({
      path: "output/x.docx",
      code: "x=1",
    });
  });

  it("handles single-quoted strings", () => {
    expect(repairToolArgs("{'path': 'output/a.pdf'}")).toEqual({ path: "output/a.pdf" });
    expect(repairToolArgs("{'name': 'it\\'s'}")).toEqual({ name: "it's" });
    // Does not corrupt inner double-quoted strings.
    expect(repairToolArgs('{"a": "already \\"quoted\\"", "b": \'single\'}')).toEqual({
      a: 'already "quoted"',
      b: "single",
    });
  });

  it("handles unquoted keys", () => {
    expect(repairToolArgs("{path: 'output/x.docx', code: 'print(1)'}")).toEqual({
      path: "output/x.docx",
      code: "print(1)",
    });
  });

  it("handles undefined values", () => {
    expect(repairToolArgs('{"a": undefined, "b": 1}')).toEqual({ a: null, b: 1 });
  });

  it("handles trailing commas after the object extraction", () => {
    expect(repairToolArgs('text {"a": 1,} more')).toEqual({ a: 1 });
  });

  it("returns null for genuinely unparseable input", () => {
    expect(repairToolArgs("not json at all")).toBeNull();
  });
});

describe("parseToolArgs", () => {
  it("reports ok for repairable input", () => {
    const r = parseToolArgs("{'a': 1,}");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.args).toEqual({ a: 1 });
  });
  it("reports error for unparseable input", () => {
    const r = parseToolArgs("nope");
    expect(r.ok).toBe(false);
  });
});
