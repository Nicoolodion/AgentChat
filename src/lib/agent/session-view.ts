/**
 * Client-safe projection of an AgentSession row.
 *
 * `workspacePath` is the absolute host path (e.g. /app/data/agent-workspaces/…)
 * used internally to locate a session's sandbox directory. It is never needed
 * by the UI and leaking it maps the deployment for an attacker, so every API
 * and SSE payload strips it here rather than relying on each route to remember.
 */
export function toClientSession<T extends { workspacePath?: unknown }>(
  session: T,
): Omit<T, "workspacePath"> {
  const client = { ...session };
  delete (client as { workspacePath?: unknown }).workspacePath;
  return client;
}
