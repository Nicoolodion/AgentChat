"use client";

import { Bot, Loader2, Lock } from "lucide-react";

export function AgentModeToggle({
  isOn,
  isInitializing,
  locked,
  onToggle,
}: {
  isOn: boolean;
  isInitializing: boolean;
  locked: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={isInitializing || locked}
      aria-pressed={isOn}
      aria-label="Toggle agent mode"
      title={locked ? "Mode is locked after first message" : "Toggle agent mode"}
      className={`inline-flex h-8 items-center gap-1.5 border px-2.5 font-mono text-[11px] transition disabled:opacity-60 disabled:cursor-not-allowed ${
        isOn
          ? "border-agent/50 bg-agent-dim/25 text-agent"
          : "border-line bg-surface text-slate-400 hover:border-line-strong hover:text-slate-200"
      }`}
    >
      {isInitializing ? (
        <Loader2 className="mt-px h-3.5 w-3.5 animate-spin" />
      ) : locked ? (
        <Lock className="mt-px h-3 w-3" />
      ) : (
        <Bot className="mt-px h-3.5 w-3.5" />
      )}
      <span className="hidden sm:inline">{locked ? "Agent Locked" : "Agent"}</span>
    </button>
  );
}
