/**
 *   GET  /api/matrix/tasks/[id]  — task detail (with run history + traces)
 *   POST /api/matrix/tasks/[id]  body { action: pause|resume|delete }
 * GET is admin-identity; POST also requires the unlock cookie + CSRF header.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAdminIdentity } from "@/lib/admin";
import { requireCsrfHeader } from "@/lib/csrf";
import { isConfigured } from "@/lib/matrix/client";
import { deleteTask, getTask, pauseTask, resumeTask } from "@/lib/matrix/tasks";
import { logAction } from "@/lib/matrix/memory";

const actionSchema = z.object({ action: z.enum(["pause", "resume", "delete"]) });

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const guard = await requireAdminIdentity(request);
  if (!guard.ok) return guard.response;
  if (!isConfigured()) return NextResponse.json({ error: "Matrix not configured" }, { status: 503 });

  const { id } = await params;
  const task = await getTask(id);
  if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });
  return NextResponse.json({ task });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminIdentity(request);
  if (!guard.ok) return guard.response;
  if (!isConfigured()) return NextResponse.json({ error: "Matrix not configured" }, { status: 503 });

  const { id } = await params;
  const parsed = actionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 });

  const { action } = parsed.data;
  if (action === "pause") {
    const t = await pauseTask(id);
    if (!t) return NextResponse.json({ error: "Task not found" }, { status: 404 });
    await logAction(`[task] paused ${id} via admin UI`).catch(() => undefined);
    return NextResponse.json({ task: t });
  }
  if (action === "resume") {
    const t = await resumeTask(id);
    if (!t) return NextResponse.json({ error: "Task not found" }, { status: 404 });
    await logAction(`[task] resumed ${id} via admin UI`).catch(() => undefined);
    return NextResponse.json({ task: t });
  }
  const ok = await deleteTask(id);
  if (!ok) return NextResponse.json({ error: "Task not found" }, { status: 404 });
  await logAction(`[task] deleted ${id} via admin UI`).catch(() => undefined);
  return NextResponse.json({ ok: true });
}
