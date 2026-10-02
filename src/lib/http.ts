import { isIP } from "node:net";

import { NextResponse } from "next/server";

export function requestIp(request: Request): string {
  const fwd = request.headers.get("x-forwarded-for");
  if (fwd) {
    const parts = fwd
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    // With a known proxy chain (TRUSTED_PROXY_HOPS), each trusted proxy appends
    // the address it saw, so the real client sits `hops` entries from the right.
    // Unset preserves the legacy behavior: trust the first (leftmost) entry —
    // but only after validating it is a real IP.
    const hops = Number.parseInt(process.env.TRUSTED_PROXY_HOPS ?? "", 10);
    const candidate =
      Number.isFinite(hops) && hops > 0 ? parts[parts.length - hops] : parts[0];
    if (candidate && isIP(candidate)) return candidate;
  }
  const realIp = request.headers.get("x-real-ip")?.trim() ?? "";
  if (isIP(realIp)) return realIp;
  return "unknown";
}

export function jsonError(message: string, status = 400): NextResponse {
  return NextResponse.json({ error: message }, { status });
}
