"use client";

import { ListChecks, Loader2 } from "lucide-react";

/**
 * Renders the agent's working plan (temp/plan.md) surfaced via plan_update SSE
 * events and persisted on the session row. Plain-text checklist with the
 * Status line highlighted, so a refresh restores exactly what the agent was
 * doing.
 */
export function AgentPlanPanel({ plan, isExecuting }: { plan: { content: string; step: string } | null; isExecuting: boolean }) {
  if (!plan) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-slate-600">
        <ListChecks className="h-6 w-6" />
        <p>no plan yet</p>
        <p className="px-4 text-center text-[10px]">
          the agent writes its working plan to temp/plan.md as it progresses
        </p>
      </div>
    );
  }

  const lines = plan.content.split(/\r?\n/);
  const doneCount = lines.filter((l) => /^\s*-?\s*\[[xX]\]/.test(l)).length;
  const totalCount = lines.filter((l) => /^\s*-?\s*\[[ xX]\]/.test(l)).length;
  const statusLine = plan.step;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center justify-between border-b border-line px-3 py-2">
        <div className="flex items-center gap-2 font-mono text-[11px] text-slate-500">
          <ListChecks className="mt-px h-3.5 w-3.5" />
          {totalCount > 0 ? `${doneCount}/${totalCount} steps` : "plan"}
        </div>
        {isExecuting && <Loader2 className="h-3 w-3 animate-spin text-agent" />}
      </div>

      <div className="flex-1 overflow-y-auto px-3 py-2">
        {statusLine && (
          <div className="mb-2 rounded-sm border border-agent/30 bg-agent-dim/20 px-2 py-1.5 font-mono text-[11px] text-agent">
            {statusLine}
          </div>
        )}
        <pre className="whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-slate-300">
          {plan.content}
        </pre>
      </div>
    </div>
  );
}
