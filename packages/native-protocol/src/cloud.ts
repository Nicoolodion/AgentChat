/** Cloud tools, hidden staging workspace files, attachments and cloud tasks. */

export type NativeAttachmentRef = {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
  kind: "image" | "pdf" | "document" | "text" | "binary";
};

export type NativeAttachmentUploadResponse = NativeAttachmentRef & {
  createdAt: string;
  expiresAt: string;
  downloadUrl: string;
};

export type CloudToolSchema = {
  /** Prefixed with `cloud_` in Mixed mode. */
  name: string;
  /** Original server-side tool name without the prefix. */
  toolName: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Advisory grouping so the UI can badge/approval individual categories. */
  category:
    | "filesystem"
    | "code"
    | "documents"
    | "web"
    | "vision"
    | "email"
    | "staging"
    | "other";
  /** True for tools with external side effects (email, downloads, exec). */
  sideEffects: boolean;
  /** True when the scheduler may run multiple calls concurrently. */
  readOnly: boolean;
};

export type CloudToolsCatalogResponse = {
  tools: CloudToolSchema[];
  enabled: boolean;
  maxStagedFileBytes: number;
  maxStagedFiles: number;
  maxWorkspaceBytes: number;
};

export type CloudToolExecuteRequest = {
  /** The desktop-local chat id; maps to the hidden staging workspace. */
  localChatId: string;
  /** Tool name with or without the `cloud_` prefix. */
  tool: string;
  args: Record<string, unknown>;
  /** Optional model override for vision-backed tools; validated server-side. */
  model?: string;
  toolCallId?: string;
};

export type CloudToolExecuteResponse = {
  ok: boolean;
  result?: unknown;
  error?: string;
  stdout?: string;
  durationMs: number;
  /** Persisted tool-call id on the hidden staging session (audit link). */
  stagingToolCallId?: string;
  /** Newly produced artifacts/images (e.g. image_analyze screenshots). */
  artifacts?: Array<{
    fileName: string;
    mimeType: string;
    size: number;
    path: string;
  }>;
};

export type StagingFileEntry = {
  /** Workspace-relative POSIX path. */
  path: string;
  size: number;
  mimeType?: string;
  sha256?: string;
  modifiedAt?: string;
};

export type StagingManifestResponse = {
  localChatId: string;
  chatId: string | null;
  files: StagingFileEntry[];
  totalBytes: number;
  maxFiles: number;
  maxStagedFileBytes: number;
  maxWorkspaceBytes: number;
  updatedAt?: string;
};

export type CloudTaskCreateRequest = {
  parentLocalChatId: string;
  prompt: string;
  attachmentIds?: string[];
  model?: string;
  title?: string;
  wakeOnComplete?: boolean;
};

export type CloudTaskStatus =
  | "queued"
  | "running"
  | "done"
  | "error"
  | "suppressed"
  | "cancelled";

export type CloudTaskSummary = {
  id: string;
  title: string | null;
  status: CloudTaskStatus;
  parentLocalChatId: string;
  cloudChatId: string | null;
  agentSessionId: string | null;
  wakeOnComplete: boolean;
  createdAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  errorMessage?: string | null;
};

export type CloudTaskListResponse = {
  tasks: CloudTaskSummary[];
};

export type CloudTaskArtifact = {
  name: string;
  size: number;
  mimeType: string;
  downloadUrl: string;
};

export type CloudTaskResultResponse = {
  taskId: string;
  status: CloudTaskStatus;
  /** Desktop-local chat that launched the task (lets the client open it). */
  parentLocalChatId: string;
  cloudChatId: string | null;
  content?: string;
  reasoning?: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    cachedTokens?: number;
  };
  artifacts: CloudTaskArtifact[];
  errorMessage?: string | null;
  completedAt?: string | null;
};

export type CloudTaskCreateResponse = {
  task: CloudTaskSummary;
};
