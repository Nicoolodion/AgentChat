"use client";

export function AgentProgressBar({
  visible,
  step,
  progress,
}: {
  visible: boolean;
  step?: string | null;
  /** Optional 0..1 progress fraction (e.g. wall-clock run budget elapsed). */
  progress?: number | null;
}) {
  if (!visible) return null;
  const pct =
    typeof progress === "number" && Number.isFinite(progress)
      ? Math.max(0, Math.min(1, progress))
      : null;
  return (
    <div className="absolute inset-x-0 top-0 z-10">
      <div className="h-0.5 bg-line">
        {pct != null ? (
          <div
            className="h-full bg-gradient-to-r from-[#6d28d9] to-[#a78bfa] transition-[width] duration-500"
            style={{ width: `${Math.round(pct * 100)}%` }}
          />
        ) : (
          <div
            className="h-full"
            style={{
              background: "linear-gradient(90deg, #a78bfa, #6d28d9, #a78bfa)",
              backgroundSize: "200% 100%",
              animation: "shimmer 1.4s linear infinite",
            }}
          />
        )}
      </div>
      {step && (
        <div className="flex justify-center">
          <span className="mt-1 max-w-[80%] truncate rounded-full border border-agent/30 bg-agent-dim/25 px-2.5 py-0.5 font-mono text-[10px] text-agent">
            {step}
            {pct != null && (
              <span className="ml-1.5 text-agent/60">
                {Math.round(pct * 100)}%
              </span>
            )}
          </span>
        </div>
      )}
      <style jsx>{`
        @keyframes shimmer {
          0% { background-position: 200% 0; }
          100% { background-position: -200% 0; }
        }
      `}</style>
    </div>
  );
}
