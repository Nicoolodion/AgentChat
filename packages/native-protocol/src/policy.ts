/**
 * Admin-configurable desktop policy + native feature policy shapes.
 * Mirrors the `native` block persisted in data/settings.json.
 */

import type { RuntimeMode } from "./constants";

export const DESKTOP_POLICY_DEFAULTS = {
  allowFullAccess: true,
  allowMcp: true,
  allowSubagents: true,
  requireComputerUseGrant: true,
  allowCloudTasks: true,
  allowAgentInitiatedMigration: true,
  allowComputerUse: true,
  allowAutomaticContinuation: true,
  maxSubagentParallelism: 3,
} as const;

export type DesktopPolicy = {
  /** Ceiling only: local policy is enforced client-side. */
  allowFullAccess: boolean;
  allowMcp: boolean;
  allowSubagents: boolean;
  requireComputerUseGrant: boolean;
  allowCloudTasks: boolean;
  allowAgentInitiatedMigration: boolean;
  allowComputerUse: boolean;
  allowAutomaticContinuation: boolean;
  maxSubagentParallelism: number;
};

export type NativeInferenceSettings = {
  /** Max characters of request transcript accepted per inference call (0 = unlimited). */
  maxInputCharacters: number;
  /** Max number of messages per inference call. */
  maxMessages: number;
  /** Hard ceiling for max_tokens on an inference request. */
  maxOutputTokens: number;
  /** Requests per minute per device (0 = unlimited). */
  requestsPerMinutePerDevice: number;
  /** Daily token budget per user across all devices (0 = unlimited). */
  dailyTokenBudgetPerUser: number;
  /** Concurrent streaming inference requests per user. */
  maxConcurrentRequests: number;
};

export type NativeCloudToolsSettings = {
  enabled: boolean;
  maxStagedFileBytes: number;
  maxStagedFiles: number;
  maxWorkspaceBytes: number;
};

export type NativeCloudTasksSettings = {
  enabled: boolean;
  maxConcurrentPerUser: number;
  maxRunSeconds: number;
  maxAttachments: number;
  maxAttachmentBytes: number;
  allowModelOverride: boolean;
};

export type NativeHandoffSettings = {
  enabled: boolean;
  bidirectional: boolean;
  maxFiles: number;
  maxTotalBytes: number;
  transferTtlSeconds: number;
  allowAutomaticContinuation: boolean;
};

export type NativeSettings = {
  enabled: boolean;
  minAppVersion: string;
  protocolMin: number;
  allowedModes: RuntimeMode[];
  updateEndpoint: string;
  accessTokenTtlMinutes: number;
  refreshTokenTtlDays: number;
  maxDevicesPerUser: number;
  inference: NativeInferenceSettings;
  cloudTools: NativeCloudToolsSettings;
  cloudTasks: NativeCloudTasksSettings;
  handoff: NativeHandoffSettings;
  desktopPolicy: DesktopPolicy;
};

export const DEFAULT_NATIVE_SETTINGS: NativeSettings = {
  enabled: true,
  minAppVersion: "",
  protocolMin: 1,
  allowedModes: ["local", "mixed", "cloud"],
  updateEndpoint: "",
  accessTokenTtlMinutes: 60,
  refreshTokenTtlDays: 30,
  maxDevicesPerUser: 5,
  inference: {
    maxInputCharacters: 2_000_000,
    maxMessages: 200,
    maxOutputTokens: 32_768,
    requestsPerMinutePerDevice: 60,
    dailyTokenBudgetPerUser: 0,
    maxConcurrentRequests: 3,
  },
  cloudTools: {
    enabled: true,
    maxStagedFileBytes: 100 * 1024 * 1024,
    maxStagedFiles: 500,
    maxWorkspaceBytes: 1024 * 1024 * 1024,
  },
  cloudTasks: {
    enabled: true,
    maxConcurrentPerUser: 2,
    maxRunSeconds: 1800,
    maxAttachments: 40,
    maxAttachmentBytes: 100 * 1024 * 1024,
    allowModelOverride: true,
  },
  handoff: {
    enabled: true,
    bidirectional: true,
    maxFiles: 500,
    maxTotalBytes: 2 * 1024 * 1024 * 1024,
    transferTtlSeconds: 3600,
    allowAutomaticContinuation: true,
  },
  desktopPolicy: { ...DESKTOP_POLICY_DEFAULTS },
};
