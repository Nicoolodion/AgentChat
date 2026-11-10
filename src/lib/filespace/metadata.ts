/**
 * Client-side file metadata scrubber for filespace downloads.
 *
 * Images are re-encoded through a canvas (EXIF/GPS/XMP/ICC and comments are
 * discarded). ZIP-based documents (docx/xlsx/pptx/odt/ods/odp) get their
 * document-properties parts replaced with empty ones. MP3 files lose their
 * ID3v1/ID3v2/APE tags. PDFs get their /Info and XMP objects neutralised on a
 * best-effort basis while keeping the original byte offsets (so the xref stays
 * valid). Anything else is passed through unchanged: the file format has no
 * metadata container this code knows how to rewrite.
 */

export type CleanDownload = {
  blob: Blob;
  name: string;
  changed: boolean;
  kind: "image" | "office" | "mp3" | "pdf" | "unchanged";
};

function extensionOf(name: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(name.trim());
  return match ? match[1].toLowerCase() : "";
}

function baseOf(name: string): string {
  return name.replace(/\.[^./\\]+$/, "");
}

function cleanName(name: string, extension?: string): string {
  const base = baseOf(name).replace(/[\\/:*?"<>|]+/g, "_").slice(0, 120) || "file";
  const ext = extension ?? extensionOf(name);
  return ext ? `${base}-clean.${ext}` : `${base}-clean`;
}

const OFFICE_EXTENSIONS = new Set([
  "docx",
  "docm",
  "xlsx",
  "xlsm",
  "pptx",
  "pptm",
  "odt",
  "ods",
  "odp",
]);

const OOXML_CORE =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
  'xmlns:dcmitype="http://purl.org/dc/dcmitype/" ' +
  'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"/>';

const OOXML_APP =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"/>';

const OOXML_CUSTOM =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"/>';

const ODF_META =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
  'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" office:version="1.2">' +
  "<office:meta/></office:document-meta>";

async function cleanImage(blob: Blob, name: string, mime: string): Promise<CleanDownload | null> {
  const subtype = mime.toLowerCase();
  if (!/^image\/(jpeg|jpg|png|webp)$/.test(subtype)) return null;

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    try {
      bitmap = await createImageBitmap(blob);
    } catch {
      return null;
    }
  }

  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(bitmap, 0, 0);

    const targetMime = subtype.includes("jpeg") || subtype.includes("jpg")
      ? "image/jpeg"
      : subtype.includes("webp")
        ? "image/webp"
        : "image/png";
    const targetExt = targetMime === "image/jpeg" ? "jpg" : targetMime === "image/webp" ? "webp" : "png";
    const cleaned = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, targetMime, 0.92);
    });
    if (!cleaned) return null;
    return {
      blob: cleaned,
      name: cleanName(name, targetExt),
      changed: true,
      kind: "image",
    };
  } finally {
    bitmap.close();
  }
}

async function cleanOffice(blob: Blob, name: string): Promise<CleanDownload | null> {
  const extension = extensionOf(name);
  if (!OFFICE_EXTENSIONS.has(extension)) return null;

  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  let changed = false;

  const replace = (path: string, value: string) => {
    if (!zip.file(path)) return;
    zip.file(path, value);
    changed = true;
  };

  if (extension.startsWith("od")) {
    replace("meta.xml", ODF_META);
  } else {
    replace("docProps/core.xml", OOXML_CORE);
    replace("docProps/app.xml", OOXML_APP);
    replace("docProps/custom.xml", OOXML_CUSTOM);
  }

  if (!changed) return null;

  const arrayBuffer = await zip.generateAsync({
    type: "arraybuffer",
    compression: "DEFLATE",
    mimeType: blob.type || "application/octet-stream",
  });
  return {
    blob: new Blob([arrayBuffer], { type: blob.type || "application/octet-stream" }),
    name: cleanName(name),
    changed: true,
    kind: "office",
  };
}

function cleanMp3(blob: Blob, name: string): Promise<CleanDownload | null> | null {
  const extension = extensionOf(name);
  if (extension !== "mp3") return null;
  return (async () => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let start = 0;
    let end = bytes.length;

    if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
      const flags = bytes[5];
      const size =
        ((bytes[6] & 0x7f) << 21) |
        ((bytes[7] & 0x7f) << 14) |
        ((bytes[8] & 0x7f) << 7) |
        (bytes[9] & 0x7f);
      start = 10 + size + (flags & 0x10 ? 10 : 0);
    }

    if (
      end - 128 >= 0 &&
      bytes[end - 128] === 0x54 &&
      bytes[end - 127] === 0x41 &&
      bytes[end - 126] === 0x47
    ) {
      end -= 128;
    }

    if (end - 32 >= 0) {
      const tag = String.fromCharCode(
        bytes[end - 32],
        bytes[end - 31],
        bytes[end - 30],
        bytes[end - 29],
        bytes[end - 28],
        bytes[end - 27],
        bytes[end - 26],
        bytes[end - 25],
      );
      if (tag === "APETAGEX") {
        const size =
          bytes[end - 20] |
          (bytes[end - 19] << 8) |
          (bytes[end - 18] << 16) |
          (bytes[end - 17] << 24);
        end = Math.max(0, end - (size + 32));
      }
    }

    if (start === 0 && end === bytes.length) return null;
    if (end <= start) return null;
    const body = bytes.slice(start, end);
    return {
      blob: new Blob([body.buffer as ArrayBuffer], { type: blob.type || "audio/mpeg" }),
      name: cleanName(name, "mp3"),
      changed: true,
      kind: "mp3",
    } satisfies CleanDownload;
  })();
}

