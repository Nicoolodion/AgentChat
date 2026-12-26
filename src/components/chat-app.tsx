"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import type { Pluggable } from "unified";

import {
  Bot,
  Brain,
  CornerDownLeft,
  Download,
  File,
  FileImage,
  FileText,
  KeyRound,
  Loader2,
  LogOut,
  MessageSquarePlus,
  Paperclip,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  UnfoldVertical,
  X,
  ChevronRight,
  ChevronLeft,
  ChevronDown,
  Zap,
  Activity,
  Menu,
  MonitorSmartphone,
  PanelLeftClose,
  PanelLeftOpen,
  Square,
  Users,
  Plus,
  Pencil,
  Save,
  Cpu,
  FolderLock,
} from "lucide-react";
import { useRouter, usePathname } from "next/navigation";

import {
  AgentModeToggle,
  AgentProgressBar,
  AgentQuestionCard,
  AgentSidebar,
  useAgent,
} from "@/components/agent";
import { CharacterPanel, SectionEditorOverlay } from "@/components/character/CharacterPanel";
import { AgentFileExplorer } from "@/components/agent/AgentFileExplorer";
import type { CharacterChangeReport, CharacterSection } from "@/lib/character/card";
import { useCharacterSheet } from "@/lib/character/use-character-sheet";
import { useFocusTrap } from "@/components/admin/admin-ui";
import { ConnectedDevicesModal } from "@/components/connected-devices-modal";

import type {
  AgentMode,
  ChatDetail,
  ChatListItem,
  ChatMessage,
  CustomAgent,
  MessageAttachmentRef,
  ModelInfo,
  ProviderMeta,
  ReasoningEffort,
  UploadedAttachment,
} from "@/lib/chat-types";
import { NEW_CHAT_ID, decodeUserAttachmentsPayload } from "@/lib/chat-types";
import { filterModelsByQuery } from "@/lib/model-search";
import { cn } from "@/lib/ui";
import { useChatStream } from "./chat/useChatStream";
import { formatTokensPerSecond, formatTTFT, MessageTimeline } from "./chat/MessageTimeline";
import { CodeBlock, CopyButton } from "./chat/copy-button";

type MePayload = {
  authenticated: boolean;
  authRequired: boolean;
  registrationEnabled: boolean;
  isAdmin: boolean;
  agentEnabled?: boolean;
  sandboxOnline?: boolean;
  /** Server-resolved default model, so boot can start a chat before /api/models. */
  defaultModel?: string;
  user: {
    id: string;
    username: string;
    isGuest: boolean;
  } | null;
};

// GET /api/chats is paged: it returns the newest `limit` chats plus an opaque
// cursor for the next page. `hasMore`/`nextCursor` are optional so the UI still
// works against a legacy response that only carries `chats`.
type ChatsPage = {
  chats: ChatListItem[];
  hasMore?: boolean;
  nextCursor?: string | null;
};

// Append `incoming` to `prev`, deduping by chat id and keeping the newest first
// (incoming is always a newer page than what prev already holds).
function mergeChats(prev: ChatListItem[], incoming: ChatListItem[]): ChatListItem[] {
  const seen = new Set<string>();
  const out: ChatListItem[] = [];
  for (const c of [...incoming, ...prev]) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    out.push(c);
  }
  return out;
}

// ── UI layout preferences (persisted per browser) ─────────────────────────────

const SIDEBAR_COLLAPSED_KEY = "chatinterface:sidebarCollapsed";
const COMPOSER_HEIGHT_KEY = "chatinterface:composerHeight";
const COMPOSER_AUTOGROW_KEY = "chatinterface:composerAutoGrow";
const LEFT_SIDEBAR_WIDTH_KEY = "chatinterface:leftSidebarWidth";
const AGENT_SIDEBAR_WIDTH_KEY = "chatinterface:agentSidebarWidth";

// Composer geometry. MIN is the fail-safe floor: dragging can never go below
// it, and a stored value outside [MIN, MAX] is clamped on read, so the
// composer can never disappear entirely or be dragged past the viewport. The
// MAX is additionally bounded by the window height (see clampComposerHeight).
const COMPOSER_MIN_HEIGHT = 92; // ≈ collapsed: one textarea line + toolbar row
const COMPOSER_MAX_HEIGHT = 480;
const COMPOSER_DEFAULT_HEIGHT = 132; // ≈ the previous rows={3} height

// Sidebar width geometry (left chat list + right agent rail). Both drag via a
// grip on their inner edge, are clamped the same fail-safe way as the composer
// height, and persist per browser. MIN keeps the rail above the collapsed
// strip's width (44px), MAX keeps each panel from eating the whole viewport.
const LEFT_SIDEBAR_MIN_WIDTH = 220;
const LEFT_SIDEBAR_MAX_WIDTH = 520;
const LEFT_SIDEBAR_DEFAULT_WIDTH = 300;
const AGENT_SIDEBAR_MIN_WIDTH = 260;
const AGENT_SIDEBAR_MAX_WIDTH = 560;
const AGENT_SIDEBAR_DEFAULT_WIDTH = 360;

// Reasoning-effort selector options ("none" = let the provider decide).
// Stable identities for completed bubbles (no live tool state). Passing the
// same empty values every render keeps React.memo's shallow comparison happy.
const EMPTY_TOOL_OUTPUTS: { toolCallId: string; output: string; timestamp?: number }[] = [];
const EMPTY_TOOL_ARGUMENTS: Record<string, Record<string, unknown>> = {};

const REASONING_EFFORT_OPTIONS: { value: "none" | ReasoningEffort; label: string }[] = [
  { value: "none", label: "Auto" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "max", label: "max" },
];

function clampComposerHeight(px: number, viewportHeight?: number): number {
  const max = viewportHeight
    ? Math.min(COMPOSER_MAX_HEIGHT, Math.max(COMPOSER_MIN_HEIGHT, Math.floor(viewportHeight * 0.6)))
    : COMPOSER_MAX_HEIGHT;
  const min = viewportHeight
    ? Math.min(COMPOSER_MIN_HEIGHT, Math.max(48, Math.floor(viewportHeight * 0.25)))
    : COMPOSER_MIN_HEIGHT;
  return Math.min(Math.max(Math.round(px), min), max);
}

function clampWidth(px: number, min: number, max: number, viewportWidth?: number): number {
  const hardMax = viewportWidth
    ? Math.min(max, Math.max(min, Math.floor(viewportWidth * 0.5)))
    : max;
  return Math.min(Math.max(Math.round(px), min), hardMax);
}

function readStoredWidth(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  // Fail-safe: NaN / negative / absurd values fall back to the default;
  // anything merely out of range gets clamped — never a broken layout.
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return clampWidth(parsed, min, max);
}

// Tiny localStorage-backed external store. Reading via useSyncExternalStore
// keeps hydration safe (SSR snapshot ≠ client snapshot re-renders, no mismatch)
// and lets any write notify every consumer immediately.
function createPrefStore(key: string) {
  const listeners = new Set<() => void>();
  if (typeof window !== "undefined") {
    // Keep multiple tabs in sync.
    window.addEventListener("storage", (e) => {
      if (e.key === key || e.key === null) listeners.forEach((l) => l());
    });
    // Re-clamp viewport-dependent values (composer height) on resize.
    window.addEventListener("resize", () => listeners.forEach((l) => l()));
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read(): string | null {
      try {
        return window.localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    write(value: string) {
      try {
        window.localStorage.setItem(key, value);
      } catch {
        // storage unavailable (private mode etc.) — prefs still work in-session
      }
      listeners.forEach((l) => l());
    },
  };
}

const sidebarPref = createPrefStore(SIDEBAR_COLLAPSED_KEY);
const composerPref = createPrefStore(COMPOSER_HEIGHT_KEY);
const composerAutoGrowPref = createPrefStore(COMPOSER_AUTOGROW_KEY);
const leftSidebarWidthPref = createPrefStore(LEFT_SIDEBAR_WIDTH_KEY);
const agentSidebarWidthPref = createPrefStore(AGENT_SIDEBAR_WIDTH_KEY);

// Viewport size as an external store so width/height clamps track the live
// window (and re-clamp on resize) without effects. Both snapshots are cached:
// useSyncExternalStore requires getSnapshot/getServerSnapshot to return stable
// references between calls or it would re-render forever.
const VIEWPORT_NULL_SNAPSHOT: { w: number | null; h: number | null } = { w: null, h: null };
let viewportCache: { w: number | null; h: number | null } = { ...VIEWPORT_NULL_SNAPSHOT };
const viewportStore = {
  subscribe(listener: () => void) {
    if (typeof window === "undefined") return () => undefined;
    window.addEventListener("resize", listener);
    return () => {
      window.removeEventListener("resize", listener);
    };
  },
  read(): { w: number | null; h: number | null } {
    if (typeof window === "undefined") return VIEWPORT_NULL_SNAPSHOT;
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (viewportCache.w !== w || viewportCache.h !== h) {
      viewportCache = { w, h };
    }
    return viewportCache;
  },
};

async function apiFetch<T>(input: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const { timeoutMs, signal, ...rest } = init ?? {};
  const response = await fetch(input, {
    ...rest,
    // A hard client-side deadline so a slow or hung dependency can never leave
    // the workspace stuck at "booting workspace" forever. Callers that pass
    // their own signal keep control of cancellation.
    signal: signal ?? (timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined),
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "ChatInterface",
      ...(rest.headers ?? {}),
    },
  });

  const json = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error((json as { error?: string }).error ?? "Request failed");
  }

  return json;
}

// ── Model catalog cache (stale-while-revalidate) ─────────────────────────────
// The provider catalog is network-bound and changes rarely, so the last good
// response is persisted per browser and painted immediately on the next load;
// loadModels() always refetches and overwrites it, so freshness is never
// trusted over the live response. Purely a paint-first optimization.
const MODELS_CACHE_KEY = "chatinterface:modelsCache";
const MODELS_CACHE_VERSION = 1;
// localStorage is ~5MB/origin; skip anything absurd so we never wedge it.
const MODELS_CACHE_MAX_CHARS = 2_000_000;

type ModelsCache = {
  v: number;
  ts: number;
  models: ModelInfo[];
  providers?: ProviderMeta[];
  defaultModel?: string;
};

