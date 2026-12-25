"use node";
// An agent's CSS for a CV or cover letter, laid over one of the styles in pdf.ts. The PDF is not made by a browser, so
// this takes the selectors and properties that mean something here and refuses the rest by name: an agent cannot see
// the page as it writes, and a rule that quietly did nothing would mislead it.
import { ConvexError } from "convex/values";
import postcss from "postcss";

/** What each selector styles, by its name in a style. */
export const parts = { body: "page", h1: "h1", ".contact": "contact", h2: "h2", h3: "h3", h4: "h4", ".right": "aside", p: "p", ul: "list", ol: "list", li: "item", ".bullet": "bullet", a: "link", ".contact a": "contactLink", em: "em" } as const;
export type Part = typeof parts[keyof typeof parts];
export const fonts = ["CMU Serif", "Arimo"];
export const sizes = { a4: "A4", letter: "LETTER" } as const;

type Rules = Record<string, string | number>;
export type Overrides = { size?: "A4" | "LETTER"; rules: Partial<Record<Part, Rules>> };

const sides = ["Top", "Right", "Bottom", "Left"];
const boxes = ["margin", "padding"].flatMap((p) => [p, ...sides.map((s) => `${p}-${s.toLowerCase()}`)]);
const lengths = new Set([...boxes, "font-size", "letter-spacing", "text-indent", "width"]);
const others = new Set(["font-family", "font-weight", "font-style", "line-height", "text-align", "text-transform", "text-decoration", "color", "background-color", "border-top", "border-bottom"]);

const no = (why: string): never => { throw new ConvexError(`The CSS was not used: ${why}`); };
const points: Record<string, number> = { pt: 1, px: 0.75, in: 72, mm: 72 / 25.4, cm: 72 / 2.54 };
const measure = /^(-?(?:\d+\.?\d*|\.\d+))(pt|px|in|mm|cm)$/iu;

function length(text: string, where: string): number {
  if (Number(text) === 0) return 0;
  const m = measure.exec(text);
  return m ? Number(m[1]) * points[m[2].toLowerCase()] : no(`"${text}" in ${where} is not a length in pt, px, in, mm or cm.`);
}

const camel = (prop: string) => prop.replace(/-(\w)/gu, (_, c: string) => c.toUpperCase());

function declared(prop: string, value: string, where: string): Rules {
  if (prop === "margin" || prop === "padding") {
    const [top, right = top, bottom = top, left = right] = value.split(/\s+/u).map((x) => length(x, where));
    return Object.fromEntries([top, right, bottom, left].map((n, i) => [prop + sides[i], n]));
  }
  if (lengths.has(prop)) return { [camel(prop)]: length(value, where) };
  if (prop === "font-family") {
    const font = value.split(",").map((f) => f.trim().replace(/^["']|["']$/gu, "")).find((f) => fonts.includes(f));
    return { fontFamily: font ?? no(`the fonts are ${fonts.join(" and ")}, not ${value}.`) };
  }
  if (prop === "line-height") return { lineHeight: Number(value) > 0 ? Number(value) : no(`line-height in ${where} takes a plain number, such as 1.2.`) };
  if (!others.has(prop)) return no(`${prop} is not supported (${where}). These are: ${[...lengths, ...others].join(", ")}.`);
  if (prop.startsWith("border")) return { [camel(prop)]: value === "none" ? "0pt solid #000" : value.split(/\s+/u).map((x) => measure.test(x) ? `${length(x, where)}pt` : x).join(" ") };
  return { [camel(prop)]: /^\d+$/u.test(value) ? Number(value) : value };
}

export function readCss(css: string): Overrides {
  let root: postcss.Root;
  try { root = postcss.parse(css); } catch (e) { return no((e as Error).message); }
  const out: Overrides = { rules: {} };
  const add = (part: Part, rules: Rules) => { out.rules[part] = { ...out.rules[part], ...rules }; };
  for (const node of root.nodes) {
    if (node.type === "comment") continue;
    if (node.type === "atrule" && node.name === "page" && !node.params) {
      for (const d of node.nodes ?? []) {
        if (d.type !== "decl") continue;
        if (d.prop === "size") out.size = sizes[d.value.toLowerCase() as keyof typeof sizes] ?? no("the page size is A4 or letter.");
        else if (/^margin(-(top|right|bottom|left))?$/u.test(d.prop)) add("page", declared(d.prop.replace("margin", "padding"), d.value, "@page")); // a page's margin is the room inside it
        else no(`@page takes size and margin, not ${d.prop}.`);
      }
    } else if (node.type === "rule") {
      for (const selector of node.selectors) {
        const part = parts[selector.replace(/\s+/gu, " ") as keyof typeof parts] ?? no(`nothing here matches "${selector}". The selectors are @page, ${Object.keys(parts).join(", ")}.`);
        for (const d of node.nodes) if (d.type === "decl") {
          if (part === "page" && /^(margin|padding)/u.test(d.prop)) no("set the page's margin in @page, not body.");
          add(part, declared(d.prop.toLowerCase(), d.value, selector));
        }
      }
    } else no(`"${node.toString().slice(0, 60)}" is not a rule it can use: only @page and plain rules.`);
  }
  return out;
}
