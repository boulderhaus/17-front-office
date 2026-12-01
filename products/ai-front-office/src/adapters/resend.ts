import type { OutboxNotification } from "../domain/models.js";
import type { NotificationPort } from "../ports.js";
import { withTimeout } from "../application/retry.js";
import { brandedEmailHtml, type EmailKind } from "../domain/owner-email.js";

export interface ResendEmailOptions {
  apiKey: string;
  from: string;
  /** Brock's own follow-ups (senderRef "founder"): their From header and Reply-To. */
  founder?: { from: string; replyTo: string | null } | null;
  fetcher?: typeof fetch;
}

export interface EmailAttachment { filename: string; content: string }

export class ResendEmailAdapter implements NotificationPort {
  constructor(private readonly options: ResendEmailOptions) {}

  async send(notification: OutboxNotification): Promise<{ providerReceipt: string }> {
    if (notification.channel !== "email") throw new Error("Resend only sends email notifications");
    const to = notification.destinationRef.startsWith("email:") ? notification.destinationRef.slice(6) : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error("No valid email destination is configured");
    const parsed = parseEmailBody(notification.body);
    const { subject, text } = parsed;
    const founder = notification.senderRef === "founder" ? this.options.founder ?? null : null;
    // Brock's own emails stay plain text, so they read like a person wrote them. Every other email sends its HTML
    // part (when it was queued with one) beside the plain text.
    const html = notification.senderRef === "founder" ? undefined : parsed.html;
    // Only Brock's own emails (the booking confirmation's calendar file) ever carry an attachment.
    const attachments = notification.senderRef === "founder" ? parsed.attachments : [];
    const response = await withTimeout((this.options.fetcher ?? fetch)("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        "content-type": "application/json",
        "idempotency-key": notification.idempotencyKey,
      },
      body: JSON.stringify({
        from: founder?.from ?? this.options.from, to: [to], subject, ...(html ? { html } : {}), text,
        ...(founder?.replyTo ? { reply_to: founder.replyTo } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      }),
    }), 4_000);
    const payload = await response.json().catch(() => ({})) as { id?: string; message?: string };
    if (!response.ok || !payload.id) throw new Error(`Resend email failed with HTTP ${response.status}${payload.message ? `: ${payload.message}` : ""}`);
    return { providerReceipt: payload.id };
  }
}

/** The From header Resend sends: "Call Otto <hello@callotto.co>". */
export function resendFrom(name: string, email: string): string {
  return `${name} <${email}>`;
}

/**
 * An outbox email body: the subject line, optional attachment lines (base64), a blank line, then the text.
 *
 * An email with an HTML part (every owner and system email since 11-30; never Brock's own) carries it on one more
 * attachment line, under a reserved name, in place of the blank line:
 *
 *   Subject: Otto: New call - Maria
 *   Attachment: otto-email.json; <base64 of {"html": "...", "alert": "..."}>
 *   New call - Maria
 *   ...
 *
 * Why an attachment line: a body queued before this change has none and still sends as plain text, and a server still
 * running the code from before it reads the line as an attachment, which it never sends on an owner email, so it sends
 * the plain text too. "alert" is the call email's old plain text: what the end of the call compares against
 * (emailAlertWords), so the owner texts it sends do not change because the email says more.
 */
export function formatEmailBody(subject: string, text: string, attachments: EmailAttachment[] = [], parts: EmailParts = {}): string {
  const files = attachments
    .filter((file) => /^[\w.-]{1,80}$/.test(file.filename) && file.filename !== EMAIL_PARTS_FILE)
    .map((file) => `Attachment: ${file.filename}; ${Buffer.from(file.content, "utf8").toString("base64")}\n`).join("");
  // One line, always: a line break in the subject (a shop name, say) must never become an attachment line.
  const head = `Subject: ${subject.replace(/[\r\n\u2028\u2029]+/g, " ").trim().slice(0, 160)}\n${files}`;
  const body = text.trim();
  if (!parts.html) return `${head}\n${body}`;
  const payload = Buffer.from(JSON.stringify({ html: parts.html, ...(parts.alert ? { alert: parts.alert } : {}) }), "utf8").toString("base64");
  // The text follows the parts line directly; a text that itself starts like an attachment line keeps a blank line.
  return `${head}Attachment: ${EMAIL_PARTS_FILE}; ${payload}\n${/^Attachment: /.test(body) ? "\n" : ""}${body}`;
}

/** An owner or system email in the Call Otto layout: the same subject and text, plus the branded HTML part. */
export function formatBrandedEmailBody(kind: EmailKind, subject: string, text: string, context: { baseUrl: string; shop?: string | null; preheader?: string | null; heading?: string | null }): string {
  return formatEmailBody(subject, text, [], { html: brandedEmailHtml({ kind, subject, text, baseUrl: context.baseUrl, shop: context.shop ?? null, preheader: context.preheader ?? null, heading: context.heading ?? null }) });
}

export interface EmailParts {
  html?: string | undefined;
  alert?: string | undefined;
}

/** The reserved attachment name that carries an email's HTML part (never a real attachment). */
export const EMAIL_PARTS_FILE = "otto-email.json";

export function parseEmailBody(value: string): { subject: string; text: string; attachments: EmailAttachment[]; html?: string; alert?: string } {
  const [first = "", ...rest] = value.split("\n");
  if (!first.startsWith("Subject: ")) return { subject: "Call Otto update", text: value, attachments: [] };
  const attachments: EmailAttachment[] = [];
  let parts: EmailParts = {};
  while (rest.length > 0) {
    const file = /^Attachment: ([\w.-]{1,80}); ([A-Za-z0-9+/]+={0,2})$/.exec(rest[0]!);
    if (!file) break;
    if (file[1] === EMAIL_PARTS_FILE) parts = readParts(file[2]!);
    else attachments.push({ filename: file[1]!, content: file[2]! });
    rest.shift();
  }
  return {
    subject: first.slice(9).trim() || "Call Otto update", text: rest.join("\n").trimStart(), attachments,
    ...(parts.html ? { html: parts.html } : {}), ...(parts.alert ? { alert: parts.alert } : {}),
  };
}

function readParts(base64: string): EmailParts {
  try {
    const parsed = JSON.parse(Buffer.from(base64, "base64").toString("utf8")) as Record<string, unknown>;
    return {
      html: typeof parsed.html === "string" && parsed.html ? parsed.html : undefined,
      alert: typeof parsed.alert === "string" && parsed.alert ? parsed.alert : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * The words an owner email about a call told the owner, as the end of the call compares them (ownerCallNews): the
 * email's old plain text when it carries one, else the body as queued (an email queued before HTML existed).
 */
export function emailAlertWords(body: string): string {
  const alert = parseEmailBody(body).alert;
  return alert ?? body;
}
