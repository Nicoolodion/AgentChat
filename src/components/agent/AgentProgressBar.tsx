"use client";

export function AgentProgressBar({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <div className="absolute inset-x-0 top-0 z-10 h-0.5 bg-line">
      <div
        className="h-full"
        style={{
          background: "linear-gradient(90deg, #a78bfa, #6d28d9, #a78bfa)",
          backgroundSize: "200% 100%",
          animation: "shimmer 1.4s linear infinite",
        }}
      />
      <style jsx>{`
        @keyframes shimmer {
          0% { background-position: 200% 0; }
          100% { background-position: -200% 0; }
        }
      `}</style>
    </div>
  );
}
