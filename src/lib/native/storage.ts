/** On-disk locations owned by the native desktop integration. */
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { env } from "@/lib/env";

export function nativeHandoffsRoot(): string {
  return join(env.DATA_DIR, "native-handoffs");
}

/** Per-handoff temporary transfer directory (staging files before atomic move). */
export function nativeHandoffDir(handoffId: string): string {
  return join(nativeHandoffsRoot(), handoffId);
}

export async function ensureNativeHandoffDir(handoffId: string): Promise<string> {
  const dir = nativeHandoffDir(handoffId);
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function removeNativeHandoffDir(handoffId: string): Promise<void> {
  await rm(nativeHandoffDir(handoffId), { recursive: true, force: true }).catch(() => undefined);
}
