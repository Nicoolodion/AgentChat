/**
 * Durable per-device event inbox for the native desktop client.
 *
 * Events are persisted encrypted with the user's userKey so a device can
 * reconnect after a restart/network drop and replay everything after its last
 * processed id. Payloads never contain provider secrets or tokens.
 */
import { decryptString, encryptString } from "@/lib/crypto";
import { prisma } from "@/lib/prisma";
import type { NativeEvent, NativeEventType } from "@native-protocol";

/** Retention window for undelivered/processed events. */
export const NATIVE_EVENT_RETENTION_DAYS = 30;

type Listener = () => void;
const listeners = new Map<string, Set<Listener>>();

/** Wake any open SSE streams for a device after a new event is stored. */
export function notifyDeviceEvents(deviceId: string): void {
  const set = listeners.get(deviceId);
  if (!set) return;
  for (const listener of set) {
    try {
      listener();
    } catch {
      // A broken stream listener must never break event creation.
    }
  }
}

export function subscribeDeviceEvents(deviceId: string, listener: Listener): () => void {
  let set = listeners.get(deviceId);
  if (!set) {
    set = new Set();
    listeners.set(deviceId, set);
  }
  set.add(listener);
  return () => {
    const current = listeners.get(deviceId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(deviceId);
  };
}

export async function createNativeEvent<T extends NativeEventType>(input: {
  userId: string;
  deviceId: string;
  type: T;
  payload: Record<string, unknown>;
  userKey: Buffer;
  ttlDays?: number;
}): Promise<{ id: number; createdAt: Date; expiresAt: Date }> {
  const expiresAt = new Date(
    Date.now() + (input.ttlDays ?? NATIVE_EVENT_RETENTION_DAYS) * 24 * 60 * 60 * 1000,
  );
  const row = await prisma.nativeEvent.create({
    data: {
      userId: input.userId,
      deviceId: input.deviceId,
      type: input.type,
      payloadCipher: encryptString(JSON.stringify(input.payload), input.userKey),
      expiresAt,
    },
    select: { id: true, createdAt: true, expiresAt: true },
  });
  notifyDeviceEvents(input.deviceId);
  return row;
}

export async function listNativeEvents(input: {
  deviceId: string;
  userKey: Buffer;
  after: number;
  limit?: number;
}): Promise<NativeEvent[]> {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 200);
  const rows = await prisma.nativeEvent.findMany({
    where: {
      deviceId: input.deviceId,
      id: { gt: Math.max(0, Math.floor(input.after)) },
      expiresAt: { gt: new Date() },
    },
    orderBy: { id: "asc" },
    take: limit,
  });

  const events: NativeEvent[] = [];
  for (const row of rows) {
    try {
      const payload = JSON.parse(decryptString(row.payloadCipher, input.userKey)) as Record<
        string,
        unknown
      >;
      events.push({
        id: row.id,
        type: row.type as NativeEventType,
        deviceId: row.deviceId,
        payload: payload as NativeEvent["payload"],
        createdAt: row.createdAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
      });
    } catch {
      // Corrupt/foreign-key payload: skip rather than break the stream.
    }
  }
  return events;
}

export async function cleanupExpiredNativeEvents(): Promise<number> {
  const result = await prisma.nativeEvent.deleteMany({
    where: { expiresAt: { lte: new Date() } },
  });
  return result.count;
}

/** Test hook: drop all in-memory listeners. */
export function resetNativeEventListenersForTests(): void {
  listeners.clear();
}
