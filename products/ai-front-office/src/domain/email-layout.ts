/**
 * The look of every Call Otto email an owner (or our support inbox) gets: one table-based page, inline styles only,
 * 600px wide at most and fine at 375px, the system font, a hidden preview line, the logo on its own yellow band, the
 * content, one big button for the main link, and a footer that says why the email came, where to change it, and who
 * sends it. No script, no form, no SVG, no web font, no tracking pixel: the only image is the logo, and with images
 * off its alt text still reads "Call Otto". Every value is escaped here, and a link is only ever http(s) or tel.
 *
 * Brock's own follow-ups (senderRef "founder") never use this: they stay plain text so they read like a person.
 */

export const EMAIL_COLORS = {
  blue: "#0759a8",
  ink: "#073f77",
  yellow: "#e7f34b",
  red: "#e53221",
  redStrong: "#b42318",
  paper: "#f1efe7",
  white: "#fffef8",
  muted: "#5d6676",
  line: "#e3dfd0",
} as const;

/** Where owners write for help. Never a person's address or phone. */
export const EMAIL_HELP_ADDRESS = "hello@callotto.co";
/** The company line, as the site and the texting consent name it. No postal address in email. */
export const EMAIL_COMPANY_LINE = "Call Otto by Dutchworks LLC";
/**
 * The email logo, served by the app with a long cache: a 456x136 PNG shown at 228x68, the wordmark on its own yellow
 * badge with rounded corners. On the yellow band it is seamless; in an inbox that darkens the band (Gmail on iOS,
 * Outlook) it stays a yellow badge with its own padding, never a hard-edged yellow box.
 */
export const EMAIL_LOGO_PATH = "/assets/email-logo.png";
export const EMAIL_AI_NOTE = "Otto is an AI assistant. Check the details with your customer before you go out.";

const FONT = `-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif`;

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

/** The link, escaped for an href, when it is http(s) or tel; null for anything else (javascript:, data:, a typo). */
export function safeHref(url: string): string | null {
  const value = url.trim();
  if (/^tel:\+?[0-9]{3,16}$/.test(value)) return value;
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return escapeHtml(parsed.toString());
  } catch {
    return null;
  }
}

/** "callotto.co" from "https://callotto.co/". */
export function siteHost(baseUrl: string): string {
  try { return new URL(baseUrl).host; } catch { return "callotto.co"; }
}

export function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

export type EmailBadgeTone = "danger" | "alert" | "info" | "brand" | "quiet";
export interface EmailBadge { label: string; tone: EmailBadgeTone }

export interface EmailDetailRow { label: string; value: string; href?: string | null }

export type EmailBlock =
  | { type: "paragraph"; text: string; muted?: boolean }
  /** Already-escaped, already-safe inline HTML (text with our own links in it). */
  | { type: "rich"; html: string; muted?: boolean }
  | { type: "list"; items: string[] }
  | { type: "details"; rows: EmailDetailRow[] }
  | { type: "callout"; text: string; tone: "danger" | "info" }
  /** A small label, then someone's words set off with a rule on the left ("What they said"). */
  | { type: "quote"; label: string; text: string }
  | { type: "button"; label: string; href: string }
  /** "Or call back: (941) 555-0142", the number a tel: link. */
  | { type: "phone"; label: string; display: string; e164: string }
  /** "Button not working? Paste this link": the whole link, small. */
  | { type: "fallback"; href: string };

export interface EmailFooter {
  /** Why this inbox got this email, one plain sentence. */
  reason: string;
  /** Where to change it, when there is a setting for it. */
  settings?: { label: string; href: string } | null;
  /** The AI note on call emails: true for the usual one (EMAIL_AI_NOTE), or the words for this email. */
  aiNote?: boolean | string;
}

