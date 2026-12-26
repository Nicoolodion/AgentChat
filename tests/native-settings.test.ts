import { describe, expect, it } from "vitest";

import { DEFAULT_NATIVE_SETTINGS } from "@native-protocol";
import { resolveNativeSettings } from "@/lib/app-settings";
import {
  compareAppVersion,
  computeNativeCapabilities,
  isAppVersionTooOld,
  nativeSettingsUpdateSchema,
  protocolMinAccepted,
} from "@/lib/native/settings";

describe("resolveNativeSettings", () => {
  it("defaults every block when the file has no native section", () => {
    expect(resolveNativeSettings(null)).toEqual(DEFAULT_NATIVE_SETTINGS);
    expect(resolveNativeSettings({})).toEqual(DEFAULT_NATIVE_SETTINGS);
  });

  it("merges partial nested overrides without dropping sibling defaults", () => {
    const resolved = resolveNativeSettings({
      enabled: false,
      minAppVersion: " 0.2.0 ",
      inference: { maxOutputTokens: 4096 },
      cloudTools: { enabled: false },
      desktopPolicy: { allowFullAccess: false },
    });
    expect(resolved.enabled).toBe(false);
    expect(resolved.minAppVersion).toBe("0.2.0");
    expect(resolved.inference.maxOutputTokens).toBe(4096);
    expect(resolved.inference.maxMessages).toBe(DEFAULT_NATIVE_SETTINGS.inference.maxMessages);
    expect(resolved.cloudTools.enabled).toBe(false);
    expect(resolved.cloudTools.maxStagedFiles).toBe(DEFAULT_NATIVE_SETTINGS.cloudTools.maxStagedFiles);
    expect(resolved.desktopPolicy.allowFullAccess).toBe(false);
    expect(resolved.desktopPolicy.allowMcp).toBe(true);
  });

  it("normalizes allowedModes to known order and falls back on empty", () => {
    expect(resolveNativeSettings({ allowedModes: ["cloud", "local"] }).allowedModes).toEqual([
      "local",
      "cloud",
    ]);
    expect(resolveNativeSettings({ allowedModes: [] }).allowedModes).toEqual([
      "local",
      "mixed",
      "cloud",
    ]);
  });
});

describe("nativeSettingsUpdateSchema", () => {
  it("accepts the full default settings object", () => {
    expect(nativeSettingsUpdateSchema.safeParse(DEFAULT_NATIVE_SETTINGS).success).toBe(true);
  });

  it("rejects unknown fields, skipped blocks and out-of-range values", () => {
    expect(
      nativeSettingsUpdateSchema.safeParse({ ...DEFAULT_NATIVE_SETTINGS, unexpected: 1 }).success,
    ).toBe(false);
    const missingInference = { ...DEFAULT_NATIVE_SETTINGS } as Record<string, unknown>;
    delete missingInference.inference;
    expect(nativeSettingsUpdateSchema.safeParse(missingInference).success).toBe(false);
    expect(
      nativeSettingsUpdateSchema.safeParse({
        ...DEFAULT_NATIVE_SETTINGS,
        minAppVersion: "not-semver",
      }).success,
    ).toBe(false);
    expect(
      nativeSettingsUpdateSchema.safeParse({
        ...DEFAULT_NATIVE_SETTINGS,
        updateEndpoint: "ftp://example.com",
      }).success,
    ).toBe(false);
    expect(
      nativeSettingsUpdateSchema.safeParse({
        ...DEFAULT_NATIVE_SETTINGS,
        allowedModes: [],
      }).success,
    ).toBe(false);
    expect(
      nativeSettingsUpdateSchema.safeParse({
        ...DEFAULT_NATIVE_SETTINGS,
        desktopPolicy: {
          ...DEFAULT_NATIVE_SETTINGS.desktopPolicy,
          maxSubagentParallelism: 0,
        },
      }).success,
    ).toBe(false);
  });
});

describe("semver gate", () => {
  it("compares dotted versions and pre-releases", () => {
    expect(compareAppVersion("0.2.0", "0.1.9")).toBeGreaterThan(0);
    expect(compareAppVersion("0.1.0", "0.1.0")).toBe(0);
    expect(compareAppVersion("v0.1.0", "0.1.0")).toBe(0);
    expect(compareAppVersion("0.1.0", "0.1.1")).toBeLessThan(0);
    expect(compareAppVersion("0.1.0-beta", "0.1.0")).toBeLessThan(0);
    expect(compareAppVersion("0.1.0", "0.1.0-beta")).toBeGreaterThan(0);
    expect(compareAppVersion("1", "1.0.0")).toBe(0);
  });

  it("flags lower and malformed versions only when a minimum is set", () => {
    expect(isAppVersionTooOld("0.1.0", "")).toBe(false);
    expect(isAppVersionTooOld("0.1.0", "0.2.0")).toBe(true);
    expect(isAppVersionTooOld("0.2.0", "0.2.0")).toBe(false);
    expect(isAppVersionTooOld("0.2.1", "0.2.0")).toBe(false);
    expect(isAppVersionTooOld("", "0.2.0")).toBe(true);
    expect(isAppVersionTooOld("garbage", "0.2.0")).toBe(true);
  });
});

describe("capability derivation", () => {
  it("reflects cloudTools/cloudTasks/handoff toggles", () => {
    const caps = computeNativeCapabilities(
      {
        ...DEFAULT_NATIVE_SETTINGS,
        cloudTools: { ...DEFAULT_NATIVE_SETTINGS.cloudTools, enabled: false },
        cloudTasks: { ...DEFAULT_NATIVE_SETTINGS.cloudTasks, enabled: false },
        handoff: { ...DEFAULT_NATIVE_SETTINGS.handoff, enabled: true, bidirectional: false },
      },
      { authRequired: true },
    );
    expect(caps.localMode).toBe(true);
    expect(caps.mixedMode).toBe(false);
    expect(caps.cloudTools).toBe(false);
    expect(caps.cloudTasks).toBe(false);
    expect(caps.handoffToCloud).toBe(true);
    expect(caps.handoffToDesktop).toBe(false);
  });

  it("disables authenticated capabilities when AUTH_REQUIRED=false", () => {
    const caps = computeNativeCapabilities(DEFAULT_NATIVE_SETTINGS, { authRequired: false });
    expect(caps.localMode).toBe(true);
    expect(caps.cloudMode).toBe(false);
    expect(caps.cloudTasks).toBe(false);
    expect(caps.inference).toBe(false);
    expect(caps.handoffToCloud).toBe(false);
  });

  it("reports protocolMin acceptance", () => {
    expect(protocolMinAccepted(DEFAULT_NATIVE_SETTINGS)).toBe(true);
    expect(
      protocolMinAccepted({ ...DEFAULT_NATIVE_SETTINGS, protocolMin: 2 }),
    ).toBe(false);
  });
});
