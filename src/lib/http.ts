import { isIP } from "node:net";

import { NextResponse } from "next/server";

export function requestIp(request: Request): string {
  const fwd = request.headers.get("x-forwarded-for");
  const parts = fwd
    ? fwd
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
    : [];

  // With a known proxy chain (TRUSTED_PROXY_HOPS), each trusted proxy appends
  // the address it saw, so the real client sits `hops` entries from the right.
  const hops = Number.parseInt(process.env.TRUSTED_PROXY_HOPS ?? "", 10);
  if (Number.isFinite(hops) && hops > 0 && parts.length > 0) {
    const candidate = parts[parts.length - hops];
    if (candidate && isIP(candidate)) return candidate;
  }

  // Without an explicit hop count, X-Real-IP is the safe primary source: a
  // reverse proxy overwrites it with the socket peer, whereas the leftmost
  // X-Forwarded-For entry is fully client-controlled. Trusting the leftmost
  // entry made the per-IP rate limiter trivially bypassable by rotating the
  // header. X-Real-IP is used only when it is a real IP.
  const realIp = request.headers.get("x-real-ip")?.trim() ?? "";
  if (isIP(realIp)) return realIp;

  // Last resort: the RIGHTMOST XFF entry (appended by the nearest proxy), not
  // the client-supplied leftmost one.
  const candidate = parts[parts.length - 1];
  if (candidate && isIP(candidate)) return candidate;

  return "unknown";
}

export function jsonError(message: string, status = 400): NextResponse {
  return NextResponse.json({ error: message }, { status });
}

export function jsonRateLimited(retryAfterSeconds: number): NextResponse {
  return NextResponse.json(
    { error: `Too many attempts. Retry in ${retryAfterSeconds}s.` },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
  );
}
