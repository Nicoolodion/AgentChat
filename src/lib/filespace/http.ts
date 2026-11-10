import { NextResponse } from "next/server";

import { FilespaceError } from "@/lib/filespace/errors";

export function filespaceErrorResponse(error: unknown): NextResponse {
  if (error instanceof FilespaceError) {
    return NextResponse.json({ error: error.message }, { status: error.statusCode });
  }
  console.error("[Filespace Error]", error);
  return NextResponse.json({ error: "Filespace request failed." }, { status: 500 });
}

export async function readFilespaceJson(request: Request): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new FilespaceError("A JSON body is required.", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new FilespaceError("A JSON object body is required.", 400);
  }
  return parsed as Record<string, unknown>;
}
