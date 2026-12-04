import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Meta ad conversions (Brock, 12-04): which ads lead to paid sign-ups, in Ads Manager. Two halves, each off unless set:
 *
 * - META_PIXEL_ID: the Meta Pixel on the public home and sign-up pages, and a Subscribe on the web card step's success
 *   page (/app/start?checkout=success). Never on any other owner page, and never in the iPhone app's web view.
 * - META_CAPI_TOKEN: the same Subscribe from the server (Conversions API) on the shop's first completed plan checkout,
 *   with the same event_id (from the Checkout Session id), so Meta counts the two as one.
 *
 * Global Privacy Control (Sec-GPC: 1, or navigator.globalPrivacyControl on the page) turns both off for that browser:
 * no pixel, nothing stored at sign-up, so no server event. A sign-up made in the iPhone app is recorded as such and is
 * never sent: Apple counts sharing app users' data with Meta for ad measurement as tracking (that would need ATT).
 */
export const META_PROVIDER = "meta";
export const META_ATTRIBUTION_KEY = "signup_attribution";
/** When the server Subscribe was accepted by Meta: set once, so a shop is counted once. */
export const META_SUBSCRIBE_SENT_KEY = "subscribe_sent_at";
/** The Subscribe waiting to be sent (the Conversions API payload and how many rounds were tried). */
export const META_SUBSCRIBE_PENDING_KEY = "subscribe_pending";
/** Waits before each try in one round (a failure that may pass: network, timeout, 429, 5xx). */
export const META_RETRY_WAITS_MS: readonly number[] = [0, 1_000];
/** Rounds (one per Stripe event for the shop) before a Subscribe Meta never took is dropped. */
export const META_MAX_SEND_ROUNDS = 10;
export const META_PIXEL_SCRIPT = "/assets/meta-pixel.js";

/** What a sign-up left for the server event. Only a web sign-up carries browser ids; an app sign-up is just "app". */
export interface MetaAttribution {
  origin: "web" | "app";
  at: string;
  fbp?: string;
  fbc?: string;
  ip?: string;
  userAgent?: string;
}

const FBP = /^fb\.[0-2]\.\d{10,16}\.\d{1,20}$/;
const FBC = /^fb\.[0-2]\.\d{10,16}\.[A-Za-z0-9_-]{1,500}$/;
const FBCLID = /^[A-Za-z0-9_-]{1,500}$/;

/** The browser asked not to be tracked (Global Privacy Control), by header or by the page's own check. */
export function prefersNoTracking(request: IncomingMessage, form?: URLSearchParams): boolean {
  const header = request.headers["sec-gpc"];
  return (Array.isArray(header) ? header[0] : header)?.trim() === "1" || form?.get("gpc") === "1";
}

/** The event_id both the page and the server send for one checkout, so Meta keeps one. */
export function metaEventId(checkoutSessionId: string): string {
  return `subscribe-${createHash("sha256").update(`meta-subscribe:${checkoutSessionId}`).digest("hex").slice(0, 32)}`;
}

function cookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

/** The Meta browser ids on this request, only when they look like Meta's own. */
export function metaBrowserIds(request: IncomingMessage): { fbp?: string; fbc?: string } {
  const fbp = cookie(request, "_fbp");
  const fbc = cookie(request, "_fbc");
  return { ...(fbp && FBP.test(fbp) ? { fbp } : {}), ...(fbc && FBC.test(fbc) ? { fbc } : {}) };
}

/**
 * An ad's landing link (?fbclid=) on a browser with no _fbc yet: the click cookie Meta's own script would set, set here
 * too, so the sign-up keeps it even if the script is blocked. Readable by that script (not HttpOnly), 90 days.
 */
