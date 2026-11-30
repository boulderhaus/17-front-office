/**
 * NVIDIA's model card says the speaking model takes ASCII instructions. Owners type curly quotes, dashes and accents
 * (an iPhone keyboard does it by default: "Mike\u2019s Plumbing"), so those are folded to plain characters and anything
 * else outside ASCII is dropped. Standard assistants keep the text as typed.
 */
export function plainAscii(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/[\u203A\u2192]/g, ">")
    .replace(/[\u00A0\u2009\u202F]/g, " ")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, "");
}

/**
 * Everything the speaking model reads or says from us, as plain ASCII it can speak (NVIDIA: ASCII only, tool
 * responses as short TTS-friendly sentences): the greeting, dynamic variables, owner answers and prices, tool say
 * lines. Money and degrees are spelled out ("$89.50" -> "89 dollars and 50 cents", "72\u00b0F" -> "72 degrees F"),
 * since the folding below would otherwise drop the degree sign and leave a bare "$" the voice may skip or misread.
 */
export function voiceAscii(text: string): string {
  return plainAscii(text
    .replace(/\u2109/g, "\u00b0F")
    .replace(/\u2103/g, "\u00b0C")
    .replace(/\s*\u00b0\s*([FC])\b/g, " degrees $1")
    .replace(/\s*\u00b0/g, " degrees")
    .replace(/\$\s?(\d[\d,]*)(?:\.(\d{1,2}))?/g, (_match, whole: string, cents: string | undefined) => {
      const amount = `${whole} dollar${whole.replace(/,/g, "") === "1" ? "" : "s"}`;
      const change = cents ? Number(cents.padEnd(2, "0")) : 0;
      return change > 0 ? `${amount} and ${change} cent${change === 1 ? "" : "s"}` : amount;
    })
    .replace(/\$/g, " dollars ")
    .replace(/[ \t]{2,}/g, " "));
}
