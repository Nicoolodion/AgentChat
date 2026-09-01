"use client";

import { useEffect, useRef, useCallback } from "react";
import { FolderTree, Package, ListChecks, TerminalSquare, ChevronRight, ChevronLeft } from "lucide-react";
import { AgentFileExplorer } from "./AgentFileExplorer";
import { AgentArtifactsPanel } from "./AgentArtifactsPanel";
import { AgentPlanPanel } from "./AgentPlanPanel";
import { AgentTerminal } from "./AgentTerminal";
import type { AgentUIState, TerminalEntry } from "./use-agent";
import type { AgentArtifact } from "@/lib/agent/types";

export function AgentSidebar({
  open,
  width = 360,
  onToggle,
  activeTab,
  onSetTab,
  sessionId,
  artifacts,
  plan,
  isExecuting,
  terminalEntries,
  onClearTerminal,
  onPreviewFile,
}: {
  open: boolean;
  /** Panel width in px when expanded (resizable from the chat shell). */
  width?: number;
  onToggle: () => void;
  activeTab: AgentUIState["activeTab"];
  onSetTab: (tab: AgentUIState["activeTab"]) => void;
  sessionId: string;
  artifacts: AgentArtifact[];
  plan: { content: string; step: string } | null;
  isExecuting: boolean;
  terminalEntries: TerminalEntry[];
  onClearTerminal: () => void;
  onPreviewFile?: (file: { path: string; name: string; mimeType: string }) => void;
}) {
  // Keyboard: Escape only closes on mobile; desktop uses toggle button
  const touchStartX = useRef<number | null>(null);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape" && open) {
        // On very small screens treat Escape as close; elsewhere ignore
        if (window.innerWidth < 1024) {
          onToggle();
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onToggle]);

  // Swipe-to-open/close on mobile
  const onTouchStart = useCallback((e: React.TouchEvent) => {
    touchStartX.current = e.changedTouches[0].screenX;
  }, []);
  const onTouchEnd = useCallback((e: React.TouchEvent) => {
    if (touchStartX.current == null) return;
    const deltaX = e.changedTouches[0].screenX - touchStartX.current;
    if (!open && deltaX < -40) onToggle();
    if (open && deltaX > 40) onToggle();
    touchStartX.current = null;
  }, [open, onToggle]);

  const tabs = [
    { id: "files" as const, label: "Files", icon: FolderTree },
    { id: "plan" as const, label: "Plan", icon: ListChecks },
    { id: "artifacts" as const, label: "Artifacts", icon: Package },
    { id: "terminal" as const, label: "Terminal", icon: TerminalSquare },
  ];

  return (
    <aside
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      className="relative h-full transition-all duration-200 ease-in-out border-l border-line bg-surface overflow-hidden"
      style={{
        width: open ? width : 48,
        minWidth: open ? width : 48,
        maxWidth: open ? width : 48,
      }}
    >
      {/* Collapsed vertical strip */}
      {!open && (
        <div className="flex h-full w-12 flex-col items-center gap-3 py-4">
          <button
            onClick={onToggle}
            className="rounded-sm p-2.5 text-slate-500 transition hover:bg-surface-soft hover:text-white"
            title="Open agent panel"
            aria-label="Open agent panel"
          >
            <ChevronLeft className="mt-px h-4 w-4" />
          </button>

          {tabs.map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                onClick={() => {
                  onSetTab(tab.id);
                  onToggle();
                }}
                className={`rounded-sm p-2.5 transition ${activeTab === tab.id ? "text-agent bg-agent-dim/30" : "text-slate-600 hover:text-slate-300"}`}
                title={tab.label}
                aria-label={tab.label}
              >
                <Icon className="mt-px h-4 w-4" />
              </button>
            );
          })}
        </div>
      )}

      {/* Expanded panel */}
      <div
        className={`animate-panel-in absolute inset-0 flex flex-col transition-opacity duration-200 ${open ? "opacity-100" : "opacity-0 pointer-events-none"}`}
        style={{ width }}
      >
        {/* Tabs + collapse button */}
        <div className="flex items-center border-b border-line">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => onSetTab(tab.id)}
                className={`relative flex flex-1 items-center justify-center gap-1.5 px-3 py-2.5 font-mono text-[11px] font-medium transition ${isActive ? "text-agent" : "text-slate-500 hover:text-slate-300"}`}
              >
                <Icon className="mt-px h-3.5 w-3.5" />
                <span className="hidden sm:inline">{tab.label}</span>
                {isActive && (
                  <span className="absolute bottom-0 left-2 right-2 h-0.5 bg-agent" />
                )}
              </button>
            );
          })}
          <button
            onClick={onToggle}
            className="px-3 py-2.5 text-slate-500 transition hover:text-slate-300"
            title="Minimize panel"
            aria-label="Minimize panel"
          >
            <ChevronRight className="mt-px h-4 w-4" />
          </button>
        </div>

        {/* Content */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            {activeTab === "files" && (
              <AgentFileExplorer sessionId={sessionId} onPreview={onPreviewFile} />
            )}
            {activeTab === "plan" && (
              <AgentPlanPanel plan={plan} isExecuting={isExecuting} />
            )}
            {activeTab === "artifacts" && (
              <AgentArtifactsPanel artifacts={artifacts} sessionId={sessionId} />
            )}
            {activeTab === "terminal" && (
              <AgentTerminal entries={terminalEntries} isExecuting={isExecuting} onClear={onClearTerminal} />
            )}
          </div>
        </div>
      </div>

      {/* Slide-in backdrop for mobile (only when open) */}
      {open && (
        <div
          className="fixed inset-0 z-[-1] bg-background/50 backdrop-blur-sm transition-opacity duration-200 lg:hidden"
          onClick={onToggle}
          style={{ opacity: open ? 1 : 0 }}
        />
      )}
    </aside>
  );
}
