import { describe, expect, it } from "vitest";
import { renderMarketing } from "../src/admin/marketing.js";
import { createDemoConfig } from "../src/domain/config.js";

describe("Meta domain verification", () => {
  it("the home page head carries Meta's callotto.co verification tag", () => {
    const html = renderMarketing(createDemoConfig());
    const head = html.slice(0, html.indexOf("</head>"));
    expect(head).toContain('<meta name="facebook-domain-verification" content="6vshg2r11u1u49pccboe5enk7hzxdl">');
  });
});