/** The preview line as inboxes show it: one line, at most 140 characters, cut at a word. */
export function emailPreheader(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= 140) return line;
  const cut = line.slice(0, 137);
  const space = cut.lastIndexOf(" ");
  return `${(space > 90 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "")}...`;
}

/**
 * What follows the preview line so no inbox pulls the logo's alt text and the shop's name in after it: figure spaces
 * and joiners (Gmail, Outlook, Yahoo), then soft hyphens, which iOS Mail 16.4 and later keeps as filler where it
 * drops the others, then a no-break space.
 */
export const PREHEADER_FILLER = `${"&#8199;&#847; ".repeat(40)}${"&shy; ".repeat(180)}&nbsp;`;

export interface EmailLayoutInput {
  baseUrl: string;
  /** The subject, for the HTML title. */
  title: string;
  /**
   * The preview line inbox lists and lock screens show under the subject: the one line the reader needs (what happened,
   * what to do). Hidden in the email itself. Required: without it the preview reads "Call Otto" and the shop's name.
   */
  preheader: string;
  /** Small line above the heading (the shop's name). */
  eyebrow?: string | null;
  badge?: EmailBadge | null;
  heading: string;
  blocks: EmailBlock[];
  footer: EmailFooter;
}

const BADGE_COLORS: Record<EmailBadgeTone, { bg: string; fg: string }> = {
  danger: { bg: EMAIL_COLORS.redStrong, fg: "#ffffff" },
  alert: { bg: "#fde8e4", fg: EMAIL_COLORS.redStrong },
  info: { bg: "#e3eefa", fg: EMAIL_COLORS.blue },
  brand: { bg: EMAIL_COLORS.yellow, fg: EMAIL_COLORS.ink },
  quiet: { bg: "#ebe8de", fg: "#3f4652" },
};

