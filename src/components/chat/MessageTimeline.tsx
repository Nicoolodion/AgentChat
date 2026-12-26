/**
 * MessageTimeline
 *
 * Renders an assistant message as an ordered vertical timeline:
 *
 *   [reasoning]   ← collapsed by default (preview only), click to expand
 *   [tool call]   ← with arguments preview, running / done / failed
 *   [tool output] ← streamed text under the call
 *   [text]        ← the final assistant text (rendered as markdown)
 *   [more tools…]
 *   [more text…]
 *
 * A vertical rail runs down the left side connecting every step, with a small
 * colored dot indicating the step type. Each step can be expanded/collapsed
 * individually.
 *
 * Step ordering is preserved exactly as the agent emitted it (reasoning →
 * tool → output → text → tool → text …), not bundled by kind like the
 * previous implementation did.
 */

import { memo, useMemo, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import type { Pluggable } from "unified";
import {
  AlertTriangle,
  Brain,
  Check,
  ChevronRight,
  ChevronDown,
  Loader2,
  Wrench,
  MessageSquareText,
  Zap,
  Activity,
} from "lucide-react";

import { cn } from "@/lib/ui";
import type { ChatMessage, ChatToolCall } from "@/lib/chat-types";
import { CodeBlock } from "./copy-button";

// remarkMath parses $inline$ / $$display$$; rehypeKatex renders it with KaTeX
// (styles imported globally in app/layout.tsx). throwOnError:false keeps a
// malformed formula from throwing and blanking the whole message.
const REHYPE_PLUGINS_MATH: Pluggable[] = [[rehypeKatex, { throwOnError: false, errorColor: "#fb7185" }]];
const REMARK_PLUGINS: Pluggable[] = [remarkGfm, remarkMath];

export type ToolOutputEntry = {
  toolCallId: string;
  output: string;
  timestamp?: number;
};

export type TimelineStep =
  | { kind: "reasoning"; id: string; text: string }
  | { kind: "tool"; id: string; call: ChatToolCall; arguments?: Record<string, unknown>; outputs: ToolOutputEntry[] }
  | { kind: "text"; id: string; text: string };

type Props = {
  message: ChatMessage;
  toolOutputs: ToolOutputEntry[];
  toolArguments?: Record<string, Record<string, unknown>>;
  isStreaming: boolean;
};

const EMPTY_OUTPUTS: ToolOutputEntry[] = [];

/**
 * Reduce the parent-supplied (global, flattened) toolOutputs to only the
 * entries belonging to THIS message's tool calls. A message's timeline can
 * only ever be affected by its own outputs, so scoping here lets the steps
 * memo below ignore `tool_output` chunks for other messages.
 */
export function filterOutputsForMessage(
  message: ChatMessage,
  toolOutputs: ToolOutputEntry[],
): ToolOutputEntry[] {
  if (!toolOutputs || toolOutputs.length === 0) return EMPTY_OUTPUTS;
  const ids = new Set((message.toolCalls ?? []).map((tc) => tc.toolCallId));
  if (ids.size === 0) return EMPTY_OUTPUTS;
  return toolOutputs.filter((o) => ids.has(o.toolCallId));
}

export const MessageTimeline = memo(
  function MessageTimeline({ message, toolOutputs, toolArguments, isStreaming }: Props) {
    const messageOutputs = useMemo(
      () => filterOutputsForMessage(message, toolOutputs),
      [message, toolOutputs],
    );
    const steps = useMemo(
      () => buildSteps(message, messageOutputs, toolArguments),
      [message, messageOutputs, toolArguments],
    );
    return (
      <div className="relative pl-7">
        {/* Vertical rail */}
        <div className="pointer-events-none absolute left-2 top-3 bottom-3 w-px bg-gradient-to-b from-accent/50 via-line to-line/40" />
        <ol className="space-y-3">
          {steps.map((step, idx) => (
            <li key={step.id} className="relative">
              <StepDot step={step} />
              <div className="ml-4">
                <StepBody step={step} isStreaming={isStreaming && idx === steps.length - 1} />
              </div>
            </li>
          ))}

          {isStreaming && steps.length === 0 && (
            <li className="relative">
              <span className="absolute -left-4 top-2 h-1.5 w-1.5 animate-pulse bg-accent" />
              <span className="ml-2 font-mono text-xs text-slate-500">thinking…</span>
            </li>
          )}
          {isStreaming &&
            steps.length > 0 &&
            (() => {
              const last = steps[steps.length - 1]!;
              if (last.kind === "reasoning") return true;
              if (last.kind === "tool" && last.call.status === "running") return true;
              return false;
            })() && (
              <li className="relative">
                <span className="absolute -left-4 top-2 flex h-1.5 w-1.5">
                  <span className="absolute inline-flex h-full w-full animate-ping bg-accent opacity-60" />
                  <span className="relative inline-flex h-1.5 w-1.5 bg-accent" />
                </span>
              </li>
            )}
        </ol>
      </div>
    );
  },
  /**
   * Old messages keep their identity while a new one streams, but the parent
   * re-creates `toolOutputs` (and the flattened argument map) on every token.
   * Compare only the outputs that belong to THIS message so completed bubbles
   * bail out instead of re-parsing their whole markdown on every chunk.
   */
  (prev, next) =>
    prev.message === next.message &&
    prev.isStreaming === next.isStreaming &&
    prev.toolArguments === next.toolArguments &&
    sameOutputs(
      filterOutputsForMessage(prev.message, prev.toolOutputs),
      filterOutputsForMessage(next.message, next.toolOutputs),
    ),
);

function sameOutputs(a: ToolOutputEntry[], b: ToolOutputEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function StepDot({ step }: { step: TimelineStep }) {
  if (step.kind === "reasoning") {
    return (
      <span
        className="absolute -left-[18px] top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center border border-agent/40 bg-background"
        aria-hidden
      >
        <Brain className="h-3.5 w-3.5 text-agent" />
      </span>
    );
  }
  if (step.kind === "tool") {
    const status = step.call.status;
    const dotCls =
      status === "running"
        ? "bg-warn animate-pulse"
        : status === "success"
          ? "bg-ok"
          : "bg-danger";
    return (
      <span
        className={cn(
          "absolute -left-[18px] top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center border border-line bg-surface",
        )}
        aria-hidden
      >
        <span className={cn("h-2 w-2", dotCls)} />
      </span>
    );
  }
  return (
    <span
      className="absolute -left-[18px] top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center border border-accent/40 bg-background"
      aria-hidden
    >
      <MessageSquareText className="h-3.5 w-3.5 text-accent" />
    </span>
  );
}

/**
 * Memoized step body. `buildSteps` rebuilds the step array on every streamed
 * token, but completed tool steps keep the same `call` object (and stable live
 * outputs) while only the trailing text grows. Skipping those re-renders is the
 * difference between a smooth stream and a frozen tab on long agent runs.
 */
const StepBody = memo(
  function StepBody({ step, isStreaming }: { step: TimelineStep; isStreaming: boolean }) {
    if (step.kind === "reasoning") {
      return <ReasoningStep text={step.text} />;
    }
    if (step.kind === "tool") {
      return <ToolStep call={step.call} args={step.arguments} outputs={step.outputs} isStreaming={isStreaming} />;
    }
    return <TextStep text={step.text} isStreaming={isStreaming} />;
  },
  (prev, next) => {
    if (prev.isStreaming !== next.isStreaming) return false;
    const a = prev.step;
    const b = next.step;
    if (a.kind !== b.kind || a.id !== b.id) return false;
    if (a.kind === "reasoning" && b.kind === "reasoning") return a.text === b.text;
    if (a.kind === "text" && b.kind === "text") return a.text === b.text;
    if (a.kind === "tool" && b.kind === "tool") {
      return (
        a.call === b.call &&
        a.arguments === b.arguments &&
        sameOutputs(a.outputs, b.outputs)
      );
    }
    return false;
  },
);

/**
 * Renders markdown images without auto-loading remote URLs. A model-emitted
 * `![](https://evil/x)` would otherwise make the browser fetch the image as
 * soon as the message renders (tracking/leak). Remote sources (an absolute
 * scheme other than data:/blob:, or a protocol-relative `//host/…`) render as
 * an inert link/label; local sources (`/…`, `data:`, `blob:`) still render.
 */
function SafeImage({ src, alt }: { src?: string | Blob; alt?: string }) {
  const url = typeof src === "string" ? src.trim() : "";
  if (!url) return null;
  const isRemote = /^[a-z][a-z0-9+.-]*:/i.test(url)
    ? !/^(data|blob):/i.test(url)
    : url.startsWith("//");
  if (isRemote) {
    return (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-accent underline underline-offset-2 hover:text-accent/80"
      >
        {alt ? `[image: ${alt}]` : "[remote image]"}
      </a>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element -- markdown images are user content and cannot use next/image's optimizer
  return <img src={url} alt={alt ?? ""} className="my-1.5 max-h-96 max-w-full border border-line" />;
}

function ReasoningStep({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const preview = useMemo(() => buildPreview(text, 140), [text]);

  return (
    <div className="border border-agent/20 bg-agent-dim/10">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left font-mono text-[11px] font-medium text-agent hover:bg-agent-dim/10"
        aria-expanded={open}
      >
        {open ? <ChevronDown className="mt-px h-3 w-3 shrink-0" /> : <ChevronRight className="mt-px h-3 w-3 shrink-0" />}
        <Brain className="mt-px h-3 w-3 shrink-0" />
        <span className="truncate">{open ? "Reasoning" : preview}</span>
        <span className="ml-auto text-[10px] text-agent/60">{text.length} chars</span>
      </button>
      {open && (
        <div className="animate-rise-in border-t border-agent/10 px-2.5 py-2 text-[11px] leading-relaxed text-slate-300">
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkMath]}
            rehypePlugins={REHYPE_PLUGINS_MATH}
            components={{
              a: ({ href, children }) => (
                <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent underline underline-offset-2 hover:text-accent/80">
                  {children}
                </a>
              ),
              img: ({ src, alt }) => <SafeImage src={src} alt={alt} />,
              pre: ({ children }) => (
                <CodeBlock
                  preClassName="overflow-x-auto border border-line bg-background p-2 text-[10px] leading-relaxed text-slate-300"
                >
                  {children}
                </CodeBlock>
              ),
              code: ({ className, children }) => {
                const isBlock = className?.includes("language-");
                if (isBlock) return <>{children}</>;
                return (
                  <code className="bg-surface-raised px-1 py-0.5 font-mono text-[10px] text-agent">
                    {children}
                  </code>
                );
              },
            }}
          >
            {text}
          </ReactMarkdown>
        </div>
      )}
    </div>
  );
}

function ToolStep({
  call,
  args,
  outputs,
  isStreaming,
}: {
  call: ChatToolCall;
  args?: Record<string, unknown>;
  outputs: ToolOutputEntry[];
  isStreaming: boolean;
}) {
  // Collapsed by default: long agent runs can contain hundreds of tool calls,
  // each with up to 50k chars of output. Auto-opening them built an enormous
  // DOM and froze the tab; the header still shows the call, status and timing,
  // and the body renders on demand.
  const [open, setOpen] = useState(false);
  const [showFull, setShowFull] = useState(false);
  const status = call.status;
  const label = toolCallLabel(call.toolName, args);

  // Tool output can be enormous (e.g. a loop printing 100k numbers). Rendering
  // every chunk as its own <pre> blew up the DOM and froze the UI, so combine
  // the chunks into one string and truncate the rendered preview — the full
  // output is still available behind a toggle and in the exported JSON.
  const MAX_OUTPUT_CHARS = 50_000;
  const fullOutput = useMemo(
    () => outputs.map((o) => o.output).join("\n"),
    [outputs],
  );
  const outputTruncated = fullOutput.length > MAX_OUTPUT_CHARS;
  const displayOutput = showFull || !outputTruncated ? fullOutput : fullOutput.slice(0, MAX_OUTPUT_CHARS);

  return (
    <div
      className={cn(
        "border bg-background/60",
        status === "running" && "border-warn/30",
        status === "success" && "border-ok/20",
        status === "error" && "border-danger/30",
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left text-[11px] hover:bg-surface-soft"
        aria-expanded={open}
      >
        {open ? <ChevronDown className="mt-px h-3 w-3 shrink-0 text-slate-500" /> : <ChevronRight className="mt-px h-3 w-3 shrink-0 text-slate-500" />}
        <Wrench className="mt-0.5 h-3.5 w-3.5 shrink-0 text-agent" />
        <span className="font-mono font-semibold text-agent">{call.toolName}</span>
        {label && (
          <span
            className="ml-1.5 min-w-0 flex-1 truncate font-mono text-[11px] text-slate-400"
            title={label}
          >
            · {label}
          </span>
        )}
        {!label && <span className="flex-1" />}
        {status === "running" && (
          <span className="ml-auto flex shrink-0 items-center gap-1 font-mono text-[10px] text-warn">
            <Loader2 className="mt-px h-3 w-3 animate-spin" />
            running
          </span>
        )}
        {status === "success" && (
          <span className="ml-auto flex shrink-0 items-center gap-1 font-mono text-[10px] text-ok">
            <Check className="mt-px h-3 w-3" />
            {call.durationMs ? `${call.durationMs}ms` : "done"}
          </span>
        )}
        {status === "error" && (
          <span className="ml-auto flex shrink-0 items-center gap-1 font-mono text-[10px] text-danger">
            <AlertTriangle className="mt-px h-3 w-3" />
            failed
          </span>
        )}
      </button>

      {open && (
        <div className="animate-rise-in border-t border-line px-2.5 py-2 text-[10px] text-slate-400">
          {outputs.length === 0 && status === "running" && (
            <div className="flex items-center gap-1.5 py-1 font-mono text-slate-500">
              <Loader2 className="mt-px h-3 w-3 animate-spin" />
              <span>{isStreaming ? "Executing…" : "Waiting for output…"}</span>
            </div>
          )}
          {outputs.length > 0 && (
            <div className="mt-1">
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap border border-line bg-background p-2 font-mono text-[10px] leading-relaxed text-slate-400">
                {displayOutput}
              </pre>
              {outputTruncated && (
                <button
                  type="button"
                  onClick={() => setShowFull((v) => !v)}
                  className="mt-1 font-mono text-[10px] text-accent underline underline-offset-2 hover:text-accent/80"
                >
                  {showFull
                    ? "Hide full output"
                    : `Show full output (${fullOutput.length.toLocaleString()} chars, truncated for performance)`}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Static element renderers for assistant markdown. Hoisted (and therefore
 * identity-stable) so ReactMarkdown is not handed a fresh `components` object
 * on every render.
 */
const ASSISTANT_MARKDOWN_COMPONENTS: Components = {
  h1: ({ children }) => <h1 className="mb-2 mt-1 font-display text-base font-semibold text-white">{children}</h1>,
  h2: ({ children }) => <h2 className="mb-2 mt-1 font-display text-sm font-semibold text-white">{children}</h2>,
  h3: ({ children }) => <h3 className="mb-1 mt-1 font-display text-sm font-semibold text-white">{children}</h3>,
  p: ({ children }) => <p className="mb-1.5 leading-relaxed">{children}</p>,
  ul: ({ children }) => <ul className="mb-1.5 ml-4 list-disc">{children}</ul>,
  ol: ({ children }) => <ol className="mb-1.5 ml-4 list-decimal">{children}</ol>,
  li: ({ children }) => <li className="mb-0.5 leading-relaxed">{children}</li>,
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent underline underline-offset-2 hover:text-accent/80">
      {children}
    </a>
  ),
  img: ({ src, alt }) => <SafeImage src={src} alt={alt} />,
  blockquote: ({ children }) => (
    <blockquote className="mb-1.5 border-l-2 border-accent/40 pl-2 italic text-slate-400">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-2 border-line" />,
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="min-w-full border-collapse border border-line text-sm text-slate-100">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border border-line bg-surface px-2 py-1 font-semibold">{children}</th>,
  td: ({ children }) => <td className="border border-line px-2 py-1">{children}</td>,
  pre: ({ children }) => (
    <CodeBlock
      preClassName="my-1.5 overflow-x-auto border border-line bg-background p-2 font-mono text-[11px] leading-relaxed text-slate-300"
    >
      {children}
    </CodeBlock>
  ),
  code: ({ className, children }) => {
    const isBlock = className?.includes("language-");
    if (isBlock) return <>{children}</>;
    return (
      <code className="bg-surface-raised px-1 py-0.5 font-mono text-[11px] text-accent">
        {children}
      </code>
    );
  },
};

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const REF_DEF_RE = /^ {0,3}\[[^\]]+\]:/;

/**
 * Split streaming markdown into an already-complete `head` and a still-growing
 * `tail`.
 *
 * Every SSE token replaces the message content, and react-markdown re-parses
 * the whole accumulated string. Re-rendering the *whole* message on each token
 * makes the browser drop an in-progress text selection (e.g. a code block the
 * user is trying to copy). Splitting at a safe block boundary lets the head be
 * memoised by its source string, so finished code blocks are untouched while
 * the tail keeps streaming.
 *
 * Boundaries are only taken where a split cannot change how the surrounding
 * markdown parses: right after a closed code fence, or at a blank line that
 * terminates a top-level block (never inside fences/`$$` math, lists,
 * indented continuations or link-reference definitions).
 */
export function splitStableMarkdown(text: string): { head: string; tail: string } {
  const lines = text.split("\n");
  let headEnd = 0;
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceTopLevel = false;
  let inMath = false;
  let prevNonBlank = "";
  let prevIndented = false;
  let hasRefDef = false;
  let offset = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineEnd = offset + line.length;
    const fence = FENCE_RE.exec(line);
    const wasInFence = inFence;
    const wasInMath = inMath;

    if (inFence) {
      if (fence && fence[1]![0] === fenceChar && fence[1]!.length >= fenceLen && fence[2]!.trim() === "") {
        inFence = false;
        // Only top-level fences are safe to split after: an indented fence
        // lives inside a list item, so the tail would lose that context.
        if (fenceTopLevel) {
          headEnd = Math.max(headEnd, Math.min(lineEnd + 1, text.length));
        }
      }
    } else if (inMath) {
      if (line.trim().startsWith("$$")) inMath = false;
    } else if (fence && !(fence[1]![0] === "`" && fence[2]!.includes("`"))) {
      inFence = true;
      fenceChar = fence[1]![0]!;
      fenceLen = fence[1]!.length;
      fenceTopLevel = fence[0].length === fence[1]!.length;
    } else if (/^ {0,3}\$\$/.test(line)) {
      const trimmed = line.trim();
      if (!(trimmed.length > 2 && trimmed.endsWith("$$"))) inMath = true;
    }

    const blank = line.trim().length === 0;
    if (!inFence && !inMath && !wasInFence && !wasInMath && blank && i < lines.length - 1) {
      if (
        prevNonBlank.length > 0 &&
        !prevIndented &&
        !LIST_ITEM_RE.test(prevNonBlank) &&
        !REF_DEF_RE.test(prevNonBlank)
      ) {
        headEnd = Math.max(headEnd, offset);
      }
    }

    if (!blank && !inFence && !inMath) {
      if (REF_DEF_RE.test(line)) hasRefDef = true;
      prevNonBlank = line;
      prevIndented = /^\s/.test(line);
    }

    offset = lineEnd + 1;
  }

  // A reference definition can be used anywhere in the same document, so a
  // split would break links that resolve across the boundary.
  if (hasRefDef || headEnd <= 0) return { head: "", tail: text };
  return { head: text.slice(0, headEnd), tail: text.slice(headEnd) };
}

/**
 * Memoised on `source`: once a chunk of markdown is complete it is never
 * re-parsed or re-rendered again, which keeps DOM text nodes (and therefore
 * any active selection) stable while the rest of the answer streams in.
 */
const FrozenMarkdown = memo(function FrozenMarkdown({ source }: { source: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS_MATH}
      components={ASSISTANT_MARKDOWN_COMPONENTS}
    >
      {source}
    </ReactMarkdown>
  );
});

function TextStep({ text, isStreaming }: { text: string; isStreaming: boolean }) {
  const { head, tail } = useMemo(() => splitStableMarkdown(text), [text]);

  if (!text.trim()) {
    if (isStreaming) {
      return (
        <div className="flex items-center gap-1.5 py-1 text-slate-500">
          <Loader2 className="mt-px h-3 w-3 animate-spin" />
          <span className="text-[11px]">Streaming response…</span>
        </div>
      );
    }
    return null;
  }
  return (
    <div className="border border-line/60 bg-surface-soft/40 px-3 py-2 text-sm leading-relaxed text-slate-100">
      {head.length > 0 && <FrozenMarkdown source={head} />}
      {tail.trim().length > 0 && (
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS_MATH}
          components={ASSISTANT_MARKDOWN_COMPONENTS}
        >
          {tail}
        </ReactMarkdown>
      )}
    </div>
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────

export function buildSteps(
  message: ChatMessage,
  toolOutputs: ToolOutputEntry[],
  toolArguments?: Record<string, Record<string, unknown>>,
): TimelineStep[] {
  const steps: TimelineStep[] = [];

  const toolCalls = message.toolCalls ?? [];
  const hasReasoningSegments = message.reasoningSegments && message.reasoningSegments.length > 0;
  const hasContentSegments = message.contentSegments && message.contentSegments.length > 0;

  // Group live outputs by tool call once instead of scanning the whole list
  // per call — with hundreds of calls and output chunks the previous
  // `.filter()` inside the loop was quadratic.
  const liveOutputsByCall = new Map<string, ToolOutputEntry[]>();
  for (const output of toolOutputs) {
    const list = liveOutputsByCall.get(output.toolCallId);
    if (list) list.push(output);
    else liveOutputsByCall.set(output.toolCallId, [output]);
  }

  // Resolve the args/output for a tool call. Prefer the values persisted on the
  // message (survive refresh / export); fall back to the live in-memory maps
  // passed in from useChatStream during streaming.
  const resolveCall = (call: ChatToolCall) => {
    const args = call.arguments ?? toolArguments?.[call.toolCallId];
    const liveOutputs = liveOutputsByCall.get(call.toolCallId) ?? EMPTY_OUTPUTS;
    const outputs =
      liveOutputs.length > 0
        ? liveOutputs
        : call.output
          ? [{ toolCallId: call.toolCallId, output: call.output }]
          : EMPTY_OUTPUTS;
    return { arguments: args, outputs };
  };

  // Helper: push any reasoning + content segments positioned *before* tool index
  // `i`, in emission order (reasoning first, then content).
  const pushSegmentsBefore = (i: number) => {
    if (hasReasoningSegments) {
      for (const seg of message.reasoningSegments!) {
        if (seg.beforeToolIndex === i && seg.text.trim().length > 0) {
          steps.push({ kind: "reasoning", id: `r-${message.id}-s${i}-${steps.length}`, text: seg.text });
        }
      }
    }
    if (hasContentSegments) {
      for (const seg of message.contentSegments!) {
        if (seg.beforeToolIndex === i && seg.text.trim().length > 0) {
          steps.push({ kind: "text", id: `x-${message.id}-s${i}-${steps.length}`, text: seg.text });
        }
      }
    }
  };

  if (hasReasoningSegments || hasContentSegments) {
    const reasoningSegmentsArr = message.reasoningSegments ?? [];
    const contentSegmentsArr = message.contentSegments ?? [];
    const maxIndex = Math.max(
      toolCalls.length,
      ...reasoningSegmentsArr.map((s) => s.beforeToolIndex + 1),
      ...contentSegmentsArr.map((s) => s.beforeToolIndex + 1),
      0,
    );

    for (let i = 0; i < maxIndex; i++) {
      pushSegmentsBefore(i);
      const call = toolCalls[i];
      if (call) {
        const { arguments: args, outputs } = resolveCall(call);
        steps.push({ kind: "tool", id: `t-${message.id}-${call.toolCallId}`, call, arguments: args, outputs });
      }
    }
  } else {
    // Legacy fallback: no segment info (e.g. non-agent assistant turn). Show one
    // reasoning block at top + tools + a single trailing text block.
    if (message.reasoning && message.reasoning.trim().length > 0) {
      steps.push({ kind: "reasoning", id: `r-${message.id}`, text: message.reasoning });
    }

    for (const call of toolCalls) {
      const { arguments: args, outputs } = resolveCall(call);
      steps.push({ kind: "tool", id: `t-${message.id}-${call.toolCallId}`, call, arguments: args, outputs });
    }

    if (message.content && message.content.trim().length > 0) {
      steps.push({ kind: "text", id: `x-${message.id}`, text: message.content });
    }
  }

  return steps;
}

/**
 * Build a short human-friendly descriptor for a tool call that goes after the
 * tool name. For example: `file_read · /workspace/upload/report.docx`.
 * Falls back to the first string argument or `—` if nothing useful is found.
 */
function toolCallLabel(toolName: string, args?: Record<string, unknown>): string {
  if (!args) return "";
  const summary = args.summary;
  if (typeof summary === "string" && summary.trim().length > 0) {
    return summary.trim().slice(0, 140);
  }
  // Tools that operate on a single primary target — use that argument.
  const singleArgTools: Record<string, string> = {
    file_read: "path",
    file_write: "path",
    file_edit: "path",
    search_files: "pattern",
    file_delete: "path",
    file_info: "path",
    file_move: "source",
    shell: "command",
    shell_session: "command",
    pip_install: "package",
    web_search: "query",
    web_fetch: "url",
    chart_create: "output_path",
    image_analyze: "paths",
    audio_analyze: "input_path",
    video_analyze: "paths",
    docx_to_pdf: "input_path",
    docx_check: "input_path",
    generic_read: "path",
    docx_template_fill: "template_path",
    pdf_from_html: "html_path",
    docx_create: "output_path",
    docx_build: "output_path",
    xlsx_create: "output_path",
    pptx_render: "output_path",
    pptx_check: "input_path",
    pptx_screenshot: "input_path",
    libreoffice_convert: "input_path",
  };
  const key = singleArgTools[toolName];
  if (key) {
    const v = args[key];
    if (typeof v === "string" && v.trim().length > 0) return v;
    if (Array.isArray(v) && v.length > 0) return v.map(String).join(", ");
  }
  // Fall back to the first non-empty string argument
  for (const value of Object.values(args)) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return "";
}

function buildPreview(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max)}…`;
}

export function formatTokensPerSecond(tps?: number): string {
  if (!tps) return "";
  return `${tps.toFixed(1)} t/s`;
}

export function formatTTFT(ms?: number): string {
  if (!ms) return "";
  return `${ms}ms`;
}

export { Zap, Activity };
