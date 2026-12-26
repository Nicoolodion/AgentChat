export type TaskSource = "mobile" | "email" | "desktop" | "native";

export type CreateTaskInput = {
  userId: string;
  userKey: Buffer;
  username: string;
  prompt: string;
  model?: string | null;
  source: TaskSource;
  emailAddress?: string | null;
  emailThreadId?: string | null;
  attachmentIds?: string[];
  /** Optional explicit chat title (defaults to the prompt preview). */
  title?: string | null;
  /** Chat.clientOrigin marker, e.g. "native_task" for desktop cloud tasks. */
  clientOrigin?: string | null;
};

export type CreateTaskResult = {
  taskId: string;
  chatId: string;
  agentSessionId: string;
  status: string;
};

const TASK_ACTIVE_STATUSES = ["queued", "running"];

export function isTaskActive(status: string): boolean {
  return TASK_ACTIVE_STATUSES.includes(status);
}