/** The whole email as one HTML document. */
export function renderEmailHtml(input: EmailLayoutInput): string {
  const base = trimBase(input.baseUrl);
  const home = safeHref(`${base}/`) ?? "https://callotto.co/";
  const logo = safeHref(`${base}${EMAIL_LOGO_PATH}`) ?? `https://callotto.co${EMAIL_LOGO_PATH}`;
  const content = input.blocks.map(renderBlock).join("");
  const badge = input.badge ? renderBadge(input.badge) : "";
  const eyebrow = input.eyebrow?.trim() ? `<p style="margin:0 0 10px;font:600 13px/1.4 ${FONT};letter-spacing:.06em;text-transform:uppercase;color:${EMAIL_COLORS.muted}">${escapeHtml(input.eyebrow.trim())}</p>` : "";
  const aiText = typeof input.footer.aiNote === "string" ? input.footer.aiNote.trim() : input.footer.aiNote ? EMAIL_AI_NOTE : "";
  const aiNote = aiText
    ? `<tr><td style="padding:0 28px 22px;background:${EMAIL_COLORS.white};border:1px solid ${EMAIL_COLORS.line};border-top:0;border-radius:0 0 12px 12px"><p style="margin:0;padding-top:16px;border-top:1px solid ${EMAIL_COLORS.line};font:400 13px/1.5 ${FONT};color:${EMAIL_COLORS.muted}">${escapeHtml(aiText)}</p></td></tr>`
    : "";
  const cardBottom = aiText ? "border-bottom:0;border-radius:0;padding-bottom:6px" : "border-radius:0 0 12px 12px";
  const settings = input.footer.settings && safeHref(input.footer.settings.href)
    ? ` <a href="${safeHref(input.footer.settings.href)}" style="color:${EMAIL_COLORS.blue};text-decoration:underline">${escapeHtml(input.footer.settings.label)}</a>.`
    : "";
  const footerLink = (path: string, label: string) => `<a href="${safeHref(`${base}${path}`) ?? "#"}" style="color:${EMAIL_COLORS.muted};text-decoration:underline">${escapeHtml(label)}</a>`;
  const footer = `<tr><td style="padding:22px 28px 8px;font:400 13px/1.6 ${FONT};color:${EMAIL_COLORS.muted}">`
    + `<p style="margin:0 0 10px">${escapeHtml(input.footer.reason)}${settings}</p>`
    + `<p style="margin:0 0 10px">Questions? Email <a href="mailto:${EMAIL_HELP_ADDRESS}" style="color:${EMAIL_COLORS.muted};text-decoration:underline">${EMAIL_HELP_ADDRESS}</a>.</p>`
    + `<p style="margin:0 0 4px;font-weight:600;color:${EMAIL_COLORS.ink}">${escapeHtml(EMAIL_COMPANY_LINE)}</p>`
    + `<p style="margin:0">${footerLink("/", siteHost(base))} &middot; ${footerLink("/privacy", "Privacy")} &middot; ${footerLink("/terms", "Terms")}</p>`
    + `</td></tr>`;
  // Never an empty preview: one would show the logo's alt text and the shop's name. The heading stands in.
  const preheader = escapeHtml(emailPreheader(input.preheader) || emailPreheader(input.heading));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><meta name="format-detection" content="telephone=no,address=no,email=no,date=no"><title>${escapeHtml(input.title)}</title></head>`
    + `<body style="margin:0;padding:0;background:${EMAIL_COLORS.paper};-webkit-text-size-adjust:100%">`
    + `<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:${EMAIL_COLORS.paper}">${preheader}${PREHEADER_FILLER}</div>`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${EMAIL_COLORS.paper}" style="background:${EMAIL_COLORS.paper}"><tr><td align="center" style="padding:24px 12px 32px">`
    + `<!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;margin:0 auto">`
    // The logo badge carries its own yellow padding, so the band's is smaller: the wordmark sits where it always did.
    + `<tr><td bgcolor="${EMAIL_COLORS.yellow}" style="background:${EMAIL_COLORS.yellow};padding:8px 14px;border-radius:12px 12px 0 0"><a href="${home}" style="text-decoration:none;color:${EMAIL_COLORS.ink}"><img src="${logo}" width="228" height="68" alt="Call Otto" style="display:block;width:228px;height:68px;border:0;outline:none;text-decoration:none;color:${EMAIL_COLORS.ink};font:italic 700 26px/68px Georgia,'Times New Roman',serif"></a></td></tr>`
    + `<tr><td bgcolor="${EMAIL_COLORS.white}" style="background:${EMAIL_COLORS.white};padding:28px 28px 26px;border:1px solid ${EMAIL_COLORS.line};border-top:0;${cardBottom};font:400 16px/1.55 ${FONT};color:${EMAIL_COLORS.ink}">`
    + `${eyebrow}${badge}<h1 style="margin:0 0 16px;font:700 24px/1.25 ${FONT};color:${EMAIL_COLORS.ink}">${escapeHtml(input.heading)}</h1>${content}</td></tr>`
    + aiNote
    + footer
    + `</table><!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>`;
}

function renderBadge(badge: EmailBadge): string {
  const colors = BADGE_COLORS[badge.tone];
  return `<p style="margin:0 0 12px"><span style="display:inline-block;padding:4px 10px;border-radius:999px;background:${colors.bg};color:${colors.fg};font:700 12px/1.4 ${FONT};letter-spacing:.06em;text-transform:uppercase">${escapeHtml(badge.label)}</span></p>`;
}

