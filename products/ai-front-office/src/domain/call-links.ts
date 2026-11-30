import { randomInt } from "node:crypto";

/**
 * The short call-back link in an owner text: /c/<code>. The code is random and stored with the call it opens
 * (call_links), so the link is short enough to read on a lock screen and holds nothing about the caller.
 *
 * 10 characters of base62 is 62^10, about 59.5 bits. A code never has four digits in a row, so no link can look
 * like part of a phone number (the texting campaign is registered without phone numbers); that costs under 0.01 bit.
 */
export const CALL_LINK_LENGTH = 10;
/** How long a link opens its call, from the text it went out in. Same as the signed links before it. */
export const CALL_LINK_TTL_MS = 7 * 24 * 60 * 60_000;
/**
 * One link per call: a text about the call within a day of its link reuses that code (the alerts during the call and
 * its end all link one code), so the link in any text still opens for six days or more.
 */
export const CALL_LINK_REUSE_MS = 24 * 60 * 60_000;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** A fresh code. `pick(n)` is a uniform random integer below n (crypto.randomInt by default, never Math.random). */
export function newCallLinkCode(pick: (n: number) => number = randomInt): string {
  for (;;) {
    let code = "";
    for (let index = 0; index < CALL_LINK_LENGTH; index += 1) code += BASE62[pick(BASE62.length)];
    if (!/\d{4}/.test(code)) return code;
  }
}

export function isCallLinkCode(value: string): boolean {
  return /^[0-9A-Za-z]{10}$/.test(value);
}
