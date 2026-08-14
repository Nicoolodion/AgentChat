/**
 * Matrix integration — user-facing notifications for scheduled tasks (spec §9.3).
 *
 * `notifyUser: true` on a task means: even if the autonomous run posted its
 * result to a target room, also drop a short heads-up in the control/general
 * room so the operator notices it. Keeps autonomous runs non-spammy while still
 * surfacing completions. Uses the same registered output sink as the agent tool.
 */
import type { MatrixTask } from "./types";
import { getOutputSink } from "./output-sink";

export async function sendScheduledNotice(task: MatrixTask, content: string): Promise<void> {
  const out = getOutputSink();
  if (!out) return;
  const room = out.controlRoom() ?? task.targetRoom;
  if (!room) return;
  const preview = content.length > 240 ? `${content.slice(0, 240)}…` : content;
  const msg = `🔔 *Scheduled task completed:* **${task.name}** (\`${task.id}\`)\n\n${preview}`;
  await out.send(room, msg).catch(() => undefined);
}
