import type { NextConfig } from "next";

// Basic security response headers applied to every route.
//
// The CSP is a defense-in-depth layer behind the file-download hardening
// (see src/lib/download-content.ts). Key decisions:
// − `unsafe-eval` is development-only; React/Next.js do not need it in
//   production.
// − `unsafe-inline` for scripts is still required because the app does not
//   generate per-request nonces (that would force every page to dynamic
//   rendering). It is kept as narrow as Next.js allows.
// − `connect-src`, `img-src`, `media-src` and `frame-src` are same-origin
//   only. The previous `https:` wildcards let any external host be reached
//   (exfiltration / beacon channel) and are no longer needed: all provider
//   and mail traffic is server-side.
//
// frame-ancestors 'self' (and X-Frame-Options SAMEORIGIN) rather than 'none'/
// DENY: the app frames its own PDF previews via same-origin
// <iframe src="/api/.../download?preview=1"> and <iframe src="/api/uploads/:id">.
// 'self' still blocks cross-origin framing (clickjacking protection intact).
// Untrusted file types are never served inline — they are forced downloads.
const isDev = process.env.NODE_ENV !== "production";

function buildCsp(frameAncestors: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "media-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${frameAncestors}`,
  ].join("; ");
}

const securityHeaders = [
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  { key: "Content-Security-Policy", value: buildCsp("'self'") },
];

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  serverExternalPackages: ["@napi-rs/canvas", "pdfjs-dist"],
  outputFileTracingExcludes: {
    "*": ["./data/**", "./node_modules/.cache/**"],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
