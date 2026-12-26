/** GET /api/native/v1/bootstrap response. */

import type { RuntimeMode } from "./constants";
import type { DesktopPolicy, NativeSettings } from "./policy";
import type { NativeUserSummary } from "./auth";

export type NativeCapabilities = {
  localMode: boolean;
  mixedMode: boolean;
  cloudMode: boolean;
  cloudTools: boolean;
  cloudTasks: boolean;
  handoffToCloud: boolean;
  handoffToDesktop: boolean;
  inference: boolean;
  customAgents: boolean;
  attachments: boolean;
};

export type NativeBootstrapResponse = {
  protocolVersion: number;
  serverVersion: string;
  minAppVersion: string;
  updateEndpoint: string;
  user: NativeUserSummary;
  native: {
    enabled: boolean;
    allowedModes: RuntimeMode[];
    /** Effective limits returned so the desktop can size its UI/guards. */
    limits: Pick<
      NativeSettings,
      "inference" | "cloudTools" | "cloudTasks" | "handoff"
    >;
  };
  policy: DesktopPolicy;
  capabilities: NativeCapabilities;
  defaultModel: string;
  titleModel: string;
  /** Present when cloud mode is available. */
  defaultCloudTaskModel: string;
};

export type NativeHealthResponse = {
  ok: true;
  protocolVersion: number;
  serverVersion: string;
  nativeEnabled: boolean;
  minAppVersion: string;
  serverTime: string;
};