function renderBlock(block: EmailBlock): string {
  const color = (muted?: boolean) => muted ? EMAIL_COLORS.muted : EMAIL_COLORS.ink;
  switch (block.type) {
    case "paragraph":
      return `<p style="margin:0 0 16px;font:400 ${block.muted ? "14px/1.5" : "16px/1.55"} ${FONT};color:${color(block.muted)}">${escapeHtml(block.text).replace(/\n/g, "<br>")}</p>`;
    case "rich":
      return `<p style="margin:0 0 16px;font:400 ${block.muted ? "14px/1.5" : "16px/1.55"} ${FONT};color:${color(block.muted)}">${block.html}</p>`;
    case "list":
      return `<ul style="margin:0 0 16px;padding:0 0 0 20px;font:400 16px/1.55 ${FONT};color:${EMAIL_COLORS.ink}">${block.items.map((item) => `<li style="margin:0 0 6px">${escapeHtml(item)}</li>`).join("")}</ul>`;
    case "details":
      if (block.rows.length === 0) return "";
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px;border-collapse:collapse">${block.rows.map((row, index) => {
        const href = row.href ? safeHref(row.href) : null;
        const value = href ? `<a href="${href}" style="color:${EMAIL_COLORS.blue};text-decoration:underline">${escapeHtml(row.value)}</a>` : escapeHtml(row.value).replace(/\n/g, "<br>");
        const top = index === 0 ? "" : `border-top:1px solid ${EMAIL_COLORS.line};`;
        return `<tr><td valign="top" width="34%" style="${top}padding:10px 12px 10px 0;font:600 14px/1.45 ${FONT};color:${EMAIL_COLORS.muted}">${escapeHtml(row.label)}</td><td valign="top" style="${top}padding:10px 0;font:400 16px/1.45 ${FONT};color:${EMAIL_COLORS.ink};word-break:break-word">${value}</td></tr>`;
      }).join("")}</table>`;
    case "callout": {
      const danger = block.tone === "danger";
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px"><tr><td style="padding:12px 14px;border-radius:8px;background:${danger ? "#fde8e4" : "#e3eefa"};border-left:4px solid ${danger ? EMAIL_COLORS.redStrong : EMAIL_COLORS.blue};font:500 15px/1.5 ${FONT};color:${danger ? "#7a1a12" : EMAIL_COLORS.ink}">${escapeHtml(block.text)}</td></tr></table>`;
    }
    case "quote":
      return `<p style="margin:0 0 6px;font:600 14px/1.45 ${FONT};color:${EMAIL_COLORS.muted}">${escapeHtml(block.label)}</p>`
        + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px"><tr><td style="padding:2px 0 2px 14px;border-left:3px solid ${EMAIL_COLORS.line};font:400 16px/1.55 ${FONT};color:${EMAIL_COLORS.ink};word-break:break-word">${escapeHtml(block.text).replace(/\n/g, "<br>")}</td></tr></table>`;
    case "button": {
      const href = safeHref(block.href);
      if (!href) return "";
      // Outlook for Windows pads only table cells (mso-padding-alt); every other inbox pads the link, so all of it taps.
      return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 18px"><tr><td align="center" bgcolor="${EMAIL_COLORS.ink}" style="background:${EMAIL_COLORS.ink};border-radius:8px;mso-padding-alt:14px 26px"><a href="${href}" style="display:inline-block;padding:14px 26px;border-radius:8px;font:700 16px/1.2 ${FONT};color:#ffffff;text-decoration:none">${escapeHtml(block.label)}</a></td></tr></table>`;
    }
    case "phone": {
      const href = safeHref(`tel:${block.e164}`);
      if (!href) return "";
      return `<p style="margin:0 0 18px;font:400 16px/1.5 ${FONT};color:${EMAIL_COLORS.ink}">${escapeHtml(block.label)}: <a href="${href}" style="color:${EMAIL_COLORS.blue};font-weight:700;text-decoration:underline">${escapeHtml(block.display)}</a></p>`;
    }
    case "fallback": {
      const href = safeHref(block.href);
      if (!href) return "";
      return `<p style="margin:0 0 16px;font:400 13px/1.5 ${FONT};color:${EMAIL_COLORS.muted}">Button not working? Paste this link into your browser:<br><a href="${href}" style="color:${EMAIL_COLORS.blue};text-decoration:underline;word-break:break-all">${href}</a></p>`;
    }
  }
}
