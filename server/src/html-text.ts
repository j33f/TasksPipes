/**
 * The rich text of tools that keep it as HTML (Asana, monday.com), as the tree the Markdown writer of Jira's texts
 * takes (jira-text.ts). Tags it does not know only give their text.
 */
import { adfToMarkdown, type AdfNode } from "./jira-text.js";

interface Tag {
  name: string;
  attrs: Record<string, string>;
  children: (Tag | string)[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string) => s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (all, dec?: string, hex?: string, name?: string) => {
  if (name) return ENTITIES[name.toLowerCase()] ?? all;
  const code = dec ? Number(dec) : parseInt(hex!, 16);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
});
const VOID = ["hr", "img", "br"];

/** The tags of a fragment; one never closed ends with its parent, one closing nothing is dropped. */
function parseHtml(html: string): Tag {
  const root: Tag = { name: "body", attrs: {}, children: [] };
  const open = [root];
  let at = 0;
  while (at < html.length) {
    const lt = html.indexOf("<", at);
    if (lt !== at) open.at(-1)!.children.push(decode(html.slice(at, lt < 0 ? undefined : lt)));
    if (lt < 0) break;
    // The end of the tag, outside quotes.
    let end = lt + 1;
    for (let quote = ""; end < html.length && (quote || html[end] !== ">"); end++) {
      if (quote) quote = html[end] === quote ? "" : quote;
      else if (html[end] === '"' || html[end] === "'") quote = html[end];
    }
    const inside = html.slice(lt + 1, end);
    at = end + 1;
    const name = inside.match(/^\/?([a-z][a-z0-9]*)/i)?.[1].toLowerCase();
    if (!name) continue;
    if (inside.startsWith("/")) {
      const i = open.findLastIndex((t) => t.name === name);
      if (i > 0) open.length = i;
      continue;
    }
    const attrs = Object.fromEntries([...inside.matchAll(/\s([a-z-]{1,40})="([^"]*)"/gi)].map((m) => [m[1].toLowerCase(), decode(m[2])]));
    const tag: Tag = { name, attrs, children: [] };
    open.at(-1)!.children.push(tag);
    if (!inside.endsWith("/") && !VOID.includes(name)) open.push(tag);
  }
  return root;
}

const MARKS: Record<string, string> = { strong: "strong", b: "strong", em: "em", i: "em", s: "strike", code: "code" };
const textIn = (t: Tag | string, depth = 0): string => (typeof t === "string" ? t : depth > 50 ? "" : t.children.map((c) => textIn(c, depth + 1)).join(""));
type Marks = NonNullable<AdfNode["marks"]>;

function inlineNodes(t: Tag | string, marks: Marks, depth: number): AdfNode[] {
  if (typeof t === "string") return t.split("\n").flatMap((line, i) => [...(i ? [{ type: "hardBreak" }] : []), ...(line ? [{ type: "text", text: line, marks }] : [])]);
  if (depth > 50) return [];
  if (t.name === "br") return [{ type: "hardBreak" }];
  const mark = MARKS[t.name] ? { type: MARKS[t.name] } : t.name === "a" && t.attrs.href ? { type: "link", attrs: { href: t.attrs.href } } : null;
  return t.children.flatMap((c) => inlineNodes(c, mark ? [...marks, mark] : marks, depth + 1));
}

/** The blocks of a tag: some tools separate paragraphs with line breaks only. */
function blockNodes(children: (Tag | string)[], depth: number): AdfNode[] {
  const out: AdfNode[] = [];
  let line: AdfNode[] = [];
  const flush = () => {
    while (line[0]?.type === "hardBreak") line.shift();
    while (line.at(-1)?.type === "hardBreak") line.pop();
    if (line.length) out.push({ type: "paragraph", content: line });
    line = [];
  };
  if (depth > 50) return out;
  for (const c of children) {
    const name = typeof c === "string" ? "" : c.name;
    const tag = c as Tag;
    const block = (node: AdfNode) => {
      flush();
      out.push(node);
    };
    if (/^h[1-6]$/.test(name)) block({ type: "heading", attrs: { level: Number(name[1]) }, content: inlineNodes(tag, [], depth) });
    else if (name === "ul" || name === "ol") {
      const items = tag.children.filter((x): x is Tag => typeof x !== "string").map((li) => ({ type: "listItem", content: blockNodes(li.name === "li" ? li.children : [li], depth + 1) }));
      block({ type: name === "ul" ? "bulletList" : "orderedList", content: items });
    } else if (name === "pre") block({ type: "codeBlock", attrs: { language: tag.attrs["data-language"] ?? "" }, content: [{ type: "text", text: textIn(tag) }] });
    else if (name === "blockquote") block({ type: "blockquote", content: blockNodes(tag.children, depth + 1) });
    else if (name === "hr") block({ type: "rule" });
    else if (name === "table") block({ type: "table", content: rowsOf(tag, depth + 1) });
    else if (["body", "div", "p", "object"].includes(name)) {
      flush();
      out.push(...blockNodes(tag.children, depth + 1));
    } else {
      for (const n of inlineNodes(c, [], depth)) {
        if (n.type === "hardBreak" && line.at(-1)?.type === "hardBreak") flush();
        else line.push(n);
      }
    }
  }
  flush();
  return out;
}

const rowsOf = (t: Tag, depth: number): AdfNode[] => (depth > 50 ? [] : t.children.flatMap((r): AdfNode[] => {
  if (typeof r === "string") return [];
  if (r.name !== "tr") return rowsOf(r, depth + 1);
  return [{ type: "tableRow", content: r.children.filter((c): c is Tag => typeof c !== "string").map((c) => ({ type: "tableCell", content: blockNodes(c.children, depth + 1) })) }];
}));

/** A tool's rich text (HTML) as Markdown. */
export const htmlToMarkdown = (html: string) => adfToMarkdown({ type: "doc", content: blockNodes(parseHtml(html).children, 0) });
