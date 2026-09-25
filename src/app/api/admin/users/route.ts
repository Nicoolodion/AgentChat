import { NextResponse } from "next/server";

import { requireAdminApi } from "@/lib/admin";
import { ADMIN_USERS_PAGE_SIZE, listAdminUsers } from "@/lib/admin-users";

/** GET /api/admin/users?cursor=<id>&limit=10 — one page of users, newest first. */
export async function GET(request: Request) {
  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const { searchParams } = new URL(request.url);
  const cursor = searchParams.get("cursor");
  const limitRaw = Number.parseInt(searchParams.get("limit") ?? "", 10);
  const limit = Number.isFinite(limitRaw) ? limitRaw : ADMIN_USERS_PAGE_SIZE;

  const result = await listAdminUsers(cursor, limit);
  return NextResponse.json(result);
}
