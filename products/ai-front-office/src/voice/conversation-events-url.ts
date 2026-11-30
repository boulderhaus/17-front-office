import { createHmac } from "node:crypto";

/**
 * Where Telnyx streams a speech-to-speech conversation (assistant websocket_settings), served by
 * adapters/telnyx-conversation-events.ts. The token is the secret part of the URL: only an assistant we configured
 * knows it.
 */
export const CONVERSATION_EVENTS_PATH = "/telnyx/conversation-events";

export function conversationEventsToken(secret: string): string {
  return createHmac("sha256", secret).update("telnyx-conversation-events-v1").digest("base64url");
}

/** The stream URL for an https base; null for any other base (local runs), so nothing is streamed there. */
export function conversationEventsUrl(publicBaseUrl: string, secret: string): string | null {
  const base = publicBaseUrl.replace(/\/$/, "");
  if (!/^https:\/\//i.test(base)) return null;
  return `${base.replace(/^https:/i, "wss:")}${CONVERSATION_EVENTS_PATH}?token=${conversationEventsToken(secret)}`;
}
