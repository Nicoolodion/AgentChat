import { afterAll, describe, expect, it, vi } from "vitest";

// The sandbox client only reads these flags from env; mocking avoids parsing the
// whole server env schema (and zod) just to exercise the transfer helpers.
vi.mock("@/lib/env", () => ({
  env: {
    AGENT_SANDBOX_URL: "http://sandbox.test",
    SANDBOX_AUTH_TOKEN: "test-token",
    AGENT_AUDIO_ENABLED: false,
    AGENT_OCR_ENABLED: false,
  },
}));

const ORIGINAL_SANDBOX_URL = process.env.AGENT_SANDBOX_URL;
const ORIGINAL_SANDBOX_TOKEN = process.env.SANDBOX_AUTH_TOKEN;
process.env.AGENT_SANDBOX_URL = "http://sandbox.test";
process.env.SANDBOX_AUTH_TOKEN = "test-token";

async function loadSandbox() {
  return await import("@/lib/agent/sandbox");
}

afterAll(() => {
  vi.unstubAllGlobals();
  if (ORIGINAL_SANDBOX_URL === undefined) delete process.env.AGENT_SANDBOX_URL;
  else process.env.AGENT_SANDBOX_URL = ORIGINAL_SANDBOX_URL;
  if (ORIGINAL_SANDBOX_TOKEN === undefined) delete process.env.SANDBOX_AUTH_TOKEN;
  else process.env.SANDBOX_AUTH_TOKEN = ORIGINAL_SANDBOX_TOKEN;
});

describe("sandbox streaming client ↔ Python route contract", () => {
  it("uploads raw bytes with encoded path, bearer auth and optional hash header", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: true,
          path: "/workspace/session-stream-1/output/résumé 100% #?.bin",
          size: 3,
          sha256: "a".repeat(64),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { sandboxFileStreamUpload } = await loadSandbox();

    const relPath = "output/résumé 100% #?.bin";
    const body = new Uint8Array([1, 2, 3]);
    const result = await sandboxFileStreamUpload("session-stream-1", relPath, body, {
      sha256: "A".repeat(64),
    });
    expect(result).toEqual({
      path: "/workspace/session-stream-1/output/résumé 100% #?.bin",
      size: 3,
      sha256: "a".repeat(64),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit & { duplex?: string }];
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe("http://sandbox.test/file/stream");
    // URLSearchParams encodes path/session so '#', '%', spaces and unicode survive.
    expect(url).not.toContain("#");
    expect(parsed.searchParams.get("session_id")).toBe("session-stream-1");
    expect(parsed.searchParams.get("path")).toBe(relPath);
    expect(parsed.searchParams.get("encoding")).toBe("raw");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(body);
    expect(init.duplex).toBe("half");
    expect(init.headers).toEqual({
      "Content-Type": "application/octet-stream",
      Authorization: "Bearer test-token",
      "X-Sandbox-Sha256": "A".repeat(64),
    });
  });

  it("sends base64 as the request body with encoding=base64 and maps JSON errors", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            path: "/workspace/s/output/a.bin",
            size: 3,
            sha256: "b".repeat(64),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValue(
        new Response(
          JSON.stringify({ success: false, error: "SHA-256 mismatch: uploaded bytes differ" }),
          { status: 422, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const { sandboxFileStreamUpload } = await loadSandbox();

    const encodedBody = new TextEncoder().encode("YWJj");
    await sandboxFileStreamUpload("session-stream-1", "output/a.bin", encodedBody, {
      encoding: "base64",
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/file/stream");
    expect(parsed.searchParams.get("encoding")).toBe("base64");
    expect(parsed.searchParams.get("path")).toBe("output/a.bin");
    expect(init.body).toBe(encodedBody);

    await expect(
      sandboxFileStreamUpload("session-stream-1", "output/a.bin", encodedBody, {
        encoding: "base64",
        sha256: "0".repeat(64),
      }),
    ).rejects.toMatchObject({
      name: "SandboxError",
      statusCode: 422,
      message: expect.stringContaining("SHA-256 mismatch"),
    });
  });

  it("downloads with encoded path and Range header mapping, preserving upstream status/headers", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(new Uint8Array([97, 98]), {
        status: 206,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": "2",
          "Content-Range": "bytes 0-1/10",
          "Accept-Ranges": "bytes",
          "X-Sandbox-File-Size": "10",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { sandboxFileStreamDownload } = await loadSandbox();

    const relPath = "output/résumé #?.bin";
    const res = await sandboxFileStreamDownload("session-stream-1", relPath, {
      range: { start: 0, end: 1 },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 0-1/10");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([97, 98]));

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe("http://sandbox.test/file/download");
    expect(parsed.searchParams.get("session_id")).toBe("session-stream-1");
    expect(parsed.searchParams.get("path")).toBe(relPath);
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({
      Authorization: "Bearer test-token",
      Range: "bytes=0-1",
    });

    // Suffix range contract expected by the Python server for `bytes=-8`.
    await sandboxFileStreamDownload("session-stream-1", relPath, { range: { end: 8 } });
    const suffixHeaders = (fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].headers;
    expect(suffixHeaders).toEqual({
      Authorization: "Bearer test-token",
      Range: "bytes=-8",
    });

    await sandboxFileStreamDownload("session-stream-1", relPath, { range: { start: 4 } });
    const openHeaders = (fetchMock.mock.calls[2] as unknown as [string, RequestInit])[1].headers;
    expect(openHeaders).toEqual({
      Authorization: "Bearer test-token",
      Range: "bytes=4-",
    });
  });

  it("maps non-OK download responses to SandboxError with the server error message", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ success: false, error: "Requested range not satisfiable" }), {
        status: 416,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { sandboxFileStreamDownload } = await loadSandbox();

    await expect(
      sandboxFileStreamDownload("session-stream-1", "output/a.bin", { range: { start: 99 } }),
    ).rejects.toMatchObject({
      name: "SandboxError",
      statusCode: 416,
      message: expect.stringContaining("Requested range not satisfiable"),
    });
  });

  it("posts the manifest request body/headers the Python route expects and parses the response", async () => {
    const payload = {
      success: true,
      files: [
        {
          path: "output/résumé #?.bin",
          size: 3,
          mime_type: "application/octet-stream",
          sha256: "c".repeat(64),
          modified_at: "2026-12-26T00:00:00",
        },
      ],
      total_bytes: 3,
      truncated: false,
    };
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { sandboxFileManifest } = await loadSandbox();

    const result = await sandboxFileManifest("session-stream-1", { path: "output", maxFiles: 25 });
    expect(result).toEqual({
      files: payload.files,
      total_bytes: 3,
      truncated: false,
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://sandbox.test/file/manifest");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "Content-Type": "application/json",
      Authorization: "Bearer test-token",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      session_id: "session-stream-1",
      path: "output",
      max_files: 25,
    });

    await sandboxFileManifest("session-stream-1");
    const defaultBody = JSON.parse(
      String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body),
    );
    expect(defaultBody).toEqual({ session_id: "session-stream-1" });
  });
});