export function clickIdCookie(request: IncomingMessage, url: URL, nowMs: number, secure: boolean): string | null {
  const fbclid = url.searchParams.get("fbclid");
  if (!fbclid || !FBCLID.test(fbclid) || metaBrowserIds(request).fbc) return null;
  return `_fbc=fb.1.${nowMs}.${fbclid}; Path=/; Max-Age=${90 * 24 * 60 * 60}; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export interface MetaSubscribe { value: number; currency: string; eventId: string }

const escapeAttribute = (value: string): string => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The pixel's settings and loader in a page's <head> (no inline script: the CSP stays 'self' plus Meta's hosts). */
export function injectMetaPixel(html: string, pixelId: string, subscribe?: MetaSubscribe): string {
  const tags = `<meta name="meta-pixel-id" content="${escapeAttribute(pixelId)}">${subscribe ? `<meta name="meta-pixel-subscribe" content="${escapeAttribute(JSON.stringify(subscribe))}">` : ""}<script src="${META_PIXEL_SCRIPT}" defer></script>`;
  return /<head>/i.test(html) ? html.replace(/<head>/i, (head) => `${head}${tags}`) : `${tags}${html}`;
}

/** Lets this one response load Meta's script and send its beacons. */
export function allowMetaPixel(response: ServerResponse): void {
  const csp = response.getHeader("content-security-policy");
  if (typeof csp !== "string") return;
  response.setHeader("content-security-policy", csp
    .replace(/script-src 'self'/, "script-src 'self' https://connect.facebook.net")
    .replace(/img-src 'self'/, "img-src 'self' https://www.facebook.com")
    .replace(/connect-src 'self'/, "connect-src 'self' https://www.facebook.com https://connect.facebook.net"));
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Meta's normalisation: email trimmed and lower case; phone digits only with the country code (US numbers get 1). */
export function hashedEmail(email: string): string {
  return sha256(email.trim().toLowerCase());
}
export function hashedPhone(phone: string): string | null {
  let digits = phone.replace(/\D/g, "");
  if (digits.length === 10) digits = `1${digits}`;
  return digits.length >= 11 ? sha256(digits) : null;
}

export interface SubscribeEventInput {
  eventId: string;
  eventTime: number;
  sourceUrl: string;
  email: string;
  phone: string | null;
  tenantId: string;
  value: number;
  currency: string;
  attribution: MetaAttribution;
}

/** One Conversions API Subscribe event (https://developers.facebook.com/docs/marketing-api/conversions-api). */
export function subscribeEvent(input: SubscribeEventInput): Record<string, unknown> {
  const phone = input.phone ? hashedPhone(input.phone) : null;
  const { attribution } = input;
  return {
    event_name: "Subscribe",
    event_time: input.eventTime,
    event_id: input.eventId,
    action_source: "website",
    event_source_url: input.sourceUrl,
    user_data: {
      em: [hashedEmail(input.email)],
      ...(phone ? { ph: [phone] } : {}),
      external_id: [sha256(input.tenantId)],
      ...(attribution.fbp ? { fbp: attribution.fbp } : {}),
      ...(attribution.fbc ? { fbc: attribution.fbc } : {}),
      ...(attribution.ip ? { client_ip_address: attribution.ip } : {}),
      ...(attribution.userAgent ? { client_user_agent: attribution.userAgent } : {}),
    },
    custom_data: { value: input.value, currency: input.currency },
  };
}

/** Posts one event. Resolves with Meta's HTTP status; throws on a network failure or timeout (5 s). */
export async function sendMetaEvent(options: { fetcher: typeof fetch; pixelId: string; token: string; version: string; event: Record<string, unknown> }): Promise<number> {
  const response = await options.fetcher(`https://graph.facebook.com/${options.version}/${options.pixelId}/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data: [options.event], access_token: options.token }),
    signal: AbortSignal.timeout(5_000),
  });
  await response.body?.cancel().catch(() => undefined);
  return response.status;
}

export function parseAttribution(saved: string | null): MetaAttribution | null {
  if (!saved) return null;
  try {
    const value = JSON.parse(saved) as MetaAttribution;
    return value && (value.origin === "web" || value.origin === "app") ? value : null;
  } catch {
    return null;
  }
}
