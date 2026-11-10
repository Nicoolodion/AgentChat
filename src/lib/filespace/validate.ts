import { FilespaceError } from "@/lib/filespace/errors";

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const ID_RE = /^[A-Za-z0-9]{16,40}$/;

const MAX_METADATA_CIPHER_CHARS = 96 * 1024;
const MAX_KEY_CIPHER_CHARS = 24 * 1024;
const MAX_PUBLIC_KEY_CHARS = 2 * 1024;
const MAX_SALT_CHARS = 256;

export type CipherEnvelope = {
  v: 1;
  iv: string;
  data: string;
};

export type WrappedWorkspaceKeyEnvelope = {
  v: 1;
  ephemeralPublicKey: string;
  iv: string;
  data: string;
};

function assertString(value: unknown, label: string, maxChars: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars) {
    throw new FilespaceError(`${label} is invalid.`, 400);
  }
  return value;
}

export function assertBase64(value: unknown, label: string, maxChars: number): string {
  const text = assertString(value, label, maxChars);
  if (!BASE64_RE.test(text)) {
    throw new FilespaceError(`${label} is not valid base64.`, 400);
  }
  return text;
}

export function assertSafeId(value: string, label: string): string {
  if (!ID_RE.test(value)) {
    throw new FilespaceError(`${label} is invalid.`, 400);
  }
  return value;
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  let decoded: string;
  try {
    decoded = Buffer.from(text, "base64").toString("utf8");
  } catch {
    throw new FilespaceError(`${label} is not valid base64.`, 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    throw new FilespaceError(`${label} is not a valid envelope.`, 400);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new FilespaceError(`${label} is not a valid envelope.`, 400);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Validate a client-side AES-GCM envelope. The server never decrypts these;
 * it only guarantees it is storing a well-formed opaque blob rather than
 * arbitrary attacker-chosen payloads in every column.
 */
export function assertCipherEnvelope(
  value: unknown,
  label: string,
  maxChars = MAX_METADATA_CIPHER_CHARS,
): string {
  const text = assertBase64(value, label, maxChars);
  const parsed = parseJsonObject(text, label);
  if (parsed.v !== 1 || typeof parsed.iv !== "string" || typeof parsed.data !== "string") {
    throw new FilespaceError(`${label} is not a valid envelope.`, 400);
  }
  assertBase64(parsed.iv, `${label} iv`, 128);
  assertBase64(parsed.data, `${label} data`, maxChars);
  return text;
}

export type ParsedKeyEnvelope = {
  text: string;
  ephemeralPublicKey: string;
  iv: string;
  data: string;
};

export function parseKeyEnvelope(value: unknown, label: string): ParsedKeyEnvelope {
  const text = assertBase64(value, label, MAX_KEY_CIPHER_CHARS);
  const parsed = parseJsonObject(text, label);
  if (
    parsed.v !== 1 ||
    typeof parsed.ephemeralPublicKey !== "string" ||
    typeof parsed.iv !== "string" ||
    typeof parsed.data !== "string"
  ) {
    throw new FilespaceError(`${label} is not a valid key envelope.`, 400);
  }
  return {
    text,
    ephemeralPublicKey: assertBase64(
      parsed.ephemeralPublicKey,
      `${label} ephemeral key`,
      MAX_PUBLIC_KEY_CHARS,
    ),
    iv: assertBase64(parsed.iv, `${label} iv`, 128),
    data: assertBase64(parsed.data, `${label} data`, MAX_KEY_CIPHER_CHARS),
  };
}

export function assertKeyEnvelope(value: unknown, label: string): string {
  return parseKeyEnvelope(value, label).text;
}

export function assertPublicKey(value: unknown, label: string): string {
  return assertBase64(value, label, MAX_PUBLIC_KEY_CHARS);
}

export function assertSalt(value: unknown, label: string): string {
  return assertBase64(value, label, MAX_SALT_CHARS);
}

export function assertIterations(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 100_000 ||
    value > 5_000_000
  ) {
    throw new FilespaceError("KDF iterations are invalid.", 400);
  }
  return value;
}

export function assertKind(value: unknown): "folder" | "file" {
  if (value !== "folder" && value !== "file") {
    throw new FilespaceError("Entry kind must be folder or file.", 400);
  }
  return value;
}

export function assertNameMax(value: string, label: string, max = 180): string {
  if (typeof value !== "string") {
    throw new FilespaceError(`${label} is invalid.`, 400);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) {
    throw new FilespaceError(`${label} must be 1-${max} characters.`, 400);
  }
  return trimmed;
}

export function assertOptionalString(
  value: unknown,
  label: string,
  max = 2_000,
): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > max) {
    throw new FilespaceError(`${label} is invalid.`, 400);
  }
  return value;
}
