"use client";

import { useState, type FormEvent } from "react";
import {
  CloudOff,
  Eye,
  EyeOff,
  KeyRound,
  LockKeyhole,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";

import { useFilespace } from "@/components/filespace/use-filespace";
import {
  Field,
  PasswordStrength,
  Spinner,
  inputClass,
  primaryButtonClass,
} from "@/components/filespace/ui-bits";
import { cn } from "@/lib/ui";

export function VaultGate() {
  const { status, payload, createVault, unlock } = useFilespace();
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setup = status === "setup";
  const username = payload?.user.username;

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);

    if (setup) {
      if (passphrase.length < 10) {
        setError("Use at least 10 characters. A long passphrase is best.");
        return;
      }
      if (passphrase !== confirm) {
        setError("The passphrases do not match.");
        return;
      }
    }

    setBusy(true);
    try {
      if (setup) await createVault(passphrase);
      else await unlock(passphrase);
      setPassphrase("");
      setConfirm("");
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : setup
            ? "Could not create the vault."
            : "Could not unlock the vault.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden px-4 py-10">
      <div
        aria-hidden
        className="absolute inset-0 opacity-[0.16] [background-image:linear-gradient(rgba(45,212,191,0.35)_1px,transparent_1px),linear-gradient(90deg,rgba(45,212,191,0.35)_1px,transparent_1px)] [background-size:44px_44px]"
      />
      <div
        aria-hidden
        className="absolute left-1/2 top-1/2 h-[560px] w-[560px] -translate-x-1/2 -translate-y-1/2 rounded-full opacity-25 blur-3xl"
        style={{
          background:
            "radial-gradient(circle, rgba(45,212,191,0.5) 0%, rgba(167,139,250,0.18) 45%, transparent 70%)",
        }}
      />

      <div className="relative grid w-full max-w-4xl gap-8 md:grid-cols-[1.05fr_0.95fr]">
        <div className="flex flex-col justify-center">
          <div className="mb-6 inline-flex items-center gap-2 self-start border border-accent/30 bg-accent/5 px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.22em] text-accent">
            <ShieldCheck className="h-3.5 w-3.5" />
            Zero-knowledge filespace
          </div>
          <h1 className="font-display text-4xl font-semibold leading-tight text-white md:text-5xl">
            A private room for the files you can&apos;t send anywhere else.
          </h1>
          <p className="mt-4 max-w-md text-sm leading-relaxed text-slate-400">
            File names, folders, and bytes are encrypted in your browser. The server only
            stores opaque ciphertext. Not the AI, not an admin, not the database can read
            what you put here.
          </p>

          <div className="mt-8 grid gap-3 sm:grid-cols-3">
            {[
              {
                icon: <LockKeyhole className="h-4 w-4" />,
                title: "Client-side keys",
                body: "Your passphrase unlocks an ECDH key pair that never leaves this device.",
              },
              {
                icon: <CloudOff className="h-4 w-4" />,
                title: "Server-blind",
                body: "Uploads are AES-256-GCM ciphertext before they touch the network.",
              },
              {
                icon: <KeyRound className="h-4 w-4" />,
                title: "Two-person access",
                body: "A workspace key is wrapped individually for each invited member.",
              },
            ].map((item) => (
              <div key={item.title} className="border border-line bg-surface/80 p-3">
                <div className="text-accent">{item.icon}</div>
                <div className="mt-2 text-xs font-medium text-slate-200">{item.title}</div>
                <div className="mt-1 text-[10px] leading-relaxed text-slate-500">{item.body}</div>
              </div>
            ))}
          </div>
        </div>

        <div className="relative">
          <div
            aria-hidden
            className="absolute -inset-3 border border-line/60"
            style={{ transform: "rotate(1.5deg)" }}
          />
          <div className="relative border border-line-strong bg-surface p-6 shadow-2xl shadow-black/40">
            <div className="mb-5 flex items-center gap-3">
              <div className="relative flex h-11 w-11 items-center justify-center rounded-full border border-accent/30 bg-accent/10">
                <span className="absolute inset-0 animate-ping rounded-full border border-accent/20" />
                {setup ? (
                  <KeyRound className="h-5 w-5 text-accent" />
                ) : (
                  <LockKeyhole className="h-5 w-5 text-accent" />
                )}
              </div>
              <div>
                <div className="font-display text-lg font-semibold text-white">
                  {setup ? "Create your vault" : "Unlock your vault"}
                </div>
                <div className="font-mono text-[10px] text-slate-500">
                  {username ? `for ${username}` : "browser-only key material"}
                </div>
              </div>
            </div>

            {status === "disabled" ? (
              <div className="border border-warn/30 bg-warn/5 p-3 text-xs text-warn">
                Filespace is disabled on this server. Set <code>FILESPACE_ENABLED=true</code> and
                restart the app.
              </div>
            ) : (
              <form onSubmit={onSubmit} className="space-y-4">
                {setup ? (
                  <>
                    <Field
                      label="Vault passphrase"
                      hint="Use a passphrase you do NOT use to log in. The login password is sent to the server; this one never is."
                    >
                      <div className="relative">
                        <input
                          type={show ? "text" : "password"}
                          value={passphrase}
                          onChange={(event) => setPassphrase(event.target.value)}
                          autoComplete="new-password"
                          className={cn(inputClass, "pr-10")}
                          placeholder="a long, unique passphrase"
                        />
                        <button
                          type="button"
                          onClick={() => setShow((value) => !value)}
                          className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-500 hover:text-slate-200"
                          aria-label={show ? "Hide passphrase" : "Show passphrase"}
                        >
                          {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                      </div>
                    </Field>
                    <PasswordStrength value={passphrase} />
                    <Field label="Confirm passphrase">
                      <input
                        type={show ? "text" : "password"}
                        value={confirm}
                        onChange={(event) => setConfirm(event.target.value)}
                        autoComplete="new-password"
                        className={inputClass}
                        placeholder="repeat it"
                      />
                    </Field>
                  </>
                ) : (
                  <Field
                    label="Vault passphrase"
                    hint="There is no reset. If you lose this passphrase, nobody — including the server — can recover your files."
                  >
                    <div className="relative">
                      <input
                        type={show ? "text" : "password"}
                        value={passphrase}
                        onChange={(event) => setPassphrase(event.target.value)}
                        autoComplete="current-password"
                        autoFocus
                        className={cn(inputClass, "pr-10")}
                        placeholder="unlock passphrase"
                      />
                      <button
                        type="button"
                        onClick={() => setShow((value) => !value)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-500 hover:text-slate-200"
                        aria-label={show ? "Hide passphrase" : "Show passphrase"}
                      >
                        {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                  </Field>
                )}

                {error ? (
                  <div className="flex items-start gap-2 border border-danger/30 bg-danger/10 p-2.5 text-xs text-danger">
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{error}</span>
                  </div>
                ) : null}

                {!setup && payload?.pendingInvites ? (
                  <div className="border border-accent/20 bg-accent/5 p-2.5 font-mono text-[10px] text-accent">
                    {payload.pendingInvites} pending invitation
                    {payload.pendingInvites === 1 ? "" : "s"} awaits you inside.
                  </div>
                ) : null}

                <button
                  type="submit"
                  disabled={busy || passphrase.length === 0}
                  className={cn(primaryButtonClass, "w-full py-2.5")}
                >
                  {busy ? <Spinner /> : <ShieldCheck className="h-4 w-4" />}
                  {busy
                    ? setup
                      ? "Deriving key…"
                      : "Unlocking…"
                    : setup
                      ? "Create encrypted vault"
                      : "Unlock filespace"}
                </button>
              </form>
            )}

            <div className="mt-5 space-y-2 border-t border-line pt-4 font-mono text-[10px] leading-relaxed text-slate-600">
              <div>
                Encryption: ECDH P-256 + HKDF-SHA256 · AES-256-GCM · PBKDF2-SHA256. The
                passphrase is never transmitted or stored.
              </div>
              <div className="text-slate-700">
                Threat model: this protects your data from the server, database, and admins. A
                compromised server that can modify this page&apos;s JavaScript could capture the
                passphrase at unlock time — use HTTPS and a trusted deployment.
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
