/**
 * Content-type / Content-Disposition policy for user-controlled files.
 *
 * Uploaded and agent-produced files are attacker-controlled content served
 * from the application origin. Serving them with a caller-supplied MIME type
 * and `inline` turns any HTML/SVG upload into stored XSS with the victim's
 * session. This module is the single place that decides what may render
 * inline: a hard allowlist of inert types, derived from the file EXTENSION
 * only — never from a request parameter or the upload's declared MIME type.
 *
 * Everything else is served as `application/octet-stream` with
 * `Content-Disposition: attachment`, plus `X-Content-Type-Options: nosniff`
 * so the browser cannot second-guess the type.
 */

export type DownloadKind = "inline" | "attachment";

type InlineType = {
  contentType: string;
  /** Emit `Content-Security-Policy: sandbox` for this inline type. */
  sandbox?: boolean;
};

/**
 * Extensions that are safe to render inline in a browser. Deliberately absent:
 * html, htm, xhtml, svg, xml, xsl, js, mjs, css, and anything else that can
 * execute script or load subresources. SVG is excluded because it can carry
 * script when navigated to directly; it is still browsable as text.
 */
const INLINE_TYPES: Record<string, InlineType> = {
  // Raster images only.
  png: { contentType: "image/png" },
  jpg: { contentType: "image/jpeg" },
  jpeg: { contentType: "image/jpeg" },
  gif: { contentType: "image/gif" },
  webp: { contentType: "image/webp" },
  avif: { contentType: "image/avif" },
  bmp: { contentType: "image/bmp" },
  ico: { contentType: "image/x-icon" },

  // Documents with their own sandboxed viewers.
  pdf: { contentType: "application/pdf" },

  // Plain-text renderings. `text/plain` never parses markup, and the sandbox
  // CSP is a second layer in case a browser ignores the type.
  txt: { contentType: "text/plain; charset=utf-8", sandbox: true },
  text: { contentType: "text/plain; charset=utf-8", sandbox: true },
  log: { contentType: "text/plain; charset=utf-8", sandbox: true },
  md: { contentType: "text/plain; charset=utf-8", sandbox: true },
  markdown: { contentType: "text/plain; charset=utf-8", sandbox: true },
  csv: { contentType: "text/plain; charset=utf-8", sandbox: true },
  tsv: { contentType: "text/plain; charset=utf-8", sandbox: true },
  json: { contentType: "text/plain; charset=utf-8", sandbox: true },
  yaml: { contentType: "text/plain; charset=utf-8", sandbox: true },
  yml: { contentType: "text/plain; charset=utf-8", sandbox: true },
  toml: { contentType: "text/plain; charset=utf-8", sandbox: true },
  ini: { contentType: "text/plain; charset=utf-8", sandbox: true },
  cfg: { contentType: "text/plain; charset=utf-8", sandbox: true },
  conf: { contentType: "text/plain; charset=utf-8", sandbox: true },
  diff: { contentType: "text/plain; charset=utf-8", sandbox: true },
  patch: { contentType: "text/plain; charset=utf-8", sandbox: true },
  rst: { contentType: "text/plain; charset=utf-8", sandbox: true },
  tex: { contentType: "text/plain; charset=utf-8", sandbox: true },

  // Media elements cannot execute script.
  mp3: { contentType: "audio/mpeg" },
  wav: { contentType: "audio/wav" },
  ogg: { contentType: "audio/ogg" },
  oga: { contentType: "audio/ogg" },
  m4a: { contentType: "audio/mp4" },
  aac: { contentType: "audio/aac" },
  flac: { contentType: "audio/flac" },
  opus: { contentType: "audio/opus" },
  weba: { contentType: "audio/webm" },
  mp4: { contentType: "video/mp4" },
  m4v: { contentType: "video/mp4" },
  webm: { contentType: "video/webm" },
  ogv: { contentType: "video/ogg" },
  mov: { contentType: "video/quicktime" },
};

export type DownloadContent = {
  contentType: string;
  disposition: DownloadKind;
  /** Extra response headers that must accompany this content. */
  headers: Record<string, string>;
};

function extensionOf(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

/**
 * Resolve how a file should be served.
 *
 * @param fileName  File name whose extension decides the type.
 * @param preview   Whether the client asked to preview inline. Even when true,
 *                  only allowlisted inert types render inline; everything else
 *                  is forced to an attachment.
 */
export function resolveDownloadContent(fileName: string, preview: boolean): DownloadContent {
  const inlineType = preview ? INLINE_TYPES[extensionOf(fileName)] : undefined;

  if (inlineType) {
    const headers: Record<string, string> = {
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    };
    if (inlineType.sandbox) {
      headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
    }
    return {
      contentType: inlineType.contentType,
      disposition: "inline",
      headers,
    };
  }

  return {
    contentType: "application/octet-stream",
    disposition: "attachment",
    headers: {
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  };
}

/**
 * Build a header-safe Content-Disposition value. The ASCII fallback has
 * quotes/backslashes/control characters stripped (so a filename can never
 * inject a second header), while `filename*` preserves the real Unicode name.
 */
export function contentDispositionValue(
  disposition: DownloadKind,
  fileName: string,
): string {
  const base = (fileName.split(/[\\/]/).pop() ?? "").trim() || "download";
  const ascii = base
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_")
    .slice(0, 180) || "download";
  const encoded = encodeURIComponent(base).replace(/['()]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
