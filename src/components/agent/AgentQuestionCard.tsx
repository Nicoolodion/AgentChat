"use client";

import { useMemo, useRef, useState } from "react";
import { Check, CornerDownLeft, HelpCircle, Loader2, X } from "lucide-react";

import type { AgentQuestion } from "@/lib/agent/ask-user";

/**
 * Inline card shown while an agent run is blocked on ask_user.
 *
 * The run stays open server-side; submitting here posts the chosen label(s) to
 * the answer route and the agent continues in the same stream. It is rendered
 * above the composer so it cannot be missed even when the agent sidebar is
 * closed.
 */
export function AgentQuestionCard({
  question,
  answering,
  error,
  onAnswer,
}: {
  question: AgentQuestion;
  answering: boolean;
  error: string | null;
  onAnswer: (answers: string[]) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [custom, setCustom] = useState("");
  const customRef = useRef<HTMLInputElement>(null);

  // Local selection is per-question; the caller remounts this card with
  // key={question.questionId}, so a new question starts from a clean state
  // without a setState-in-effect cascade.

  const canSubmit = useMemo(() => {
    if (answering) return false;
    if (custom.trim()) return true;
    return selected.length > 0;
  }, [answering, custom, selected]);

  function toggle(label: string) {
    if (question.multiple) {
      setSelected((prev) =>
        prev.includes(label) ? prev.filter((x) => x !== label) : [...prev, label],
      );
    } else {
      // Single choice: a picked option is the whole answer.
      setCustom("");
      setSelected((prev) => (prev.includes(label) ? [] : [label]));
    }
  }

  function submit() {
    if (!canSubmit) return;
    const answers = [...selected];
    const trimmed = custom.trim();
    if (trimmed && !answers.some((a) => a.toLowerCase() === trimmed.toLowerCase())) {
      answers.push(trimmed);
    }
    if (answers.length === 0) return;
    onAnswer(answers);
  }

  return (
    <div className="mb-2 border border-agent/60 bg-surface shadow-lg shadow-black/30">
      <div className="flex items-center gap-2 border-b border-line bg-agent-dim/20 px-3 py-2">
        <HelpCircle className="h-4 w-4 shrink-0 text-agent" />
        <div className="min-w-0 flex-1">
          <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-agent">
            Agent needs your input
          </div>
          {question.header && (
            <div className="truncate font-mono text-[10px] text-slate-400">{question.header}</div>
          )}
        </div>
        <span className="font-mono text-[10px] text-slate-500">
          {answering ? "sending…" : "run paused"}
        </span>
      </div>

      <div className="space-y-2.5 px-3 py-3">
        <p className="text-sm leading-relaxed text-slate-100">{question.question}</p>

        <div className="space-y-1.5" role={question.multiple ? "group" : "radiogroup"}>
          {question.options.map((option, index) => {
            const active = selected.includes(option.label);
            return (
              <button
                key={option.label}
                type="button"
                role={question.multiple ? "checkbox" : "radio"}
                aria-checked={active}
                disabled={answering}
                onClick={() => toggle(option.label)}
                className={[
                  "flex w-full items-start gap-2.5 border px-2.5 py-2 text-left transition disabled:opacity-60",
                  active
                    ? "border-agent bg-agent-dim/25 text-white"
                    : "border-line bg-surface-soft text-slate-200 hover:border-line-strong hover:text-white",
                ].join(" ")}
              >
                <span
                  className={[
                    "mt-0.5 grid h-4 w-4 shrink-0 place-items-center border font-mono text-[9px]",
                    active ? "border-agent bg-agent text-[#04121a]" : "border-line-strong text-slate-500",
                  ].join(" ")}
                >
                  {active ? <Check className="h-3 w-3" /> : index + 1}
                </span>
                <span className="min-w-0">
                  <span className="block text-[13px] font-medium leading-snug">{option.label}</span>
                  {option.description && (
                    <span className="mt-0.5 block text-[11px] leading-snug text-slate-400">
                      {option.description}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>

        {question.allowCustom && (
          <div className="flex items-center gap-2 border border-line bg-background px-2 py-1.5">
            <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            <input
              ref={customRef}
              value={custom}
              disabled={answering}
              onChange={(e) => {
                const next = e.target.value;
                setCustom(next);
                // Single choice: typing a custom answer replaces the selection
                // instead of adding a second answer the server would reject.
                if (!question.multiple && next.trim()) setSelected([]);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  submit();
                }
              }}
              placeholder="Or type your own answer…"
              aria-label="Custom answer"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-slate-100 outline-none placeholder:text-slate-600"
            />
          </div>
        )}

        {error && (
          <div className="flex items-start gap-1.5 text-[11px] text-danger">
            <X className="mt-0.5 h-3 w-3 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="font-mono text-[10px] text-slate-500">
            {question.multiple ? "Select one or more, or type an answer" : "Pick one, or type an answer"}
          </span>
          <button
            type="button"
            onClick={submit}
            disabled={!canSubmit}
            className="pressable inline-flex items-center gap-1.5 border border-accent bg-accent px-3 py-1.5 font-mono text-[11px] font-semibold uppercase tracking-wide text-[#04121a] transition hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {answering ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
            {answering ? "Sending" : "Answer"}
          </button>
        </div>
      </div>
    </div>
  );
}
