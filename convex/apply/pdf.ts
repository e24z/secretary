"use node";
// Markdown in, PDF out, in plain TypeScript, so it runs inside Convex (convex/apply/documents.ts). The agent
// writes a CV or cover letter as Markdown, picks a style and may lay its own CSS over it (css.ts); a change is a new PDF.
// A style is one entry in `styles`. In a style, a lineHeight needs a fontSize beside it: alone it is measured from 18pt.
import { createElement as h, type ReactElement, type ReactNode } from "react";
import { Document, Font, Link, Page, renderToBuffer, Text, View, type Styles } from "@react-pdf/renderer";
import { marked, type Token, type Tokens } from "marked";
import { readCss, type Part } from "./css";

// Fonts come from npm packages on jsDelivr at a fixed version, with the accented letters PDF's own fonts lack.
const npm = "https://cdn.jsdelivr.net/npm";
const family = (name: string, files: [regular: string, italic: string, bold: string, boldItalic: string]) => Font.register({
  family: name, fonts: files.map((src, i) => ({ src: `${npm}/${src}`, fontStyle: i % 2 ? "italic" as const : "normal" as const, fontWeight: i < 2 ? 400 : 700 })),
});
const cmu = (f: string) => `computer-modern@0.1.3/fonts/cmu-serif-${f}.ttf`;
const arimo = (f: string) => `@expo-google-fonts/arimo@0.4.1/${f}.ttf`;
family("CMU Serif", [cmu("500-roman"), cmu("500-italic"), cmu("700-roman"), cmu("700-italic")]);
family("Arimo", [arimo("400Regular/Arimo_400Regular"), arimo("400Regular_Italic/Arimo_400Regular_Italic"), arimo("700Bold/Arimo_700Bold"), arimo("700Bold_Italic/Arimo_700Bold_Italic")]);
Font.registerHyphenationCallback((word) => [word]); // no word is broken across lines

type Sheet = Record<Part, Styles[string]>;

const plain: Sheet = {
  page: { paddingVertical: "16mm", paddingHorizontal: "18mm", fontFamily: "Arimo", fontSize: 10.5, lineHeight: 1.4, color: "#1a1a1a" },
  h1: { fontSize: 20, fontWeight: 700, lineHeight: 1.3, marginBottom: 2 },
  contact: { color: "#444", marginBottom: 6 },
  h2: { fontSize: 11.5, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.7, borderBottom: "0.75pt solid #999", paddingBottom: 2, marginTop: 14, marginBottom: 6 },
  h3: { fontWeight: 700, marginTop: 8, marginBottom: 2 },
  h4: { marginBottom: 2 },
  aside: {},
  em: { fontStyle: "italic" },
  p: { marginBottom: 6 },
  list: { marginBottom: 6 },
  item: { marginBottom: 2 },
  bullet: { width: 14, paddingLeft: 4 },
  link: { color: "#1a1a1a", textDecoration: "none" },
  contactLink: { color: "#444", textDecoration: "none" },
};

// The layout of Jake Gutierrez's LaTeX resume (github.com/jakegut/resume, MIT), from its resume.tex, on A4 for UK
// employers: half-inch margins, 11pt Computer Modern, the name centred over one contact line, small-caps section
// headings over a rule, and each entry as rows with text on both sides.
const jake: Sheet = {
  page: { padding: 36, fontFamily: "CMU Serif", fontSize: 11, lineHeight: 1.24, color: "#000" },
  h1: { fontSize: 24.9, fontWeight: 700, textAlign: "center", lineHeight: 1.1 },
  contact: { fontSize: 10, textAlign: "center", marginTop: 1 },
  h2: { fontSize: 12, borderBottom: "0.4pt solid #000", marginTop: 6, marginBottom: 4, paddingBottom: 1 },
  h3: { fontSize: 11, fontWeight: 700, lineHeight: 1.35, marginTop: 5, marginLeft: 10.8, marginRight: 5 },
  h4: { fontSize: 10, fontStyle: "italic", lineHeight: 1.35, marginLeft: 10.8, marginRight: 5 },
  aside: { fontWeight: 400 },
  em: { fontStyle: "italic", fontWeight: 400 },
  p: { fontSize: 10, marginLeft: 10.8 },
  list: { fontSize: 10, marginTop: 1, marginBottom: 2, marginLeft: 10.8 },
  item: { marginBottom: 1.8 },
  bullet: { width: 23, paddingLeft: 12 },
  link: { color: "#000", textDecoration: "none" },
  contactLink: { color: "#000", textDecoration: "underline" },
};

export const styles = { jake, plain };
export type Style = keyof typeof styles;

/** The style with the agent's CSS over it. */
function styled(style: Style, css: string) {
  const { size = "A4", rules } = readCss(css), base = styles[style];
  const s = Object.fromEntries(Object.entries(base).map(([part, was]) => [part, { ...was, ...rules[part as Part] }])) as Sheet;
  // A page's line height comes down to its texts as points, not as the multiple CSS means, so a text of its own size is given the multiple.
  for (const [name, part] of Object.entries(s)) if (part.fontSize && !part.lineHeight && (rules.page?.lineHeight || rules[name as Part]?.fontSize)) part.lineHeight = s.page.lineHeight;
  for (const part of Object.values(s)) if (part.lineHeight && !part.fontSize) part.fontSize = s.page.fontSize;
  const smallCaps = style === "jake" && !rules.h2?.textTransform;
  return { size, s, smallCaps };
}

const entities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": "\u00a0" };
const plainText = (s: string) => s.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/gu, (e) => entities[e]);

