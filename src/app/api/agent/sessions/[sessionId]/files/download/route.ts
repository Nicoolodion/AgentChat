/**
 * GET /api/agent/sessions/:sessionId/files/download?path=...
 * Download a file or a zipped folder from the workspace.
 *
 * The session workspace is owned by a per-session uid (mode 0700), so the host
 * process cannot read it directly. We proxy through the sandbox server (root +
 * as_session_uid): /file/info to detect file vs directory, /file/read (base64)
 * for file bytes, and recursive /file/list + /file/read for folder zips. A
 * host-filesystem fallback is kept for when the sandbox is offline.
 */
import { resolveAuthContext } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  sandboxFileRead,
  sandboxFileInfo,
  sandboxFileList,
  SandboxError,
} from "@/lib/agent/sandbox";
import { resolveHostWorkspaceFile, getHostWorkspacePath } from "@/lib/agent/workspace";
import { readFile, stat, rm } from "node:fs/promises";
import path from "node:path";

function jsonError(message: string, status: number) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> }
) {
  try {
    const auth = await resolveAuthContext(request);
    if (!auth) {
      return jsonError("Unauthorized", 401);
    }

    const { sessionId } = await context.params;
    const session = await prisma.agentSession.findUnique({ where: { id: sessionId } });
    if (!session) return jsonError("Session not found", 404);
    if (session.userId !== auth.userId) return jsonError("Access denied", 403);

    const { searchParams } = new URL(request.url);
    const filePath = searchParams.get("path") ?? "";
    const isPreview = searchParams.get("preview") === "1";

    if (!filePath) {
      return jsonError("Invalid path", 400);
    }

    const workspaceRoot = getHostWorkspacePath(sessionId);
    const resolvedPath = path.resolve(workspaceRoot, filePath);
    const relPath = path.relative(workspaceRoot, resolvedPath);
    if (relPath.startsWith("..") || path.isAbsolute(relPath)) {
      return jsonError("Invalid path", 400);
    }

    try {
      return await downloadViaSandbox(sessionId, filePath, isPreview, searchParams);
    } catch (err) {
      // The sandbox was reached and returned an error (or our own response-cap
      // guard rejected an oversized payload). Surface that — do NOT fall through
      // to the host read: isolated session workspaces are mode 0700 owned by a
      // per-session uid, so the host app cannot stat/read them, and the host
      // path would return a JSON "File not found" 404 that browsers honoring
      // `download` save as "download.json" (matching the reported bug).
      if (err instanceof SandboxError) {
        const code = err.statusCode && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : 500;
        return jsonError(err.message || "Download failed", code);
      }
      // Genuine sandbox-unreachable (network/connection) error — the host
      // read is the legacy fallback for pre-isolation sessions.
      return await downloadViaHost(sessionId, filePath, isPreview, searchParams);
    }
  } catch (error) {
    console.error("[Agent Files Download Error]", error);
    return jsonError("Internal server error", 500);
  }
}

// ── Sandbox path ────────────────────────────────────────────────────────────

async function downloadViaSandbox(
  sessionId: string,
  filePath: string,
  isPreview: boolean,
  searchParams: URLSearchParams
) {
  const info = await sandboxFileInfo(sessionId, filePath);

  if (info.is_directory) {
    const folderName = filePath.replace(/\/$/, "").split("/").pop() ?? "download";
    const { items, skipped } = await collectFolder(sessionId, filePath);
    const JSZip = (await import("jszip")).default;
    const zip = new JSZip();
    for (const item of items) {
      zip.file(item.name, item.data);
    }
    // When individual files could not be read (e.g. an oversized upload
    // attachment that exceeds the sandbox response cap), still ship the zip
    // and record what was omitted so the user isn't left guessing.
    if (skipped.length > 0) {
      const manifest = skipped
        .map((s) => `${s.path}\t${s.reason}`)
        .join("\n");
      zip.file("_SKIPPED_FILES.txt", manifest);
    }
    const binary = await zip.generateAsync({ type: "nodebuffer" });
    return new Response(new Uint8Array(binary), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${folderName}.zip"`,
        "Content-Length": String(binary.length),
      },
    });
  }

  const read = await sandboxFileRead(sessionId, filePath, "base64");
  const binary = Buffer.from(read.content, "base64");
  const fileName = filePath.split("/").pop() ?? "download";
  const mimeType = searchParams.get("mimeType") ?? getMimeType(fileName);

  return new Response(binary, {
    headers: {
      "Content-Type": mimeType,
      "Content-Disposition": `${isPreview ? "inline" : "attachment"}; filename="${fileName}"`,
      "Content-Length": String(binary.length),
    },
  });
}

