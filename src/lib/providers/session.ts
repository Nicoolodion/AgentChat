/**
 * Provider session IDs.
 *
 * CommandCode's Provider API requires a conversation ID from 2026-12-23 on:
 * one printable-ASCII value (≤256 chars) reused for every request belonging to
 * the same conversation, which lets the upstream reuse the prompt cache and
 * bill cached input at the lower rate.
 *
 * We send the broadly accepted `x-session-id` header (also listed by
 * CommandCode as a valid alias). The value is the chat id (or the agent/room id
 * for transports without a chat), so it is stable across every turn, reroll,
 * continuation, title generation and vision call in that conversation.
 */

export const PROVIDER_SESSION_HEADER = "x-session-id";
const MAX_SESSION_ID_LENGTH = 256;
const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;

/**
 * Build the per-request header map for a conversation id. Returns undefined
 * when there is no usable id (so callers can omit request options entirely).
 */
export function providerSessionHeaders(
  sessionId: string | null | undefined,
): Record<string, string> | undefined {
  if (typeof sessionId !== "string") return undefined;
  const value = sessionId.trim();
  if (
    value.length === 0 ||
    value.length > MAX_SESSION_ID_LENGTH ||
    !PRINTABLE_ASCII.test(value)
  ) {
    return undefined;
  }
  return { [PROVIDER_SESSION_HEADER]: value };
}
