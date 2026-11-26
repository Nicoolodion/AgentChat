/**
 * Filespace client-side cryptography.
 *
 * Everything in this module runs in the browser (and in Node for tests). The
 * server never imports it and never receives a passphrase, private key,
 * workspace key, file key, plaintext metadata, or file byte.
 *
 * Primitives:
 * - Vault identity: ECDH P-256 key pair. The private key is exported as PKCS#8
 *   and wrapped with AES-256-GCM under a PBKDF2-SHA256 derivation of the
 *   user's vault passphrase.
 * - Workspace key (WK): random 32 bytes. Wrapped per member with ephemeral
 *   ECDH P-256 + HKDF-SHA256, or with a one-time invite code (PBKDF2).
 * - File key (DEK): random 32 bytes per uploaded version, wrapped with the WK.
 * - File bytes: chunked AES-256-GCM (4 MiB chunks) with a random 8-byte file
 *   prefix and a per-chunk IV. The header and chunk index are authenticated.
 */

const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const JSON_BLOB_VERSION = 1;

export const DEFAULT_KDF_ITERATIONS = 600_000;
export const INVITE_KDF_ITERATIONS = 150_000;
export const FILE_CHUNK_SIZE = 4 * 1024 * 1024;
export const FILE_MAGIC = "FSE1";
export const FILE_HEADER_BYTES = 20;
export const MAX_FILE_CHUNK_SIZE = 16 * 1024 * 1024;
/**
 * Upper bound on the chunk count we will decrypt. At the production 4 MiB chunk
 * this is never reached (the file-size cap is far smaller); it only guards the
 * header-controlled geometry against a tiny-chunk DoS.
 */
const MAX_FILE_CHUNK_COUNT = 65_536;

const VAULT_AAD = "filespace:vault:private-key:v1";
const WORKSPACE_META_AAD = "filespace:workspace-metadata:v1";
const ECDH_INFO = "filespace-workspace-key-v1";
const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export class FilespaceCryptoError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "FilespaceCryptoError";
    if (options && "cause" in options) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

export type CipherEnvelope = {
  v: 1;
  iv: string;
  data: string;
};

export type WrappedKeyEnvelope = {
  v: 1;
  ephemeralPublicKey: string;
  iv: string;
  data: string;
};

export type VaultBlob = CipherEnvelope & {
  salt: string;
  iterations: number;
};

export type InviteKeyBlob = CipherEnvelope & {
  salt: string;
  iterations: number;
};

export type EntryMetadata = {
  v: 1;
  name: string;
  kind: "folder" | "file";
  mime?: string;
  size?: number;
  starred?: boolean;
  description?: string;
  color?: string;
  tags?: string[];
};

export type WorkspaceMetadata = {
  v: 1;
  name: string;
  description?: string;
  accent?: string;
  createdAt: string;
};

export type GeneratedVault = {
  publicKey: string;
  encryptedPrivateKey: string;
  kdfSalt: string;
  kdfIterations: number;
};

// ── Bytes / base64 / JSON ───────────────────────────────────────────────────