async function collectFolder(
  sessionId: string,
  folderRel: string
): Promise<{
  items: Array<{ name: string; data: Buffer }>;
  skipped: Array<{ path: string; reason: string }>;
}> {
  const items: Array<{ name: string; data: Buffer }> = [];
  const skipped: Array<{ path: string; reason: string }> = [];

  async function walk(relToSession: string, relToFolder: string) {
    const dirPath = relToSession === "" ? "/" : relToSession;
    let entries;
    try {
      entries = await sandboxFileList(sessionId, dirPath);
    } catch (e) {
      skipped.push({ path: relToFolder || "/", reason: errorMessage(e) });
      return;
    }
    for (const entry of entries) {
      const childRelToSession = relToSession ? `${relToSession}/${entry.name}` : entry.name;
      const childRelToFolder = relToFolder ? `${relToFolder}/${entry.name}` : entry.name;
      if (entry.is_directory) {
        await walk(childRelToSession, childRelToFolder);
      } else {
        try {
          const r = await sandboxFileRead(sessionId, childRelToSession, "base64");
          items.push({ name: childRelToFolder, data: Buffer.from(r.content, "base64") });
        } catch (e) {
          // Skip files that can't be read whole (e.g. an oversized
          // attachment exceeding the sandbox response cap) instead of
          // aborting the entire folder download.
          skipped.push({ path: childRelToFolder, reason: errorMessage(e) });
        }
      }
    }
  }

  await walk(folderRel.replace(/^\/+/, ""), "");
  return { items, skipped };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

// ── Host fallback (sandbox offline) ─────────────────────────────────────────

async function downloadViaHost(
  sessionId: string,
  filePath: string,
  isPreview: boolean,
  searchParams: URLSearchParams
) {
  const resolvedPath = resolveHostWorkspaceFile(sessionId, filePath);
  const pathStat = await stat(resolvedPath).catch(() => null);
  if (!pathStat) {
    return jsonError("File not found", 404);
  }

  if (pathStat.isDirectory()) {
    const folderName = filePath.replace(/\/$/, "").split("/").pop() ?? "download";
    const { tmpdir } = await import("node:os");
    const tmpZip = path.join(tmpdir(), `agent-${sessionId}-${Date.now()}.zip`);
    await zipDirectory(resolvedPath, tmpZip);
    const binary = await readFile(tmpZip);
    await rm(tmpZip, { force: true }).catch(() => undefined);
    return new Response(binary, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${folderName}.zip"`,
        "Content-Length": String(binary.length),
      },
    });
  }

  const binary = await readFile(resolvedPath);
  const fileName = filePath.split("/").pop() ?? "download";
  const mimeType = searchParams.get("mimeType") ?? getMimeType(fileName);
  return new Response(binary, {
    headers: {
      "Content-Type": mimeType,
      "Content-Disposition": `${isPreview ? "inline" : "attachment"}; filename="${fileName}"`,
      "Content-Length": String(binary.length),
    },
  });
}

async function zipDirectory(srcDir: string, outZip: string): Promise<void> {
  const { spawn } = await import("node:child_process");
  const isWindows = process.platform === "win32";

  if (isWindows) {
    await new Promise<void>((resolve, reject) => {
      const ps = spawn("powershell", [
        "-NoProfile",
        "-Command",
        `Compress-Archive -Path '${srcDir.replace(/'/g, "''")}\*' -DestinationPath '${outZip.replace(/'/g, "''")}' -Force`,
      ]);
      ps.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`zip exited ${code}`))));
      ps.on("error", reject);
    });
    return;
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const z = spawn("zip", ["-r", "-q", outZip, "."], { cwd: srcDir });
      z.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`zip exited ${code}`))));
      z.on("error", reject);
    });
    return;
  } catch {
    // fall through to JSZip
  }

  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  await addDirToZip(zip, srcDir, "");
  const buf = await zip.generateAsync({ type: "nodebuffer" });
  const { writeFile } = await import("node:fs/promises");
  await writeFile(outZip, buf);
}

type JSZipInstance = {
  file: (name: string, data: Buffer | string) => void;
  generateAsync: (opts: { type: "nodebuffer" }) => Promise<Buffer>;
};

async function addDirToZip(zip: JSZipInstance, dir: string, prefix: string): Promise<void> {
  const { readdir } = await import("node:fs/promises");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await addDirToZip(zip, full, rel);
    } else {
      const data = await readFile(full);
      zip.file(rel, data);
    }
  }
}

function getMimeType(fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase();
  const map: Record<string, string> = {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    html: "text/html",
    txt: "text/plain",
    md: "text/markdown",
    csv: "text/csv",
    json: "application/json",
    js: "text/javascript",
    ts: "text/typescript",
    py: "text/x-python",
    css: "text/css",
    zip: "application/zip",
  };
  return map[ext ?? ""] ?? "application/octet-stream";
}