/** Bold, italics, links and line breaks. HTML other than <br> is left out. */
function inline(tokens: Token[] = [], s: Sheet, link: keyof Sheet = "link"): ReactNode[] {
  return tokens.map((t, key) => {
    const inner = () => inline((t as Tokens.Strong).tokens, s, link);
    switch (t.type) {
      case "strong": return h(Text, { key, style: { fontWeight: 700 } }, ...inner());
      case "em": return h(Text, { key, style: s.em }, ...inner());
      case "del": return h(Text, { key, style: { textDecoration: "line-through" } }, ...inner());
      case "link": return h(Link, { key, src: (t as Tokens.Link).href, style: s[link] }, ...inner());
      case "br": return "\n";
      case "html": return /^<br\s*\/?>$/iu.test(t.raw.trim()) ? "\n" : "";
      default: return (t as Tokens.Text).tokens ? h(Text, { key }, ...inner()) : plainText((t as Tokens.Text).text ?? "").replace(/\n/gu, " ");
    }
  });
}

/** Small capitals: what was lower case becomes smaller capitals. */
const smallCaps = (text: string, size: number) => text.split(/(\p{Ll}+)/u).filter(Boolean)
  .map((part, key) => /^\p{Ll}/u.test(part) ? h(Text, { key, style: { fontSize: size * 0.78 } }, part.toUpperCase()) : part);

// Markdown has no line with text on both sides, which a CV needs for a role and its dates. So in a ### or ####
// heading the last " | " splits it: "### **Gitlytics** | *Python, Flask* | June 2020 – Present" puts the dates right.
function row(t: Tokens.Heading, s: Sheet, key: number) {
  const style = t.depth === 3 ? s.h3 : s.h4, at = t.text.lastIndexOf(" | ");
  const side = (text: string) => inline(marked.Lexer.lexInline(text.trim()), s);
  if (at < 0) return h(Text, { key, style, minPresenceAhead: 20 }, ...inline(t.tokens, s));
  const { marginTop = 0, marginBottom = 0, marginLeft = 0, marginRight = 0, ...text } = style; // the row takes the margins, its two texts the rest
  return h(View, { key, style: { marginTop, marginBottom, marginLeft, marginRight, flexDirection: "row", justifyContent: "space-between", gap: 11 }, wrap: false, minPresenceAhead: 20 },
    h(Text, { style: { ...text, flexShrink: 1 } }, ...side(t.text.slice(0, at))), h(Text, { style: { ...text, ...s.aside } }, ...side(t.text.slice(at + 3))));
}

function blocks(tokens: Token[], s: Sheet, small: boolean): ReactElement[] {
  const shown = tokens.filter((t) => t.type !== "space");
  return shown.flatMap((t, key): ReactElement[] => {
    switch (t.type) {
      case "heading": {
        const head = t as Tokens.Heading;
        if (head.depth === 1) return [h(Text, { key, style: s.h1 }, ...inline(head.tokens, s))];
        if (head.depth === 2) return [h(View, { key, style: s.h2, wrap: false, minPresenceAhead: 30 },
          h(Text, {}, ...(small ? smallCaps(plainText(head.text), s.h2.fontSize as number) : inline(head.tokens, s))))];
        return [row(head, s, key)];
      }
      case "list": {
        const list = t as Tokens.List;
        return [h(View, { key, style: s.list }, ...list.items.map((item, i) => h(View, { key: i, style: { ...s.item, flexDirection: "row" }, wrap: false },
          h(Text, { style: s.bullet }, list.ordered ? `${Number(list.start || 1) + i}.` : "•"),
          h(View, { style: { flex: 1 } }, ...item.tokens.map((x, j) => x.type === "list" || x.type === "paragraph"
            ? h(View, { key: j }, ...(x.type === "list" ? blocks([x], s, small) : [h(Text, {}, ...inline((x as Tokens.Paragraph).tokens, s))]))
            : h(Text, { key: j }, ...inline([x], s)))))))];
      }
      case "blockquote": return blocks((t as Tokens.Blockquote).tokens, s, small);
      case "hr": return [h(View, { key, style: { borderBottom: "0.5pt solid #999", marginVertical: 6 } })];
      case "table": return [h(View, { key, style: s.p }, ...[(t as Tokens.Table).header, ...(t as Tokens.Table).rows].map((cells, i) =>
        h(View, { key: i, style: { flexDirection: "row", gap: 8 } }, ...cells.map((c, j) => h(Text, { key: j, style: { flex: 1, ...(i ? {} : { fontWeight: 700 }) } }, ...inline(c.tokens, s))))))];
      case "html": case "def": return [];
      default: {
        const contact = key === 1 && shown[0].type === "heading" && (shown[0] as Tokens.Heading).depth === 1;
        const { tokens: inside, text } = t as Tokens.Paragraph;
        return [h(Text, { key, style: contact ? s.contact : s.p }, ...(inside ? inline(inside, s, contact ? "contactLink" : "link") : [text ?? ""]))];
      }
    }
  });
}

/** The Markdown as a PDF, A4 unless the CSS says letter, and how many pages it came to. */
export async function makePdf({ markdown, style = "jake", css = "", title = "CV" }: { markdown: string; style?: Style; css?: string; title?: string }) {
  let pages = 1;
  const { size, s, smallCaps: small } = styled(style, css);
  const count = h(Text, { fixed: true, style: { position: "absolute" }, render: ({ totalPages }: { totalPages?: number }) => { pages = Math.max(pages, totalPages ?? 1); return ""; } });
  const pdf = await renderToBuffer(h(Document, { title }, h(Page, { size, style: s.page }, ...blocks(marked.lexer(markdown), s, small), count)));
  return { pdf: new Uint8Array(pdf), pages };
}
