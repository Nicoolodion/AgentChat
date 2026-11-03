"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Loader2, Lock, UserRound } from "lucide-react";

type AuthCardProps = {
  mode: "login" | "register";
  registrationEnabled: boolean;
};

class AuthRequestError extends Error {
  retryAfterSeconds?: number;

  constructor(message: string, retryAfterSeconds?: number) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

async function requestJson<T>(url: string, payload: unknown): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Requested-With": "ChatInterface",
  };
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });

  const json = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
    throw new AuthRequestError(
      json.error ?? "Request failed",
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    );
  }

  return json;
}

export function AuthCard({ mode, registrationEnabled }: AuthCardProps) {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [registered, setRegistered] = useState(false);
  const [cooldown, setCooldown] = useState(0);

  const isLogin = mode === "login";

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setLoading(true);

    try {
      if (isLogin) {
        await requestJson("/api/auth/login", { username, password });
        router.replace("/chat/new-chat");
      } else {
        await requestJson("/api/auth/register", { username, password });
        setRegistered(true);
      }
    } catch (err) {
      if (err instanceof AuthRequestError) {
        setError(err.message);
        if (err.retryAfterSeconds) setCooldown(err.retryAfterSeconds);
      } else {
        setError(err instanceof Error ? err.message : "Failed.");
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="border border-line-strong bg-surface">
      <div className="flex items-center justify-between border-b border-line px-6 py-3.5">
        <div className="font-mono text-[10px] uppercase tracking-[0.25em] text-slate-500">
          {isLogin ? "Access" : "Provision"}
        </div>
        <div className="font-mono text-[10px] uppercase tracking-wide text-slate-600">
          {isLogin ? "session" : "account"}
        </div>
      </div>

      <div className="px-6 py-6">
        <h2 className="font-display text-lg font-semibold text-white">
          {isLogin ? "Sign in" : "Create account"}
        </h2>
        <p className="mt-1 text-sm text-slate-400">
          {isLogin
            ? "Authenticate to open the workspace."
            : "Username and a strong password. Passwords are never stored in plain text."}
        </p>

        {registered ? (
          <div className="mt-5 border border-ok/40 bg-ok/10 px-4 py-3 text-sm text-ok">
            Account created successfully.{" "}
            <Link href="/login" className="underline underline-offset-2">
              Continue to login
            </Link>
            .
          </div>
        ) : (
          <form onSubmit={onSubmit} className="mt-5 space-y-3">
            <label className="block">
              <span className="mb-1 block font-mono text-[11px] uppercase tracking-wide text-slate-500">Username</span>
              <div className="flex items-center gap-2 border border-line bg-background px-2.5 transition focus-within:border-accent/60">
                <UserRound className="h-4 w-4 text-slate-500" />
                <input
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  required
                  minLength={3}
                  maxLength={32}
                  placeholder="e.g. tavi"
                  className="w-full bg-transparent py-2 text-sm text-slate-100 outline-none placeholder:text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 sm:text-base"
                />
              </div>
            </label>

            <label className="block">
              <span className="mb-1 block font-mono text-[11px] uppercase tracking-wide text-slate-500">Password</span>
              <div className="flex items-center gap-2 border border-line bg-background px-2.5 transition focus-within:border-accent/60">
                <Lock className="h-4 w-4 text-slate-500" />
                <input
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  minLength={10}
                  maxLength={128}
                  placeholder="At least 10 chars incl. A-Z and number"
                  className="w-full bg-transparent py-2 text-sm text-slate-100 outline-none placeholder:text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 sm:text-base"
                />
              </div>
            </label>

            <button
              type="submit"
              disabled={loading || cooldown > 0 || (!isLogin && !registrationEnabled)}
              className="mt-2 inline-flex w-full items-center justify-center gap-2 border border-accent bg-accent px-4 py-2.5 font-mono text-xs font-semibold uppercase tracking-wide text-[#04121a] transition hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-accent"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {cooldown > 0 ? `Retry in ${cooldown}s` : isLogin ? "Sign in" : "Register"}
            </button>

            {!isLogin && !registrationEnabled ? (
              <div className="border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn">
                Registration is currently disabled by server configuration.
              </div>
            ) : null}

            {error ? (
              <div className="border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">
                {error}
              </div>
            ) : null}
          </form>
        )}

        {/* Do not advertise a registration path that will always be refused. */}
        {(!isLogin || registrationEnabled) && (
          <div className="mt-5 text-sm text-slate-400">
            {isLogin ? (
              <>
                Need an account?{" "}
                <Link href="/register" className="text-accent underline underline-offset-2 hover:text-accent/80">
                  Register
                </Link>
              </>
            ) : (
              <>
                Already have an account?{" "}
                <Link href="/login" className="text-accent underline underline-offset-2 hover:text-accent/80">
                  Login
                </Link>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
