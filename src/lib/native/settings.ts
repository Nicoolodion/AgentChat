/**
 * Native desktop app policy validation + derived capability helpers.
 *
 * Admin settings live in data/settings.json's `native` block (resolved by
 * app-settings.ts from built-in defaults). This module provides the strict
 * validation schema used by the admin PUT route and the capability/version
 * helpers shared by auth, bootstrap and SSE routes.
 */
import { z } from "zod";

import {
  DEFAULT_NATIVE_SETTINGS,
  NATIVE_PROTOCOL_VERSION,
  RUNTIME_MODES,
  type NativeCapabilities,
  type NativeSettings,
} from "@native-protocol";

const posInt = (max: number) => z.number().int().positive().max(max);
const nonNegInt = (max: number) => z.number().int().nonnegative().max(max);

const nativeInferenceSchema = z
  .object({
    maxInputCharacters: nonNegInt(50_000_000),
    maxMessages: posInt(10_000),
    maxOutputTokens: posInt(1_000_000),
    requestsPerMinutePerDevice: nonNegInt(100_000),
    dailyTokenBudgetPerUser: nonNegInt(10_000_000_000),
    maxConcurrentRequests: posInt(100),
  })
  .strict();

const nativeCloudToolsSchema = z
  .object({
    enabled: z.boolean(),
    maxStagedFileBytes: posInt(1024 * 1024 * 1024),
    maxStagedFiles: posInt(100_000),
    maxWorkspaceBytes: posInt(20 * 1024 * 1024 * 1024),
  })
  .strict();

const nativeCloudTasksSchema = z
  .object({
    enabled: z.boolean(),
    maxConcurrentPerUser: posInt(100),
    maxRunSeconds: posInt(86_400),
    maxAttachments: posInt(1_000),
    maxAttachmentBytes: posInt(1024 * 1024 * 1024),
    allowModelOverride: z.boolean(),
  })
  .strict();

const nativeHandoffSchema = z
  .object({
    enabled: z.boolean(),
    bidirectional: z.boolean(),
    maxFiles: posInt(100_000),
    maxTotalBytes: posInt(50 * 1024 * 1024 * 1024),
    transferTtlSeconds: posInt(7 * 24 * 60 * 60),
    allowAutomaticContinuation: z.boolean(),
  })
  .strict();

const desktopPolicySchema = z
  .object({
    allowFullAccess: z.boolean(),
    allowMcp: z.boolean(),
    allowSubagents: z.boolean(),
    requireComputerUseGrant: z.boolean(),
    allowCloudTasks: z.boolean(),
    allowAgentInitiatedMigration: z.boolean(),
    allowComputerUse: z.boolean(),
    allowAutomaticContinuation: z.boolean(),
    maxSubagentParallelism: posInt(64),
  })
  .strict();

const semverLike = /^[0-9]+(\.[0-9]+){0,3}([-+][0-9A-Za-z.-]+)?$/;

export const nativeSettingsUpdateSchema = z
  .object({
    enabled: z.boolean(),
    minAppVersion: z
      .string()
      .max(40)
      .refine((v) => v === "" || semverLike.test(v), "minAppVersion must be empty or semver"),
    protocolMin: posInt(1000),
    allowedModes: z.array(z.enum(RUNTIME_MODES)).min(1),
    updateEndpoint: z
      .string()
      .max(500)
      .refine(
        (v) => v === "" || /^https?:\/\/[^\s]+$/i.test(v),
        "updateEndpoint must be empty or an http(s) URL",
      ),
    accessTokenTtlMinutes: posInt(60 * 24 * 30),
    refreshTokenTtlDays: posInt(3650),
    maxDevicesPerUser: posInt(1000),
    inference: nativeInferenceSchema,
    cloudTools: nativeCloudToolsSchema,
    cloudTasks: nativeCloudTasksSchema,
    handoff: nativeHandoffSchema,
    desktopPolicy: desktopPolicySchema,
  })
  .strict();

export type NativeSettingsUpdate = z.infer<typeof nativeSettingsUpdateSchema>;

/** Numeric semver comparison tolerant of missing segments (empty = lowest). */
export function compareAppVersion(a: string, b: string): number {
  const parse = (raw: string) => {
    const [core, pre] = raw.trim().replace(/^v/i, "").split("-", 2);
    const nums = core.split(".").map((part) => Number.parseInt(part, 10) || 0);
    while (nums.length < 4) nums.push(0);
    return { nums, pre: pre ?? "" };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 4; i++) {
    if (left.nums[i] !== right.nums[i]) return (left.nums[i] ?? 0) - (right.nums[i] ?? 0);
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === "") return 1;
  if (right.pre === "") return -1;
  return left.pre < right.pre ? -1 : 1;
}

/** True when the client app version is below the configured minimum. */
export function isAppVersionTooOld(appVersion: string | null | undefined, minAppVersion: string): boolean {
  if (!minAppVersion.trim()) return false;
  if (!appVersion || !semverLike.test(appVersion.trim())) return true;
  return compareAppVersion(appVersion, minAppVersion) < 0;
}

export function computeNativeCapabilities(
  settings: NativeSettings,
  opts?: { authRequired?: boolean },
): NativeCapabilities {
  const cloudTools = settings.cloudTools.enabled;
  const handoffEnabled = settings.handoff.enabled;
  const authRequired = opts?.authRequired ?? true;
  return {
    localMode: true,
    mixedMode: cloudTools,
    cloudMode: authRequired,
    cloudTools,
    cloudTasks: settings.cloudTasks.enabled && authRequired,
    handoffToCloud: handoffEnabled && authRequired,
    handoffToDesktop: handoffEnabled && settings.handoff.bidirectional && authRequired,
    inference: authRequired,
    customAgents: true,
    attachments: true,
  };
}

export function effectiveAllowedModes(settings: NativeSettings): NativeSettings["allowedModes"] {
  return settings.allowedModes.length > 0
    ? settings.allowedModes
    : [...DEFAULT_NATIVE_SETTINGS.allowedModes];
}

export function protocolMinAccepted(settings: NativeSettings): boolean {
  return settings.protocolMin <= NATIVE_PROTOCOL_VERSION;
}

export function protocolVersionForClient(settings: NativeSettings): number {
  return Math.max(NATIVE_PROTOCOL_VERSION, settings.protocolMin);
}

export const NATIVE_SERVER_PROTOCOL_VERSION = NATIVE_PROTOCOL_VERSION;
