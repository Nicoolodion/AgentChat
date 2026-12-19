import { describe, expect, it } from "vitest";

import { PROVIDER_SESSION_HEADER, providerSessionHeaders } from "@/lib/providers/session";

describe("providerSessionHeaders", () => {
  it("sends the conversation id in the accepted x-session-id header", () => {
    expect(providerSessionHeaders("clx1abc234")).toEqual({
      [PROVIDER_SESSION_HEADER]: "clx1abc234",
    });
    expect(PROVIDER_SESSION_HEADER).toBe("x-session-id");
  });

  it("trims surrounding whitespace", () => {
    expect(providerSessionHeaders("  chat-1  ")).toEqual({ "x-session-id": "chat-1" });
  });

  it("omits the header when there is no usable id", () => {
    expect(providerSessionHeaders(undefined)).toBeUndefined();
    expect(providerSessionHeaders(null)).toBeUndefined();
    expect(providerSessionHeaders("")).toBeUndefined();
    expect(providerSessionHeaders("   ")).toBeUndefined();
  });

  it("rejects ids that are not printable ASCII or exceed 256 chars", () => {
    expect(providerSessionHeaders("chat\nid")).toBeUndefined();
    expect(providerSessionHeaders("chat\u00e9")).toBeUndefined();
    expect(providerSessionHeaders("x".repeat(257))).toBeUndefined();
    expect(providerSessionHeaders("x".repeat(256))).toEqual({
      "x-session-id": "x".repeat(256),
    });
  });
});
