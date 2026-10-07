"use client";

import { ListChecks, Loader2 } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";

/**
 * Renders the agent's working plan (temp/plan.md) surfaced via plan_update SSE
 * events and persisted on the session row. Markdown is rendered (checklists,
 * headings, bold) instead of shown as raw text, with the Status line
 * highlighted, so a refresh restores exactly what the agent was doing.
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
        <div className="text-[11px] leading-relaxed text-slate-300">
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkMath]}
            rehypePlugins={[[rehypeKatex, { throwOnError: false, errorColor: "#fb7185" }]]}
            components={{
              p: ({ children }) => <p className="mb-1.5 last:mb-0">{children}</p>,
              h1: ({ children }) => <p className="mb-1 mt-2 font-semibold text-slate-100 first:mt-0">{children}</p>,
              h2: ({ children }) => <p className="mb-1 mt-2 font-semibold text-slate-100 first:mt-0">{children}</p>,
              h3: ({ children }) => <p className="mb-1 mt-2 font-semibold text-slate-100 first:mt-0">{children}</p>,
              ul: ({ children }) => <ul className="mb-1.5 ml-4 list-disc">{children}</ul>,
              ol: ({ children }) => <ol className="mb-1.5 ml-4 list-decimal">{children}</ol>,
              li: ({ children }) => <li className="mb-0.5">{children}</li>,
              input: ({ checked }) => (
                <input type="checkbox" checked={!!checked} readOnly className="mr-1.5 accent-[#a78bfa]" />
              ),
              a: ({ href, children }) => (
                <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent underline underline-offset-2">
                  {children}
                </a>
              ),
              code: ({ className, children }) => {
                const isBlock = className?.includes("language-");
                if (isBlock) {
                  return <pre className="my-1.5 overflow-x-auto border border-line bg-background p-1.5 font-mono text-[10px]">{children}</pre>;
                }
                return <code className="bg-surface-raised px-1 py-0.5 font-mono text-[10px] text-accent">{children}</code>;
              },
              hr: () => <hr className="my-2 border-line" />,
            }}
          >
            {plan.content}
          </ReactMarkdown>
        </div>
      </div>
    </div>
  );
}
