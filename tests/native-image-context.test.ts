import { describe, expect, it } from "vitest";
import {
  IMAGE_OMITTED_LIMIT,
  IMAGE_OMITTED_UNSUPPORTED,
  applyNativeImagePolicy,
  estimateInputCharacters,
} from "@/lib/native/image-context";
import type { NativeInferenceMessage } from "@native-protocol";

function dataUrl(payload = "a".repeat(64), mime = "image/png"): string {
  return `data:${mime};base64,${payload}`;
}

function userWithImages(urls: string[], text = "look at these"): NativeInferenceMessage[] {
  return [
    {
      role: "user",
      content: [
        { type: "text", text },
        ...urls.map((url) => ({ type: "image_url" as const, image_url: { url } })),
      ],
    },
  ];
}

describe("native image context policy", () => {
  it("strips image parts for non-vision models with a text placeholder", () => {
    const result = applyNativeImagePolicy({
      messages: userWithImages([dataUrl(), dataUrl()]),
      supportsVision: false,
    });
    expect(result.changed).toBe(true);
    expect(result.omittedUnsupported).toBe(2);
    expect(result.keptImages).toBe(0);
    const content = result.messages[0]!.content as Array<{ type: string; text?: string }>;
    expect(content).toEqual([
      { type: "text", text: "look at these" },
      { type: "text", text: IMAGE_OMITTED_UNSUPPORTED },
      { type: "text", text: IMAGE_OMITTED_UNSUPPORTED },
    ]);
  });

  it("keeps the most recent images up to maxImages and drops the oldest first", () => {
    const urls = [dataUrl("a".repeat(40)), dataUrl("b".repeat(40)), dataUrl("c".repeat(40)), dataUrl("d".repeat(40))];
    const result = applyNativeImagePolicy({
      messages: userWithImages(urls),
      supportsVision: true,
      maxImages: 2,
    });
    expect(result.totalImages).toBe(4);
    expect(result.keptImages).toBe(2);
    expect(result.omittedForLimit).toBe(2);
    const content = result.messages[0]!.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(content[1]).toEqual({ type: "text", text: IMAGE_OMITTED_LIMIT });
    expect(content[2]).toEqual({ type: "text", text: IMAGE_OMITTED_LIMIT });
    expect(content[3]!.image_url?.url).toBe(urls[2]);
    expect(content[4]!.image_url?.url).toBe(urls[3]);
  });

  it("prunes the oldest image when the context budget is exceeded, preserving all text", () => {
    const big = dataUrl("x".repeat(20_000));
    const messages = userWithImages([big, big], "important instruction");
    // 2 images ≈ 2 * 20040 chars; budget chars = contextLength * 4.
    const result = applyNativeImagePolicy({
      messages,
      supportsVision: true,
      maxImages: 6,
      contextLength: 6000, // 24k chars: only one image fits
    });
    expect(result.omittedForContext).toBe(1);
    expect(result.keptImages).toBe(1);
    const content = result.messages[0]!.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(content[0]).toEqual({ type: "text", text: "important instruction" });
    expect(content[1]).toEqual({ type: "text", text: IMAGE_OMITTED_LIMIT });
    expect(content[2]!.image_url?.url).toBe(big);
  });

  it("never drops the latest image for the provider maxImages limit", () => {
    const latest = dataUrl("z".repeat(64));
    const result = applyNativeImagePolicy({
      messages: userWithImages([dataUrl(), latest]),
      supportsVision: true,
      maxImages: 1,
    });
    expect(result.keptImages).toBe(1);
    const content = result.messages[0]!.content as Array<{ type: string; image_url?: { url: string } }>;
    expect(content[content.length - 1]!.image_url?.url).toBe(latest);
  });

  it("validates remaining images but does not reject an oversized image that was pruned", () => {
    const huge = `data:image/png;base64,${"A".repeat(Math.ceil((5 * 1024 * 1024 * 4) / 3) + 100)}`;
    const small = dataUrl();
    // Huge is oldest and gets dropped by maxImages=1; only the small one is sent.
    const ok = applyNativeImagePolicy({
      messages: userWithImages([huge, small]),
      supportsVision: true,
      maxImages: 1,
    });
    expect(ok.keptImages).toBe(1);

    expect(() =>
      applyNativeImagePolicy({
        messages: userWithImages([huge]),
        supportsVision: true,
        maxImages: 1,
      }),
    ).toThrow(/exceeds/i);
  });

  it("rejects image parts outside user messages and unsupported formats", () => {
    expect(() =>
      applyNativeImagePolicy({
        messages: [
          {
            role: "assistant",
            content: [{ type: "image_url", image_url: { url: dataUrl() } }],
          },
        ],
        supportsVision: true,
      }),
    ).toThrow(/only allowed in user messages/i);

    expect(() =>
      applyNativeImagePolicy({
        messages: userWithImages(["data:text/plain;base64,AAAA"]),
        supportsVision: true,
      }),
    ).toThrow(/Unsupported image URL format/i);
  });

  it("includes an image contribution in estimateInputCharacters", () => {
    const url = dataUrl("q".repeat(500));
    const textOnly = estimateInputCharacters({
      messages: [{ role: "user", content: "hello" }],
    });
    const withImage = estimateInputCharacters({ messages: userWithImages([url], "hello") });
    expect(withImage).toBeGreaterThan(textOnly);
    expect(withImage).toBeGreaterThanOrEqual("hello".length + url.length);
  });
});
