/** Inline-previewable vs. open-with-OS classification for workspace files. */

const PREVIEWABLE_EXTENSIONS = new Set([
  // images
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "svg",
  // documents
  "pdf",
  "md",
  "mdx",
  // text / code
  "txt",
  "log",
  "csv",
  "tsv",
  "json",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "py",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "xml",
  "yaml",
  "yml",
  "toml",
  "ini",
  "conf",
  "cfg",
  "env",
  "sql",
  "sh",
  "bash",
  "zsh",
  "bat",
  "ps1",
  "rs",
  "go",
  "java",
  "kt",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "php",
  "rb",
  "lua",
  "tex",
  "r",
  "swift",
  "dart",
  "vue",
  "svelte",
  // audio / video
  "mp3",
  "wav",
  "ogg",
  "oga",
  "m4a",
  "aac",
  "flac",
  "mp4",
  "webm",
  "mov",
  "mkv",
  "avi",
]);

export function fileExtension(name: string): string {
  const clean = name.split(/[?#]/)[0] ?? name;
  const tail = clean.split(/[\\/]/).pop() ?? clean;
  const dot = tail.lastIndexOf(".");
  if (dot <= 0 || dot === tail.length - 1) return "";
  return tail.slice(dot + 1).toLowerCase();
}

export function isPreviewableFile(name: string, mimeType?: string): boolean {
  const ext = fileExtension(name);
  if (ext && PREVIEWABLE_EXTENSIONS.has(ext)) return true;
  if (!ext && mimeType) {
    const mime = mimeType.toLowerCase();
    if (
      mime.startsWith("image/") ||
      mime.startsWith("text/") ||
      mime.startsWith("audio/") ||
      mime.startsWith("video/") ||
      mime === "application/pdf" ||
      mime === "application/json" ||
      mime === "application/xml" ||
      mime === "application/javascript" ||
      mime === "application/toml" ||
      mime === "application/sql"
    ) {
      return true;
    }
  }
  return false;
}
