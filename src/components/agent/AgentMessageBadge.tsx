"use client";

import { Bot, Wrench, AlertTriangle } from "lucide-react";

export function AgentMessageBadge({
  toolNames,
  durationSec,
  hasErrors,
}: {
  toolNames: string[];
  durationSec?: number;
  hasErrors?: boolean;
}) {
  return (
    <div className="mt-2 inline-flex items-center gap-1.5 border border-agent/30 bg-agent-dim/20 px-2.5 py-1 font-mono text-[10px] text-agent">
      {hasErrors ? <AlertTriangle className="mt-px h-3 w-3 text-warn" /> : <Bot className="mt-px h-3 w-3" />}
      <span className="hidden sm:inline">Agent used:</span>
      <Wrench className="mt-px h-3 w-3 sm:hidden" />
      <span className="font-medium">{toolNames.join(", ")}</span>
      {typeof durationSec === "number" && (
        <span className="text-agent/60">({durationSec}s)</span>
      )}
    </div>
  );
}
