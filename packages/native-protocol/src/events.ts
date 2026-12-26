/** Durable per-device event inbox streamed by GET /api/native/v1/events. */

import type { CloudTaskSummary } from "./cloud";
import type { HandoffSummary } from "./handoff";

export type NativeEventType =
  | "cloud_task.completed"
  | "cloud_task.failed"
  | "cloud_task.cancelled"
  | "handoff.updated"
  | "device.revoked"
  | "system.notice";

export type NativeEventPayloads = {
  "cloud_task.completed": {
    task: CloudTaskSummary;
    /** Present for parity with the task row; lets the client find the parent chat. */
    parentLocalChatId?: string;
    resultSummary?: string;
    artifactCount: number;
    cloudChatId: string | null;
  };
  "cloud_task.failed": {
    task: CloudTaskSummary;
    parentLocalChatId?: string;
    errorMessage: string;
    cloudChatId: string | null;
  };
  "cloud_task.cancelled": {
    taskId: string;
    parentLocalChatId: string;
    cloudChatId: string | null;
  };
  "handoff.updated": {
    handoff: HandoffSummary;
  };
  "device.revoked": {
    deviceId: string;
    reason?: string;
  };
  "system.notice": {
    level: "info" | "warn";
    message: string;
    /** Optional minimum client version to prompt an update. */
    minAppVersion?: string;
  };
};

export type NativeEvent<T extends NativeEventType = NativeEventType> = {
  id: number;
  type: T;
  deviceId: string;
  payload: NativeEventPayloads[T];
  createdAt: string;
  expiresAt?: string;
};

export type NativeEventSseFrame = {
  event: "native_event" | "heartbeat";
  data: NativeEvent | { serverTime: string };
};

export type NativeEventsQuery = {
  /** Last processed event id; omitted or 0 replays from the start of retention. */
  after?: number;
};

export const NATIVE_EVENTS_POLL_MS = 2000;
export const NATIVE_EVENTS_HEARTBEAT_MS = 15000;
export const NATIVE_EVENTS_MAX_BATCH = 100;
