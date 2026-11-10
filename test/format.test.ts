import { describe, expect, it } from "vitest";
import {
  academicImpactSection,
  disclosureSection,
  hasDisclosure,
  htmlToText,
  markdownToHtml,
  withDisclosure
} from "../src/format.js";

const ctx = { client: "test-client", server: "nscc-servicedesk-mcp", timestamp: "2026-11-10T12:00:00Z" };

describe("markdownToHtml", () => {
  it("renders headings, lists, emphasis and code", () => {
    const html = markdownToHtml("## Summary\n\n- **bold** item\n- `code`\n\n```\nGet-VM\n```");
    expect(html).toContain("<h2>Summary</h2>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<pre><code>Get-VM");
  });

  it("escapes raw HTML instead of passing it through", () => {
    const html = markdownToHtml('Hello <script>alert(1)</script> <img src=x onerror="steal()">');
    expect(html).not.toMatch(/<script|<img/i);
    expect(html).toContain("&lt;script&gt;");
  });

  it("drops unsafe link schemes but keeps the label", () => {
    expect(markdownToHtml("[click](javascript:alert(1))")).toBe("<p>click</p>");
    expect(markdownToHtml("[docs](https://example.edu/a)")).toBe('<p><a href="https://example.edu/a">docs</a></p>');
  });
});

describe("htmlToText", () => {
  it("turns TDX HTML into readable text", () => {
    expect(htmlToText("<p>Line one<br/>Line two</p><ul><li>A</li><li>B &amp; C</li></ul><p>&lt;done&gt; &#39;ok&#39;</p>")).toBe(
      "Line one\nLine two\n\n- A\n- B & C\n\n<done> 'ok'"
    );
  });
});

describe("AI disclosure", () => {
  it("is appended once and detected afterwards", () => {
    const first = withDisclosure("Body text", ctx);
    expect(first.appended).toBe(true);
    expect(first.text).toContain("### AI Transparency Disclosure");
    expect(first.text).toContain("test-client");
    const second = withDisclosure(first.text, ctx);
    expect(second.appended).toBe(false);
    expect(second.text).toBe(first.text);
  });

  it("supports custom text with placeholders", () => {
    const section = disclosureSection({ ...ctx, customText: "Drafted by {client} at {timestamp}." });
    expect(section).toContain("Drafted by test-client at 2026-11-10T12:00:00Z.");
    expect(hasDisclosure(section)).toBe(true);
  });

  it("does not claim human review", () => {
    expect(disclosureSection(ctx)).not.toMatch(/reviewed|approved|verified by/i);
  });
});

describe("academicImpactSection", () => {
  it("lists the fields given and nothing when empty", () => {
    expect(academicImpactSection({ courseCode: "NETW1100", cohortSize: 24 })).toBe(
      "### Academic Impact\n\n- **Course:** NETW1100\n- **Students affected:** 24"
    );
    expect(academicImpactSection({})).toBeUndefined();
  });
});
