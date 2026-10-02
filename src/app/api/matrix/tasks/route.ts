/**
 * Task CRUD for the admin UI.
 *   POST   /api/matrix/tasks           — create
 *   GET    /api/matrix/tasks/[id]      — detail (with run history)
 *   POST   /api/matrix/tasks/[id]      — { action: pause|resume|delete }|{ action: run }
 * Admin identity + unlock cookie, CSRF header on mutations.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAdminIdentity } from "@/lib/admin";
import { requireCsrfHeader } from "@/lib/csrf";
import { isConfigured } from "@/lib/matrix/client";
import {
  createTask,
  isValidSchedule,
} from "@/lib/matrix/tasks";
import type { RuntimeMode } from "@/lib/matrix/types";
import { isRuntimeMode } from "@/lib/matrix/types";
import { logAction } from "@/lib/matrix/memory";

const createSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(10_000),
  schedule: z
    .string()
    .min(1)
    .max(200)
    .refine(isValidSchedule, { message: "Invalid schedule expression" }),
  mode: z.enum(["chat", "agent", "persona"]).optional(),
  owner: z.enum(["user", "agent"]).optional(),
  notifyUser: z.boolean().optional(),
  targetRoom: z.string().nullable().optional(),
});

export async function POST(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminIdentity(request);
  if (!guard.ok) return guard.response;
  if (!isConfigured()) return NextResponse.json({ error: "Matrix not configured" }, { status: 503 });

  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body", issues: parsed.error.issues }, { status: 400 });
  const d = parsed.data;
  const mode: RuntimeMode = d.mode && isRuntimeMode(d.mode) ? d.mode : "agent";
  const task = await createTask({
    name: d.name,
    description: d.description,
    schedule: d.schedule,
    mode,
    owner: d.owner ?? "user",
    notifyUser: d.notifyUser ?? true,
    targetRoom: d.targetRoom ?? null,
  });
  await logAction(`[task] created ${task.id} (${task.name}) via admin UI`).catch(() => undefined);
  return NextResponse.json({ task }, { status: 201 });
}