function readModelsCache(): ModelsCache | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(MODELS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ModelsCache;
    if (!parsed || parsed.v !== MODELS_CACHE_VERSION || !Array.isArray(parsed.models)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeModelsCache(cache: ModelsCache): void {
  if (typeof window === "undefined") return;
  try {
    const serialized = JSON.stringify(cache);
    if (serialized.length > MODELS_CACHE_MAX_CHARS) return;
    window.localStorage.setItem(MODELS_CACHE_KEY, serialized);
  } catch {
    // Quota exceeded / storage unavailable (private mode) — caching is optional.
  }
}

function prettyDate(iso: string): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

/** Compact "time since" label for the model-catalog sync footer. */
function relativeTime(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatPrice(perMillion?: number): string {
  if (perMillion === undefined || perMillion === null) return "";
  if (perMillion === 0) return "free";
  return `$${perMillion}`;
}

function formatContext(length?: number): string {
  if (!length) return "";
  if (length >= 1_000_000) return `${(length / 1_000_000).toFixed(length % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(length / 1000)}k`;
}

// ── User message bubble (unchanged) ───────────────────────────────────────────

// remarkBreaks preserves single newlines typed in the composer as <br> so
// multi-line prompts aren't collapsed by CommonMark's soft-wrap rule.
// remarkMath + rehypeKatex render LaTeX ($inline$ / $$display$$).
const REMARK_PLUGINS_USER: Pluggable[] = [remarkGfm, remarkBreaks, remarkMath];
// throwOnError:false renders malformed LaTeX in red instead of throwing, so a
// bad formula in model output can never break the whole message render.
const REHYPE_PLUGINS_MATH: Pluggable[] = [[rehypeKatex, { throwOnError: false, errorColor: "#fb7185" }]];

/**
 * Swipe controls for sibling variants (rerolls / edited messages): "‹ 2/3 ›".
 * Both arrows and the counter live at the bottom of the message, mirroring the
 * familiar ChatGPT/Claude interaction.
 */
function VariantSwitcher({
  index,
  count,
  disabled,
  onSwipe,
}: {
  index?: number;
  count?: number;
  disabled?: boolean;
  onSwipe?: (direction: -1 | 1) => void;
}) {
  if (!count || count < 2) return null;
  const current = index ?? count;
  return (
    <div className="flex items-center gap-0.5 font-mono text-[10px] text-slate-500">
      <button
        type="button"
        onClick={() => onSwipe?.(-1)}
        disabled={disabled || current <= 1}
        aria-label="Previous response"
        title="Previous variant"
        className="p-0.5 transition hover:text-white disabled:cursor-default disabled:opacity-30 disabled:hover:text-slate-500"
      >
        <ChevronLeft className="h-3.5 w-3.5" />
      </button>
      <span className="min-w-[34px] text-center tabular-nums" aria-live="polite">
        {current}/{count}
      </span>
      <button
        type="button"
        onClick={() => onSwipe?.(1)}
        disabled={disabled || current >= count}
        aria-label="Next response"
        title="Next variant"
        className="p-0.5 transition hover:text-white disabled:cursor-default disabled:opacity-30 disabled:hover:text-slate-500"
      >
        <ChevronRight className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

const UserBubble = memo(function UserBubble({
  message,
  onAttachmentPreview,
  prettyDate,
  onEdit,
  onSwipe,
}: {
  message: ChatMessage;
  onAttachmentPreview: (a: MessageAttachmentRef) => void;
  prettyDate: (iso: string) => string;
  onEdit: (messageId: string) => void;
  onSwipe: (messageId: string, direction: -1 | 1) => void;
}) {
  const attachments = decodeUserAttachmentsPayload(message.toolPayload);
  const displayContent =
    attachments.length > 0
      ? message.content.replace(/\n\nAttached files:[\s\S]*$/, "").trimEnd()
      : message.content;

  return (
    <div className="animate-rise-in ml-auto max-w-[85%] border border-accent/30 bg-accent-dim/25 px-3.5 py-2.5">
      <div className="mb-1 flex items-center gap-2 font-mono text-[10px] uppercase tracking-wide text-slate-400">
        <Sparkles className="mt-px h-3 w-3 text-accent" />
        <span className="text-slate-300">you</span>
        <span className="text-slate-600">{prettyDate(message.createdAt)}</span>
        <CopyButton
          text={displayContent}
          className="ml-auto p-1 hover:bg-surface-soft"
          iconClassName="h-3 w-3"
        />
        <button
          type="button"
          onClick={() => onEdit(message.id)}
          className="px-1 py-0.5 text-[10px] text-slate-500 transition hover:bg-surface-soft hover:text-white"
        >
          Edit
        </button>
      </div>
      {attachments.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {attachments.map((a) => {
            const isImage = a.kind === "image";
            const Icon = isImage ? FileImage : FileText;
            return (
              <button
                key={a.id}
                onClick={() => onAttachmentPreview(a)}
                className="group flex items-center gap-2 overflow-hidden border border-line bg-surface-soft px-2.5 py-1.5 text-left transition hover:border-accent/50 hover:bg-surface-raised"
              >
                <Icon className="mt-px h-3.5 w-3.5 text-accent" />
                <div className="min-w-0">
                  <div className="truncate text-[11px] font-medium text-slate-100" title={a.fileName}>
                    {a.fileName}
                  </div>
                  <div className="font-mono text-[10px] text-slate-500">{formatBytes(a.size)}</div>
                </div>
              </button>
            );
          })}
        </div>
      )}
      {displayContent && (
        <div className="max-w-none text-slate-100">
          <ReactMarkdown
            remarkPlugins={REMARK_PLUGINS_USER}
            rehypePlugins={REHYPE_PLUGINS_MATH}
            components={{
              p: ({ children }) => <p className="mb-1.5 text-sm leading-relaxed last:mb-0">{children}</p>,
              ul: ({ children }) => <ul className="mb-1.5 ml-4 list-disc text-sm last:mb-0">{children}</ul>,
              ol: ({ children }) => <ol className="mb-1.5 ml-4 list-decimal text-sm last:mb-0">{children}</ol>,
              li: ({ children }) => <li className="mb-0.5 leading-relaxed">{children}</li>,
              a: ({ href, children }) => (
                <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent underline underline-offset-2 hover:text-accent/80">
                  {children}
                </a>
              ),
              blockquote: ({ children }) => (
                <blockquote className="mb-1.5 border-l-2 border-accent/40 pl-2 italic text-slate-300">{children}</blockquote>
              ),
              hr: () => <hr className="my-2 border-line" />,
              pre: ({ children }) => (
                <CodeBlock
                  preClassName="my-1.5 overflow-x-auto border border-line bg-background p-2 font-mono text-[12px] leading-relaxed text-slate-100"
                >
                  {children}
                </CodeBlock>
              ),
              code: ({ className, children }) => {
                const isBlock = className?.includes("language-");
                if (isBlock) return <>{children}</>;
                return (
                  <code className="bg-surface-raised px-1 py-0.5 font-mono text-[12px] text-accent">
                    {children}
                  </code>
                );
              },
            }}
          >
            {displayContent}
          </ReactMarkdown>
        </div>
      )}
      {message.variantCount && message.variantCount > 1 ? (
        <div className="mt-1 flex justify-end">
          <VariantSwitcher
            index={message.variantIndex}
            count={message.variantCount}
            onSwipe={(direction) => onSwipe(message.id, direction)}
          />
        </div>
      ) : null}
    </div>
  );
});

// ── Sidebar chat preview (compact markdown) ──────────────────────────────────

// Chat list previews render markdown too, but flattened for two clamped lines:
// no block chrome (margins/borders/backgrounds), links drop their href (the
// whole row is already an <a>), and images degrade to alt text. remarkBreaks is
// deliberately omitted so single newlines collapse to spaces instead of eating
// the two-line clamp.
function ChatPreview({ text }: { text: string }) {
  return (
    <div className="min-w-0 flex-1 line-clamp-2 text-xs leading-relaxed text-slate-400">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={REHYPE_PLUGINS_MATH}
        components={{
          p: ({ children }) => <p className="m-0">{children}</p>,
          h1: ({ children }) => <p className="m-0 font-semibold text-slate-100">{children}</p>,
          h2: ({ children }) => <p className="m-0 font-semibold text-slate-100">{children}</p>,
          h3: ({ children }) => <p className="m-0 font-semibold text-slate-100">{children}</p>,
          h4: ({ children }) => <p className="m-0 font-semibold text-slate-100">{children}</p>,
          h5: ({ children }) => <p className="m-0 font-semibold text-slate-100">{children}</p>,
          h6: ({ children }) => <p className="m-0 font-semibold text-slate-100">{children}</p>,
          ul: ({ children }) => <span>{children}</span>,
          ol: ({ children }) => <span>{children}</span>,
          li: ({ children }) => <span className="block">{children}</span>,
          blockquote: ({ children }) => <span className="italic text-slate-500">{children}</span>,
          pre: ({ children }) => <span className="font-mono">{children}</span>,
          code: ({ className, children }) => {
            const isBlock = className?.includes("language-");
            if (isBlock) return <>{children}</>;
            return (
              <code className="bg-surface-raised px-1 py-0.5 font-mono text-[11px] text-slate-100">
                {children}
              </code>
            );
          },
          a: ({ children }) => <span>{children}</span>,
          img: ({ alt }) => (alt ? <span className="italic text-slate-500">{alt}</span> : null),
          table: ({ children }) => <span>{children}</span>,
          thead: ({ children }) => <span>{children}</span>,
          tbody: ({ children }) => <span>{children}</span>,
          tr: ({ children }) => <span>{children}</span>,
          th: ({ children }) => <span className="font-semibold">{children}</span>,
          td: ({ children }) => <span>{children}</span>,
          hr: () => null,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

// ── Assistant message bubble with timeline ───────────────────────────────────

const AssistantBubble = memo(function AssistantBubble({
  message,
  toolOutputs,
  toolArguments,
  prettyDate,
  isNewest,
  onReroll,
  onContinue,
  onSwipe,
  activeModelContextLength,
}: {
  message: ChatMessage;
  toolOutputs: { toolCallId: string; output: string; timestamp?: number }[];
  toolArguments: Record<string, Record<string, unknown>>;
  prettyDate: (iso: string) => string;
  isNewest: boolean;
  onReroll: (messageId: string) => void;
  onContinue: (messageId: string) => void;
  onSwipe: (messageId: string, direction: -1 | 1) => void;
  activeModelContextLength?: number;
}) {
  const isStreaming = !!message._isStreaming;
  const isEmpty = !message.content && !message.reasoning && !message.toolCalls?.length;

  return (
    <div className="animate-rise-in max-w-[92%] border border-line bg-surface px-3.5 py-2.5">
      <div className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-wide text-slate-400">
        <Bot className="mt-px h-3 w-3 text-accent" />
        <span className="text-slate-300">assistant</span>
        <span className="text-slate-600">{prettyDate(message.createdAt)}</span>
        {message.ttftMs && (
          <span className="flex items-center gap-1 text-[9px] font-medium text-ok">
            <Zap className="mt-px h-2.5 w-2.5" />
            {formatTTFT(message.ttftMs)} ttft
          </span>
        )}
        {message.avgTokensPerSecond && (
          <span className="flex items-center gap-1 text-[9px] font-medium text-warn">
            <Activity className="mt-px h-2.5 w-2.5" />
            {formatTokensPerSecond(message.avgTokensPerSecond)}
          </span>
        )}
        {message.providerModel && (
          <span className="ml-auto font-mono text-[9px] text-slate-600">{message.providerModel}</span>
        )}
        <CopyButton
          text={message.content}
          className={cn("p-1 hover:bg-surface-soft", !message.providerModel && "ml-auto")}
          iconClassName="h-3 w-3"
        />
      </div>

      {isEmpty && isStreaming ? (
        <div className="flex items-center gap-1.5 py-1.5 font-mono text-xs text-slate-500">
          <div className="h-1 w-1 animate-bounce bg-accent" style={{ animationDelay: "0ms" }} />
          <div className="h-1 w-1 animate-bounce bg-accent" style={{ animationDelay: "150ms" }} />
          <div className="h-1 w-1 animate-bounce bg-accent" style={{ animationDelay: "300ms" }} />
          <span className="ml-2">thinking…</span>
        </div>
      ) : (
        <MessageTimeline message={message} toolOutputs={toolOutputs} toolArguments={toolArguments} isStreaming={isStreaming} />
      )}

      {(() => {
        const p = message.usagePromptTokens ?? 0;
        const c = message.usageCompletionTokens ?? 0;
        const total = message.usageTotalTokens ?? p + c;
        const cached = message.usageCachedTokens;
        const energy = message.energyJoules;
        const energyKwh = message.energyKwh;
        const dur = message.energyDurationSeconds;
        if (!p && !c && !energy && !energyKwh && !message._zdrFallback) return null;
        const energyText = energyKwh != null
          ? `${energyKwh.toFixed(4)} kWh`
          : energy != null
            ? energy >= 1
              ? `${energy.toFixed(1)} J`
              : `${(energy * 1000).toFixed(1)} mJ`
            : null;
        return (
          <div
            className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[9px] text-slate-600"
            title="Provider-reported token & energy usage for this response"
          >
            <span>
              p {p} / c {c}
              {cached ? ` / cached ${cached}` : ""}
            </span>
            {total > 0 && <span>{total} total</span>}
            {isNewest && activeModelContextLength && (
              <span>
                {total} / {Math.round(activeModelContextLength / 1000)}k ctx
              </span>
            )}
            {energyText && (
              <span title="Provider-reported energy for this response">
                {energyText}
                {dur != null ? ` · ${(dur * 1000).toFixed(0)} ms` : ""}
              </span>
            )}
            {message._zdrFallback && (
              <span title="This model has no ZDR-capable upstream — the request was retried without the zero-data-retention header">
                ZDR unavailable
              </span>
            )}
          </div>
        );
      })()}

      {!isStreaming && (
        <div className="mt-2 flex items-center justify-between gap-2">
          <VariantSwitcher
            index={message.variantIndex}
            count={message.variantCount}
            onSwipe={(direction) => onSwipe(message.id, direction)}
          />
          <div className="flex items-center justify-end gap-1.5">
            {message._truncated && (
              <button
                type="button"
                onClick={() => onContinue(message.id)}
                className="inline-flex items-center gap-1.5 border border-accent/40 bg-accent-dim/25 px-2 py-1 font-mono text-[10px] text-accent transition hover:bg-accent-dim/40 hover:text-accent"
                title="Continue generating (output was truncated)"
              >
                <RefreshCw className="mt-px h-3 w-3" />
                Continue
              </button>
            )}
            <button
              type="button"
              onClick={() => onReroll(message.id)}
              className="inline-flex items-center gap-1.5 border border-line bg-surface-soft px-2 py-1 font-mono text-[10px] text-slate-400 transition hover:border-line-strong hover:text-white"
              title="Regenerate response (creates a new swipe)"
            >
              <RefreshCw className="mt-px h-3 w-3" />
              Reroll
            </button>
          </div>
        </div>
      )}
    </div>
  );
});

// ── Main app shell ───────────────────────────────────────────────────────────

// Section dot colors, cycled per provider section in the model picker.
const PROVIDER_DOT_COLORS = [
  "bg-accent",
  "bg-slate-100",
  "bg-emerald-400",
  "bg-sky-400",
  "bg-violet-400",
  "bg-amber-400",
];

/** Human label for a provider config id (falls back to the raw id). */
function providerLabelFor(source: string | undefined, providerMeta: ProviderMeta[]): string {
  if (!source) return "";
  const meta = providerMeta.find((p) => p.id === source);
  if (meta) return meta.isDefault ? `${meta.displayName} (default)` : meta.displayName;
  return source;
}

// Group models into provider sections, ordered by the server's provider config
// (labels from the config, "(default)" on the default-namespace provider).
// Unknown sources (e.g. a model row without provider metadata) are appended at
// the end. Shared by the chat toolbar picker and the Custom Agents modal.
function groupModelsByProvider(
  models: ModelInfo[],
  providerMeta: ProviderMeta[],
): { source: string; label: string; models: ModelInfo[] }[] {
  const sections = new Map<string, ModelInfo[]>();
  for (const m of models) {
    const key = m.source ?? "";
    const list = sections.get(key) ?? [];
    list.push(m);
    sections.set(key, list);
  }
  const known = new Set(providerMeta.map((p) => p.id));
  const ordered = providerMeta
    .filter((p) => sections.has(p.id))
    .map((p) => ({
      source: p.id,
      label: p.isDefault ? `${p.displayName} (default)` : p.displayName,
      models: sections.get(p.id)!,
    }));
  const extra = [...sections.keys()]
    .filter((k) => !known.has(k))
    .map((k) => ({ source: k, label: k || "Other", models: sections.get(k)! }));
  return [...ordered, ...extra];
}

// One model row in a picker list. Shared by the chat toolbar picker and the
// Custom Agents modal so capability badges / pricing never drift apart.
function ModelOptionRow({
  model: m,
  selected,
  onSelect,
  variant,
}: {
  model: ModelInfo;
  selected: boolean;
  onSelect: () => void;
  variant: "accent" | "agent";
}) {
  const inputHint = m.inputPricePerMillion;
  const outputHint = m.outputPricePerMillion;
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onSelect}
      className={cn(
        "flex w-full items-center gap-2 border-l-2 px-2.5 py-1.5 text-left transition",
        selected
          ? variant === "agent"
            ? "border-agent bg-agent-dim/25"
            : "border-accent bg-accent-dim/30"
          : "border-transparent hover:bg-surface-soft",
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate font-mono text-[11px] text-white">{m.name || m.displayName}</span>
          {m.supportsVision && <span className="font-mono text-[9px] text-slate-500" title="Vision">VIS</span>}
          {m.supportsTools && <span className="font-mono text-[9px] text-slate-500" title="Tool support">TOOL</span>}
          {m.supportsReasoning && <span className="font-mono text-[9px] text-slate-500" title="Reasoning">RSN</span>}
          {m.supportsJsonMode && <span className="font-mono text-[9px] text-slate-500" title="JSON mode">JSON</span>}
          {m.contextLength && (
            <span className="font-mono text-[9px] text-slate-500" title="Context window">
              {formatContext(m.contextLength)}
            </span>
          )}
          {m.maxOutputTokens && (
            <span className="font-mono text-[9px] text-slate-600" title="Max output tokens">
              →{formatContext(m.maxOutputTokens)}
            </span>
          )}
          {m.deprecated && (
            <span className="border border-warn/40 bg-warn/10 px-1 font-mono text-[8px] font-semibold text-warn">
              DEPRECATED
            </span>
          )}
          {m.wireFormat === "anthropic" && (
            <span
              className="border border-line bg-surface px-1 font-mono text-[8px] font-semibold text-slate-400"
              title="Served through the Anthropic Messages API (/messages)"
            >
              MESSAGES
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 truncate text-[11px] text-slate-500">
          <span className="truncate">{m.displayName}</span>
          {m.pricingTbd ? (
            <span className="shrink-0 text-slate-600">pricing TBD</span>
          ) : (inputHint !== undefined || outputHint !== undefined) ? (
            <span className="shrink-0 font-mono text-[10px] text-slate-500" title="Per million tokens (in / out)">
              {formatPrice(inputHint)} / {formatPrice(outputHint)}
            </span>
          ) : null}
        </div>
      </div>
      {selected && (
        <span
          className={cn(
            "font-mono text-[9px] font-semibold",
            variant === "agent" ? "text-agent" : "text-accent",
          )}
        >
          ACTIVE
        </span>
      )}
    </button>
  );
}

export function ChatApp({ initialChatId }: { initialChatId: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef(0);

  const [me, setMe] = useState<MePayload | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  // Picker section metadata (one entry per configured provider, config order).
  const [providerMeta, setProviderMeta] = useState<ProviderMeta[]>([]);
  // Background model-catalog refresh state (drives the picker's sync footer).
  const [modelsSyncing, setModelsSyncing] = useState(false);
  const [modelsSyncedAt, setModelsSyncedAt] = useState<number | null>(null);
  // The server-normalized configured DEFAULT_MODEL, used as the preselected
  // model for new chats instead of blindly taking models[0] (which, with only a
  // Neuralwatt key, used to be a non-routable bare NanoGPT placeholder).
  const [defaultModelId, setDefaultModelId] = useState<string>("");
  const [chats, setChats] = useState<ChatListItem[]>([]);
  // Chat-list pagination: `hasMore` + the opaque cursor come from /api/chats.
  const [chatsHasMore, setChatsHasMore] = useState(false);
  const [chatsNextCursor, setChatsNextCursor] = useState<string | null>(null);
  const [loadingMoreChats, setLoadingMoreChats] = useState(false);
  const [activeChat, setActiveChat] = useState<ChatDetail | null>(null);
  const desktopOwned = activeChat?.ownerKind === "desktop";
  const [messageInput, setMessageInput] = useState("");
  // Editing a user message does not delete the old branch: the next send
  // creates a new user sibling under the edited message's parent.
  const [editingUserMessageId, setEditingUserMessageId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pendingAttachments, setPendingAttachments] = useState<UploadedAttachment[]>([]);
  const [uploadingAttachments, setUploadingAttachments] = useState(false);
  const [dropOverlayActive, setDropOverlayActive] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<MessageAttachmentRef | null>(null);
  const [agentFilePreview, setAgentFilePreview] = useState<{
    path: string; name: string; mimeType: string;
  } | null>(null);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  // Desktop left-sidebar collapse: persisted per browser, expanded by default.
  // useSyncExternalStore hydrates safely (SSR snapshot = false, expanded) and
  // re-renders when the stored value or another tab changes it.
  const leftSidebarCollapsed = useSyncExternalStore(
    sidebarPref.subscribe,
    () => sidebarPref.read() === "1",
    () => false,
  );
  const toggleLeftSidebar = useCallback(() => {
    sidebarPref.write(leftSidebarCollapsed ? "0" : "1");
  }, [leftSidebarCollapsed]);
  // Ctrl+B toggles the left sidebar on desktop.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === "b" || e.key === "B")) {
        e.preventDefault();
        toggleLeftSidebar();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleLeftSidebar]);
  // Custom Agents: user-defined presets selectable instead of a bare model.
  const [customAgents, setCustomAgents] = useState<CustomAgent[]>([]);
  const [agentsModalOpen, setAgentsModalOpen] = useState(false);
  const [devicesModalOpen, setDevicesModalOpen] = useState(false);
  // Character experience state: the bottom-right section list re-reads when
  // `characterRefreshKey` bumps (agent wrote a file / user saved), the editor
  // overlay tracks the selected section, and the left rail defaults to Chat.
  const [characterRefreshKey, setCharacterRefreshKey] = useState(0);
  // The most recent `character_report` SSE event (the agent's diff/health
  // summary after it edited a card). Shown in the character rail until the
  // user dismisses it or switches chats.
  const [characterReport, setCharacterReport] = useState<{
    path: string;
    report: CharacterChangeReport;
  } | null>(null);
  const [characterEdit, setCharacterEdit] = useState<{
    sessionId: string;
    filePath: string;
    sectionId: string;
  } | null>(null);
  const [characterSidebarTab, setCharacterSidebarTab] = useState<"chat" | "character">("chat");

  // ── Resizable composer ────────────────────────────────────────────────────
  // The chat bar at the bottom can be dragged taller/shorter via the grip
  // handle on its top edge. Height is clamped to [MIN, min(MAX, 60vh)] both
  // during the drag and on restore, persisted in localStorage, and reset by
  // double-clicking the grip — so it can never collapse out of sight.
  const composerStoredHeight = useSyncExternalStore(
    composerPref.subscribe,
    () => {
      const raw = composerPref.read();
      if (!raw) return COMPOSER_DEFAULT_HEIGHT;
      const parsed = Number(raw);
      // Fail-safe: NaN / negative / absurd values fall back to the default;
      // anything merely out of range gets clamped — never a broken layout.
      if (!Number.isFinite(parsed) || parsed <= 0) return COMPOSER_DEFAULT_HEIGHT;
      return parsed;
    },
    () => COMPOSER_DEFAULT_HEIGHT,
  );
  // The rendered height additionally honors the live viewport (window resizes,
  // dragging with a small window) without writing to storage on every change.
  const viewport = useSyncExternalStore(
    viewportStore.subscribe,
    () => viewportStore.read(),
    () => VIEWPORT_NULL_SNAPSHOT,
  );

  // ── Resizable sidebar widths ────────────────────────────────────────────
  // Left chat list: drag the grip on its right edge. Fail-safe clamps mirror
  // the composer height behavior; the value persists and re-clamps on resize.
  const leftSidebarStoredWidth = useSyncExternalStore(
    leftSidebarWidthPref.subscribe,
    () => readStoredWidth(leftSidebarWidthPref.read(), LEFT_SIDEBAR_DEFAULT_WIDTH, LEFT_SIDEBAR_MIN_WIDTH, LEFT_SIDEBAR_MAX_WIDTH),
    () => LEFT_SIDEBAR_DEFAULT_WIDTH,
  );
  const leftSidebarWidth = clampWidth(leftSidebarStoredWidth, LEFT_SIDEBAR_MIN_WIDTH, LEFT_SIDEBAR_MAX_WIDTH, viewport.w ?? undefined);
  const leftWidthResizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const [leftWidthDrag, setLeftWidthDrag] = useState<number | null>(null);
  const [isResizingLeftWidth, setIsResizingLeftWidth] = useState(false);
  const leftWidthDragRef = useRef<number | null>(null);

  const startLeftWidthResize = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    leftWidthResizeRef.current = { startX: e.clientX, startWidth: leftSidebarWidth };
    setIsResizingLeftWidth(true);
  }, [leftSidebarWidth]);

  useEffect(() => {
    if (!isResizingLeftWidth) return;
    function onPointerMove(e: PointerEvent) {
      const drag = leftWidthResizeRef.current;
      if (!drag) return;
      const delta = e.clientX - drag.startX; // dragging right = wider
      const next = clampWidth(drag.startWidth + delta, LEFT_SIDEBAR_MIN_WIDTH, LEFT_SIDEBAR_MAX_WIDTH, window.innerWidth);
      leftWidthDragRef.current = next;
      setLeftWidthDrag(next);
    }
    function finish() {
      leftWidthResizeRef.current = null;
      setIsResizingLeftWidth(false);
      const finalWidth = leftWidthDragRef.current;
      leftWidthDragRef.current = null;
      setLeftWidthDrag(null);
      if (finalWidth !== null) {
        leftSidebarWidthPref.write(String(clampWidth(finalWidth, LEFT_SIDEBAR_MIN_WIDTH, LEFT_SIDEBAR_MAX_WIDTH, window.innerWidth)));
      }
    }
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, [isResizingLeftWidth]);

  const resetLeftSidebarWidth = useCallback(() => {
    leftSidebarWidthPref.write(String(clampWidth(LEFT_SIDEBAR_DEFAULT_WIDTH, LEFT_SIDEBAR_MIN_WIDTH, LEFT_SIDEBAR_MAX_WIDTH, window.innerWidth)));
  }, []);

  // Right agent rail width. Same drag pattern, mirrored direction (dragging
  // left = wider). The AgentSidebar renders its fixed-width internals, so the
  // width is passed down and applied via style.
  const agentSidebarStoredWidth = useSyncExternalStore(
    agentSidebarWidthPref.subscribe,
    () => readStoredWidth(agentSidebarWidthPref.read(), AGENT_SIDEBAR_DEFAULT_WIDTH, AGENT_SIDEBAR_MIN_WIDTH, AGENT_SIDEBAR_MAX_WIDTH),
    () => AGENT_SIDEBAR_DEFAULT_WIDTH,
  );
  const agentSidebarWidth = clampWidth(agentSidebarStoredWidth, AGENT_SIDEBAR_MIN_WIDTH, AGENT_SIDEBAR_MAX_WIDTH, viewport.w ?? undefined);
  const agentWidthResizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const [agentWidthDrag, setAgentWidthDrag] = useState<number | null>(null);
  const [isResizingAgentWidth, setIsResizingAgentWidth] = useState(false);
  const agentWidthDragRef = useRef<number | null>(null);

  const startAgentWidthResize = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    agentWidthResizeRef.current = { startX: e.clientX, startWidth: agentSidebarWidth };
    setIsResizingAgentWidth(true);
  }, [agentSidebarWidth]);

  useEffect(() => {
    if (!isResizingAgentWidth) return;
    function onPointerMove(e: PointerEvent) {
      const drag = agentWidthResizeRef.current;
      if (!drag) return;
      const delta = drag.startX - e.clientX; // dragging left = wider
      const next = clampWidth(drag.startWidth + delta, AGENT_SIDEBAR_MIN_WIDTH, AGENT_SIDEBAR_MAX_WIDTH, window.innerWidth);
      agentWidthDragRef.current = next;
      setAgentWidthDrag(next);
    }
    function finish() {
      agentWidthResizeRef.current = null;
      setIsResizingAgentWidth(false);
      const finalWidth = agentWidthDragRef.current;
      agentWidthDragRef.current = null;
      setAgentWidthDrag(null);
      if (finalWidth !== null) {
        agentSidebarWidthPref.write(String(clampWidth(finalWidth, AGENT_SIDEBAR_MIN_WIDTH, AGENT_SIDEBAR_MAX_WIDTH, window.innerWidth)));
      }
    }
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, [isResizingAgentWidth]);

  const resetAgentSidebarWidth = useCallback(() => {
    agentSidebarWidthPref.write(String(clampWidth(AGENT_SIDEBAR_DEFAULT_WIDTH, AGENT_SIDEBAR_MIN_WIDTH, AGENT_SIDEBAR_MAX_WIDTH, window.innerWidth)));
  }, []);

  const composerHeight = clampComposerHeight(composerStoredHeight, viewport.h ?? undefined);
  const composerResizeRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const [isResizingComposer, setIsResizingComposer] = useState(false);

  const startComposerResize = useCallback((e: React.PointerEvent) => {
    // Primary button only; ignore multi-touch / right-click drags.
    if (e.button !== 0) return;
    e.preventDefault();
    // Dragging is a manual sizing gesture: it wins over auto-grow for this
    // session and stays off afterwards (persisted).
    if (composerAutoGrowPref.read() === "1") composerAutoGrowPref.write("0");
    composerResizeRef.current = { startY: e.clientY, startHeight: composerHeight };
    setIsResizingComposer(true);
  }, [composerHeight]);

  // Live drag: adjust a local override while the pointer is down (smooth,
  // nothing persisted mid-drag), then commit the final clamped height.
  const [composerDragHeight, setComposerDragHeight] = useState<number | null>(null);
  const composerDragHeightRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isResizingComposer) return;
    function onPointerMove(e: PointerEvent) {
      const drag = composerResizeRef.current;
      if (!drag) return;
      const delta = drag.startY - e.clientY; // dragging up = taller
      const next = clampComposerHeight(drag.startHeight + delta, window.innerHeight);
      composerDragHeightRef.current = next;
      setComposerDragHeight(next);
    }
    function finish() {
      composerResizeRef.current = null;
      setIsResizingComposer(false);
      const finalHeight = composerDragHeightRef.current;
      composerDragHeightRef.current = null;
      setComposerDragHeight(null);
      if (finalHeight !== null) {
        composerPref.write(String(clampComposerHeight(finalHeight, window.innerHeight)));
      }
    }
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, [isResizingComposer]);

  const resetComposerHeight = useCallback(() => {
    composerPref.write(String(clampComposerHeight(COMPOSER_DEFAULT_HEIGHT, window.innerHeight)));
  }, []);

  const nudgeComposerHeight = useCallback((deltaPx: number) => {
    // Manual nudge wins over auto-grow, same as dragging.
    if (composerAutoGrowPref.read() === "1") composerAutoGrowPref.write("0");
    const raw = composerPref.read();
    const current = raw ? Number(raw) : COMPOSER_DEFAULT_HEIGHT;
    const base = Number.isFinite(current) && current > 0 ? current : COMPOSER_DEFAULT_HEIGHT;
    composerPref.write(String(clampComposerHeight(base + deltaPx, window.innerHeight)));
  }, []);

  // ── Composer auto-grow ───────────────────────────────────────────────────
  // When enabled, the composer grows with the typed content up to the same
  // fail-safe max used by the drag resize (min(MAX, 60vh)); past that the
  // textarea gets an internal scrollbar instead of filling the screen. The
  // grip still overrides: dragging sets a manual height and turns auto-grow
  // off, double-clicking the grip resets. The toggle itself is persisted.
  const composerAutoGrow = useSyncExternalStore(
    composerAutoGrowPref.subscribe,
    () => composerAutoGrowPref.read() === "1",
    () => false,
  );
  const toggleComposerAutoGrow = useCallback(() => {
    composerAutoGrowPref.write(composerAutoGrow ? "0" : "1");
  }, [composerAutoGrow]);

  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerAttachmentsRef = useRef<HTMLDivElement | null>(null);
  const [composerContentHeight, setComposerContentHeight] = useState<number | null>(null);

  // Measure the textarea's CONTENT height whenever the text or auto-grow flag
  // changes, via a hidden mirror div (the textarea itself is flex-sized, so
  // its scrollHeight reflects the composer height, not the text). rAF so the
  // state update isn't synchronous within the effect.
  useEffect(() => {
    if (!composerAutoGrow) {
      const raf = requestAnimationFrame(() => setComposerContentHeight(null));
      return () => cancelAnimationFrame(raf);
    }
    const el = composerTextareaRef.current;
    if (!el) return;
    const raf = requestAnimationFrame(() => {
      const cs = window.getComputedStyle(el);
      const mirror = document.createElement("div");
      mirror.style.position = "absolute";
      mirror.style.visibility = "hidden";
      mirror.style.pointerEvents = "none";
      mirror.style.boxSizing = "border-box";
      mirror.style.width = `${el.clientWidth}px`;
      mirror.style.font = cs.font;
      mirror.style.lineHeight = cs.lineHeight;
      mirror.style.letterSpacing = cs.letterSpacing;
      mirror.style.paddingTop = cs.paddingTop;
      mirror.style.paddingBottom = cs.paddingBottom;
      mirror.style.whiteSpace = "pre-wrap";
      mirror.style.overflowWrap = "break-word";
      // Trailing-newline sentinel so a final empty line still occupies a row.
      mirror.textContent = el.value.length ? el.value.replace(/\n$/, "\u200b") : " ";
      document.body.appendChild(mirror);
      // 38 ≈ toolbar row + composer borders on top of the textarea content.
      // The pending-attachment strip lives above the textarea inside the same
      // fixed-height box, so its full content height must be included too;
      // otherwise a second row of chips squeezes the flex-1 textarea and clips
      // its top lines. scrollHeight (not offsetHeight) ignores the strip's own
      // max-height clamp, keeping the measurement independent of the composer
      // height and avoiding a resize feedback loop.
      const attachmentsHeight = composerAttachmentsRef.current?.scrollHeight ?? 0;
      setComposerContentHeight(mirror.scrollHeight + attachmentsHeight + 38);
      mirror.remove();
    });
    return () => cancelAnimationFrame(raf);
  }, [composerAutoGrow, messageInput, pendingAttachments]);

  // Effective height: drag override > auto-grow content > stored manual height.
  // Auto-grow grows from the default 3-line size (not the tiny min floor) so
  // an empty composer with auto-grow looks the same as before.
  const composerEffectiveHeight = composerDragHeight
    ?? (composerAutoGrow && composerContentHeight !== null
      ? clampComposerHeight(Math.max(composerContentHeight, COMPOSER_DEFAULT_HEIGHT), viewport.h ?? undefined)
      : composerHeight);
  // Textarea scrolls internally once content exceeds the composer height.
  const composerAtMax = composerEffectiveHeight >= clampComposerHeight(COMPOSER_MAX_HEIGHT, viewport.h ?? undefined);
  // Mobile: open the agent sidebar (right rail) as an overlay drawer, since
  // it is otherwise only laid out in the xl grid.
  const [mobileAgentSidebarOpen, setMobileAgentSidebarOpen] = useState(false);
  const [reasoningEffort, setReasoningEffort] = useState<"none" | ReasoningEffort>("none");
  const [effortDropdownOpen, setEffortDropdownOpen] = useState(false);
  // Inline chat rename: editingChatId holds the chat being renamed; renameDraft
  // is the live text. Enter/blur commits, Escape cancels.
  const [editingChatId, setEditingChatId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  // Active agent runs in OTHER chats (so the sidebar can badge them). Polled
  // every few seconds while the tab is visible.
  const [activeRunChats, setActiveRunChats] = useState<Record<string, { title: string; status: string }>>({});
  // Ref mirror so the polling effect (mounted once) can read the latest value
  // without re-subscribing on every change and stacking intervals.
  const activeRunChatsRef = useRef<Record<string, { title: string; status: string }>>({});

  const modelDropdownRef = useRef<HTMLDivElement | null>(null);
  const modelSearchRef = useRef<HTMLInputElement | null>(null);
  const effortDropdownRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  // The scroll-to-bottom button sits directly above the composer grip; hide it
  // while any grip is hovered or being dragged so the two never collide.
  const [gripHovered, setGripHovered] = useState(false);
  // "Stick to bottom" — when true, new content auto-scrolls the view to the
  // bottom. Flipped to false the moment the user scrolls up away from the
  // bottom, and re-enabled once they scroll all the way back down. This stops
  // the chat from fighting the user while they read history, but keeps
  // streaming output pinned to the bottom the rest of the time.
  const stickToBottomRef = useRef(true);

  // The transient "new chat" is not persisted until the first message is sent,
  // so it never appears in /api/chats output. We track whether we are currently
  // showing it from a fresh route entry (vs. a client-side swap we initiated
  // ourselves) to drive the initial sync.
  // Guards the popstate handler from re-triggering our own navigations and
  // from running before boot is ready.
  const interactiveRef = useRef(false);

  const agent = useAgent(activeChat?.id);

  // Latest active chat id, read from async callbacks (title events, refreshes)
  // that may have been created before a transient chat adopted its real id.
  const activeChatIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeChatIdRef.current = activeChat?.id ?? null;
  }, [activeChat?.id]);
  // A first message creates the chat row synchronously, but we only swap the
  // in-memory active chat to its real id once the server has started the run
  // (first SSE event). Switching earlier lets the agent hook's chat-restore
  // effect race the request and briefly reset the locked mode.
  const pendingChatAdoptionRef = useRef<{ id: string; agentModeLocked: boolean } | null>(null);

  // Stream hook
  const stream = useChatStream({
    chat: activeChat ?? { id: "", messages: [] } as unknown as ChatDetail,
    agentEnabled: agent.isAgentMode,
    onTitleUpdate: (title) => {
      const chatId = activeChatIdRef.current;
      setActiveChat((c) => (c && c.id === chatId ? { ...c, title } : c));
      setChats((prev) =>
        prev.map((c) =>
          c.id === chatId ? { ...c, title, updatedAt: new Date().toISOString() } : c,
        ),
      );
    },
    onChatsRefresh: async () => {
      const page = await apiFetch<ChatsPage>("/api/chats");
      // Merge (dedupe by id) instead of replacing so already-loaded older pages
      // survive a background refresh triggered by a completed stream.
      setChats((prev) => mergeChats(prev, page.chats));
      setChatsHasMore(Boolean(page.hasMore));
      setChatsNextCursor(page.nextCursor ?? null);
    },
    onSseEvent: (event, data) => {
      // The first event proves the server has persisted the user message and
      // locked the run mode, so it is safe to switch the active chat id now.
      adoptPendingChat();
      // Forward every agent-relevant event to the sidebar terminal so the
      // operator sees tool calls appear the moment they happen. Character
      // bookkeeping below must run even if `agent.isAgentMode` briefly lags.
      if (agent.isAgentMode) {
        const forwarded = forwardAgentEvent(event, data);
        if (forwarded) agent.processSseEvent(forwarded.event, forwarded.data);
      }
      if (!isCharacterMode) return;
      // Character sheets live on disk: in character mode any tool can write
      // one (file_* tools, ipython/shell, generic writes), so refresh after
      // every completed tool — plus artifacts, run completion, and explicit
      // change reports. Overlapping refreshes are request-sequenced in the
      // hook, so extra bumps cannot let an older response win.
      if (event === "character_report") {
        const path = typeof data.path === "string" ? data.path : null;
        if (path && data.report && typeof data.report === "object") {
          setCharacterReport({
            path,
            report: data.report as CharacterChangeReport,
          });
        }
        setCharacterRefreshKey((k) => k + 1);
        return;
      }
      if (event === "tool_done" || event === "artifact" || event === "done") {
        setCharacterRefreshKey((k) => k + 1);
      }
    },
    onSendError: (text, attachments) => {
      // The send failed before any content streamed (network error, 4xx/5xx,
      // or a non-agent request that couldn't re-attach). Restore the composer
      // so the user can retry without retyping. Only if the user hasn't typed
      // something new in the meantime.
      setMessageInput((current) => (current.trim() ? current : text));
      setPendingAttachments((current) => (current.length > 0 ? current : attachments));
    },
  });

  // Stable callbacks for the memoized message bubbles. Rebinding through a ref
  // keeps the closures fresh without changing prop identity, so completed
  // bubbles do not re-render on every streamed token in a long chat.
  const chatActionRef = useRef<{
    reroll: (messageId: string) => void;
    edit: (messageId: string) => void;
    continue: (messageId: string) => void;
    swipe: (messageId: string, direction: -1 | 1) => void;
  } | null>(null);
  useEffect(() => {
    chatActionRef.current = {
      reroll: (messageId) => void reroll(messageId),
      edit: (messageId) => handleEditMessage(messageId),
      continue: (messageId) => void continueMessage(messageId),
      swipe: (messageId, direction) => void swipeMessage(messageId, direction),
    };
  });
  const stableReroll = useCallback((messageId: string) => chatActionRef.current?.reroll(messageId), []);
  const stableEdit = useCallback((messageId: string) => chatActionRef.current?.edit(messageId), []);
  const stableContinue = useCallback((messageId: string) => chatActionRef.current?.continue(messageId), []);
  const stableSwipe = useCallback(
    (messageId: string, direction: -1 | 1) => chatActionRef.current?.swipe(messageId, direction),
    [],
  );

  // Swap a freshly-created chat into the active slot. Called from the first
  // SSE event of the first message (and as a post-send fallback). Marking the
  // id as synced first keeps useChatStream's chat-switch effect from wiping the
  // optimistic messages/bubbles that are currently streaming.
  function adoptPendingChat() {
    const pending = pendingChatAdoptionRef.current;
    if (!pending) return;
    pendingChatAdoptionRef.current = null;
    stream.adoptChatId(pending.id);
    setActiveChat((c) =>
      c && c.id === NEW_CHAT_ID
        ? { ...c, id: pending.id, agentModeLocked: pending.agentModeLocked }
        : c,
    );
  }

  // ── URL helpers ────────────────────────────────────────────────────────
  // Chat switches stay in-memory (instant) while the address bar is kept in
  // sync via the History API. The server-rendered `/chat/[chatId]` route is
  // only used for deep links / refreshes / new tabs.
  function chatIdFromPath(path: string | null): string | null {
    if (!path) return null;
    const m = path.match(/^\/chat\/([^/]+)$/);
    return m ? decodeURIComponent(m[1]!) : null;
  }

  function pushChatUrl(chatId: string, opts?: { replace?: boolean }) {
    if (typeof window === "undefined") return;
    const url = `/chat/${chatId}`;
    const current = window.location.pathname;
    if (current === url) return;
    try {
      if (opts?.replace) window.history.replaceState({ chatId }, "", url);
      else window.history.pushState({ chatId }, "", url);
    } catch {
      // Some environments (e.g. privacy mode) throw on history writes.
    }
  }

  // Network-bound model catalog (every active provider's /models). Kept OFF the
  // boot gate: a slow or unreachable provider must never leave the workspace at
  // "booting workspace". Retries once; the picker falls back to the server
  // default until it lands.
  const loadModels = useCallback(async (retry = true) => {
    setModelsSyncing(true);
    try {
      const {
        models: modelRows,
        providers: providerRows,
        defaultModel: serverDefaultModel,
        cachedAt,
      } = await apiFetch<{
        models: ModelInfo[];
        providers?: ProviderMeta[];
        defaultModel?: string;
        cachedAt?: number;
      }>("/api/models", { timeoutMs: 20_000 });
      setModels(modelRows);
      setProviderMeta(providerRows ?? []);
      setDefaultModelId((prev) => serverDefaultModel || prev || modelRows[0]?.id || "");
      const syncedAt = cachedAt && cachedAt > 0 ? cachedAt : Date.now();
      setModelsSyncedAt(syncedAt);
      writeModelsCache({
        v: MODELS_CACHE_VERSION,
        ts: syncedAt,
        models: modelRows,
        providers: providerRows,
        defaultModel: serverDefaultModel,
      });
    } catch (err) {
      console.error("Model catalog load failed", err);
      if (retry) setTimeout(() => void loadModels(false), 3_000);
    } finally {
      setModelsSyncing(false);
    }
  }, []);

  // Boot: load identity + chat list first (local, fast), render the workspace,
  // then load the model catalog in the background. Non-critical failures are
  // tolerated so the UI can never be held at "booting workspace" by a slow or
  // hanging dependency.
  useEffect(() => {
    const boot = async () => {
      let started = false;
      let redirecting = false;
      let resolvedDefault = "";
      try {
        setLoading(true);
        // Paint-first: show the last known catalog immediately so the picker is
        // never empty; the live response replaces it when it arrives.
        const cachedModels = readModelsCache();
        if (cachedModels) {
          setModels(cachedModels.models);
          setProviderMeta(cachedModels.providers ?? []);
          if (cachedModels.defaultModel) setDefaultModelId(cachedModels.defaultModel);
          if (cachedModels.ts) setModelsSyncedAt(cachedModels.ts);
        }
        const meResult = await apiFetch<MePayload>("/api/auth/me", { timeoutMs: 15_000 });
        setMe(meResult);
        if (meResult.authRequired && !meResult.authenticated) {
          redirecting = true;
          router.replace("/login");
          return;
        }
        // Server-resolved default model lets a new chat start before the
        // provider catalog has loaded; fall back to the cached one.
        resolvedDefault = meResult.defaultModel || cachedModels?.defaultModel || "";
        if (resolvedDefault) setDefaultModelId(resolvedDefault);

        const [chatsResult, agentsResult] = await Promise.allSettled([
          apiFetch<ChatsPage>("/api/chats", { timeoutMs: 15_000 }),
          apiFetch<{ agents: CustomAgent[] }>("/api/agents", { timeoutMs: 15_000 }),
        ]);
        const chatsPage: ChatsPage =
          chatsResult.status === "fulfilled"
            ? chatsResult.value
            : { chats: [], hasMore: false, nextCursor: null };
        const agentRows =
          agentsResult.status === "fulfilled" ? agentsResult.value.agents : [];
        if (chatsResult.status === "rejected") console.error(chatsResult.reason);
        setChats(chatsPage.chats);
        setChatsHasMore(Boolean(chatsPage.hasMore));
        setChatsNextCursor(chatsPage.nextCursor ?? null);
        setCustomAgents(agentRows);

        const pickDefault = resolvedDefault;
        const targetId = chatIdFromPath(pathname) ?? initialChatId;
        if (targetId && targetId !== NEW_CHAT_ID) {
          const ok = await openChat(targetId, { skipHistory: true });
          started = ok;
          if (!ok) {
            // Unknown chat id — fall back to a fresh new chat.
            startNewChat(pickDefault, { skipHistory: true, replace: true });
            started = true;
          }
        } else {
          startNewChat(pickDefault, { skipHistory: true, replace: true });
          started = true;
        }
        interactiveRef.current = true;
      } catch (err) {
        console.error(err);
      } finally {
        setLoading(false);
        // A rejected/timed-out critical fetch still needs a usable workspace.
        if (!redirecting && !started) {
          startNewChat(resolvedDefault || undefined, { skipHistory: true, replace: true });
        }
      }
      // Fire-and-forget: updates models/providerMeta/defaultModelId when ready.
      void loadModels();
    };
    void boot();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // React to browser back/forward between chats (deep-link navigation that we
  // did not initiate via pushState). Our own navigations set state and update
  // activeChat directly, so this only fires for genuine history traversals.
  useEffect(() => {
    function onPop() {
      if (!interactiveRef.current) return;
      const id = chatIdFromPath(window.location.pathname);
      if (!id) return;
      if (id === NEW_CHAT_ID) {
        startNewChat(undefined, { skipHistory: true });
      } else {
        void openChat(id, { skipHistory: true });
      }
    }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll for actively-running agent sessions across all of the user's chats so
  // the sidebar can badge chats that are still executing (e.g. in another tab).
  // Paused while the tab is hidden, and backs off to a slow cadence when there
  // are no active runs (instead of hammering the endpoint at a fixed 5s forever).
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    async function pollActiveRuns() {
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const data = await apiFetch<{ sessions: Array<{ chatId: string; title: string; status: string }> }>(
          "/api/agent/sessions?active=true",
        );
        if (cancelled) return;
        const map: Record<string, { title: string; status: string }> = {};
        for (const s of data.sessions ?? []) map[s.chatId] = { title: s.title, status: s.status };
        activeRunChatsRef.current = map;
        setActiveRunChats(map);
      } catch {
        // ignore — best-effort indicator
      }
    }
    function scheduleNext() {
      if (cancelled) return;
      // Fast while there are active runs to watch; idle otherwise.
      const hasActive = Object.keys(activeRunChatsRef.current).length > 0;
      const delay = hasActive ? 4000 : 30000;
      timer = setTimeout(async () => {
        await pollActiveRuns();
        scheduleNext();
      }, delay);
    }
    void pollActiveRuns();
    scheduleNext();
    const onVis = () => { if (!document.hidden) { void pollActiveRuns(); } };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  // The number of OTHER chats (not the one currently open) with active runs —
  // drives the summary chip at the top of the sidebar.
  const otherActiveRunCount = useMemo(
    () => Object.keys(activeRunChats).filter((id) => id !== activeChat?.id).length,
    [activeRunChats, activeChat?.id],
  );

  // Auto-scroll: keep the view pinned to the bottom while streaming, but only
  // while the user is "stuck" to the bottom. Manual scrolling up pauses
  // auto-scroll; scrolling back to the very bottom re-enables it.
  const isNearBottom = useCallback((threshold = 80) => {
    const el = scrollContainerRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  // A signature that changes on every visible update: a new message, more
  // streamed tokens, new reasoning, new tool calls, or new tool output. Using
  // this (rather than just `messages.length`) is what makes the view track the
  // stream token-by-token instead of catching up only when a message is added.
  const streamProgressKey = useMemo(() => {
    const last = stream.messages[stream.messages.length - 1];
    const lastSig = last
      ? `${last.content?.length ?? 0}|${last.reasoning?.length ?? 0}|${last.toolCalls?.length ?? 0}|${last.contentSegments?.length ?? 0}|${last.reasoningSegments?.length ?? 0}`
      : "";
    let toolOutLen = 0;
    let lastOutChars = 0;
    for (const list of Object.values(stream.toolOutputs)) {
      toolOutLen += list.length;
      const lastOutput = list[list.length - 1];
      if (lastOutput) lastOutChars += lastOutput.output?.length ?? 0;
    }
    return `${stream.messages.length}|${toolOutLen}|${lastOutChars}|${lastSig}`;
  }, [stream.messages, stream.toolOutputs]);

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    // rAF so layout from the new content has settled before we measure height.
    const raf = requestAnimationFrame(() => {
      // Scrolling the transcript while the user drags a selection moves the
      // text out from under the cursor (and can collapse the selection). Pause
      // auto-follow until the selection is released.
      const selection = document.getSelection();
      if (selection && !selection.isCollapsed && selection.rangeCount > 0) return;
      scrollToBottom("auto");
    });
    return () => cancelAnimationFrame(raf);
  }, [streamProgressKey, scrollToBottom]);

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const nearBottom = isNearBottom();
    stickToBottomRef.current = nearBottom;
    setShowScrollBtn(!nearBottom);
  }, [isNearBottom]);

  // Jump to the bottom (instant) whenever a different chat is opened so the
  // latest message is in view, then re-enable stick-to-bottom.
  useEffect(() => {
    stickToBottomRef.current = true;
    const raf = requestAnimationFrame(() => {
      setShowScrollBtn(false);
      scrollToBottom("auto");
    });
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChat?.id]);

  const activeModelInfo = useMemo(() => {
    if (!activeChat) return null;
    return models.find((m) => m.id === activeChat.model) ?? null;
  }, [activeChat, models]);
  const activeModelDisplay = activeModelInfo?.name ?? activeModelInfo?.displayName ?? activeChat?.model;

  // The Custom Agent bound to the active chat (if any). When set, the chat runs
  // under that agent's model + extra instructions + default files.
  const activeCustomAgent = useMemo(() => {
    if (!activeChat?.customAgentId) return null;
    return customAgents.find((a) => a.id === activeChat.customAgentId) ?? null;
  }, [activeChat?.customAgentId, customAgents]);

  // Character mode: active chat is bound to a Custom Agent whose preset mode is
  // "character". Without an active chat we fall back to whether a character
  // chat was last opened is not tracked — the layout is purely chat-driven.
  const isCharacterMode = activeCustomAgent?.agentMode === "character";
  const characterAgents = useMemo(
    () => customAgents.filter((a) => a.agentMode === "character"),
    [customAgents],
  );
  const characterAgentIds = useMemo(() => new Set(characterAgents.map((a) => a.id)), [characterAgents]);
  const characterChats = useMemo(
    () => chats.filter((c) => c.customAgentId && characterAgentIds.has(c.customAgentId)),
    [chats, characterAgentIds],
  );
  // Outside Character mode the sidebar shows only ordinary chats; Character
  // chats live exclusively under the Character agent's workspace.
  const normalChats = useMemo(
    () => chats.filter((c) => !(c.customAgentId && characterAgentIds.has(c.customAgentId))),
    [chats, characterAgentIds],
  );

  // Character sheets: one shared, race-safe source of truth for the rail list
  // and the editor overlay, so a save is visible the instant the PUT returns.
  const characterSheet = useCharacterSheet(
    isCharacterMode && agent.agentSession ? agent.agentSession.id : null,
    characterRefreshKey,
  );
  const characterSections =
    characterEdit &&
    agent.agentSession &&
    characterEdit.sessionId === agent.agentSession.id &&
    characterSheet.card &&
    characterSheet.selectedPath === characterEdit.filePath
      ? characterSheet.card.sections
      : [];
  const activeCharacterSection =
    characterSections.find((s) => s.id === characterEdit?.sectionId) ??
    characterSections[0] ??
    null;

  // Character chats run in agent mode unconditionally, so make sure the session
  // (and its workspace with output/) exists as soon as such a chat is opened —
  // the file explorer and section panel need it before the first message.
  const activeChatId = activeChat?.id;
  // A change report belongs to the card edits of one chat; don't leak it into
  // the next chat the user opens.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset a per-chat banner when switching chats
    setCharacterReport(null);
  }, [activeChatId]);
  const { agentSession: currentAgentSession, isInitializing: agentInitializing, ensureAgentSession } = agent;
  useEffect(() => {
    if (!isCharacterMode) return;
    if (!activeChatId || activeChatId === NEW_CHAT_ID) return;
    if (currentAgentSession || agentInitializing) return;
    void ensureAgentSession();
  }, [isCharacterMode, activeChatId, currentAgentSession, agentInitializing, ensureAgentSession]);

  async function reloadAgents() {
    const { agents } = await apiFetch<{ agents: CustomAgent[] }>("/api/agents").catch(() => ({ agents: [] as CustomAgent[] }));
    setCustomAgents(agents);
    return agents;
  }

  // Start a fresh chat bound to a Character agent. Character chats need a
  // persisted id immediately (their workspace output/ holds the sheets), so we
  // create the chat rather than deferring until the first message.
  async function startCharacterChat(selected: CustomAgent) {
    setCharacterSidebarTab("chat");
    try {
      const { chat } = await apiFetch<{ chat: ChatListItem }>("/api/chats", {
        method: "POST",
        body: JSON.stringify({ customAgentId: selected.id, model: selected.model }),
      });
      await openChat(chat.id);
    } catch {
      // ignore — the sidebar keeps the previous selection
    }
  }

  // Bind (or unbind) the active chat to a Custom Agent. Switching agents also
  // sets the chat's model to the agent's model so the runtime uses it.
  async function selectAgent(agentId: string | null) {
    if (!activeChat) return;
    const selected = agentId ? customAgents.find((a) => a.id === agentId) ?? null : null;
    if (activeChat.id === NEW_CHAT_ID) {
      if (selected?.agentMode === "character") {
        await startCharacterChat(selected);
        return;
      }
      setActiveChat((c) => (c ? { ...c, customAgentId: agentId, model: selected?.model ?? c.model } : c));
      return;
    }
    const { chat } = await apiFetch<{ chat: ChatDetail }>(`/api/chats/${activeChat.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        customAgentId: agentId,
        model: selected?.model,
      }),
    });
    setActiveChat(chat);
    setChats((prev) => prev.map((c) => (c.id === chat.id ? { ...c, model: chat.model } : c)));
  }

  useEffect(() => {
    if (modelDropdownOpen) {
      setTimeout(() => modelSearchRef.current?.focus(), 0);
    }
  }, [modelDropdownOpen]);

  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (modelDropdownOpen && modelDropdownRef.current && !modelDropdownRef.current.contains(e.target as Node)) {
        setModelDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [modelDropdownOpen]);

  // Effort menu: close on outside click or Escape, returning focus to the trigger.
  useEffect(() => {
    if (!effortDropdownOpen) return;
    function onMouseDown(e: MouseEvent) {
      if (effortDropdownRef.current && !effortDropdownRef.current.contains(e.target as Node)) {
        setEffortDropdownOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        setEffortDropdownOpen(false);
        effortDropdownRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      }
    }
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [effortDropdownOpen]);

  // Arrow-key navigation inside the model/agent listbox: arrows move focus
  // between options, Enter/Space activates, Escape closes and returns focus
  // to the trigger button.
  useEffect(() => {
    if (!modelDropdownOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      const options = Array.from(
        modelDropdownRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [],
      );
      if (options.length === 0) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const current = options.indexOf(document.activeElement as HTMLButtonElement);
        const dir = e.key === "ArrowDown" ? 1 : -1;
        const next = current === -1 ? (dir === 1 ? 0 : options.length - 1) : (current + dir + options.length) % options.length;
        options[next]?.focus();
        options[next]?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" || e.key === " ") {
        const active = document.activeElement;
        if (active instanceof HTMLButtonElement && active.getAttribute("role") === "option") {
          e.preventDefault();
          active.click();
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        setModelDropdownOpen(false);
        modelDropdownRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modelDropdownOpen]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.ctrlKey && e.key === "n" && !e.shiftKey) {
        e.preventDefault();
        startNewChat(activeChat?.model ?? (defaultModelId || models[0]?.id));
      }
      if (e.ctrlKey && e.shiftKey && (e.key === "N" || e.key === "n")) {
        e.preventDefault();
        document.querySelector<HTMLTextAreaElement>("textarea")?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChat, models, defaultModelId]);

  const displayModels = useMemo(
    () => filterModelsByQuery(models, modelSearch),
    [modelSearch, models],
  );

  // Group models into provider sections, ordered by the server's provider
  // config (labels from the config, "(default)" on the default-namespace
  // provider). Unknown sources (e.g. a model row without provider metadata)
  // are appended at the end.
  const groupedModels = useMemo(
    () => groupModelsByProvider(displayModels, providerMeta),
    [displayModels, providerMeta],
  );

  // ── Chat CRUD (URL-driven) ───────────────────────────────────────────────
  // The active chat is the single source of truth in memory; the address bar
  // is mirrored via the History API so deep links and browser tabs keep
  // working. A "new chat" is transient (id = NEW_CHAT_ID) and is NOT persisted
  // until the first message is sent (see sendMessage).

  function makeTransientChat(modelId?: string): ChatDetail {
    const now = new Date().toISOString();
    return {
      id: NEW_CHAT_ID,
      title: "New chat",
      model: modelId ?? (defaultModelId || models[0]?.id) ?? "",
      webSearchEnabled: false,
      agentModeLocked: null,
      customAgentId: null,
      createdAt: now,
      updatedAt: now,
      messages: [],
      agentSession: null,
    };
  }

  function startNewChat(modelId?: string, opts?: { skipHistory?: boolean; replace?: boolean }) {
    const transient = makeTransientChat(modelId);
    // Let the stream hook resync to the (empty) transient messages normally —
    // there is nothing in-flight to preserve here.
    setActiveChat(transient);
    setMessageInput("");
    setPendingAttachments([]);
    if (!opts?.skipHistory) pushChatUrl(NEW_CHAT_ID, { replace: opts?.replace });
  }

  // "New" in the sidebar: in character mode a plain new chat would drop out of
  // the character layout, so start a fresh chat bound to a Character agent.
  function handleNewChat() {
    if (isCharacterMode) {
      const target =
        activeCustomAgent?.agentMode === "character" ? activeCustomAgent : characterAgents[0];
      if (target) {
        void startCharacterChat(target);
        return;
      }
    }
    const fallbackModel = activeChat?.model ?? (defaultModelId || models[0]?.id);
    startNewChat(fallbackModel);
  }

  async function reloadChats() {
    const page = await apiFetch<ChatsPage>("/api/chats");
    setChats((prev) => mergeChats(prev, page.chats));
    setChatsHasMore(Boolean(page.hasMore));
    setChatsNextCursor(page.nextCursor ?? null);
    return page.chats;
  }

  // Fetch the next page of the chat list and append it (deduped). Errors are
  // swallowed so a transient failure leaves the current list + cursor intact,
  // and the button remains available to retry.
  async function loadMoreChats() {
    if (loadingMoreChats || !chatsNextCursor) return;
    setLoadingMoreChats(true);
    try {
      const page = await apiFetch<ChatsPage>(`/api/chats?cursor=${encodeURIComponent(chatsNextCursor)}`);
      // Older page: append after the existing list (mergeChats(prev, x)
      // prepends x, so pass the older page first to get [...prev, ...page]).
      setChats((prev) => mergeChats(page.chats, prev));
      setChatsHasMore(Boolean(page.hasMore));
      setChatsNextCursor(page.nextCursor ?? null);
    } catch {
      // Keep the current cursor so the user can retry; leave the list intact.
    } finally {
      setLoadingMoreChats(false);
    }
  }

  async function openChat(chatId: string, opts?: { skipHistory?: boolean }): Promise<boolean> {
    try {
      const { chat } = await apiFetch<{ chat: ChatDetail }>(`/api/chats/${chatId}`, {
        timeoutMs: 20_000,
      });
      // NOTE: intentionally NOT calling stream.adoptChatId() here — we want the
      // hook's resync effect to fire so the freshly-loaded chat's messages are
      // populated (and any in-flight send from the previous chat is aborted).
      setActiveChat(chat);
      setMessageInput("");
      setPendingAttachments([]);
      void agent.syncChatMode(chat);
      if (!opts?.skipHistory) pushChatUrl(chat.id);
      return true;
    } catch {
      return false;
    }
  }

  async function createChatNow(input: {
    model?: string;
    webSearchEnabled: boolean;
    agentEnabled: boolean;
    customAgentId?: string | null;
  }): Promise<ChatListItem> {
    const { chat } = await apiFetch<{ chat: ChatListItem }>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        model: input.model || undefined,
        webSearchEnabled: input.webSearchEnabled,
        customAgentId: input.customAgentId ?? null,
      }),
    });
    // Deliberately NOT prepended to the sidebar here: the new chat must only
    // appear once a message has actually been sent. The sidebar is refreshed
    // from the server in sendMessage after the stream finishes, at which
    // point the chat has a message and sorts to the top.
    return chat;
  }

  async function updateChat(payload: Partial<Pick<ChatDetail, "title" | "model" | "webSearchEnabled" | "customAgentId">>) {
    if (!activeChat || activeChat.id === NEW_CHAT_ID) {
      // Transient chat: keep changes client-side until the chat is persisted.
      setActiveChat((c) => (c ? { ...c, ...payload } : c));
      return;
    }
    const { chat } = await apiFetch<{ chat: ChatDetail }>(`/api/chats/${activeChat.id}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
    setActiveChat(chat);
    setChats((prev) =>
      prev.map((c) => (c.id === chat.id ? { ...c, title: chat.title, model: chat.model, webSearchEnabled: chat.webSearchEnabled } : c)),
    );
  }

  // Commit an inline edit of a sidebar chat title. Patches the chat directly
  // (independent of which chat is active) so renaming works on any chat.
  async function commitRename(chatId: string, newTitle: string) {
    const trimmed = newTitle.trim();
    setEditingChatId(null);
    if (!trimmed) return;
    // Optimistically update the sidebar so the change feels instant; revert via
    // the server response on success.
    setChats((prev) => prev.map((c) => (c.id === chatId ? { ...c, title: trimmed } : c)));
    setActiveChat((c) => (c && c.id === chatId ? { ...c, title: trimmed } : c));
    try {
      const { chat } = await apiFetch<{ chat: ChatDetail }>(`/api/chats/${chatId}`, {
        method: "PATCH",
        body: JSON.stringify({ title: trimmed }),
      });
      setChats((prev) => prev.map((c) => (c.id === chatId ? { ...c, title: chat.title } : c)));
      setActiveChat((c) => (c && c.id === chatId ? { ...c, title: chat.title } : c));
    } catch (err) {
      console.error("Rename failed", err);
    }
  }

  async function deleteChat(chatId: string) {
    await apiFetch(`/api/chats/${chatId}`, { method: "DELETE" });
    const remaining = chats.filter((c) => c.id !== chatId);
    setChats(remaining);
    // Move to the next chat, or fall back to a fresh new chat.
    if (remaining.length && chatId === activeChat?.id) {
      await openChat(remaining[0]!.id);
    } else if (chatId === activeChat?.id) {
      startNewChat(defaultModelId || models[0]?.id);
    }
  }

  // ── Attachments ──────────────────────────────────────────────────────────
  const uploadFiles = useCallback(
    async (files: File[]) => {
      if (!files.length || uploadingAttachments) return;
      setUploadingAttachments(true);
      try {
        const fd = new FormData();
        for (const f of files) fd.append("files", f, f.name);
        const res = await fetch("/api/uploads", { method: "POST", body: fd, headers: { "X-Requested-With": "ChatInterface" } });
        const j = (await res.json().catch(() => ({}))) as { attachments?: UploadedAttachment[]; error?: string };
        if (!res.ok) throw new Error(j.error ?? "Upload failed");
        setPendingAttachments((curr) => [...curr, ...(j.attachments ?? [])].slice(0, 40));
      } catch (err) {
        console.error(err);
      } finally {
        setUploadingAttachments(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    },
    [uploadingAttachments],
  );

  // Drag and drop
  useEffect(() => {
    function hasFiles(e: DragEvent) {
      const t = e.dataTransfer?.types;
      return Boolean(t && Array.from(t).includes("Files"));
    }
    function onEnter(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current += 1;
      setDropOverlayActive(true);
    }
    function onLeave(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) setDropOverlayActive(false);
    }
    function onOver(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    }
    function onDrop(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current = 0;
      setDropOverlayActive(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length) void uploadFiles(files);
    }
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, [uploadFiles]);

  // ── Send message ─────────────────────────────────────────────────────────
  async function sendMessage() {
    if (desktopOwned) return;
    if (
      !activeChat ||
      stream.sending ||
      (agent.isAgentMode && (agent.stopping || agent.isExecuting))
    ) {
      return;
    }
    if (!messageInput.trim() && !pendingAttachments.length) return;

    const atts = [...pendingAttachments];
    const text = messageInput;
    setMessageInput("");
    setPendingAttachments([]);
    // A new send starts a fresh run; clear any leftover stop-pending flag.
    agent.clearStopping();

    const effort = reasoningEffort === "none" ? undefined : reasoningEffort;

    // A transient "new chat" is persisted lazily on the first message: create
    // the DB row now, then stream the message against the fresh id, then adopt
    // that id locally + update the URL so the chat gets a real subpath and
    // appears in the sidebar.
    if (activeChat.id === NEW_CHAT_ID) {
      const usingAgent = agent.isAgentMode;
      try {
        const created = await createChatNow({
          model: activeChat.model || defaultModelId || models[0]?.id,
          // Web search is agent-only now (via the web_search/web_fetch tools);
          // the legacy field is kept false for plain chats.
          webSearchEnabled: false,
          agentEnabled: usingAgent,
          customAgentId: activeChat.customAgentId ?? null,
        });

        // Point the address bar and sidebar at the persisted chat immediately.
        // The in-memory active id is adopted on the first stream event (see
        // adoptPendingChat) so useAgent's chat-restore effect cannot race the
        // first request's mode lock.
        pendingChatAdoptionRef.current = { id: created.id, agentModeLocked: usingAgent };
        pushChatUrl(created.id, { replace: true });
        setChats((prev) => mergeChats(prev, [created]));

        // For agent runs, materialize the agent session up front so the
        // sidebar (which needs a session id) is live during the first run.
        if (usingAgent) {
          try {
            const res = await fetch("/api/agent/sessions", {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
              body: JSON.stringify({ chatId: created.id }),
            });
            const data = (await res.json().catch(() => ({}))) as { session?: { id: string; status: string } };
            // Wait for the session to land in agent state so Stop can target it
            // immediately, even before the stream's `session` event arrives.
            if (data.session) await agent.loadSession(data.session.id);
          } catch {
            // The message endpoint will upsert a session as a fallback.
          }
        }

        await stream.send({
          text,
          attachments: atts,
          reasoningEffort: effort,
          chatIdOverride: created.id,
          characterPath: isCharacterMode
            ? characterSheet.selectedPath ?? undefined
            : undefined,
        });

        // Fallback for a stream that produced no event at all (e.g. an
        // immediate network failure): still leave the real chat active.
        adoptPendingChat();
        await reloadChats();
      } catch (err) {
        // Restore the composer contents so the user can retry.
        setMessageInput(text);
        setPendingAttachments(atts);
        console.error(err);
      }
      return;
    }

    const branchFrom = editingUserMessageId;
    setEditingUserMessageId(null);
    await stream.send({
      text,
      attachments: atts,
      reasoningEffort: effort,
      branchFromUserMessageId: branchFrom ?? undefined,
      characterPath: isCharacterMode
        ? characterSheet.selectedPath ?? undefined
        : undefined,
    });
  }

  // Continue a truncated assistant message. Streams the model's continuation
  // against the existing conversation and appends to the same persisted
  // message, so the full response stays coherent across both modes.
  async function continueMessage(messageId: string) {
    if (!activeChat || stream.sending) return;
    if (agent.isAgentMode && (agent.isExecuting || agent.stopping)) return;
    const target = stream.messages.find((m) => m.id === messageId);
    if (!target || target.role !== "assistant") return;
    if (activeChat.id === NEW_CHAT_ID) return;
    agent.clearStopping();
    await stream.continueGeneration({
      messageId,
      characterPath: isCharacterMode
        ? characterSheet.selectedPath ?? undefined
        : undefined,
    });
  }

  /**
   * Reroll = "swipe right": create a NEW sibling assistant variant under the
   * same user turn. The old answer and everything after it stay in the DB, so
   * the left arrow can bring them back.
   */
  async function reroll(messageId: string) {
    if (!activeChat || stream.sending) return;
    if (agent.isAgentMode && (agent.isExecuting || agent.stopping)) return;
    const target = stream.messages.find((m) => m.id === messageId);
    if (!target || target.role !== "assistant") return;
    if (activeChat.id === NEW_CHAT_ID) return;
    agent.clearStopping();
    // The server reads the original user turn (and its attachments) from the
    // message tree; no composer content is needed here.
    await stream.send({
      text: "",
      attachments: [],
      reasoningEffort: reasoningEffort === "none" ? undefined : reasoningEffort,
      rerollTargetId: messageId,
      characterPath: isCharacterMode
        ? characterSheet.selectedPath ?? undefined
        : undefined,
    });
    await reloadChats().catch(() => undefined);
  }

  /** Switch to the previous/next sibling variant. */
  async function swipeMessage(messageId: string, direction: -1 | 1) {
    if (!activeChat || stream.sending) return;
    if (agent.isAgentMode && (agent.isExecuting || agent.stopping)) return;
    await stream.swipe({ messageId, direction });
  }

  async function logout() {
    await apiFetch("/api/auth/logout", { method: "POST" });
    router.replace("/login");
  }

  function exportChat(format: "json" | "markdown") {
    if (!activeChat) return;
    // The live message list (stream.messages) is always more up-to-date than
    // activeChat.messages — the latter is only refreshed on chat load, so right
    // after a send (before any page refresh) it would still be empty/stale.
    // Merge the live messages + agent session into the exported payload so the
    // JSON reflects the conversation the user actually sees.
    const liveSession =
      agent.agentSession
        ? { id: agent.agentSession.id, status: agent.agentSession.status }
        : activeChat.agentSession;
    const exportPayload = {
      ...activeChat,
      messages: stream.messages,
      agentSession: liveSession,
      artifacts: agent.artifacts,
      updatedAt: new Date().toISOString(),
    };
    let content: string;
    let filename: string;
    if (format === "json") {
      // messages[].toolCalls now carry arguments + output, so the exported
      // JSON is a faithful record of the whole conversation.
      content = JSON.stringify(exportPayload, null, 2);
      filename = `${exportPayload.title.replace(/[^a-zA-Z0-9]/g, "_")}.json`;
    } else {
      const lines = exportPayload.messages.map((m) => {
        const role = m.role === "user" ? "**You**" : m.role === "assistant" ? "**Assistant**" : m.role;
        let body = m.content;
        const toolCalls = m.toolCalls ?? [];
        if (toolCalls.length > 0) {
          const toolBlock = toolCalls
            .map((tc) => {
              const args = tc.arguments ? JSON.stringify(tc.arguments) : "—";
              const status = tc.status === "error" ? " (failed)" : "";
              const header = "- tool `" + tc.toolName + "`" + status + "  args: " + args;
              const out = tc.output ? "\n```\n" + tc.output.slice(0, 2000) + "\n```" : "";
              return header + out;
            })
            .join("\n");
          body = `${m.content}\n\n#### Tool calls\n${toolBlock}`.trim();
        }
        return `${role}:\n${body}`;
      });
      content = `# ${exportPayload.title}\n\n${lines.join("\n\n---\n\n")}`;
      filename = `${exportPayload.title.replace(/[^a-zA-Z0-9]/g, "_")}.md`;
    }
    const blob = new Blob([content], { type: format === "json" ? "application/json" : "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Start editing a user message. The old branch (this message + everything
  // after it) is NOT deleted — sending creates a new user sibling instead, so
  // the previous wording/answer stays reachable via the swipe arrows.
  function handleEditMessage(messageId: string) {
    if (!activeChat || stream.sending) return;
    if (agent.isAgentMode && (agent.isExecuting || agent.stopping)) return;
    const msg = stream.messages.find((m) => m.id === messageId);
    if (!msg || msg.role !== "user") return;
    setEditingUserMessageId(messageId);
    setPendingAttachments([]);
    setMessageInput(msg.content.replace(/\n\nAttached files:[\s\S]*$/, "").trimEnd());
    setTimeout(() => document.querySelector<HTMLTextAreaElement>("textarea")?.focus(), 0);
  }

  function cancelEditingMessage() {
    setEditingUserMessageId(null);
    setMessageInput("");
  }

  // Switching chats cancels any pending edit.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- clear per-chat composer state on switch
    setEditingUserMessageId(null);
  }, [activeChat?.id]);

  const flatToolOutputs = useMemo(
    () => Object.values(stream.toolOutputs).flat(),
    [stream.toolOutputs],
  );

  // The agent sidebar (and the grid column it occupies) only exists once we
  // have an agent session. On a fresh "new chat" with agent mode toggled on
  // there is no session yet (it is created when the first message is sent), so
  // we must not reserve an empty column for it.
  const showAgentSidebar = agent.isAgentMode && !!agent.agentSession;
  // Character mode always reserves the right rail (split files + sections) and
  // keeps it open; the standard agent rail still honors its collapse toggle.
  const showCharacterRail = isCharacterMode && !!agent.agentSession;
  const showRightRail = showAgentSidebar || showCharacterRail;
  const rightRailOpen = isCharacterMode ? true : agent.sidebarOpen;
  // One source of truth for the composer's primary action. Includes the
  // pending-stop state so the button can never flip back to "Run Agent" while
  // the server is settling a stop request.
  const runInProgress = stream.sending || (agent.isAgentMode && (agent.isExecuting || agent.stopping));
  const canSubmit = messageInput.trim().length > 0 || pendingAttachments.length > 0;

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="flex items-center gap-2.5 border border-line bg-surface px-4 py-2.5 font-mono text-xs text-slate-300">
          <Loader2 className="mt-px h-3.5 w-3.5 animate-spin text-accent" />
          booting workspace
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex h-screen bg-background text-foreground">
      {dropOverlayActive && (
        <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center bg-background/70 backdrop-blur-sm">
          <div className="flex items-center gap-2 border border-line-strong bg-surface px-4 py-2.5 font-mono text-xs text-accent">
            <Upload className="mt-px h-3.5 w-3.5" /> drop files to attach
          </div>
        </div>
      )}

      <div
        className={cn(
          "grid h-full w-full grid-cols-1 overflow-hidden",
          // Columns: [left rail][width grip][main] (+ [agent grip][agent rail]
          // when the agent panel is open). Grips are 6px hit areas, hidden
          // below xl; on mobile everything collapses to one column.
          // The left grip column only exists while the sidebar is expanded —
          // the grip element is unmounted when collapsed, so the template must
          // drop its column too or `main` would shift into the 6px slot.
          showRightRail && rightRailOpen
            ? leftSidebarCollapsed
              ? "xl:grid-cols-[var(--left-w)_minmax(0,1fr)_6px_var(--agent-w)]"
              : "xl:grid-cols-[var(--left-w)_6px_minmax(0,1fr)_6px_var(--agent-w)]"
            : showRightRail
              ? leftSidebarCollapsed
                ? "xl:grid-cols-[var(--left-w)_minmax(0,1fr)_48px]"
                : "xl:grid-cols-[var(--left-w)_6px_minmax(0,1fr)_48px]"
              : leftSidebarCollapsed
                ? "xl:grid-cols-[var(--left-w)_minmax(0,1fr)]"
                : "xl:grid-cols-[var(--left-w)_6px_minmax(0,1fr)]",
        )}
        style={{
          "--left-w": leftSidebarCollapsed ? "44px" : `${leftWidthDrag ?? leftSidebarWidth}px`,
          "--agent-w": `${agentWidthDrag ?? agentSidebarWidth}px`,
        } as React.CSSProperties}
      >
        {/* ── Left: chat list ─────────────────────────────────────────────── */}
        {mobileSidebarOpen && (
          <div className="fixed inset-0 z-40 bg-slate-950/60 backdrop-blur-sm xl:hidden" onClick={() => setMobileSidebarOpen(false)} />
        )}
        <aside className={cn(
          "border-b border-line bg-surface xl:border-b-0 xl:border-r",
          mobileSidebarOpen ? "fixed inset-y-0 left-0 z-50 w-80 bg-surface" : "hidden xl:block",
        )}>
          {leftSidebarCollapsed && !mobileSidebarOpen ? (
            /* ── Collapsed rail: icon strip with expand + new-chat actions ── */
            <div className="flex h-full w-11 flex-col items-center gap-2 py-3">
              <button
                onClick={toggleLeftSidebar}
                aria-label="Expand sidebar"
                title="Expand sidebar (Ctrl+B)"
                className="rounded-sm p-2 text-slate-500 transition hover:bg-surface-soft hover:text-white"
              >
                <PanelLeftOpen className="mt-px h-4 w-4" />
              </button>
              <a
                href={`/chat/${NEW_CHAT_ID}`}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  handleNewChat();
                }}
                aria-label="New chat"
                title="New chat (Ctrl+N)"
                className="rounded-sm p-2 text-slate-500 transition hover:bg-surface-soft hover:text-accent"
              >
                <MessageSquarePlus className="mt-px h-4 w-4" />
              </a>
              <a
                href="/filespace"
                aria-label="Filespace"
                title="Encrypted shared filespace"
                className="rounded-sm p-2 text-slate-500 transition hover:bg-surface-soft hover:text-accent"
              >
                <FolderLock className="mt-px h-4 w-4" />
              </a>
              <button
                type="button"
                onClick={() => setDevicesModalOpen(true)}
                aria-label="Connected devices"
                title="Connected devices"
                className="rounded-sm p-2 text-slate-500 transition hover:bg-surface-soft hover:text-accent"
              >
                <MonitorSmartphone className="mt-px h-4 w-4" />
              </button>
            </div>
          ) : (
            <>
          <div className="mb-4 flex items-center justify-between gap-3 px-4 pt-4">
            <div>
              <div className="font-mono text-[10px] uppercase tracking-[0.22em] text-slate-500">Chatinterface</div>
              <div className="font-display text-base font-semibold text-white">Agent Desk</div>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={toggleLeftSidebar}
                aria-label="Collapse sidebar"
                title="Collapse sidebar (Ctrl+B)"
                className="hidden rounded-sm border border-line p-1.5 text-slate-500 transition hover:bg-surface-soft hover:text-white xl:inline-flex"
              >
                <PanelLeftClose className="mt-px h-4 w-4" />
              </button>
              <a
                href={`/chat/${NEW_CHAT_ID}`}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  handleNewChat();
                }}
                className="inline-flex items-center gap-1.5 border border-line-strong bg-surface-raised px-2.5 py-1.5 text-xs font-medium text-slate-100 transition hover:border-accent/50 hover:text-accent"
              >
                <MessageSquarePlus className="mt-px h-3.5 w-3.5" />
                New
              </a>
              <button
                onClick={() => setMobileSidebarOpen(false)}
                aria-label="Close sidebar"
                className="xl:hidden rounded border border-line p-1.5 text-slate-400 hover:bg-surface-soft"
              >
                <X className="mt-px h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="mb-3 flex items-center gap-2 border-y border-line bg-surface-soft/60 px-4 py-2 font-mono text-[11px] text-slate-400">
            <KeyRound className="mt-px h-3.5 w-3.5 text-slate-500" />
            <span className="truncate">{me?.user?.username ?? "anonymous"}</span>
          </div>

          <a
            href="/filespace"
            className="mx-4 mb-3 flex items-center justify-between border border-line bg-surface px-3 py-2 text-xs text-slate-300 transition hover:border-accent/40 hover:text-white"
          >
            <span className="flex items-center gap-2">
              <FolderLock className="h-3.5 w-3.5 text-accent" />
              Filespace
            </span>
            <span className="font-mono text-[8px] uppercase tracking-[0.16em] text-accent/70">
              E2EE
            </span>
          </a>

          <button
            type="button"
            onClick={() => setDevicesModalOpen(true)}
            className="mx-4 mb-3 flex w-[calc(100%-2rem)] items-center justify-between border border-line bg-surface px-3 py-2 text-left text-xs text-slate-300 transition hover:border-accent/40 hover:text-white"
          >
            <span className="flex items-center gap-2">
              <MonitorSmartphone className="h-3.5 w-3.5 text-slate-500" />
              Connected devices
            </span>
            <span className="font-mono text-[8px] uppercase tracking-[0.16em] text-slate-600">
              native
            </span>
          </button>

          {/* Character mode: navbar switching the left rail between the character
              chat list (default) and the list of Character agents. */}
          {isCharacterMode && (
            <div className="mb-3 flex border-b border-line px-3">
              {(["chat", "character"] as const).map((tab) => (
                <button
                  key={tab}
                  onClick={() => setCharacterSidebarTab(tab)}
                  className={cn(
                    "relative px-3 py-2 font-mono text-[11px] uppercase tracking-wide transition",
                    characterSidebarTab === tab
                      ? "text-white"
                      : "text-slate-500 hover:text-slate-300",
                  )}
                >
                  {tab === "chat" ? "Chat" : "Character"}
                  {characterSidebarTab === tab && (
                    <span className="absolute bottom-0 left-2 right-2 h-0.5 bg-agent" />
                  )}
                </button>
              ))}
            </div>
          )}

          {otherActiveRunCount > 0 && (
            <div className="mb-4 flex items-center gap-2 border border-agent/30 bg-agent-dim/25 px-3 py-2 font-mono text-[11px] text-agent">
              <span className="relative flex h-1.5 w-1.5 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-agent opacity-60" />
                <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-agent" />
              </span>
              {otherActiveRunCount} run{otherActiveRunCount === 1 ? "" : "s"} active elsewhere
            </div>
          )}

          {isCharacterMode && characterSidebarTab === "character" ? (
            <div className="max-h-[calc(100vh-212px)] space-y-1 overflow-y-auto px-2 pb-4">
              {characterAgents.length === 0 && (
                <p className="px-1 py-6 text-center font-mono text-[11px] text-slate-500">
                  No Character agents yet. Open Agents, create one, and set its Agent Mode to Character.
                </p>
              )}
              {characterAgents.map((a) => (
                <button
                  key={a.id}
                  onClick={() => void startCharacterChat(a)}
                  className="block w-full border border-line bg-surface-soft px-3 py-2 text-left transition hover:border-agent/50 hover:bg-surface-raised"
                >
                  <div className="truncate text-sm font-medium text-white">{a.name}</div>
                  <div className="truncate font-mono text-[10px] text-slate-500">{a.description ?? a.model}</div>
                </button>
              ))}
            </div>
          ) : (
          <div className="max-h-[calc(100vh-212px)] space-y-0.5 overflow-y-auto px-2 pb-4">
            {(isCharacterMode ? characterChats : normalChats).map((c) => (
              <a
                key={c.id}
                href={`/chat/${c.id}`}
                onClick={(e) => {
                  // Let the browser handle modifier/middle clicks (open in new
                  // tab) so users can run several chats concurrently. A plain
                  // left click stays an instant in-memory swap.
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  void openChat(c.id);
                }}
                className={cn(
                  "group block w-full cursor-pointer border-l-2 px-3 py-2 text-left transition",
                  activeChat?.id === c.id
                    ? "border-accent bg-surface-raised"
                    : "border-transparent hover:bg-surface-soft",
                )}
              >
                  <div className="flex items-start justify-between gap-2">
                  {editingChatId === c.id ? (
                    <input
                      autoFocus
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void commitRename(c.id, renameDraft);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingChatId(null);
                        }
                      }}
                      onBlur={() => void commitRename(c.id, renameDraft)}
                      className="min-w-0 flex-1 rounded-sm border border-accent/50 bg-background px-1.5 py-0.5 text-sm text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1"
                      aria-label="Rename chat"
                      maxLength={120}
                    />
                  ) : (
                    <div className="flex min-w-0 flex-1 items-center gap-1">
                      <div
                        className="line-clamp-1 min-w-0 text-sm font-medium text-white"
                        title="Double-click to rename"
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          e.preventDefault();
                          setRenameDraft(c.title);
                          setEditingChatId(c.id);
                        }}
                      >
                        {c.title}
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setRenameDraft(c.title);
                          setEditingChatId(c.id);
                        }}
                        className="shrink-0 rounded-sm p-1 text-slate-500 transition hover:bg-surface-raised hover:text-white"
                        aria-label={`Rename ${c.title}`}
                        title="Rename"
                      >
                        <Pencil className="mt-px h-3 w-3" />
                      </button>
                    </div>
                  )}
                  {confirmDeleteId === c.id ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        void deleteChat(c.id);
                        setConfirmDeleteId(null);
                      }}
                      className="shrink-0 rounded-sm bg-danger/80 px-1.5 py-0.5 text-[10px] font-semibold text-white"
                    >
                      Confirm?
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setConfirmDeleteId(c.id);
                        setTimeout(() => setConfirmDeleteId((prev) => prev === c.id ? null : prev), 3000);
                      }}
                      className="shrink-0 rounded-sm p-1 text-slate-500 transition hover:bg-surface-raised hover:text-danger focus-visible:bg-surface-raised"
                      aria-label={`Delete ${c.title}`}
                    >
                      <Trash2 className="mt-px h-3.5 w-3.5 text-danger" />
                    </button>
                  )}
                </div>
                <div className="mt-1 flex items-center gap-2">
                  <ChatPreview text={c.lastMessagePreview} />
                  {(stream.sending || agent.isExecuting) && activeChat?.id === c.id && (
                    <span className="relative flex h-1.5 w-1.5 shrink-0">
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-60" />
                      <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-accent" />
                    </span>
                  )}
                </div>
                <div className="mt-1 flex items-center gap-2 font-mono text-[10px] text-slate-500">
                  <span>{prettyDate(c.updatedAt)}</span>
                  {c.ownerKind === "desktop" && (
                    <span
                      className="inline-flex items-center gap-1 border border-warn/30 bg-warn/10 px-1 py-px text-[9px] font-medium text-warn"
                      title="This chat is on your desktop device"
                    >
                      <MonitorSmartphone className="h-2.5 w-2.5" />
                      desktop
                    </span>
                  )}
                  {c.clientOrigin === "native_task" && (
                    <span
                      className="inline-flex items-center gap-1 border border-accent/30 bg-accent/10 px-1 py-px text-[9px] font-medium text-accent"
                      title="Cloud task started from the desktop app"
                    >
                      cloud task
                    </span>
                  )}
                  {activeRunChats[c.id] && activeChat?.id !== c.id && (
                    <span className="inline-flex items-center gap-1 border border-agent/30 bg-agent-dim/20 px-1 py-px font-mono text-[9px] font-medium text-agent" title={`Agent ${activeRunChats[c.id]!.status} in background`}>
                      <span className="relative flex h-1 w-1">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-agent opacity-60" />
                        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-agent" />
                      </span>
                      running
                    </span>
                  )}
                </div>
              </a>
            ))}
            {chatsHasMore && chatsNextCursor && (
              <button
                type="button"
                onClick={() => void loadMoreChats()}
                disabled={loadingMoreChats}
                className="mt-2 flex w-full items-center justify-center gap-1.5 border border-line bg-surface-soft px-3 py-2 font-mono text-[11px] text-slate-400 transition hover:border-line-strong hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                {loadingMoreChats ? (
                  <Loader2 className="mt-px h-3 w-3 animate-spin" />
                ) : (
                  <ChevronDown className="mt-px h-3 w-3" />
                )}
                {loadingMoreChats ? "Loading…" : "Load more"}
              </button>
            )}
          </div>
          )}
            </>
          )}
        </aside>

        {/* Left sidebar width grip (desktop, expanded only) */}
        {!leftSidebarCollapsed && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar. Drag to resize, double-click to reset."
            tabIndex={0}
            onPointerDown={startLeftWidthResize}
            onDoubleClick={resetLeftSidebarWidth}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                const step = e.shiftKey ? 48 : 16;
                const next = clampWidth(
                  (leftWidthDrag ?? leftSidebarWidth) + (e.key === "ArrowRight" ? step : -step),
                  LEFT_SIDEBAR_MIN_WIDTH,
                  LEFT_SIDEBAR_MAX_WIDTH,
                  window.innerWidth,
                );
                leftSidebarWidthPref.write(String(next));
              }
            }}
            title="Drag to resize · double-click to reset"
            className={cn(
              "relative z-10 hidden w-1.5 -ml-0.5 cursor-ew-resize touch-none self-stretch transition-colors xl:block",
              isResizingLeftWidth ? "bg-accent/20" : "hover:bg-accent/10",
            )}
          >
            <div
              className={cn(
                "absolute left-1/2 top-1/2 h-10 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors",
                isResizingLeftWidth ? "bg-accent" : "bg-slate-600",
              )}
            />
          </div>
        )}

        {/* ── Center: conversation ───────────────────────────────────────── */}
        <main className="relative flex min-h-0 flex-col">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-3 py-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <button
                onClick={() => setMobileSidebarOpen(true)}
                className="inline-flex items-center justify-center rounded-sm border border-line bg-surface p-1.5 text-slate-400 hover:text-slate-200 xl:hidden"
              >
                <Menu className="mt-px h-4 w-4" />
              </button>
              <div className="relative" ref={modelDropdownRef}>
                <button
                  onClick={() => setModelDropdownOpen((p) => !p)}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      if (!modelDropdownOpen) {
                        setModelDropdownOpen(true);
                        // Move focus to the first option once the panel renders.
                        requestAnimationFrame(() => {
                          const first = modelDropdownRef.current?.querySelector<HTMLButtonElement>('[role="option"]');
                          if (first) {
                            first.focus();
                            first.scrollIntoView({ block: "nearest" });
                          }
                        });
                      }
                    }
                  }}
                  aria-label="Select model or agent"
                  aria-haspopup="listbox"
                  aria-expanded={modelDropdownOpen}
                  className="inline-flex h-8 min-w-[220px] max-w-[320px] items-center gap-2 border border-line bg-surface px-2.5 text-left text-xs text-slate-200 transition hover:border-line-strong"
                >
                  {activeCustomAgent ? (
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Cpu className="mt-px h-3.5 w-3.5 shrink-0 text-agent" />
                      <span className="truncate font-medium text-agent">{activeCustomAgent.name}</span>
                    </span>
                  ) : (
                    <span className="truncate font-mono text-[11px] text-slate-200">{activeModelDisplay ?? "Select model"}</span>
                  )}
                  <ChevronRight className="ml-auto mt-px h-3 w-3 shrink-0 rotate-90 text-slate-500" />
                </button>
                {modelDropdownOpen && (
                  <div
                    role="listbox"
                    aria-label="Model or agent"
                    className="animate-menu-in absolute z-50 mt-1 w-[360px] border border-line-strong bg-surface shadow-2xl shadow-black/40"
                  >
                    <input
                      ref={modelSearchRef}
                      type="text"
                      role="searchbox"
                      aria-label="Search models"
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          setModelDropdownOpen(false);
                          modelDropdownRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
                        }
                      }}
                      className="w-full border-b border-line bg-transparent px-3 py-2 font-mono text-xs text-white outline-none placeholder:text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1"
                      placeholder="search models…"
                    />
                    <div className="max-h-[340px] overflow-y-auto p-1">
                      {customAgents.length > 0 && (
                        <div className="mb-1">
                          <div className="sticky top-0 z-10 flex items-center gap-1.5 bg-surface px-2.5 py-1.5 font-mono text-[9px] font-semibold uppercase tracking-[0.14em] text-agent">
                            <Users className="h-3 w-3" />
                            Agents
                            <span className="text-slate-600">· {customAgents.length}</span>
                          </div>
                          {customAgents.map((a) => (
                            <button
                              key={a.id}
                              role="option"
                              aria-selected={activeChat?.customAgentId === a.id}
                              onClick={() => {
                                void selectAgent(a.id);
                                setModelDropdownOpen(false);
                                setModelSearch("");
                                modelDropdownRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
                              }}
                              className={cn(
                                "flex w-full items-center gap-2 border-l-2 px-2.5 py-1.5 text-left transition",
                                activeChat?.customAgentId === a.id
                                  ? "border-agent bg-agent-dim/25"
                                  : "border-transparent hover:bg-surface-soft",
                              )}
                            >
                <Cpu className="mt-px h-3.5 w-3.5 shrink-0 text-agent" />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-xs text-white">{a.name}</div>
                                <div className="truncate font-mono text-[10px] text-slate-500">{a.model}</div>
                              </div>
                              {a.defaultAttachmentIds.length > 0 && (
                                <span className="shrink-0 font-mono text-[10px] text-slate-500" title={`${a.defaultAttachmentIds.length} default file(s)`}>
                                  {a.defaultAttachmentIds.length} files
                                </span>
                              )}
                              {activeChat?.customAgentId === a.id && (
                                <span className="font-mono text-[9px] font-semibold text-agent">ACTIVE</span>
                              )}
                            </button>
                          ))}
                          <button
                            role="option"
                            aria-selected={!activeChat?.customAgentId}
                            onClick={() => {
                              void selectAgent(null);
                              setModelDropdownOpen(false);
                              setModelSearch("");
                              modelDropdownRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
                            }}
                            className="flex w-full items-center gap-2 border-l-2 border-transparent px-2.5 py-1.5 text-left font-mono text-[10px] text-slate-500 transition hover:bg-surface-soft hover:text-slate-300"
                          >
                            <X className="h-3 w-3" />
                            Use plain model (no agent)
                          </button>
                          <div className="my-1 border-t border-line" />
                        </div>
                      )}
                      {groupedModels.map((section, sectionIndex) => (
                        <div key={section.source} className="mb-1">
                          <div className="sticky top-0 z-10 flex items-center gap-1.5 bg-surface px-2.5 py-1.5 font-mono text-[9px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                            <span
                              className={cn(
                                "h-1.5 w-1.5",
                                PROVIDER_DOT_COLORS[sectionIndex % PROVIDER_DOT_COLORS.length],
                              )}
                            />
                            {section.label}
                            <span className="text-slate-600">· {section.models.length}</span>
                          </div>
                          {section.models.map((m) => (
                            <ModelOptionRow
                              key={m.id}
                              model={m}
                              variant="accent"
                              selected={activeChat?.model === m.id}
                              onSelect={() => {
                                // Picking a plain model clears any active
                                // custom-agent binding so the two never clash.
                                void updateChat({ model: m.id, customAgentId: null });
                                setModelDropdownOpen(false);
                                setModelSearch("");
                                modelDropdownRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
                              }}
                            />
                          ))}
                        </div>
                      ))}
                      {groupedModels.length === 0 && (
                        <div className="px-3 py-4 text-center font-mono text-[11px] text-slate-600">no models found</div>
                      )}
                    </div>
                    <div className="flex items-center justify-between border-t border-line px-3 py-1.5 font-mono text-[9px] text-slate-600">
                      <span>
                        {modelsSyncing
                          ? "refreshing models…"
                          : modelsSyncedAt
                            ? `models synced ${relativeTime(modelsSyncedAt)}`
                            : "no model list cached yet"}
                      </span>
                      {modelsSyncing && <Loader2 className="h-3 w-3 animate-spin text-accent" />}
                    </div>
                  </div>
                )}
              </div>

              {activeModelInfo?.supportsReasoningEffort && (
                <div className="relative" ref={effortDropdownRef}>
                  <button
                    type="button"
                    onClick={() => setEffortDropdownOpen((open) => !open)}
                    aria-label="Reasoning effort"
                    aria-haspopup="listbox"
                    aria-expanded={effortDropdownOpen}
                    title="Reasoning effort (optional — leave on Auto for the provider's default)"
                    className="inline-flex h-8 items-center gap-1.5 border border-line bg-surface px-2.5 text-xs text-slate-300 transition hover:border-line-strong hover:text-white"
                  >
                    <Brain className="mt-px h-3.5 w-3.5 text-slate-500" />
                    <span className="hidden font-mono text-[10px] uppercase tracking-wide text-slate-500 lg:inline">Effort</span>
                    <span className="font-mono text-[11px] text-slate-200">
                      {REASONING_EFFORT_OPTIONS.find((option) => option.value === reasoningEffort)?.label ?? "Auto"}
                    </span>
                    <ChevronDown className={cn("mt-px h-3 w-3 text-slate-500 transition-transform", effortDropdownOpen && "rotate-180")} />
                  </button>
                  {effortDropdownOpen && (
                    <div
                      role="listbox"
                      aria-label="Reasoning effort"
                      className="animate-menu-in absolute right-0 z-50 mt-1 min-w-[112px] border border-line-strong bg-surface py-1 shadow-2xl shadow-black/40"
                    >
                      {REASONING_EFFORT_OPTIONS.map((option) => {
                        const selected = option.value === reasoningEffort;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            onClick={() => {
                              setReasoningEffort(option.value);
                              setEffortDropdownOpen(false);
                            }}
                            className={cn(
                              "flex w-full items-center gap-2 px-2.5 py-1.5 text-left font-mono text-[11px] transition",
                              selected
                                ? "bg-accent/10 text-white"
                                : "text-slate-300 hover:bg-surface-soft hover:text-white",
                            )}
                          >
                            <span className={cn("h-1.5 w-1.5 shrink-0", selected ? "bg-accent" : "bg-transparent")} />
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {!isCharacterMode && (
                <AgentModeToggle
                  isOn={agent.isAgentMode}
                  isInitializing={agent.isInitializing}
                  locked={agent.modeLocked}
                  onToggle={() => void agent.toggleAgentMode()}
                />
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {showRightRail && (
                <button
                  onClick={() => setMobileAgentSidebarOpen(true)}
                  className="inline-flex items-center justify-center border border-line bg-surface p-1.5 text-slate-400 hover:text-slate-200 xl:hidden"
                  aria-label="Open agent panel"
                  title="Open agent panel"
                >
                  <Cpu className="mt-px h-4 w-4" />
                </button>
              )}
              <button
                onClick={() => setAgentsModalOpen(true)}
                className="inline-flex h-8 items-center gap-1.5 border border-line bg-surface px-2.5 text-xs text-slate-300 transition hover:border-line-strong hover:text-white"
                title="Manage custom agents"
              >
                <Users className="mt-px h-3.5 w-3.5" />
                <span className="hidden sm:inline">Agents</span>
              </button>
              <div className="hidden h-8 items-center gap-1.5 border border-line bg-surface px-2.5 font-mono text-[10px] text-slate-500 md:inline-flex">
                ctx <span className="text-slate-300">{activeModelInfo?.contextLength ? formatContext(activeModelInfo.contextLength) : "—"}</span>
              </div>
              <button
                onClick={() => exportChat("json")}
                className="inline-flex h-8 items-center justify-center border border-line bg-surface px-2.5 text-slate-400 transition hover:border-line-strong hover:text-white"
                title="Export chat as JSON"
              >
                <Download className="mt-px h-3.5 w-3.5" />
              </button>
              {me?.isAdmin && (
                <>
                  <a
                    href="/admin"
                    className="inline-flex h-8 items-center gap-1.5 border border-line bg-surface px-2.5 text-xs text-slate-300 transition hover:border-line-strong hover:text-white"
                    title="Persona dashboard"
                  >
                    <Sparkles className="mt-px h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Personas</span>
                  </a>
                  <a
                    href="/settings"
                    className="inline-flex h-8 items-center gap-1.5 border border-line bg-surface px-2.5 text-xs text-slate-300 transition hover:border-line-strong hover:text-white"
                    title="Admin settings"
                  >
                    <SlidersHorizontal className="mt-px h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Settings</span>
                  </a>
                </>
              )}
              <button
                onClick={() => void logout()}
                className="inline-flex h-8 items-center gap-1.5 border border-line bg-surface px-2.5 text-xs text-slate-400 transition hover:border-danger/50 hover:text-danger"
              >
                <LogOut className="mt-px h-3.5 w-3.5" />
                <span className="hidden sm:inline">Logout</span>
              </button>
            </div>
          </div>

          <AgentProgressBar
            visible={agent.isAgentMode && agent.isExecuting}
            step={agent.plan?.step ?? agent.currentStep?.description}
            progress={
              // `currentStep` only carries a meaningful fraction when the
              // orchestrator emitted run_budget (total = wall-clock ms budget,
              // number = elapsed). The loadSession placeholder {1,1} must not
              // render as a full bar.
              agent.currentStep && agent.currentStep.total > 1000
                ? agent.currentStep.number / agent.currentStep.total
                : null
            }
          />

          <div className="flex min-h-0 flex-1 flex-col px-4 py-3">
            <div className="relative min-h-0 flex-1">
            <div ref={scrollContainerRef} className="h-full space-y-3 overflow-y-auto pb-2" onScroll={handleScroll}>
              {stream.messages.length === 0 && !stream.sending && (
                <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
                  <div className="font-mono text-[10px] uppercase tracking-[0.22em] text-slate-600">
                    {agent.isAgentMode ? "Agent console" : "Chat"}
                  </div>
                  <p className="max-w-md font-display text-lg font-medium text-slate-200">
                    {agent.isAgentMode
                      ? "Ask the agent to create documents, analyze files, write code, or search the web."
                      : "Start a conversation with your selected model."}
                  </p>
                  <p className="max-w-md font-mono text-[11px] leading-relaxed text-slate-500">
                    {activeCustomAgent ? `${activeCustomAgent.name} · ${activeCustomAgent.model}` : (activeModelDisplay ?? "no model selected")}
                    {" · "}Enter to send, Shift+Enter for a newline
                  </p>
                  <p className="max-w-md font-mono text-[10px] text-slate-600">
                    Ctrl+N new chat · Ctrl+B toggle sidebar · Ctrl+Shift+N focus composer · drop or paste files to attach
                  </p>
                </div>
              )}
              {stream.messages.map((m, i) => {
                const isNewest = i === stream.messages.length - 1;
                return m.role === "user" ? (
                  <UserBubble
                    key={m.id}
                    message={m}
                    onAttachmentPreview={setPreviewAttachment}
                    prettyDate={prettyDate}
                    onEdit={stableEdit}
                    onSwipe={stableSwipe}
                  />
                ) : m.role === "assistant" ? (
                  <AssistantBubble
                    key={m.id}
                    message={m}
                    // Only the newest message can receive live stream updates;
                    // passing stable empty maps to every completed bubble lets
                    // their memo bail out regardless of the stream's churn.
                    toolOutputs={isNewest ? flatToolOutputs : EMPTY_TOOL_OUTPUTS}
                    toolArguments={isNewest ? stream.toolArguments : EMPTY_TOOL_ARGUMENTS}
                    prettyDate={prettyDate}
                    isNewest={isNewest}
                    onReroll={stableReroll}
                    onContinue={stableContinue}
                    onSwipe={stableSwipe}
                    activeModelContextLength={activeModelInfo?.contextLength}
                  />
                ) : null;
              })}
              <div ref={bottomRef} />
            </div>
            {showScrollBtn && !gripHovered && !isResizingComposer && (
              <button
                type="button"
                onClick={() => { stickToBottomRef.current = true; setShowScrollBtn(false); scrollToBottom("smooth"); }}
                className="absolute bottom-3 right-4 z-10 border border-line-strong bg-surface p-1.5 text-slate-300 shadow-lg shadow-black/30 transition hover:border-accent/50 hover:text-accent"
                aria-label="Scroll to bottom"
              >
                <ChevronRight className="mt-px h-4 w-4 rotate-90" />
              </button>
            )}
            </div>

            {/* ask_user: the run is paused until this is answered. Placed
                above the composer so it is visible with the sidebar closed. */}
            {agent.pendingQuestion && (
              <AgentQuestionCard
                key={agent.pendingQuestion.questionId}
                question={agent.pendingQuestion}
                answering={agent.answeringQuestion}
                error={agent.questionError}
                onAnswer={(answers) => {
                  const pending = agent.pendingQuestion;
                  if (pending) void agent.answerQuestion(pending.questionId, answers);
                }}
              />
            )}

            {editingUserMessageId && (
              <div className="mb-2 flex items-center justify-between gap-2 border border-accent/30 bg-accent-dim/20 px-2.5 py-1.5 font-mono text-[10px] text-accent">
                <span>Editing message · sending creates a new branch (old branch stays available via arrows)</span>
                <button
                  type="button"
                  onClick={cancelEditingMessage}
                  className="inline-flex items-center gap-1 border border-accent/40 px-1.5 py-0.5 text-accent transition hover:bg-accent-dim/40"
                >
                  <X className="h-3 w-3" /> Cancel
                </button>
              </div>
            )}

            {desktopOwned && (
              <div className="mx-4 mb-2 flex flex-wrap items-center justify-between gap-2 border border-warn/40 bg-warn/10 px-3 py-2 text-[11px] text-warn">
                <span className="flex items-center gap-2">
                  <MonitorSmartphone className="h-3.5 w-3.5" />
                  This chat is currently on your desktop device
                  {activeChat?.ownerDeviceName ? ` (${activeChat.ownerDeviceName})` : ""}. History is
                  read-only here until it is returned to the cloud.
                </span>
                <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-warn/70">
                  read-only
                </span>
              </div>
            )}

            {/* Composer — resizable via the drag handle on its top edge; with
                auto-grow on it follows the typed content up to the same max,
                then the textarea scrolls internally. */}
            <div
              className="relative flex flex-col border border-line-strong bg-surface"
              style={{ height: composerEffectiveHeight }}
            >
              {/* Resize grip: drag up/down to resize, double-click to reset.
                  Pointer events are captured on the window during the drag so
                  it keeps working when the cursor leaves the handle. */}
              <div
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize composer. Drag to resize, double-click to reset."
                tabIndex={0}
                onPointerDown={startComposerResize}
                onDoubleClick={resetComposerHeight}
                onPointerEnter={() => setGripHovered(true)}
                onPointerLeave={() => setGripHovered(false)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                    e.preventDefault();
                    nudgeComposerHeight(e.key === "ArrowUp" ? (e.shiftKey ? 48 : 16) : (e.shiftKey ? -48 : -16));
                  }
                }}
                title="Drag to resize · double-click to reset"
                className={cn(
                  "absolute inset-x-0 top-0 z-10 flex h-2.5 cursor-ns-resize touch-none items-center justify-center transition-colors",
                  isResizingComposer ? "bg-accent/20" : "hover:bg-surface-soft",
                )}
              >
                <div
                  className={cn(
                    "h-1 w-10 rounded-full transition-colors",
                    isResizingComposer ? "bg-accent" : "bg-slate-600",
                  )}
                />
              </div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,.pdf,.docx,.odt,.odp,.pptx,.txt,.md,.csv,.json,.xml,.rtf"
                className="hidden"
                aria-label="Attach files"
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  if (files.length) void uploadFiles(files);
                }}
              />

              {pendingAttachments.length > 0 && (
                <div ref={composerAttachmentsRef} className="flex max-h-[40%] shrink-0 flex-wrap gap-1.5 overflow-y-auto border-b border-line px-2.5 pt-2 pb-2">
                  {pendingAttachments.map((a) => {
                    const Icon = a.kind === "image" ? FileImage : a.kind === "pdf" ? FileText : File;
                    return (
                      <div
                        key={a.id}
                        className="inline-flex items-center gap-1.5 border border-line bg-surface-soft px-2 py-1 text-[11px] text-slate-200"
                      >
                        <Icon className="h-3 w-3 text-accent" />
                        <span className="max-w-[200px] truncate" title={a.fileName}>{a.fileName}</span>
                        <span className="font-mono text-[10px] text-slate-500">{formatBytes(a.size)}</span>
                        <button
                          type="button"
                          onClick={() => setPendingAttachments((p) => p.filter((x) => x.id !== a.id))}
                          className="p-0.5 text-slate-500 transition hover:bg-surface-raised hover:text-white"
                          aria-label={`Remove ${a.fileName}`}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <textarea
                value={messageInput}
                onChange={(e) => setMessageInput(e.target.value)}
                disabled={desktopOwned}
                aria-label="Message composer"
                onPaste={(e) => {
                  // Allow pasting images directly into the composer (mirrors the
                  // drag-and-drop path). Text-only pastes fall through to the
                  // default so caret/copy-paste keeps working.
                  const items = e.clipboardData?.items;
                  if (!items) return;
                  const imageFiles: File[] = [];
                  for (const item of Array.from(items)) {
                    if (item.kind === "file" && item.type.startsWith("image/")) {
                      const file = item.getAsFile();
                      if (file) imageFiles.push(file);
                    }
                  }
                  if (imageFiles.length) {
                    e.preventDefault();
                    // Give pasted images a friendly filename when the clipboard
                    // doesn't carry one (common for screenshots). Use window.File so
                    // the lucide `File` icon import doesn't shadow the DOM ctor.
                    const DomFile = window.File;
                    const named = imageFiles.map((f, i) =>
                      f.name && /\.\w{2,5}$/.test(f.name)
                        ? f
                        : new DomFile([f], `pasted-${Date.now()}-${i + 1}.${f.type.split("/")[1] ?? "png"}`, {
                            type: f.type,
                          }),
                    );
                    void uploadFiles(named);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void sendMessage();
                  }
                }}
                ref={composerTextareaRef}
                placeholder={
                  desktopOwned
                    ? "Read-only: return this chat from your desktop app to continue on the web."
                    : agent.isAgentMode
                      ? "Ask the agent to create documents, analyze files, write code, search the web..."
                      : "Ask anything, or drop/paste images/docs/PDFs here. Enter sends, Shift+Enter newline."
                }
                className={cn(
                  "min-h-0 w-full flex-1 resize-none bg-transparent px-3 pb-2 pt-3.5 text-sm leading-relaxed text-slate-100 outline-none placeholder:text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 sm:text-base",
                  composerAutoGrow && composerAtMax && "overflow-y-auto",
                )}
              />
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-2.5 py-1.5">
                <div className="flex items-center gap-2 font-mono text-[10px] text-slate-500">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploadingAttachments || pendingAttachments.length >= 40}
                    title={
                      pendingAttachments.length >= 40
                        ? "Attachment limit reached (40 files)"
                        : uploadingAttachments
                          ? "Uploading…"
                          : "Attach files"
                    }
                    className="inline-flex items-center gap-1.5 border border-line bg-surface-soft px-2 py-1 text-[11px] text-slate-300 transition hover:border-line-strong hover:text-white disabled:opacity-50"
                  >
                    {uploadingAttachments ? <Loader2 className="mt-px h-3 w-3 animate-spin" /> : <Paperclip className="mt-px h-3 w-3" />}
                    Attach
                  </button>
                  <button
                    type="button"
                    onClick={toggleComposerAutoGrow}
                    aria-pressed={composerAutoGrow}
                    title={
                      composerAutoGrow
                        ? "Auto-grow on — composer follows your text (up to the max), then scrolls. Click to switch to a fixed height."
                        : "Auto-grow off — fixed height. Click to let the composer grow with your text (up to the max)."
                    }
                    className={cn(
                      "inline-flex items-center gap-1.5 border px-2 py-1 text-[11px] transition",
                      composerAutoGrow
                        ? "border-accent/50 bg-accent-dim/25 text-accent"
                        : "border-line bg-surface-soft text-slate-300 hover:border-line-strong hover:text-white",
                    )}
                  >
                    <UnfoldVertical className="mt-px h-3 w-3" />
                    Grow
                  </button>
                  <span className="hidden sm:inline">
                    {agent.isAgentMode ? "agent mode" : "tools deactivated"} · 30-day encrypted files
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      if (runInProgress) {
                        if (agent.isAgentMode) {
                          // Keep the SSE connection open so the server's
                          // terminal event settles the timeline and button
                          // state; aborting the client fetch here was what
                          // made Stop feel glitchy. A safety timer releases a
                          // hung connection if the server never settles.
                          const stopSessionId =
                            stream.getActiveSessionId() ?? agent.agentSession?.id ?? undefined;
                          void agent.stopAgent(undefined, stopSessionId);
                          if (stopSessionId) {
                            window.setTimeout(() => {
                              if (stream.getActiveSessionId() === stopSessionId) stream.cancel();
                            }, 12_000);
                          }
                        } else {
                          stream.cancel();
                        }
                        return;
                      }
                      void sendMessage();
                    }}
                    disabled={agent.stopping || (!runInProgress && !canSubmit)}
                    aria-label={
                      agent.stopping
                        ? "Stopping"
                        : runInProgress
                          ? "Stop"
                          : agent.isAgentMode
                            ? "Run Agent"
                            : "Send"
                    }
                    title={
                      agent.stopping
                        ? "Stopping the agent…"
                        : runInProgress
                          ? "Stop"
                          : agent.isAgentMode
                            ? "Run Agent"
                            : "Send"
                    }
                    className={cn(
                      "pressable inline-flex h-8 items-center gap-1.5 border px-3 font-mono text-[11px] font-semibold uppercase tracking-wide transition disabled:cursor-not-allowed disabled:opacity-50",
                      runInProgress
                        ? "border-danger/60 bg-danger/15 text-danger hover:bg-danger/25"
                        : "border-accent bg-accent text-[#04121a] hover:bg-accent/90",
                    )}
                  >
                    {agent.stopping ? (
                      <>
                        <Loader2 className="mt-px h-3.5 w-3.5 animate-spin" />
                        Stopping…
                      </>
                    ) : runInProgress ? (
                      <>
                        <Square className="mt-px h-3 w-3 fill-current" />
                        Stop
                      </>
                    ) : agent.isAgentMode ? (
                      <>
                        <Bot className="mt-px h-3.5 w-3.5" />
                        Run Agent
                      </>
                    ) : (
                      <>
                        <CornerDownLeft className="mt-px h-3.5 w-3.5" />
                        Send
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>

            {stream.error && (
              <div className="mt-2 flex flex-wrap items-center gap-2 border border-danger/40 bg-danger/10 px-3 py-2">
                <span className="min-w-0 flex-1 font-mono text-xs text-danger">{stream.error}</span>
                {stream.errorCanRetry && (
                  <button
                    type="button"
                    onClick={() => {
                      agent.clearStopping();
                      stream.retry({
                        characterPath: isCharacterMode
                          ? characterSheet.selectedPath ?? undefined
                          : undefined,
                      });
                    }}
                    className="shrink-0 border border-danger/40 bg-danger/10 px-2 py-1 font-mono text-[10px] uppercase tracking-wide text-danger transition hover:bg-danger/20"
                  >
                    Retry
                  </button>
                )}
              </div>
            )}
          </div>

          {/* File preview (agent) */}
          {agentFilePreview && agent.agentSession && (
            <FilePreviewDialog
              file={agentFilePreview}
              sessionId={agent.agentSession.id}
              onClose={() => setAgentFilePreview(null)}
            />
          )}

          {/* Character section editor overlay */}
          {characterEdit &&
            agent.agentSession &&
            characterEdit.sessionId === agent.agentSession.id &&
            characterSheet.card &&
            activeCharacterSection && (
              <SectionEditorOverlay
                sessionId={agent.agentSession.id}
                filePath={characterEdit.filePath}
                cardName={characterSheet.card.name}
                sections={characterSections}
                section={activeCharacterSection}
                onSelectSection={(sectionId) =>
                  setCharacterEdit((prev) => (prev ? { ...prev, sectionId } : prev))
                }
                onClose={() => setCharacterEdit(null)}
                onSaved={(card, health) => {
                  characterSheet.applySavedCard(characterEdit.filePath, card, health);
                  setCharacterRefreshKey((k) => k + 1);
                }}
              />
            )}
        </main>

        {/* ── Right: agent sidebar ───────────────────────────────────────── */}
        {showRightRail && rightRailOpen && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize agent panel. Drag to resize, double-click to reset."
            tabIndex={0}
            onPointerDown={startAgentWidthResize}
            onDoubleClick={resetAgentSidebarWidth}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                const step = e.shiftKey ? 48 : 16;
                const next = clampWidth(
                  (agentWidthDrag ?? agentSidebarWidth) + (e.key === "ArrowLeft" ? step : -step),
                  AGENT_SIDEBAR_MIN_WIDTH,
                  AGENT_SIDEBAR_MAX_WIDTH,
                  window.innerWidth,
                );
                agentSidebarWidthPref.write(String(next));
              }
            }}
            title="Drag to resize · double-click to reset"
            className={cn(
              "relative z-10 hidden w-1.5 -mr-0.5 cursor-ew-resize touch-none self-stretch transition-colors xl:block",
              isResizingAgentWidth ? "bg-accent/20" : "hover:bg-accent/10",
            )}
          >
            <div
              className={cn(
                "absolute left-1/2 top-1/2 h-10 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors",
                isResizingAgentWidth ? "bg-agent" : "bg-slate-600",
              )}
            />
          </div>
        )}
        {showRightRail && agent.agentSession && (
          <div className="hidden xl:block">
            {isCharacterMode ? (
              <CharacterRail
                sessionId={agent.agentSession.id}
                sheet={characterSheet}
                activeSectionId={
                  characterEdit &&
                  agent.agentSession &&
                  characterEdit.sessionId === agent.agentSession.id
                    ? characterEdit.sectionId
                    : null
                }
                onEditSection={(section) => {
                  if (!agent.agentSession || !characterSheet.selectedPath) return;
                  setCharacterEdit({
                    sessionId: agent.agentSession.id,
                    filePath: characterSheet.selectedPath,
                    sectionId: section.id,
                  });
                }}
                onPreviewFile={(f) => setAgentFilePreview(f)}
                report={characterReport?.report ?? null}
                onDismissReport={() => setCharacterReport(null)}
              />
            ) : (
              <AgentSidebar
                open={agent.sidebarOpen}
                width={agentWidthDrag ?? agentSidebarWidth}
                onToggle={agent.sidebarOpen ? agent.closeSidebar : agent.openSidebar}
                activeTab={agent.activeTab}
                onSetTab={agent.setActiveTab}
                sessionId={agent.agentSession.id}
                artifacts={agent.artifacts}
                plan={agent.plan}
                isExecuting={agent.isExecuting}
                terminalEntries={agent.terminalEntries}
                onClearTerminal={agent.clearTerminal}
                onPreviewFile={(f) => setAgentFilePreview(f)}
              />
            )}
          </div>
        )}
      </div>

      {/* Mobile agent sidebar drawer: the right rail is grid-only above xl, so
          on phones/tablets we surface it as a slide-in overlay instead. */}
      {showRightRail && agent.agentSession && mobileAgentSidebarOpen && (
        <div className="animate-overlay-in fixed inset-0 z-50 flex justify-end xl:hidden">
          <div
            className="absolute inset-0 bg-background/70 backdrop-blur-sm"
            onClick={() => setMobileAgentSidebarOpen(false)}
          />
          <div className="animate-panel-in relative h-full w-[88vw] max-w-[380px] border-l border-line-strong bg-surface">
            <div className="flex items-center justify-between border-b border-line px-3 py-2">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-agent">
                {isCharacterMode ? "Character" : "Agent Panel"}
              </span>
              <button
                onClick={() => setMobileAgentSidebarOpen(false)}
                className="rounded-sm border border-line bg-surface-soft p-1.5 text-slate-400 transition hover:text-white"
                aria-label="Close agent panel"
              >
                <X className="mt-px h-4 w-4" />
              </button>
            </div>
            <div className="h-[calc(100%-41px)]">
              {isCharacterMode ? (
                <CharacterRail
                  sessionId={agent.agentSession.id}
                  sheet={characterSheet}
                  activeSectionId={
                    characterEdit &&
                    agent.agentSession &&
                    characterEdit.sessionId === agent.agentSession.id
                      ? characterEdit.sectionId
                      : null
                  }
                  onEditSection={(section) => {
                    if (!agent.agentSession || !characterSheet.selectedPath) return;
                    setCharacterEdit({
                      sessionId: agent.agentSession.id,
                      filePath: characterSheet.selectedPath,
                      sectionId: section.id,
                    });
                  }}
                  onPreviewFile={(f) => {
                    setAgentFilePreview(f);
                  }}
                  report={characterReport?.report ?? null}
                  onDismissReport={() => setCharacterReport(null)}
                />
              ) : (
                <AgentSidebar
                  open
                  onToggle={() => setMobileAgentSidebarOpen(false)}
                  activeTab={agent.activeTab}
                  onSetTab={agent.setActiveTab}
                  sessionId={agent.agentSession.id}
                  artifacts={agent.artifacts}
                  plan={agent.plan}
                  isExecuting={agent.isExecuting}
                  terminalEntries={agent.terminalEntries}
                  onClearTerminal={agent.clearTerminal}
                  onPreviewFile={(f) => { setAgentFilePreview(f); }}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {/* Connected devices (native apps + browser sessions) */}
      <ConnectedDevicesModal
        open={devicesModalOpen}
        onClose={() => setDevicesModalOpen(false)}
      />

      {/* Attachment preview (user uploads) */}
      {previewAttachment && (
        <AttachmentPreviewDialog
          attachment={previewAttachment}
          onClose={() => setPreviewAttachment(null)}
        />
      )}

      {/* Custom Agents management modal */}
      {agentsModalOpen && (
        <CustomAgentsModal
          models={models}
          providerMeta={providerMeta}
          defaultModelId={defaultModelId}
          agents={customAgents}
          isAdmin={me?.isAdmin ?? false}
          onChange={reloadAgents}
          onClose={() => setAgentsModalOpen(false)}
        />
      )}
    </div>
  );
}

// ── Character rail (files on top, sections on the bottom) ────────────────────

function CharacterRail({
  sessionId,
  sheet,
  activeSectionId,
  onEditSection,
  onPreviewFile,
  report,
  onDismissReport,
}: {
  sessionId: string;
  sheet: ReturnType<typeof useCharacterSheet>;
  activeSectionId: string | null;
  onEditSection: (section: CharacterSection) => void;
  onPreviewFile: (file: { path: string; name: string; mimeType: string }) => void;
  report?: CharacterChangeReport | null;
  onDismissReport?: () => void;
}) {
  return (
    <div className="flex h-full w-full flex-col border-l border-line bg-surface">
      <div className="flex h-1/2 min-h-0 flex-col border-b border-line">
        <AgentFileExplorer sessionId={sessionId} onPreview={onPreviewFile} />
      </div>
      <div className="flex h-1/2 min-h-0 flex-col">
        <CharacterPanel
          sheet={sheet}
          activeSectionId={activeSectionId}
          onEditSection={onEditSection}
          report={report}
          onDismissReport={onDismissReport}
        />
      </div>
    </div>
  );
}

// ── File preview dialog (agent) ──────────────────────────────────────────────

function FilePreviewDialog({
  file,
  sessionId,
  onClose,
}: {
  file: { path: string; name: string; mimeType: string };
  sessionId: string;
  onClose: () => void;
}) {
  const dialogRef = useFocusTrap<HTMLDivElement>(true);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const url = `/api/agent/sessions/${sessionId}/files/download?path=${encodeURIComponent(file.path)}&preview=1`;
  const downloadUrl = `/api/agent/sessions/${sessionId}/files/download?path=${encodeURIComponent(file.path)}`;

  const mime = file.mimeType.toLowerCase();
  // SVG is markup: render it as text, never as an <img>/inline document.
  const isImage = mime.startsWith("image/") && mime !== "image/svg+xml";
  const isPdf = mime === "application/pdf";
  const isMarkdown = mime === "text/markdown" || mime.endsWith("/x-markdown") || /\.mdx?$/i.test(file.name);
  const isText =
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime.includes("javascript") ||
    mime.includes("xml") ||
    mime.includes("x-python") ||
    mime.includes("typescript") ||
    /\.(md|mdx|json|js|mjs|cjs|ts|tsx|jsx|py|css|scss|sh|yaml|yml|toml|ini|env|sql|xml|svg)$/i.test(file.name);
  const isAudio = mime.startsWith("audio/");
  const isVideo = mime.startsWith("video/");

  const [textContent, setTextContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(isText || isMarkdown);

  useEffect(() => {
    if (!(isText || isMarkdown)) return;
    let active = true;
    const run = async () => {
      try {
        const res = await fetch(url);
        if (!active) return;
        if (res.ok) setTextContent(await res.text());
      } catch {
        /* ignore */
      } finally {
        if (active) setLoading(false);
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, [url, isText, isMarkdown]);

  return (
    <div
      className="animate-overlay-in absolute inset-0 z-50 flex items-center justify-center bg-background/85 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={file.name}
        className="animate-drawer-in max-h-[92vh] w-full max-w-4xl overflow-hidden border border-line-strong bg-surface"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
          <div className="min-w-0">
            <div className="truncate text-sm font-medium text-slate-100">{file.name}</div>
            <div className="font-mono text-[11px] text-slate-500">{file.mimeType}</div>
          </div>
          <div className="flex items-center gap-2">
            <a
              href={downloadUrl}
              download
              className="inline-flex items-center border border-accent/50 bg-accent-dim/25 px-2.5 py-1 font-mono text-[11px] text-accent transition hover:bg-accent-dim/40"
            >
              <Download className="mr-1.5 mt-px h-3 w-3" />
              Download
            </a>
            <button
              type="button"
              onClick={onClose}
              className="border border-line bg-surface-soft p-1.5 text-slate-400 transition hover:text-white"
            >
              <X className="mt-px h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="max-h-[calc(92vh-64px)] overflow-auto bg-background p-3">
          {isImage ? (
            // eslint-disable-next-line @next/next/no-img-element -- blob/object URLs (uploaded file previews) can't use next/image's optimizer
            <img src={url} alt={file.name} className="mx-auto max-h-[78vh] w-auto max-w-full" />
          ) : isPdf ? (
            <iframe src={url} className="h-[78vh] w-full border border-line bg-white" title={file.name} />
          ) : isText || isMarkdown ? (
            loading ? (
              <div className="flex justify-center py-8">
                <Loader2 className="mt-px h-5 w-5 animate-spin text-slate-600" />
              </div>
            ) : (
              <div className="text-sm leading-relaxed text-slate-200">
                {isMarkdown ? (
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm, remarkMath]}
                    rehypePlugins={REHYPE_PLUGINS_MATH}
                    components={{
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
                      blockquote: ({ children }) => (
                        <blockquote className="mb-1.5 border-l-2 border-accent/40 pl-2 italic text-slate-400">{children}</blockquote>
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
                          <code className="bg-surface-raised px-1 py-0.5 font-mono text-[11px] text-accent">{children}</code>
                        );
                      },
                    }}
                  >
                    {textContent ?? ""}
                  </ReactMarkdown>
                ) : (
                  <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-slate-300">{textContent}</pre>
                )}
              </div>
            )
          ) : isAudio ? (
            <div className="flex min-h-[240px] items-center justify-center">
              <audio src={url} controls className="w-full max-w-md" />
            </div>
          ) : isVideo ? (
            <div className="flex min-h-[240px] items-center justify-center">
              <video src={url} controls className="max-h-[78vh] max-w-full" />
            </div>
          ) : (
            <div className="flex min-h-[240px] flex-col items-center justify-center gap-3 text-center">
              <File className="mt-px h-10 w-10 text-accent" />
              <p className="max-w-lg text-sm text-slate-400">This file type cannot be previewed inline.</p>
              <a
                href={downloadUrl}
                download
                className="inline-flex items-center border border-accent/50 bg-accent-dim/25 px-3 py-1.5 font-mono text-xs text-accent transition hover:bg-accent-dim/40"
              >
                <Download className="mr-1.5 mt-px h-4 w-4" />
                Download
              </a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Attachment preview (user) ────────────────────────────────────────────────

function AttachmentPreviewDialog({
  attachment,
  onClose,
}: {
  attachment: MessageAttachmentRef;
  onClose: () => void;
}) {
  const dialogRef = useFocusTrap<HTMLDivElement>(true);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const url = `/api/uploads/${encodeURIComponent(attachment.id)}`;
  return (
    <div
      className="animate-overlay-in absolute inset-0 z-50 flex items-center justify-center bg-background/85 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={attachment.fileName}
        className="animate-drawer-in max-h-[92vh] w-full max-w-5xl overflow-hidden border border-line-strong bg-surface"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
          <div className="min-w-0">
            <div className="truncate text-sm font-medium text-slate-100">{attachment.fileName}</div>
            <div className="font-mono text-[11px] text-slate-500">
              {attachment.mimeType} • {formatBytes(attachment.size)}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="border border-line bg-surface-soft p-1.5 text-slate-400 transition hover:text-white"
          >
            <X className="mt-px h-4 w-4" />
          </button>
        </div>
        <div className="max-h-[calc(92vh-64px)] overflow-auto bg-background p-3">
          {attachment.kind === "image" ? (
            // eslint-disable-next-line @next/next/no-img-element -- blob/object URLs (uploaded attachment previews) can't use next/image's optimizer
            <img src={url} alt={attachment.fileName} className="mx-auto max-h-[78vh] w-auto max-w-full" />
          ) : attachment.kind === "pdf" ? (
            <iframe src={url} className="h-[78vh] w-full border border-line bg-white" title={attachment.fileName} />
          ) : (
            <div className="flex min-h-[240px] flex-col items-center justify-center gap-3 text-center">
            <File className="mt-px h-10 w-10 text-accent" />
            <p className="max-w-lg text-sm text-slate-400">This file type cannot be previewed inline.</p>
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center border border-accent/50 bg-accent-dim/25 px-3 py-1.5 font-mono text-xs text-accent transition hover:bg-accent-dim/40"
            >
              Open file
              </a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
/**
 * Translate a useChatStream SSE event into the shape the agent sidebar's
 * handleSseEvent expects. The stream uses `replay_tool_*` for events that
 * arrive from the re-attach endpoint, and `tool_start`/`tool_output`/
 * `tool_done` for live events. The sidebar hook only knows the live names,
 * so we map the replay ones back to the live names (the data shape is
 * identical, only the event name differs).
 */
function forwardAgentEvent(
  event: string,
  data: Record<string, unknown>,
): { event: string; data: Record<string, unknown> } | null {
  switch (event) {
    case "replay_tool_start":
      return { event: "tool_start", data };
    case "replay_tool_output":
      return { event: "tool_output", data };
    case "replay_tool_done":
      return { event: "tool_done", data };
    // Live tool events arrive with the same name+shape the sidebar hook
    // expects, so forward them unchanged. Without these the default returns
    // null and the agent sidebar terminal stays empty during a fresh send.
    case "tool_start":
      return { event: "tool_start", data };
    case "tool_output":
      return { event: "tool_output", data };
    case "tool_done":
      return { event: "tool_done", data };
    case "status":
      return { event: "status", data };
    // The early `session` event carries the id of the run the server just
    // started. Forwarding it lets the agent hook resolve the session id before
    // any ask_user question can be answered (a fresh chat has no session yet).
    case "session":
      return { event: "session", data };
    case "error":
      return { event: "error", data };
    // `artifact` events are emitted by the orchestrator as files are created,
    // and the terminal `done` event carries a full artifacts[] array. Without
    // forwarding these, the Artifacts panel stays empty until a page refresh.
    case "artifact":
      return { event: "artifact", data };
    case "done":
      return { event: "done", data };
    // Working-plan updates (`plan_update`) are forwarded so the Plan panel
    // updates live during a run instead of only on page refresh.
    case "plan_update":
      return { event: "plan_update", data };
    // Run-time budget + budget-exceeded events are forwarded so the progress
    // bar shows the wall-clock budget and the terminal surfaces an exceeded
    // notice (previously dropped — the sidebar never saw them).
    case "run_budget":
      return { event: "run_budget", data };
    case "budget_exceeded":
      return { event: "budget_exceeded", data };
    // ask_user: forward the question so the sidebar hook tracks it, and so the
    // answer card can render (and survive a refresh via the session poll).
    case "question":
      return { event: "question", data };
    case "question_resolved":
      return { event: "question_resolved", data };
    default:
      return null;
  }
}

// ── Model select (searchable, provider-aware) ────────────────────────────────
// Reusable dropdown used where a bare model id must be chosen outside the main
// chat toolbar (currently the Custom Agents modal). Mirrors the chat picker:
// search, provider grouping, capability badges, price hints.
function ModelSelect({
  models,
  providerMeta,
  value,
  onChange,
  disabled,
}: {
  models: ModelInfo[];
  providerMeta: ProviderMeta[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const selected = useMemo(() => models.find((m) => m.id === value), [models, value]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) => m.id.toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q),
    );
  }, [search, models]);

  const sections = useMemo(
    () => groupModelsByProvider(filtered, providerMeta),
    [filtered, providerMeta],
  );

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  // Focus the search box when the panel opens.
  useEffect(() => {
    if (open) requestAnimationFrame(() => searchRef.current?.focus());
  }, [open]);

  const selectedLabel = selected ? (selected.name || selected.displayName) : value;
  const selectedProvider = selected ? providerLabelFor(selected.source, providerMeta) : "";

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) {
            e.preventDefault();
            // Don't let the modal's document-level Escape handler close the
            // whole editor (and discard the draft) while the dropdown is open.
            e.stopPropagation();
            setOpen(false);
          }
        }}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="Select model"
        className={cn(
          "flex w-full items-center gap-2 border bg-background px-2.5 py-1.5 text-left text-sm text-white outline-none transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1 disabled:opacity-50",
          open ? "border-agent/60" : "border-line hover:border-line-strong",
        )}
      >
        <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
          {selectedLabel || "no models configured"}
        </span>
        {selectedProvider && (
          <span
            className="shrink-0 border border-line bg-surface-soft px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wide text-slate-400"
            title={`Provider: ${selectedProvider}`}
          >
            {selectedProvider}
          </span>
        )}
        <ChevronDown className={cn("h-3.5 w-3.5 shrink-0 text-slate-500 transition", open && "rotate-180")} />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label="Models"
          className="animate-menu-in absolute left-0 right-0 z-50 mt-1 border border-line-strong bg-surface shadow-2xl shadow-black/40"
        >
          <div className="flex items-center gap-1.5 border-b border-line px-2.5">
            <Search className="h-3 w-3 shrink-0 text-slate-500" />
            <input
              ref={searchRef}
              type="text"
              role="searchbox"
              aria-label="Search models"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  // Keep the modal's document-level Escape handler from closing
                  // the editor and losing the in-progress draft.
                  e.stopPropagation();
                  setOpen(false);
                  setSearch("");
                }
              }}
              placeholder="search models…"
              className="w-full bg-transparent py-2 font-mono text-xs text-white outline-none placeholder:text-slate-600"
            />
          </div>
          <div className="max-h-[300px] overflow-y-auto p-1">
            {sections.map((section, sectionIndex) => (
              <div key={section.source || "other"} className="mb-1">
                <div className="sticky top-0 z-10 flex items-center gap-1.5 bg-surface px-2.5 py-1.5 font-mono text-[9px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                  <span
                    className={cn(
                      "h-1.5 w-1.5",
                      PROVIDER_DOT_COLORS[sectionIndex % PROVIDER_DOT_COLORS.length],
                    )}
                  />
                  {section.label}
                  <span className="text-slate-600">· {section.models.length}</span>
                </div>
                {section.models.map((m) => (
                  <ModelOptionRow
                    key={m.id}
                    model={m}
                    variant="agent"
                    selected={m.id === value}
                    onSelect={() => {
                      onChange(m.id);
                      setOpen(false);
                      setSearch("");
                    }}
                  />
                ))}
              </div>
            ))}
            {sections.length === 0 && (
              <div className="px-3 py-4 text-center font-mono text-[11px] text-slate-600">no models found</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Custom Agents management modal ───────────────────────────────────────────

type DraftAgent = {
  id?: string;
  name: string;
  description: string;
  systemPrompt: string;
  model: string;
  agentMode: AgentMode;
  defaultFiles: UploadedAttachment[];
};

function emptyDraft(modelId: string): DraftAgent {
  return { name: "", description: "", systemPrompt: "", model: modelId, agentMode: "undefined", defaultFiles: [] };
}

function CustomAgentsModal({
  models,
  providerMeta,
  defaultModelId,
  agents,
  isAdmin,
  onChange,
  onClose,
}: {
  models: ModelInfo[];
  providerMeta: ProviderMeta[];
  defaultModelId: string;
  agents: CustomAgent[];
  isAdmin: boolean;
  onChange: () => Promise<CustomAgent[]>;
  onClose: () => void;
}) {
  const dialogRef = useFocusTrap<HTMLDivElement>(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useState<DraftAgent | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keep the latest draft in a ref so the Escape keydown handler can branch on
  // it WITHOUT depending on `draft` — depending on draft would re-run the
  // effect on every keystroke and refocus the dialog container, stealing focus
  // from the text input after one character.
  const draftRef = useRef<DraftAgent | null>(null);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  // Escape: close the editor if open, otherwise close the modal.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (draftRef.current) setDraft(null);
        else onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function uploadDefaultFiles(files: File[]) {
    if (!files.length || uploading) return;
    setUploading(true);
    try {
      const fd = new FormData();
      for (const f of files) fd.append("files", f, f.name);
      const res = await fetch("/api/uploads", { method: "POST", body: fd, headers: { "X-Requested-With": "ChatInterface" } });
      const j = (await res.json().catch(() => ({}))) as { attachments?: UploadedAttachment[]; error?: string };
      if (!res.ok) throw new Error(j.error ?? "Upload failed");
      setDraft((d) => (d ? { ...d, defaultFiles: [...d.defaultFiles, ...(j.attachments ?? [])].slice(0, 50) } : d));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function save() {
    if (!draft) return;
    if (!draft.name.trim()) {
      setError("Name is required.");
      return;
    }
    if (!draft.model.trim()) {
      setError("Model is required.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const payload = {
        name: draft.name,
        description: draft.description || null,
        systemPrompt: draft.systemPrompt,
        model: draft.model,
        agentMode: draft.agentMode,
        defaultAttachmentIds: draft.defaultFiles.map((f) => f.id),
      };
      if (draft.id) {
        await apiFetch(`/api/agents/${draft.id}`, { method: "PATCH", body: JSON.stringify(payload) });
      } else {
        await apiFetch("/api/agents", { method: "POST", body: JSON.stringify(payload) });
      }
      await onChange();
      setDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save agent.");
    } finally {
      setSaving(false);
    }
  }

  async function removeAgent(id: string) {
    try {
      await apiFetch(`/api/agents/${id}`, { method: "DELETE" });
      await onChange();
      setConfirmDeleteId(null);
      if (draft?.id === id) setDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete agent.");
    }
  }

  function startEdit(agent: CustomAgent) {
    setError(null);
    setDraft({
      id: agent.id,
      name: agent.name,
      description: agent.description ?? "",
      systemPrompt: agent.systemPrompt,
      model: agent.model,
      agentMode: isAdmin || agent.agentMode !== "character" ? agent.agentMode : "undefined",
      // We don't fetch the stored attachment metadata back (ids are enough for
      // persistence); show a count placeholder.
      defaultFiles: agent.defaultAttachmentIds.map((id, i) => ({
        id,
        fileName: `default file ${i + 1}`,
        mimeType: "application/octet-stream",
        size: 0,
        kind: "binary" as const,
        createdAt: new Date().toISOString(),
        expiresAt: new Date().toISOString(),
      })),
    });
  }

  return (
    <div
      className="animate-overlay-in fixed inset-0 z-50 flex items-center justify-center bg-background/85 p-4 backdrop-blur-sm"
      onClick={() => { if (!saving) onClose(); }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Custom agents"
        className="animate-drawer-in flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden border border-line-strong bg-surface"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-agent" />
            <span className="text-sm font-semibold text-white">Custom Agents</span>
            <span className="font-mono text-[11px] text-slate-500">{agents.length} saved</span>
          </div>
          <button
            onClick={onClose}
            className="border border-line bg-surface-soft p-1.5 text-slate-400 transition hover:text-white"
            aria-label="Close"
          >
            <X className="mt-px h-4 w-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
          {/* Agent list */}
          <div className={`overflow-y-auto border-line p-2 ${draft ? "hidden md:block md:w-56 md:shrink-0 md:border-r" : "w-full"}`}>
            <button
              onClick={() => { setError(null); setDraft(emptyDraft(defaultModelId || models[0]?.id || "")); }}
              className="mb-2 flex w-full items-center justify-center gap-1.5 border border-agent/40 bg-agent-dim/25 px-3 py-2 text-xs font-medium text-agent transition hover:bg-agent-dim/40"
            >
              <Plus className="mt-px h-3.5 w-3.5" />
              New agent
            </button>
            {agents.length === 0 && (
              <p className="px-1 py-6 text-center font-mono text-[11px] text-slate-500">
                No agents yet. Create one to give it extra instructions, default files, and a model.
              </p>
            )}
            <div className="space-y-0.5">
              {agents.map((a) => (
                <div
                  key={a.id}
                  className={cn(
                    "group border-l-2 px-2 py-1.5 transition",
                    draft?.id === a.id ? "border-agent bg-agent-dim/25" : "border-transparent hover:bg-surface-soft",
                  )}
                >
                  <button
                    onClick={() => startEdit(a)}
                    className="block w-full text-left"
                  >
                    <div className="truncate text-sm text-white">{a.name}</div>
                    <div className="truncate font-mono text-[10px] text-slate-500">{a.model}</div>
                  </button>
                  {confirmDeleteId === a.id ? (
                    <div className="mt-1 flex items-center gap-1">
                      <button onClick={() => void removeAgent(a.id)} className="bg-danger/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">Delete</button>
                      <button onClick={() => setConfirmDeleteId(null)} className="font-mono text-[10px] text-slate-500">Cancel</button>
                    </div>
                  ) : (
                    <div className="mt-1 flex items-center gap-1 opacity-0 transition group-hover:opacity-100">
                      <button onClick={() => startEdit(a)} className="text-slate-500 hover:text-white" title="Edit"><Pencil className="h-3 w-3" /></button>
                      <button onClick={() => setConfirmDeleteId(a.id)} className="text-danger/80 hover:text-danger" title="Delete"><Trash2 className="h-3 w-3" /></button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Editor */}
          {draft ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
              <div className="mb-3 flex items-center justify-between">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">
                  {draft.id ? "Edit agent" : "New agent"}
                </span>
                <button onClick={() => setDraft(null)} className="font-mono text-[11px] text-slate-500 hover:text-slate-300">← back to list</button>
              </div>

              <label className="mb-1 block font-mono text-[11px] text-slate-500">Name</label>
              <input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="e.g. Code Reviewer"
                maxLength={80}
                className="mb-3 w-full border border-line bg-background px-2.5 py-1.5 text-sm text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1 sm:text-base"
                disabled={saving}
              />

              <label className="mb-1 block font-mono text-[11px] text-slate-500">Description (optional)</label>
              <input
                value={draft.description}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                placeholder="Short note shown only to you"
                maxLength={500}
                className="mb-3 w-full border border-line bg-background px-2.5 py-1.5 text-sm text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1 sm:text-base"
                disabled={saving}
              />

              <label className="mb-1 block font-mono text-[11px] text-slate-500">Model</label>
              <div className="mb-3">
                <ModelSelect
                  models={models}
                  providerMeta={providerMeta}
                  value={draft.model}
                  onChange={(id) => setDraft({ ...draft, model: id })}
                  disabled={saving}
                />
              </div>

              <label className="mb-1 block font-mono text-[11px] text-slate-500">Agent Mode</label>
              <select
                value={draft.agentMode}
                onChange={(e) => setDraft({ ...draft, agentMode: e.target.value as AgentMode })}
                disabled={saving}
                className="mb-1 w-full cursor-pointer border border-line bg-background px-2.5 py-1.5 text-sm text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1 sm:text-base"
              >
                <option className="bg-surface" value="undefined">Undefined (choose live)</option>
                <option className="bg-surface" value="chat">Chat (classical, non-agent)</option>
                <option className="bg-surface" value="agent">Agent</option>
                {isAdmin && (
                  <option className="bg-surface" value="character">Character</option>
                )}
              </select>
              <p className="mb-3 text-[11px] text-slate-500">
                {draft.agentMode === "character"
                  ? "Character opens the character-builder workspace (sheets in output/, section editor, lorebooks)."
                  : "Undefined lets the user toggle agent mode live; Chat/Agent force the mode for every chat using this agent."}
              </p>

              <label className="mb-1 block font-mono text-[11px] text-slate-500">Extra instructions</label>
              <textarea
                value={draft.systemPrompt}
                onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })}
                placeholder="Extra system-prompt instructions applied to every chat using this agent. e.g. 'You are a senior security researcher. Answer with exploit-grade detail…'"
                rows={6}
                className="mb-3 w-full resize-y border border-line bg-background px-2.5 py-1.5 text-sm text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-agent focus-visible:outline-offset-1 sm:text-base"
                disabled={saving}
              />

              <label className="mb-1 block font-mono text-[11px] text-slate-500">Default files (auto-included in context)</label>
              <p className="mb-2 text-[11px] text-slate-500">
                Text and image files are inlined directly into the model context. Other file types are staged via the normal attachment pipeline.
              </p>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,.pdf,.docx,.odt,.odp,.pptx,.txt,.md,.csv,.json,.xml,.rtf"
                className="hidden"
                onChange={(e) => { const files = Array.from(e.target.files ?? []); if (files.length) void uploadDefaultFiles(files); }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading || saving}
                className="inline-flex items-center gap-1.5 border border-line bg-surface-soft px-2.5 py-1.5 text-[11px] text-slate-300 transition hover:border-line-strong hover:text-white disabled:opacity-50"
              >
                {uploading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Paperclip className="h-3 w-3" />}
                Add default file
              </button>
              {draft.defaultFiles.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {draft.defaultFiles.map((f, i) => {
                    const Icon = f.kind === "image" ? FileImage : FileText;
                    return (
                      <div key={f.id ?? i} className="inline-flex items-center gap-1.5 border border-line bg-surface-soft px-2 py-1 text-[11px] text-slate-200">
                        <Icon className="h-3 w-3 text-accent" />
                        <span className="max-w-[140px] truncate">{f.fileName}</span>
                        <button
                          type="button"
                          onClick={() => setDraft({ ...draft, defaultFiles: draft.defaultFiles.filter((_, idx) => idx !== i) })}
                          className="text-slate-500 hover:text-white"
                          aria-label="Remove default file"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {error && (
                <div className="mt-3 border border-danger/40 bg-danger/10 px-3 py-2 font-mono text-xs text-danger">{error}</div>
              )}

              <div className="mt-4 flex items-center justify-end gap-2">
                <button
                  onClick={() => setDraft(null)}
                  disabled={saving}
                  className="border border-line bg-surface-soft px-3 py-1.5 font-mono text-[11px] text-slate-400 hover:border-line-strong hover:text-white"
                >
                  Cancel
                </button>
                <button
                  onClick={() => void save()}
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 border border-agent bg-agent px-3 py-1.5 font-mono text-[11px] font-semibold text-[#17102b] transition hover:bg-agent/90 disabled:opacity-50"
                >
                  {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                  {draft.id ? "Save changes" : "Create agent"}
                </button>
              </div>
            </div>
          ) : (
            <div className="hidden flex-1 items-center justify-center p-8 text-center font-mono text-xs text-slate-500 md:flex">
              Select an agent to edit, or create a new one.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

