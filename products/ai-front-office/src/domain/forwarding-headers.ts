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
    // Caller-ID display names ("SMITH JOHN" <sip:...>) are masked too, never only the digits.
    found[maskPhones(path)] = maskPhones(String(value)).replace(/"[^"]*"(?=\s*<)/g, '"***"').slice(0, MAX_VALUE);
  };
  walk(payload, "", false, 0);
  return Object.keys(found).length > 0 ? found : null;
}
