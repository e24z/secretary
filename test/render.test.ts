import { describe, expect, it } from "vitest";
import { extractText, getDocumentProxy } from "unpdf";
import { makePdf } from "../convex/apply/pdf";
import { fonts, parts, readCss } from "../convex/apply/css";
import { CSS } from "../convex/apply/tools";

// A fictional applicant's CV.
const cv = `# Ada Example

ada@example.test · Exampleton

## Experience

### **Example Ltd** | London

#### *Research assistant* | Jun 2025 – Aug 2025

- Built a small thing that measured another thing.

## Education

BSc Mathematics, Example University`;

// Fetches the fonts from jsDelivr.
describe("a CV as a PDF", () => {
  it("fits one page, with text a form's own reader can take out", async () => {
    for (const style of ["jake", "plain"] as const) {
      const { pdf, pages } = await makePdf({ markdown: cv, style, title: "CV" });
      expect(pages).toBe(1);
      expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe("%PDF-");
      const { text } = await extractText(await getDocumentProxy(new Uint8Array(pdf)), { mergePages: true });
      for (const part of ["Ada Example", "Example Ltd", "Research assistant", "Jun 2025 – Aug 2025"]) expect(text).toContain(part);
      expect(text).not.toMatch(/[#*|]/u);
    }
  }, 60_000);

  it("fits more on a page by the agent's CSS, on the paper it asks for", async () => {
    const markdown = `${cv}\n\n${"- A line of an ordinary length about a thing that was built\n".repeat(40)}`;
    const css = "@page { size: letter; margin: 0.3in } h2 { margin: 2pt 0; text-transform: uppercase } ul { font-size: 9.5pt } li { margin-bottom: 0 }";
    expect((await makePdf({ markdown })).pages).toBe(2);
    const { pdf, pages } = await makePdf({ markdown, css });
    expect(pages).toBe(1);
    const page = await (await getDocumentProxy(new Uint8Array(pdf))).getPage(1);
    expect(page.view).toEqual([0, 0, 612, 792]);
    const left = Math.min(...(await page.getTextContent()).items.flatMap((i) => "str" in i && i.str.trim() ? [i.transform[4] as number] : []));
    expect(left).toBeCloseTo(21.6, 0); // 0.3in
  }, 60_000);

  it("takes body's line-height as a multiple of each text's own size", async () => {
    const step = async (css: string) => {
      const page = await (await getDocumentProxy(new Uint8Array((await makePdf({ markdown: "- One\n".repeat(3), css })).pdf))).getPage(1);
      const [a, b] = (await page.getTextContent()).items.flatMap((i) => "str" in i && i.str.includes("One") ? [i.transform[5] as number] : []);
      return a - b;
    };
    expect(await step("body { line-height: 1.5 } ul { font-size: 20pt } li { margin: 0 }")).toBeCloseTo(30, 0);
  }, 60_000);

  it("refuses CSS that would do nothing, and says what it takes", () => {
    for (const name of [...Object.keys(parts), ...fonts]) expect(CSS).toContain(name); // what the agent is told is what there is
    expect(readCss("/* tight */ h1, h2 { margin: 1pt 0.1in }").rules).toEqual({ h1: { marginTop: 1, marginRight: 7.2, marginBottom: 1, marginLeft: 7.2 }, h2: { marginTop: 1, marginRight: 7.2, marginBottom: 1, marginLeft: 7.2 } });
    for (const [css, why] of [[".spacer { margin: 0 }", /selectors are @page/], ["h3 { display: flex }", /display is not supported/], ["h1 { font-size: 2em }", /not a length/],
      ["body { font-family: Papyrus }", /fonts are/], ["@import url('x.css');", /only @page/], ["h1 { font-size: 2pt", /Unclosed/], ["body { margin: 1in }", /in @page/]] as const) expect(() => readCss(css)).toThrow(why);
  });

  it("counts a long one's pages", async () => {
    expect((await makePdf({ markdown: `${cv}\n\n${"- A line that keeps going\n".repeat(120)}`, title: "CV" })).pages).toBeGreaterThan(1);
  }, 60_000);
});
