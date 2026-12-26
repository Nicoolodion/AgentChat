export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startSessionCleanup } = await import("@/lib/auth");
    const { resetStuckSessions } = await import("@/lib/agent/runner-store");
    const { cleanupOldWorkspaces } = await import("@/lib/agent/workspace");
    const { cleanupExpiredBuckets } = await import("@/lib/rate-limit");

    startSessionCleanup();
    void resetStuckSessions().then((count) => {
      if (count > 0) {
        console.log(`[Startup] Reset ${count} stuck agent session(s)`);
      }
    });
    void cleanupOldWorkspaces().then((count) => {
      if (count > 0) {
        console.log(`[Startup] Cleaned up ${count} old workspace(s)`);
      }
    });
    void cleanupExpiredBuckets().then((count) => {
      if (count > 0) {
        console.log(`[Startup] Cleaned up ${count} expired rate limit bucket(s)`);
      }
    });

    // Native desktop housekeeping: durable event inbox retention, dead device
    // token rows, expired handoff transfers, stale staging workspaces and task
    // link rows. Also resume handoff continuations interrupted by a crash.
    const nativeHousekeeping = async () => {
      const [{ cleanupExpiredNativeEvents }, { cleanupNativeTokens }, { cleanupExpiredHandoffs }, { cleanupExpiredNativeTasks }, { cleanupStaleNativeStaging }] =
        await Promise.all([
          import("@/lib/native/events"),
          import("@/lib/native/device-auth"),
          import("@/lib/native/handoffs"),
          import("@/lib/native/cloud-tasks"),
          import("@/lib/native/staging"),
        ]);
      await Promise.all([
        cleanupExpiredNativeEvents().catch(() => 0),
        cleanupNativeTokens().catch(() => 0),
        cleanupExpiredHandoffs().catch(() => 0),
        cleanupExpiredNativeTasks().catch(() => 0),
      ]);
      await cleanupStaleNativeStaging().catch(() => 0);
    };
    void nativeHousekeeping();
    void import("@/lib/native/handoffs")
      .then(({ resumePendingHandoffContinuations }) => resumePendingHandoffContinuations())
      .then((count) => {
        if (count > 0) console.log(`[Startup] Resumed ${count} pending handoff continuation(s)`);
      })
      .catch(() => undefined);

    // Wire up the task-completion notify dispatcher (email + ntfy) so finished
    // mobile/email tasks dispatch their notifications.
    const { registerNotifyDispatcher } = await import("@/lib/notify");
    registerNotifyDispatcher();

    // Start the IMAP inbound poller (email-reply loop). Self-gating: if
    // MAIL_INBOUND_ENABLED=false or IMAP creds are absent, it stays idle.
    const { startMailboxPoller } = await import("@/lib/mailbox");
    startMailboxPoller();

    // Start the Matrix bot + task scheduler (Agent Matrix spec). Self-gating:
    // a no-op when MATRIX_HOMESERVER_URL is unset, so non-Matrix deployments are
    // unaffected. The bot registers the matrix agent tool + output sink itself.
    const { startMatrixBot } = await import("@/lib/matrix");
    void startMatrixBot().catch((err) => {
      console.error("[Startup] Matrix bot failed to start:", err);
    });

    setInterval(() => {
      void cleanupOldWorkspaces().catch(() => {});
    }, 24 * 60 * 60 * 1000);

    // Sweep expired rate-limit buckets hourly (they are otherwise only cleaned
    // at boot, so the table grows unbounded between restarts).
    setInterval(() => {
      void cleanupExpiredBuckets().catch(() => {});
    }, 60 * 60 * 1000);

    // Recover sessions stuck in thinking/executing (e.g. after a worker OOM-
    // kill) on a periodic interval, not only at boot. resetStuckSessions is
    // idempotent (only touches thinking/executing rows) so a short interval is
    // safe and also ensures their workspaces eventually get cleaned up.
    setInterval(() => {
      void resetStuckSessions().catch(() => {});
    }, 5 * 60 * 1000);

    // Native housekeeping hourly + handoff continuation retries every 5 min.
    setInterval(() => {
      void nativeHousekeeping().catch(() => undefined);
    }, 60 * 60 * 1000);
    setInterval(() => {
      void import("@/lib/native/handoffs")
        .then(({ resumePendingHandoffContinuations }) => resumePendingHandoffContinuations())
        .catch(() => undefined);
    }, 5 * 60 * 1000);
  }
}
