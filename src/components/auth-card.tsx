"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Loader2, Lock, Shield, UserRound } from "lucide-react";

import { attachBasicAuth, setBasicAuthCredentials } from "@/lib/basic-auth";

type AuthCardProps = {
  mode: "login" | "register";
  registrationEnabled: boolean;
};

async function requestJson<T>(url: string, payload: unknown, basicAuth?: { username: string; password: string }): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Requested-With": "ChatInterface",
  };
  if (basicAuth?.username || basicAuth?.password) {
    headers.Authorization = `Basic ${btoa(`${basicAuth.username}:${basicAuth.password}`)}`;
  }
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });

  const json = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(json.error ?? "Request failed");
  }

  return json;
}

export function AuthCard({ mode, registrationEnabled }: AuthCardProps) {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [proxyUser, setProxyUser] = useState("");
  const [proxyPassword, setProxyPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [registered, setRegistered] = useState(false);

  const isLogin = mode === "login";

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setLoading(true);

    // Persist the basic-auth creds so subsequent fetches (chat, SSE stream,
    // uploads) carry the Authorization header. Empty fields clear it.
    const basicAuth =
      proxyUser.trim() || proxyPassword
        ? { username: proxyUser.trim(), password: proxyPassword }
        : undefined;
    setBasicAuthCredentials(basicAuth?.username ?? "", basicAuth?.password ?? "");

    try {
      if (isLogin) {
        await requestJson("/api/auth/login", { username, password }, basicAuth);
        router.replace("/chat/new-chat");
      } else {
        await requestJson("/api/auth/register", { username, password }, basicAuth);
        setRegistered(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="w-full max-w-md border border-line-strong bg-surface">
      <div className="border-b border-line px-7 py-5">
        <div className="font-mono text-[10px] uppercase tracking-[0.25em] text-accent">Chatinterface</div>
        <h1 className="mt-2 font-display text-xl font-semibold text-white">
          {isLogin ? "Welcome back" : "Create a secure account"}
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          {isLogin
            ? "Sign in to access your encrypted chats."
            : "Username + strong password required. Passwords are never stored in plain text."}
        </p>
      </div>

      <div className="px-7 py-6">
        {registered ? (
          <div className="border border-ok/40 bg-ok/10 px-4 py-3 text-sm text-ok">
            Account created successfully.{" "}
            <Link href="/login" className="underline underline-offset-2">
              Continue to login
            </Link>
            .
          </div>
        ) : (
          <form onSubmit={onSubmit} className="space-y-3">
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

            <div className="border border-line/60 bg-surface-soft/30 px-3 py-2.5">
              <p className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wide text-slate-500">
                <Shield className="h-3 w-3" />
                Proxy / Basic Auth
              </p>
              <p className="mt-0.5 text-[11px] text-slate-600">
                Only if a reverse proxy (e.g. nginx auth_basic) protects this app.
              </p>
              <div className="mt-2 space-y-2">
                <label className="block">
                  <span className="mb-1 block font-mono text-[10px] uppercase tracking-wide text-slate-500">Proxy username</span>
                  <div className="flex items-center gap-2 border border-line bg-background px-2.5 transition focus-within:border-accent/60">
                    <UserRound className="h-3.5 w-3.5 text-slate-500" />
                    <input
                      value={proxyUser}
                      onChange={(event) => setProxyUser(event.target.value)}
                      autoComplete="username"
                      placeholder="nginx basic-auth user"
                      className="w-full bg-transparent py-1.5 text-sm text-slate-100 outline-none placeholder:text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 sm:text-base"
                    />
                  </div>
                </label>
                <label className="block">
                  <span className="mb-1 block font-mono text-[10px] uppercase tracking-wide text-slate-500">Proxy password</span>
                  <div className="flex items-center gap-2 border border-line bg-background px-2.5 transition focus-within:border-accent/60">
                    <Lock className="h-3.5 w-3.5 text-slate-500" />
                    <input
                      type="password"
                      value={proxyPassword}
                      onChange={(event) => setProxyPassword(event.target.value)}
                      autoComplete="current-password"
                      placeholder="nginx basic-auth password"
                      className="w-full bg-transparent py-1.5 text-sm text-slate-100 outline-none placeholder:text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 sm:text-base"
                    />
                  </div>
                </label>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading || (!isLogin && !registrationEnabled)}
              className="mt-2 inline-flex w-full items-center justify-center gap-2 border border-accent bg-accent px-4 py-2.5 font-mono text-xs font-semibold uppercase tracking-wide text-[#04121a] transition hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-accent"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {isLogin ? "Sign in" : "Register"}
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
      </div>
    </div>
  );
}