function bytesToLatin1(bytes: Uint8Array): string {
  let result = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    result += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return result;
}

function latin1ToBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index) & 0xff;
  }
  return bytes;
}

async function cleanPdf(blob: Blob, name: string): Promise<CleanDownload | null> {
  if (extensionOf(name) !== "pdf" && !blob.type.toLowerCase().includes("pdf")) return null;

  const bytes = new Uint8Array(await blob.arrayBuffer());
  const text = bytesToLatin1(bytes);
  if (!text.startsWith("%PDF-")) return null;

  let output = text;
  let changed = false;

  // Blank any object whose body is a metadata stream. Object offsets stay
  // byte-identical because the replacement is padded to the same length.
  const objectPattern = /(\d+)\s+(\d+)\s+obj\b/g;
  const blank = (objectNumber: string, generation: string) => {
    const objectRegex = new RegExp(`(?:^|[\\r\\n\\s])${objectNumber}\\s+${generation}\\s+obj\\b`, "g");
    let match: RegExpExecArray | null;
    while ((match = objectRegex.exec(output))) {
      const contentStart = match.index + match[0].length;
      const end = output.indexOf("endobj", contentStart);
      if (end < 0) break;
      const length = end - contentStart;
      if (length < 4) break;
      const replacement = `<<>>${" ".repeat(length - 4)}`;
      output = output.slice(0, contentStart) + replacement + output.slice(end);
      changed = true;
      break;
    }
  };

  let match: RegExpExecArray | null;
  const referenced = new Set<string>();
  while ((match = objectPattern.exec(text))) {
    const contentStart = match.index + match[0].length;
    const end = text.indexOf("endobj", contentStart);
    if (end < 0) break;
    const body = text.slice(contentStart, end);
    if (/\/Type\s*\/Metadata\b/.test(body)) {
      referenced.add(`${match[1]} ${match[2]}`);
    }
  }
  for (const reference of referenced) {
    const [number, generation] = reference.split(" ");
    blank(number, generation);
  }

  const infoPattern = /\/Info\s+(\d+)\s+(\d+)\s+R/g;
  const infos: string[] = [];
  while ((match = infoPattern.exec(text))) infos.push(`${match[1]} ${match[2]}`);
  for (const reference of infos) {
    const [number, generation] = reference.split(" ");
    blank(number, generation);
  }

  const metadataPattern = /\/Metadata\s+(\d+)\s+(\d+)\s+R/g;
  const metadataRefs: string[] = [];
  while ((match = metadataPattern.exec(text))) metadataRefs.push(`${match[1]} ${match[2]}`);
  for (const reference of metadataRefs) {
    const [number, generation] = reference.split(" ");
    blank(number, generation);
  }

  // Objects can live inside compressed object streams (PDF 1.5+), where the
  // in-place rewrite above cannot find them. Rename the keys instead so no
  // reader resolves them as document metadata.
  if (/\/Info\s+\d+\s+\d+\s+R/.test(output)) {
    output = output.replace(/\/Info(\s+\d+\s+\d+\s+R)/g, "/Xnfx$1");
    changed = true;
  }
  if (/\/Metadata\s+\d+\s+\d+\s+R/.test(output)) {
    output = output.replace(/\/Metadata(\s+\d+\s+\d+\s+R)/g, "/Xetadata$1");
    changed = true;
  }

  if (!changed) return null;
  const cleanedBytes = latin1ToBytes(output);
  return {
    blob: new Blob([cleanedBytes.buffer as ArrayBuffer], { type: "application/pdf" }),
    name: cleanName(name, "pdf"),
    changed: true,
    kind: "pdf",
  };
}

/** Remove embedded metadata where the format allows it. */
export async function stripMetadata(blob: Blob, name: string, mime?: string): Promise<CleanDownload> {
  const type = (mime || blob.type || "").toLowerCase();
  const extension = extensionOf(name);

  const imageMime = type.startsWith("image/")
    ? type
    : extension === "jpg" || extension === "jpeg"
      ? "image/jpeg"
      : extension === "png"
        ? "image/png"
        : extension === "webp"
          ? "image/webp"
          : "";
  if (imageMime) {
    const cleaned = await cleanImage(blob, name, imageMime);
    if (cleaned) return cleaned;
  }

  const office = await cleanOffice(blob, name);
  if (office) return office;

  const mp3 = await cleanMp3(blob, name);
  if (mp3) return mp3;

  const pdf = await cleanPdf(blob, name);
  if (pdf) return pdf;

  return { blob, name, changed: false, kind: "unchanged" };
}
