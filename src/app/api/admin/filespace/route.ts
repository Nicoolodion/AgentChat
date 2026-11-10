import { NextResponse } from "next/server";

import { requireAdminApi } from "@/lib/admin";
import { listAdminFilespaces } from "@/lib/admin-filespace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/admin/filespace — workspace overview (names stay encrypted). */
export async function GET(request: Request) {
  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  return NextResponse.json(await listAdminFilespaces());
}