function subtle(): SubtleCrypto {
  const value = globalThis.crypto;
  if (!value || !value.subtle) {
    throw new FilespaceCryptoError(
      "Web Crypto is unavailable. Use a modern browser over HTTPS (or localhost).",
    );
  }
  return value.subtle;
}

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(value);
  } catch (error) {
    throw new FilespaceCryptoError("Invalid base64 payload.", { cause: error });
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function utf8Encode(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

export function utf8Decode(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

/**
 * Web Crypto's TypeScript overloads require an ArrayBuffer-backed view under
 * TS 5.9's generic typed arrays. Copying into a fresh ArrayBuffer also avoids
 * ever handing a SharedArrayBuffer (or a view with a nonzero byteOffset) to
 * the browser's crypto implementation.
 */
function buf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function encodeBlob(value: unknown): string {
  return toBase64(utf8Encode(JSON.stringify(value)));
}

function decodeBlob<T>(value: string, label: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(fromBase64(value)));
  } catch (error) {
    throw new FilespaceCryptoError(`${label} is not a valid encrypted blob.`, {
      cause: error,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new FilespaceCryptoError(`${label} is not a valid encrypted blob.`);
  }
  return parsed as T;
}

// ── AES-256-GCM ────────────────────────────────────────────────────────────

async function importAesKey(raw: Uint8Array, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  return subtle().importKey("raw", buf(raw), "AES-GCM", false, [usage]);
}

async function importAesKeyPair(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("raw", buf(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
}

function gcmParams(iv: Uint8Array, aad?: string): AesGcmParams {
  const params: AesGcmParams = { name: "AES-GCM", iv: buf(iv), tagLength: 128 };
  if (aad !== undefined) {
    params.additionalData = buf(utf8Encode(aad));
  }
  return params;
}

export async function encryptAes(
  key: Uint8Array,
  plaintext: Uint8Array,
  aad?: string,
): Promise<CipherEnvelope> {
  const iv = randomBytes(GCM_IV_BYTES);
  const cryptoKey = await importAesKey(key, "encrypt");
  const encrypted = await subtle().encrypt(gcmParams(iv, aad), cryptoKey, buf(plaintext));
  return {
    v: JSON_BLOB_VERSION,
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(encrypted)),
  };
}

export async function decryptAes(
  key: Uint8Array,
  envelope: CipherEnvelope,
  aad?: string,
): Promise<Uint8Array> {
  if (!envelope || envelope.v !== 1 || typeof envelope.iv !== "string" || typeof envelope.data !== "string") {
    throw new FilespaceCryptoError("Encrypted payload has an unsupported format.");
  }
  const cryptoKey = await importAesKey(key, "decrypt");
  try {
    const decrypted = await subtle().decrypt(
      gcmParams(fromBase64(envelope.iv), aad),
      cryptoKey,
      buf(fromBase64(envelope.data)),
    );
    return new Uint8Array(decrypted);
  } catch (error) {
    throw new FilespaceCryptoError(
      "Unable to decrypt. The passphrase, key, or data is wrong.",
      { cause: error },
    );
  }
}

export async function encryptJson(
  value: unknown,
  key: Uint8Array,
  aad?: string,
): Promise<string> {
  return encodeBlob(await encryptAes(key, utf8Encode(JSON.stringify(value)), aad));
}

export async function decryptJson<T>(
  value: string,
  key: Uint8Array,
  aad?: string,
): Promise<T> {
  const envelope = decodeBlob<CipherEnvelope>(value, "Encrypted JSON");
  const bytes = await decryptAes(key, envelope, aad);
  try {
    return JSON.parse(utf8Decode(bytes)) as T;
  } catch (error) {
    throw new FilespaceCryptoError("Decrypted JSON is malformed.", { cause: error });
  }
}

// ── Passphrase KDF ─────────────────────────────────────────────────────────

function normalizePassphrase(passphrase: string): string {
  return passphrase.normalize("NFKC");
}

export async function deriveKeyFromPassphrase(
  passphrase: string,
  saltBase64: string,
  iterations: number,
): Promise<Uint8Array> {
  // Bound the iteration count on every path that can carry it in untrusted
  // data (invite blobs are embedded ciphertext the server cannot validate).
  // The upper bound stops a crafted blob from freezing the invitee's tab; the
  // 100k policy floor is enforced by the API (assertIterations).
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 5_000_000) {
    throw new FilespaceCryptoError("Invalid KDF iteration count.");
  }
  const baseKey = await subtle().importKey(
    "raw",
    buf(utf8Encode(normalizePassphrase(passphrase))),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await subtle().deriveBits(
    {
      name: "PBKDF2",
      salt: buf(fromBase64(saltBase64)),
      iterations,
      hash: "SHA-256",
    },
    baseKey,
    AES_KEY_BYTES * 8,
  );
  return new Uint8Array(bits);
}

// ── Vault identity (ECDH P-256) ────────────────────────────────────────────

export async function createVaultIdentity(
  passphrase: string,
  iterations = DEFAULT_KDF_ITERATIONS,
): Promise<GeneratedVault> {
  const pair = await subtle().generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const publicKey = toBase64(
    new Uint8Array(await subtle().exportKey("spki", pair.publicKey)),
  );
  const privateKey = new Uint8Array(
    await subtle().exportKey("pkcs8", pair.privateKey),
  );

  const salt = randomBytes(16);
  const saltBase64 = toBase64(salt);
  const wrappingKey = await deriveKeyFromPassphrase(passphrase, saltBase64, iterations);
  const envelope = await encryptAes(wrappingKey, privateKey, VAULT_AAD);
  const blob: VaultBlob = {
    ...envelope,
    salt: saltBase64,
    iterations,
  };

  return {
    publicKey,
    encryptedPrivateKey: encodeBlob(blob),
    kdfSalt: saltBase64,
    kdfIterations: iterations,
  };
}

export async function unlockVaultIdentity(input: {
  encryptedPrivateKey: string;
  passphrase: string;
  kdfSalt: string;
  kdfIterations: number;
}): Promise<CryptoKey> {
  const blob = decodeBlob<VaultBlob>(input.encryptedPrivateKey, "Vault key");
  const wrappingKey = await deriveKeyFromPassphrase(
    input.passphrase,
    input.kdfSalt,
    input.kdfIterations,
  );
  let privateKeyBytes: Uint8Array;
  try {
    privateKeyBytes = await decryptAes(wrappingKey, blob, VAULT_AAD);
  } catch (error) {
    throw new FilespaceCryptoError("Wrong vault passphrase.", { cause: error });
  }

  try {
    return await subtle().importKey(
      "pkcs8",
      buf(privateKeyBytes),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    );
  } catch (error) {
    throw new FilespaceCryptoError("Vault private key is corrupt.", { cause: error });
  }
}

export async function rewrapVaultIdentity(input: {
  encryptedPrivateKey: string;
  oldPassphrase: string;
  oldKdfSalt: string;
  oldKdfIterations: number;
  newPassphrase: string;
  newKdfIterations?: number;
}): Promise<Omit<GeneratedVault, "publicKey">> {
  const blob = decodeBlob<VaultBlob>(input.encryptedPrivateKey, "Vault key");
  const oldKey = await deriveKeyFromPassphrase(
    input.oldPassphrase,
    input.oldKdfSalt,
    input.oldKdfIterations,
  );
  let privateKeyBytes: Uint8Array;
  try {
    privateKeyBytes = await decryptAes(oldKey, blob, VAULT_AAD);
  } catch (error) {
    throw new FilespaceCryptoError("Wrong vault passphrase.", { cause: error });
  }

  const iterations = input.newKdfIterations ?? DEFAULT_KDF_ITERATIONS;
  const salt = toBase64(randomBytes(16));
  const newKey = await deriveKeyFromPassphrase(input.newPassphrase, salt, iterations);
  const envelope = await encryptAes(newKey, privateKeyBytes, VAULT_AAD);
  return {
    encryptedPrivateKey: encodeBlob({ ...envelope, salt, iterations }),
    kdfSalt: salt,
    kdfIterations: iterations,
  };
}

// ── ECDH key wrapping ──────────────────────────────────────────────────────

async function importEcdhPublic(spkiBase64: string): Promise<CryptoKey> {
  try {
    return await subtle().importKey(
      "spki",
      buf(fromBase64(spkiBase64)),
      { name: "ECDH", namedCurve: "P-256" },
      true,
      [],
    );
  } catch (error) {
    throw new FilespaceCryptoError("Invalid public key.", { cause: error });
  }
}

async function deriveWrappingAesKey(
  privateKey: CryptoKey,
  publicKey: CryptoKey,
  workspaceId: string,
): Promise<CryptoKey> {
  const secret = await subtle().deriveBits(
    { name: "ECDH", public: publicKey },
    privateKey,
    AES_KEY_BYTES * 8,
  );
  const hkdfKey = await subtle().importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: buf(utf8Encode(workspaceId)),
      info: buf(utf8Encode(ECDH_INFO)),
    },
    hkdfKey,
    { name: "AES-GCM", length: AES_KEY_BYTES * 8 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encryptWithAesKey(
  key: CryptoKey,
  plaintext: Uint8Array,
  iv: Uint8Array,
  aad: string,
): Promise<Uint8Array> {
  const encrypted = await subtle().encrypt(gcmParams(iv, aad), key, buf(plaintext));
  return new Uint8Array(encrypted);
}

async function decryptWithAesKey(
  key: CryptoKey,
  ciphertext: Uint8Array,
  iv: Uint8Array,
  aad: string,
): Promise<Uint8Array> {
  try {
    const decrypted = await subtle().decrypt(gcmParams(iv, aad), key, buf(ciphertext));
    return new Uint8Array(decrypted);
  } catch (error) {
    throw new FilespaceCryptoError(
      "Unable to unwrap the workspace key. Wrong identity key or corrupted envelope.",
      { cause: error },
    );
  }
}

export function generateWorkspaceKey(): Uint8Array {
  return randomBytes(AES_KEY_BYTES);
}

export async function wrapWorkspaceKeyForMember(input: {
  workspaceKey: Uint8Array;
  memberPublicKey: string;
  workspaceId: string;
}): Promise<string> {
  // A fresh ephemeral key pair per envelope: the member's private key plus the
  // ephemeral public key derive the wrapping key. The workspace key never
  // leaves the browser in plaintext.
  const pair = await subtle().generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const ephemeralPublicKey = toBase64(
    new Uint8Array(await subtle().exportKey("spki", pair.publicKey)),
  );

  const memberPublic = await importEcdhPublic(input.memberPublicKey);
  const wrappingKey = await deriveWrappingAesKey(
    pair.privateKey,
    memberPublic,
    input.workspaceId,
  );
  const iv = randomBytes(GCM_IV_BYTES);
  const aad = `filespace:workspace-key:${input.workspaceId}`;
  const data = await encryptWithAesKey(wrappingKey, input.workspaceKey, iv, aad);

  const envelope: WrappedKeyEnvelope = {
    v: 1,
    ephemeralPublicKey,
    iv: toBase64(iv),
    data: toBase64(data),
  };
  return encodeBlob(envelope);
}

export async function unwrapWorkspaceKey(input: {
  envelope: string;
  privateKey: CryptoKey;
  workspaceId: string;
}): Promise<Uint8Array> {
  const parsed = decodeBlob<WrappedKeyEnvelope>(input.envelope, "Workspace key envelope");
  if (
    parsed.v !== 1 ||
    typeof parsed.ephemeralPublicKey !== "string" ||
    typeof parsed.iv !== "string" ||
    typeof parsed.data !== "string"
  ) {
    throw new FilespaceCryptoError("Workspace key envelope is malformed.");
  }
  const ephemeral = await importEcdhPublic(parsed.ephemeralPublicKey);
  const wrappingKey = await deriveWrappingAesKey(
    input.privateKey,
    ephemeral,
    input.workspaceId,
  );
  const aad = `filespace:workspace-key:${input.workspaceId}`;
  const workspaceKey = await decryptWithAesKey(
    wrappingKey,
    fromBase64(parsed.data),
    fromBase64(parsed.iv),
    aad,
  );
  if (workspaceKey.length !== AES_KEY_BYTES) {
    throw new FilespaceCryptoError("Unwrapped workspace key has an unexpected length.");
  }
  return workspaceKey;
}

// ── One-time invite codes ──────────────────────────────────────────────────

export function generateInviteCode(): string {
  const bytes = randomBytes(20);
  const chars: string[] = [];
  for (const byte of bytes) {
    chars.push(INVITE_ALPHABET[byte % INVITE_ALPHABET.length]);
  }
  const raw = chars.join("");
  return raw.match(/.{1,4}/g)!.join("-");
}

export function normalizeInviteCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export async function wrapWorkspaceKeyWithCode(input: {
  workspaceKey: Uint8Array;
  code: string;
  workspaceId: string;
  iterations?: number;
}): Promise<string> {
  const salt = toBase64(randomBytes(16));
  const iterations = input.iterations ?? INVITE_KDF_ITERATIONS;
  const key = await deriveKeyFromPassphrase(
    normalizeInviteCode(input.code),
    salt,
    iterations,
  );
  const iv = randomBytes(GCM_IV_BYTES);
  const aad = `filespace:invite:${input.workspaceId}`;
  const data = await encryptWithAesKey(await importAesKeyPair(key), input.workspaceKey, iv, aad);
  const blob: InviteKeyBlob = {
    v: 1,
    iv: toBase64(iv),
    data: toBase64(data),
    salt,
    iterations,
  };
  return encodeBlob(blob);
}

export function inviteKeyInfo(blob: string): { salt: string; iterations: number } {
  const parsed = decodeBlob<InviteKeyBlob>(blob, "Invite key");
  if (
    typeof parsed.salt !== "string" ||
    typeof parsed.iterations !== "number" ||
    !Number.isFinite(parsed.iterations)
  ) {
    throw new FilespaceCryptoError("Invite key is malformed.");
  }
  return { salt: parsed.salt, iterations: parsed.iterations };
}

export async function unwrapWorkspaceKeyWithCode(input: {
  blob: string;
  code: string;
  workspaceId: string;
}): Promise<Uint8Array> {
  const parsed = decodeBlob<InviteKeyBlob>(input.blob, "Invite key");
  if (
    parsed.v !== 1 ||
    typeof parsed.iv !== "string" ||
    typeof parsed.data !== "string" ||
    typeof parsed.salt !== "string" ||
    typeof parsed.iterations !== "number"
  ) {
    throw new FilespaceCryptoError("Invite key is malformed.");
  }
  const key = await deriveKeyFromPassphrase(
    normalizeInviteCode(input.code),
    parsed.salt,
    parsed.iterations,
  );
  const aad = `filespace:invite:${input.workspaceId}`;
  try {
    const workspaceKey = await decryptWithAesKey(
      await importAesKeyPair(key),
      fromBase64(parsed.data),
      fromBase64(parsed.iv),
      aad,
    );
    if (workspaceKey.length !== AES_KEY_BYTES) {
      throw new FilespaceCryptoError("Invite key has an unexpected length.");
    }
    return workspaceKey;
  } catch (error) {
    if (error instanceof FilespaceCryptoError) throw error;
    throw new FilespaceCryptoError("Wrong invite code.", { cause: error });
  }
}

// ── Metadata ───────────────────────────────────────────────────────────────

export function entryMetadataAad(workspaceId: string): string {
  return `filespace:entry-metadata:${workspaceId}`;
}

export function eventMessageAad(workspaceId: string): string {
  return `filespace:event:${workspaceId}`;
}

export async function encryptEntryMetadata(
  metadata: EntryMetadata,
  workspaceKey: Uint8Array,
  workspaceId: string,
): Promise<string> {
  return encryptJson({ ...metadata, v: 1 }, workspaceKey, entryMetadataAad(workspaceId));
}

export async function decryptEntryMetadata(
  ciphertext: string,
  workspaceKey: Uint8Array,
  workspaceId: string,
): Promise<EntryMetadata> {
  const value = await decryptJson<EntryMetadata>(
    ciphertext,
    workspaceKey,
    entryMetadataAad(workspaceId),
  );
  if (
    !value ||
    value.v !== 1 ||
    typeof value.name !== "string" ||
    (value.kind !== "folder" && value.kind !== "file")
  ) {
    throw new FilespaceCryptoError("Entry metadata is malformed.");
  }
  return value;
}

export async function encryptWorkspaceMetadata(
  metadata: WorkspaceMetadata,
  workspaceKey: Uint8Array,
): Promise<string> {
  return encryptJson({ ...metadata, v: 1 }, workspaceKey, WORKSPACE_META_AAD);
}

export async function decryptWorkspaceMetadata(
  ciphertext: string,
  workspaceKey: Uint8Array,
): Promise<WorkspaceMetadata> {
  const value = await decryptJson<WorkspaceMetadata>(
    ciphertext,
    workspaceKey,
    WORKSPACE_META_AAD,
  );
  if (!value || value.v !== 1 || typeof value.name !== "string") {
    throw new FilespaceCryptoError("Workspace metadata is malformed.");
  }
  return value;
}

export async function encryptEventMessage(
  message: string,
  workspaceKey: Uint8Array,
  workspaceId: string,
): Promise<string> {
  return encryptJson({ v: 1, message }, workspaceKey, eventMessageAad(workspaceId));
}

export async function decryptEventMessage(
  ciphertext: string,
  workspaceKey: Uint8Array,
  workspaceId: string,
): Promise<string | null> {
  try {
    const value = await decryptJson<{ v: 1; message: string }>(
      ciphertext,
      workspaceKey,
      eventMessageAad(workspaceId),
    );
    return typeof value?.message === "string" ? value.message : null;
  } catch {
    return null;
  }
}

// ── File keys ──────────────────────────────────────────────────────────────

export function fileKeyAad(workspaceId: string): string {
  return `filespace:file-key:${workspaceId}`;
}

export function generateFileKey(): Uint8Array {
  return randomBytes(AES_KEY_BYTES);
}

export async function wrapFileKey(
  fileKey: Uint8Array,
  workspaceKey: Uint8Array,
  workspaceId: string,
): Promise<string> {
  return encryptJson(
    { v: 1, key: toBase64(fileKey) },
    workspaceKey,
    fileKeyAad(workspaceId),
  );
}

export async function unwrapFileKey(
  ciphertext: string,
  workspaceKey: Uint8Array,
  workspaceId: string,
): Promise<Uint8Array> {
  const value = await decryptJson<{ v: 1; key: string }>(
    ciphertext,
    workspaceKey,
    fileKeyAad(workspaceId),
  );
  const key = fromBase64(value?.key ?? "");
  if (key.length !== AES_KEY_BYTES) {
    throw new FilespaceCryptoError("File key has an unexpected length.");
  }
  return key;
}

// ── Chunked file encryption ────────────────────────────────────────────────

function writeUint32(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function readUint32(source: Uint8Array, offset: number): number {
  return (
    ((source[offset] << 24) |
      (source[offset + 1] << 16) |
      (source[offset + 2] << 8) |
      source[offset + 3]) >>>
    0
  );
}

function chunkIv(prefix: Uint8Array, index: number): Uint8Array {
  const iv = new Uint8Array(GCM_IV_BYTES);
  iv.set(prefix, 0);
  writeUint32(iv, 8, index);
  return iv;
}

function chunkAad(header: Uint8Array, index: number): Uint8Array {
  const aad = new Uint8Array(header.length + 4);
  aad.set(header, 0);
  writeUint32(aad, header.length, index);
  return aad;
}

type ChunkSource = (start: number, end: number) => Promise<Uint8Array>;

async function encryptChunks(input: {
  source: ChunkSource;
  totalSize: number;
  fileKey: Uint8Array;
  chunkSize?: number;
  onProgress?: (processed: number, total: number) => void;
}): Promise<BlobPart[]> {
  const chunkSize = input.chunkSize ?? FILE_CHUNK_SIZE;
  if (chunkSize < 1 || chunkSize > MAX_FILE_CHUNK_SIZE) {
    throw new FilespaceCryptoError("Invalid file chunk size.");
  }
  const chunkCount = Math.ceil(input.totalSize / chunkSize);
  const prefix = randomBytes(8);
  const header = new Uint8Array(FILE_HEADER_BYTES);
  header.set(utf8Encode(FILE_MAGIC), 0);
  writeUint32(header, 4, chunkSize);
  writeUint32(header, 8, chunkCount);
  header.set(prefix, 12);

  const key = await importAesKey(input.fileKey, "encrypt");
  const parts: BlobPart[] = [header];
  let processed = 0;

  for (let index = 0; index < chunkCount; index += 1) {
    const start = index * chunkSize;
    const end = Math.min(input.totalSize, start + chunkSize);
    const plaintext = await input.source(start, end);
    const encrypted = new Uint8Array(
      await subtle().encrypt(
        {
          name: "AES-GCM",
          iv: buf(chunkIv(prefix, index)),
          tagLength: 128,
          additionalData: buf(chunkAad(header, index)),
        },
        key,
        buf(plaintext),
      ),
    );
    const lengthPrefix = new Uint8Array(4);
    writeUint32(lengthPrefix, 0, encrypted.length);
    parts.push(lengthPrefix, encrypted);

    processed += end - start;
    input.onProgress?.(processed, input.totalSize);
  }

  return parts;
}

function parseFileHeader(bytes: Uint8Array): {
  chunkSize: number;
  chunkCount: number;
  prefix: Uint8Array;
  header: Uint8Array;
} {
  if (bytes.length < FILE_HEADER_BYTES) {
    throw new FilespaceCryptoError("Encrypted file header is truncated.");
  }
  const magic = utf8Decode(bytes.subarray(0, 4));
  if (magic !== FILE_MAGIC) {
    throw new FilespaceCryptoError("Encrypted file has an unknown format.");
  }
  const chunkSize = readUint32(bytes, 4);
  const chunkCount = readUint32(bytes, 8);
  if (chunkSize < 1 || chunkSize > MAX_FILE_CHUNK_SIZE) {
    throw new FilespaceCryptoError("Encrypted file header is invalid.");
  }
  // The header is attacker-controlled ciphertext metadata. Keep the decrypt
  // loop bounded so a crafted file (e.g. chunkSize 1) cannot force millions of
  // AES-GCM operations and Blob allocations in the recipient's tab.
  if (chunkCount > MAX_FILE_CHUNK_COUNT) {
    throw new FilespaceCryptoError("Encrypted file header is invalid.");
  }
  return {
    chunkSize,
    chunkCount,
    prefix: bytes.slice(12, 20),
    header: bytes.slice(0, FILE_HEADER_BYTES),
  };
}

async function decryptOneChunk(
  key: CryptoKey,
  ciphertext: Uint8Array,
  prefix: Uint8Array,
  header: Uint8Array,
  index: number,
): Promise<Uint8Array> {
  try {
    const plaintext = await subtle().decrypt(
      {
        name: "AES-GCM",
        iv: buf(chunkIv(prefix, index)),
        tagLength: 128,
        additionalData: buf(chunkAad(header, index)),
      },
      key,
      buf(ciphertext),
    );
    return new Uint8Array(plaintext);
  } catch (error) {
    throw new FilespaceCryptoError(
      "File decryption failed: the ciphertext or file key is wrong.",
      { cause: error },
    );
  }
}

export async function encryptFileToBlob(
  file: Blob,
  fileKey: Uint8Array,
  onProgress?: (processed: number, total: number) => void,
  chunkSize?: number,
): Promise<Blob> {
  const parts = await encryptChunks({
    source: async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
    totalSize: file.size,
    fileKey,
    onProgress,
    chunkSize,
  });
  return new Blob(parts, { type: "application/octet-stream" });
}

export async function encryptBytes(
  plaintext: Uint8Array,
  fileKey: Uint8Array,
  options?: {
    chunkSize?: number;
    onProgress?: (processed: number, total: number) => void;
  },
): Promise<Uint8Array> {
  const parts = await encryptChunks({
    source: async (start, end) => plaintext.slice(start, end),
    totalSize: plaintext.length,
    fileKey,
    chunkSize: options?.chunkSize,
    onProgress: options?.onProgress,
  });
  return concatBytes(
    ...parts.map((part) =>
      part instanceof Uint8Array ? part : new Uint8Array(part as ArrayBuffer),
    ),
  );
}

export async function decryptBytes(
  ciphertext: Uint8Array,
  fileKey: Uint8Array,
  options?: { onProgress?: (processed: number, total: number) => void },
): Promise<Uint8Array> {
  const headerInfo = parseFileHeader(ciphertext);
  const key = await importAesKey(fileKey, "decrypt");
  const chunks: Uint8Array[] = [];
  let offset = FILE_HEADER_BYTES;
  let processed = 0;

  for (let index = 0; index < headerInfo.chunkCount; index += 1) {
    if (offset + 4 > ciphertext.length) {
      throw new FilespaceCryptoError("Encrypted file is truncated.");
    }
    const length = readUint32(ciphertext, offset);
    offset += 4;
    if (length < GCM_TAG_BYTES || offset + length > ciphertext.length) {
      throw new FilespaceCryptoError("Encrypted file is truncated.");
    }
    const chunk = ciphertext.subarray(offset, offset + length);
    offset += length;
    const plaintext = await decryptOneChunk(
      key,
      chunk,
      headerInfo.prefix,
      headerInfo.header,
      index,
    );
    chunks.push(plaintext);
    processed += plaintext.length;
    options?.onProgress?.(processed, processed);
  }

  if (offset !== ciphertext.length) {
    throw new FilespaceCryptoError("Encrypted file has trailing data.");
  }

  return concatBytes(...chunks);
}

class StreamChunkReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer: Uint8Array = new Uint8Array(0);
  private done = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  async readExactly(length: number): Promise<Uint8Array> {
    while (this.buffer.length < length && !this.done) {
      const { done, value } = await this.reader.read();
      if (done) {
        this.done = true;
        break;
      }
      if (value && value.length > 0) {
        this.buffer = concatBytes(this.buffer, value);
      }
    }
    if (this.buffer.length < length) {
      throw new FilespaceCryptoError("Encrypted file is truncated.");
    }
    const result = this.buffer.slice(0, length);
    this.buffer = this.buffer.slice(length);
    return result;
  }

  async finish(): Promise<void> {
    while (!this.done) {
      const { done, value } = await this.reader.read();
      if (done) {
        this.done = true;
        break;
      }
      if (value && value.length > 0) {
        this.buffer = concatBytes(this.buffer, value);
      }
    }
    if (this.buffer.length > 0) {
      throw new FilespaceCryptoError("Encrypted file has trailing data.");
    }
  }

  release(): void {
    this.reader.releaseLock();
  }
}

export async function decryptStreamToBlob(
  stream: ReadableStream<Uint8Array>,
  fileKey: Uint8Array,
  options?: {
    expectedSize?: number;
    onProgress?: (processed: number) => void;
  },
): Promise<Blob> {
  const reader = new StreamChunkReader(stream);
  try {
    const headerBytes = await reader.readExactly(FILE_HEADER_BYTES);
    const headerInfo = parseFileHeader(headerBytes);
    const key = await importAesKey(fileKey, "decrypt");
    const parts: BlobPart[] = [];
    let processed = 0;

    for (let index = 0; index < headerInfo.chunkCount; index += 1) {
      const lengthBytes = await reader.readExactly(4);
      const length = readUint32(lengthBytes, 0);
      if (length < GCM_TAG_BYTES) {
        throw new FilespaceCryptoError("Encrypted file chunk is invalid.");
      }
      const ciphertext = await reader.readExactly(length);
      const plaintext = await decryptOneChunk(
        key,
        ciphertext,
        headerInfo.prefix,
        headerInfo.header,
        index,
      );
      // Every chunk except the last must decrypt to exactly chunkSize; the last
      // may be shorter. Anything else means the chunk geometry was tampered with.
      const isLast = index === headerInfo.chunkCount - 1;
      if (isLast ? plaintext.length > headerInfo.chunkSize : plaintext.length !== headerInfo.chunkSize) {
        throw new FilespaceCryptoError("Encrypted file chunk geometry is invalid.");
      }
      parts.push(buf(plaintext));
      processed += plaintext.length;
      options?.onProgress?.(processed);
    }

    await reader.finish();
    if (options?.expectedSize !== undefined && processed !== options.expectedSize) {
      throw new FilespaceCryptoError(
        "Decrypted file size does not match its metadata. The upload may be incomplete.",
      );
    }
    return new Blob(parts, { type: "application/octet-stream" });
  } finally {
    reader.release();
  }
}

// ── Misc helpers ───────────────────────────────────────────────────────────

export function createFilespaceId(length = 24): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = randomBytes(length);
  let id = "";
  for (const byte of bytes) {
    id += alphabet[byte % alphabet.length];
  }
  return id;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await subtle().digest("SHA-256", buf(bytes)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  );
  const value = bytes / 1024 ** exponent;
  return `${value >= 10 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${units[exponent]}`;
}
