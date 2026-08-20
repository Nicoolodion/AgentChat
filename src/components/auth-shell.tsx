"use client";

import type { ReactNode } from "react";

type AuthShellProps = {
  children: ReactNode;
};

/**
 * Console gate shell: a split composition that reads like the entry panel of
 * an operational system, not a marketing card. The left rail carries the
 * system identity as status readout (mono, quiet, technical); the right pane
 * is the working access panel. On narrow screens the rail collapses to a
 * compact header strip so the form keeps the full width.
 */
export function AuthShell({ children }: AuthShellProps) {
  return (
    <main className="relative flex min-h-screen flex-col bg-background lg:flex-row">
      {/* Grid backdrop — denser than the old hero grid, tuned to read as
          instrument paper behind the console panels. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-[0.5]"
        style={{
          backgroundImage:
            "linear-gradient(to right, rgba(148,163,184,0.05) 1px, transparent 1px), linear-gradient(to bottom, rgba(148,163,184,0.05) 1px, transparent 1px)",
          backgroundSize: "32px 32px",
        }}
      />
      {/* Soft top light, barely there — gives the dark surfaces a floor. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-accent/40 to-transparent"
      />

      <div className="relative flex w-full flex-col border-b border-line lg:w-[340px] lg:shrink-0 lg:border-b-0 lg:border-r lg:border-line">
        <div className="flex flex-col gap-10 p-6 sm:p-8 lg:min-h-screen lg:justify-between lg:p-8">
          <div className="flex items-center justify-between gap-4 lg:block">
            <div>
              <div className="font-mono text-[10px] uppercase tracking-[0.25em] text-accent">Chatinterface</div>
              <h1 className="mt-2 font-display text-lg font-semibold text-white lg:text-xl">
                Secure channel
              </h1>
            </div>
            {/* Session marker — reads as a live console, gives the rail a purpose
                on mobile where it would otherwise be dead space. */}
            <div className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wide text-slate-500 lg:mt-6">
              <span className="h-1.5 w-1.5 rounded-full bg-ok" />
              auth required
            </div>
          </div>

          <div className="hidden font-mono text-[11px] leading-relaxed text-slate-500 lg:block">
            <div className="flex items-center gap-2">
              <span className="text-slate-600">state</span>
              <span className="text-slate-300">encrypted at rest</span>
            </div>
            <div className="mt-1 flex items-center gap-2">
              <span className="text-slate-600">transport</span>
              <span className="text-slate-300">session cookie</span>
            </div>
            <div className="mt-1 flex items-center gap-2">
              <span className="text-slate-600">access</span>
              <span className="text-slate-300">password + argon2</span>
            </div>
          </div>
        </div>
      </div>

      <div className="relative flex flex-1 items-center justify-center px-4 py-10 sm:px-8 lg:py-0">
        <div className="w-full max-w-md animate-rise-in">{children}</div>
      </div>
    </main>
  );
}
