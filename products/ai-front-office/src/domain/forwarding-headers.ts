/**
 * Logging only (2026-12-03, from the iOS 27 research): we don't know whether Telnyx shows that an inbound call was
 * forwarded by the owner's carrier (a Diversion or History-Info header, a forwarded-from field). So every inbound
 * call to a shop's line logs whatever in its webhook looks like a SIP header or a forwarding field, with phone
 * numbers masked to their last four digits, and nothing else. No behaviour reads this.
 */
const INTERESTING = /sip|header|diversion|history|forward|redirect|referr|p[-_]asserted|remote[-_]party/i;
const MAX_ENTRIES = 40;
const MAX_VALUE = 300;

/** "+19415550123" and "9415550123" become "***0123": seven or more digits in a row never reach a log. */
export function maskPhones(text: string): string {
  return text.replace(/\+?\d[\d\-\s().]{5,}\d/g, (run) => {
    const digits = run.replace(/\D/g, "");
    return digits.length >= 7 ? `***${digits.slice(-4)}` : run;
  });
}

/**
 * Caller-ID display names never reach a log: whatever sits in front of an address in angle brackets (From,
 * P-Asserted-Identity, Remote-Party-ID, Diversion...) is a name, quoted or not: `"SMITH JOHN" <sip:...>` and
 * `SMITH JOHN <sip:...>` both become `"***" <sip:...>`. A bare `<sip:...>` is left as it is.
 */
export function maskNames(text: string): string {
  // Everything between the start (or the end of the address before it) and the next "<" is a name, commas and all
  // ("SMITH, JOHN <sip:...>"); only the separator in front of a second address is kept.
  return text.replace(/(^|>)([^<>]*)(?=<)/g, (all, lead: string, between: string) => {
    const [, separator = "", name = ""] = /^(\s*[,;]?\s*)([\s\S]*)$/.exec(between) ?? [];
    return name.trim() ? `${lead}${separator}"***" ` : all;
  });
}

/**
 * The parts of an inbound call's webhook payload that look like SIP headers or forwarding fields, flattened to
 * "path": "value" with numbers masked. null when there is nothing of the kind.
 */
export function forwardingHeaderLog(payload: unknown): Record<string, string> | null {
  const found: Record<string, string> = {};
  const walk = (value: unknown, path: string, inside: boolean, depth: number): void => {
    if (Object.keys(found).length >= MAX_ENTRIES || depth > 6 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.slice(0, 20).forEach((item, index) => walk(item, `${path}[${index}]`, inside, depth + 1));
      return;
    }
    if (typeof value === "object") {
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) walk(item, path ? `${path}.${key}` : key, inside || INTERESTING.test(key), depth + 1);
      return;
    }
    if (!inside) return;
    found[maskPhones(path)] = maskNames(maskPhones(String(value))).slice(0, MAX_VALUE);
  };
  walk(payload, "", false, 0);
  return Object.keys(found).length > 0 ? found : null;
}
