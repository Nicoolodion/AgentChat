import { describe, expect, it } from "vitest";

import {
  FilespaceCryptoError,
  createFilespaceId,
  createVaultIdentity,
  decryptBytes,
  decryptEntryMetadata,
  decryptWorkspaceMetadata,
  encryptBytes,
  encryptEntryMetadata,
  encryptWorkspaceMetadata,
  generateInviteCode,
  generateWorkspaceKey,
  normalizeInviteCode,
  rewrapVaultIdentity,
  unlockVaultIdentity,
  unwrapFileKey,
  unwrapWorkspaceKey,
  unwrapWorkspaceKeyWithCode,
  wrapFileKey,
  wrapWorkspaceKeyForMember,
  wrapWorkspaceKeyWithCode,
} from "@/lib/filespace/crypto";

const FAST_KDF = 1_000;
const INVITE_KDF = 1_000;

async function vault(passphrase: string) {
  return createVaultIdentity(passphrase, FAST_KDF);
}

describe("filespace crypto", () => {
  it("creates a vault, unlocks it, and rejects a wrong passphrase", async () => {
    const alice = await vault("correct horse battery staple");
    const key = await unlockVaultIdentity({
      encryptedPrivateKey: alice.encryptedPrivateKey,
      passphrase: "correct horse battery staple",
      kdfSalt: alice.kdfSalt,
      kdfIterations: alice.kdfIterations,
    });
    expect(key.type).toBe("private");
    expect(key.algorithm.name).toBe("ECDH");

    await expect(
      unlockVaultIdentity({
        encryptedPrivateKey: alice.encryptedPrivateKey,
        passphrase: "wrong passphrase",
        kdfSalt: alice.kdfSalt,
        kdfIterations: alice.kdfIterations,
      }),
    ).rejects.toBeInstanceOf(FilespaceCryptoError);
  });

  it("re-wraps a vault under a new passphrase", async () => {
    const alice = await vault("old passphrase");
    const rewrapped = await rewrapVaultIdentity({
      encryptedPrivateKey: alice.encryptedPrivateKey,
      oldPassphrase: "old passphrase",
      oldKdfSalt: alice.kdfSalt,
      oldKdfIterations: alice.kdfIterations,
      newPassphrase: "new passphrase",
      newKdfIterations: FAST_KDF,
    });

    await expect(
      unlockVaultIdentity({
        encryptedPrivateKey: rewrapped.encryptedPrivateKey,
        passphrase: "new passphrase",
        kdfSalt: rewrapped.kdfSalt,
        kdfIterations: rewrapped.kdfIterations,
      }),
    ).resolves.toBeDefined();

    await expect(
      unlockVaultIdentity({
        encryptedPrivateKey: rewrapped.encryptedPrivateKey,
        passphrase: "old passphrase",
        kdfSalt: rewrapped.kdfSalt,
        kdfIterations: rewrapped.kdfIterations,
      }),
    ).rejects.toBeInstanceOf(FilespaceCryptoError);
  });

  it("wraps a workspace key for two members and unwraps it on both sides", async () => {
    const alice = await vault("alice passphrase");
    const bob = await vault("bob passphrase");
    const aliceKey = await unlockVaultIdentity({
      encryptedPrivateKey: alice.encryptedPrivateKey,
      passphrase: "alice passphrase",
      kdfSalt: alice.kdfSalt,
      kdfIterations: alice.kdfIterations,
    });
    const bobKey = await unlockVaultIdentity({
      encryptedPrivateKey: bob.encryptedPrivateKey,
      passphrase: "bob passphrase",
      kdfSalt: bob.kdfSalt,
      kdfIterations: bob.kdfIterations,
    });

    const workspaceId = createFilespaceId();
    const workspaceKey = generateWorkspaceKey();

    const aliceEnvelope = await wrapWorkspaceKeyForMember({
      workspaceKey,
      memberPublicKey: alice.publicKey,
      workspaceId,
    });
    const bobEnvelope = await wrapWorkspaceKeyForMember({
      workspaceKey,
      memberPublicKey: bob.publicKey,
      workspaceId,
    });

    const aliceUnwrapped = await unwrapWorkspaceKey({
      envelope: aliceEnvelope,
      privateKey: aliceKey,
      workspaceId,
    });
    const bobUnwrapped = await unwrapWorkspaceKey({
      envelope: bobEnvelope,
      privateKey: bobKey,
      workspaceId,
    });

    expect(Array.from(aliceUnwrapped)).toEqual(Array.from(workspaceKey));
    expect(Array.from(bobUnwrapped)).toEqual(Array.from(workspaceKey));

    await expect(
      unwrapWorkspaceKey({
        envelope: bobEnvelope,
        privateKey: aliceKey,
        workspaceId,
      }),
    ).rejects.toBeInstanceOf(FilespaceCryptoError);

    await expect(
      unwrapWorkspaceKey({
        envelope: bobEnvelope,
        privateKey: bobKey,
        workspaceId: createFilespaceId(),
      }),
    ).rejects.toBeInstanceOf(FilespaceCryptoError);
  });

  it("wraps a workspace key with a one-time invite code", async () => {
    const workspaceKey = generateWorkspaceKey();
    const workspaceId = createFilespaceId();
    const code = generateInviteCode();

    const blob = await wrapWorkspaceKeyWithCode({
      workspaceKey,
      code,
      workspaceId,
      iterations: INVITE_KDF,
    });

    const unwrapped = await unwrapWorkspaceKeyWithCode({
      blob,
      code: normalizeInviteCode(code).replace(/(.{4})/g, "$1-"),
      workspaceId,
    });
    expect(Array.from(unwrapped)).toEqual(Array.from(workspaceKey));

    await expect(
      unwrapWorkspaceKeyWithCode({
        blob,
        code: generateInviteCode(),
        workspaceId,
      }),
    ).rejects.toBeInstanceOf(FilespaceCryptoError);
  });

  it("encrypts entry and workspace metadata with the workspace key", async () => {
    const workspaceKey = generateWorkspaceKey();
    const workspaceId = createFilespaceId();

    const entryCipher = await encryptEntryMetadata(
      { v: 1, name: "passport scan.pdf", kind: "file", mime: "application/pdf", size: 42 },
      workspaceKey,
      workspaceId,
    );
    const entry = await decryptEntryMetadata(entryCipher, workspaceKey, workspaceId);
    expect(entry.name).toBe("passport scan.pdf");
    expect(entry.size).toBe(42);

    const workspaceCipher = await encryptWorkspaceMetadata(
      { v: 1, name: "Shared archive", createdAt: new Date(0).toISOString() },
      workspaceKey,
    );
    const workspace = await decryptWorkspaceMetadata(workspaceCipher, workspaceKey);
    expect(workspace.name).toBe("Shared archive");

    const otherKey = generateWorkspaceKey();
    await expect(
      decryptEntryMetadata(entryCipher, otherKey, workspaceId),
    ).rejects.toBeInstanceOf(FilespaceCryptoError);
    await expect(
      decryptEntryMetadata(entryCipher, workspaceKey, createFilespaceId()),
    ).rejects.toBeInstanceOf(FilespaceCryptoError);
  });

  it("wraps and unwraps a per-file key", async () => {
    const workspaceKey = generateWorkspaceKey();
    const workspaceId = createFilespaceId();
    const fileKey = generateWorkspaceKey();

    const wrapped = await wrapFileKey(fileKey, workspaceKey, workspaceId);
    const unwrapped = await unwrapFileKey(wrapped, workspaceKey, workspaceId);
    expect(Array.from(unwrapped)).toEqual(Array.from(fileKey));

    await expect(
      unwrapFileKey(wrapped, generateWorkspaceKey(), workspaceId),
    ).rejects.toBeInstanceOf(FilespaceCryptoError);
  });

  it("encrypts and decrypts multi-chunk files", async () => {
    const fileKey = generateWorkspaceKey();
    const plaintext = new Uint8Array(2_500);
    for (let index = 0; index < plaintext.length; index += 1) {
      plaintext[index] = index % 251;
    }

    const ciphertext = await encryptBytes(plaintext, fileKey, { chunkSize: 1_024 });
    expect(ciphertext.length).toBeGreaterThan(plaintext.length);

    const decrypted = await decryptBytes(ciphertext, fileKey);
    expect(Array.from(decrypted)).toEqual(Array.from(plaintext));
  });

  it("round-trips an empty file", async () => {
    const fileKey = generateWorkspaceKey();
    const ciphertext = await encryptBytes(new Uint8Array(0), fileKey, {
      chunkSize: 1_024,
    });
    const decrypted = await decryptBytes(ciphertext, fileKey);
    expect(decrypted.length).toBe(0);
  });

  it("detects tampering, truncation, trailing data, and a wrong file key", async () => {
    const fileKey = generateWorkspaceKey();
    const plaintext = new TextEncoder().encode("a secret document".repeat(500));
    const ciphertext = await encryptBytes(plaintext, fileKey, { chunkSize: 1_024 });

    const tampered = ciphertext.slice();
    tampered[tampered.length - 20] ^= 0xff;
    await expect(decryptBytes(tampered, fileKey)).rejects.toBeInstanceOf(
      FilespaceCryptoError,
    );

    const truncated = ciphertext.slice(0, ciphertext.length - 10);
    await expect(decryptBytes(truncated, fileKey)).rejects.toBeInstanceOf(
      FilespaceCryptoError,
    );

    const trailing = new Uint8Array(ciphertext.length + 1);
    trailing.set(ciphertext);
    await expect(decryptBytes(trailing, fileKey)).rejects.toBeInstanceOf(
      FilespaceCryptoError,
    );

    await expect(
      decryptBytes(ciphertext, generateWorkspaceKey()),
    ).rejects.toBeInstanceOf(FilespaceCryptoError);
  });

  it("generates safe workspace ids", () => {
    const id = createFilespaceId();
    expect(id).toMatch(/^[a-z0-9]{24}$/);
    expect(createFilespaceId(32)).toHaveLength(32);
    expect(generateInviteCode()).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){4}$/);
  });
});
