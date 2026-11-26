import { NextResponse } from "next/server";

import { FilespaceError, isUniqueConstraintError } from "@/lib/filespace/errors";

export function filespaceErrorResponse(error: unknown): NextResponse {
  if (error instanceof FilespaceError) {
    return NextResponse.json({ error: error.message }, { status: error.statusCode });
  }
  // A concurrent duplicate create (double-submit / id collision) surfaces as
  // P2002; report it as a conflict rather than a generic 500.
  if (isUniqueConstraintError(error)) {
    return NextResponse.json(
      { error: "This item already exists. Please retry." },
      { status: 409 },
    );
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
