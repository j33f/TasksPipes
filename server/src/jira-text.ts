/**
 * Jira's two text formats, as Markdown: the Atlassian Document Format (Jira Cloud's API) and wiki markup (Jira Data
 * Center's API, and the CSV exports). What has no Markdown equivalent (colours, panels' frames…) keeps its text.
 */

// ---------------------------------------------------------------------------
// Atlassian Document Format

export interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type?: string; attrs?: Record<string, unknown> }[];
  content?: AdfNode[];
}

/** Deeper than any real document: what is below is dropped. */
const MAX_DEPTH = 40;

/** Characters Markdown would read as formatting. */
const escapeText = (s: string) => s.replace(/[\\`*[\]<]/g, "\\$&");
const isLink = (url: string) => /^(?:https?:\/\/|mailto:)/i.test(url);
/** An address as Markdown takes it between parentheses. */
export const markdownUrl = (url: string) => url.replace(/[()\s<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
const link = (text: string, url: string) => (isLink(url) ? `[${text}](${markdownUrl(url)})` : text);
/** A mark around a text, its outer spaces kept outside (Markdown ignores "** bold**"). */
function wrap(text: string, mark: string): string {
  const inner = text.trim();
  if (!inner) return text;
  const at = text.indexOf(inner);
  return `${text.slice(0, at)}${mark}${inner}${mark}${text.slice(at + inner.length)}`;
}
/** Every line after the first one indented (what a list item holds). */
const indent = (s: string, by: string) => s.replace(/\n(?!\n|$)/g, `\n${by}`);
const quote = (s: string) => s.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");
/** A fence longer than any run of backquotes in the code. */
function fence(code: string, language = ""): string {
  let mark = "```";
  while (code.includes(mark)) mark += "`";
  return `${mark}${language.replace(/[^\w+#.-]/g, "")}\n${code.replace(/\n$/, "")}\n${mark}`;
}
const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "");

function adfText(n: AdfNode): string {
  const marks = new Map((Array.isArray(n.marks) ? n.marks : []).map((m) => [m?.type, m?.attrs ?? {}]));
  const raw = str(n.text);
  let out = marks.has("code") ? `\`${raw.replace(/`/g, "'")}\`` : escapeText(raw);
  if (marks.has("strong")) out = wrap(out, "**");
  if (marks.has("em")) out = wrap(out, "_");
  if (marks.has("strike")) out = wrap(out, "~~");
  const href = str(marks.get("link")?.href);
  return href ? link(out, href) : out;
}

/** The inline content of a paragraph, heading, cell… */
function adfInline(nodes: AdfNode[] | undefined, depth: number): string {
  if (depth > MAX_DEPTH || !Array.isArray(nodes)) return "";
  return nodes.map((n) => {
    const a = n?.attrs ?? {};
    switch (n?.type) {
      case "text": return adfText(n);
      case "hardBreak": return "  \n";
      case "mention": return `@${escapeText(str(a.text).replace(/^@/, "")) || "?"}`;
      case "emoji": return str(a.text) || str(a.shortName);
      case "date": {
        const d = new Date(Number(a.timestamp));
        return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
      }
      case "status": return `**${escapeText(str(a.text))}**`;
      case "inlineCard": return isLink(str(a.url)) ? `<${str(a.url).replace(/[<>\s]/g, encodeURIComponent)}>` : "";
      default: return adfInline(n?.content, depth + 1);
    }
  }).join("");
}

/** A bar inside a cell, escaped: an odd number of backslashes before it (some may be there already). */
const escapeBar = (m: string) => (m.length % 2 ? `${m.slice(0, -1)}\\|` : m);

function adfTable(n: AdfNode, depth: number): string {
  const rows = (n.content ?? []).map((r) => (r?.content ?? []).map((c) => adfBlocks(c?.content, depth + 2).replace(/\s*\n\s*/g, " ").replace(/\\*\|/g, escapeBar)));
  return markdownTable(rows);
}

function markdownTable(rows: string[][]): string {
  const width = Math.max(0, ...rows.map((r) => r.length));
  if (!width) return "";
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
  return [line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n");
}

function adfList(n: AdfNode, depth: number): string {
  const start = Number(n.attrs?.order ?? 1) || 1;
  return (n.content ?? []).map((item, i) => {
    const head = n.type === "orderedList" ? `${start + i}. ` : n.type === "taskList" ? `- [${item?.attrs?.state === "DONE" ? "x" : " "}] ` : "- ";
    if (item?.type === "taskList") return `  ${indent(adfList(item, depth + 1), "  ")}`;
    const text = item?.type === "taskItem" || item?.type === "decisionItem" ? adfInline(item.content, depth + 1) : adfBlocks(item?.content, depth + 1, "\n");
    return head + indent(text, " ".repeat(n.type === "orderedList" ? head.length : 2));
  }).join("\n");
}

function adfBlock(n: AdfNode, depth: number): string {
  const a = n?.attrs ?? {};
  switch (n?.type) {
    case "paragraph": return adfInline(n.content, depth + 1).trim();
    case "heading": return `${"#".repeat(Math.min(6, Math.max(1, Number(a.level) || 1)))} ${adfInline(n.content, depth + 1).trim()}`;
    case "bulletList":
    case "orderedList":
    case "taskList":
    case "decisionList": return adfList(n, depth + 1);
    case "codeBlock": return fence((n.content ?? []).map((c) => str(c?.text)).join(""), str(a.language));
    case "blockquote":
    case "panel": return quote(adfBlocks(n.content, depth + 1));
    case "rule": return "---";
    case "table": return adfTable(n, depth + 1);
    case "expand":
    case "nestedExpand": return [a.title ? `**${escapeText(str(a.title))}**` : "", adfBlocks(n.content, depth + 1)].filter(Boolean).join("\n\n");
    // The files themselves come as attachments; only their name shows where they were.
    case "media": return a.type === "external" ? link(escapeText(str(a.alt)) || "image", str(a.url)) : a.alt ? `_${escapeText(str(a.alt))}_` : "";
    case "blockCard":
    case "embedCard": return isLink(str(a.url)) ? `<${str(a.url).replace(/[<>\s]/g, encodeURIComponent)}>` : "";
    case "text":
    case "mention":
    case "hardBreak": return adfInline([n], depth + 1);
    default: return adfBlocks(n?.content, depth + 1);
  }
}

function adfBlocks(nodes: AdfNode[] | undefined, depth: number, between = "\n\n"): string {
  if (depth > MAX_DEPTH || !Array.isArray(nodes)) return "";
  return nodes.map((n) => adfBlock(n, depth)).filter(Boolean).join(between);
}

/** An Atlassian document as Markdown. */
export const adfToMarkdown = (doc: unknown): string => (doc && typeof doc === "object" ? adfBlocks((doc as AdfNode).content, 0).trim() : "");

// ---------------------------------------------------------------------------
// Wiki markup

/** Inline marks of one line of wiki markup. */
function wikiInline(line: string): string {
  const kept: string[] = [];
  const keep = (s: string) => `\u0000${kept.push(s) - 1}\u0000`;
  const mark = (s: string, char: string, md: string) => s.replace(new RegExp(`(^|[^\\w\\\\${char}])\\${char}(?=\\S)([^\\${char}\\n]{1,2000})\\${char}(?![\\w${char}])`, "g"),
    (all, before: string, text: string) => (/\s$/.test(text) ? all : `${before}${md}${text}${md}`));
  let s = line.replace(/\u0000/g, "");
  s = s.replace(/\{\{([^{}\n]{1,2000})\}\}/g, (_, code: string) => keep(`\`${code.replace(/`/g, "'")}\``));
  s = s.replace(/\[~(?:accountid:)?([^\]\n]{1,200})\]/g, (_, who: string) => keep(`@${escapeText(who)}`));
  s = s.replace(/\[([^\]|\n]{1,2000})\|([^\]|\n]{1,2000})(?:\|[^\]\n]{0,200})?\]/g, (all, text: string, url: string) => (isLink(url.trim()) ? keep(link(escapeText(text), url.trim())) : all));
  s = s.replace(/\[((?:https?:\/\/|mailto:)[^\]|\s]{1,2000})\]/g, (_, url: string) => keep(link(escapeText(url), url)));
  // Bare addresses keep their underscores and dashes.
  s = s.replace(/https?:\/\/[^\s|\]]{1,2000}/g, (url) => keep(url));
  s = s.replace(/!([^!|\s][^!|\n]{0,300})(?:\|[^!\n]{0,200})?!/g, (all, name: string) => (/\.\w{2,5}$/.test(name) ? keep(isLink(name) ? link("image", name) : `_${escapeText(name)}_`) : all));
  s = s.replace(/\{color(?::[^}\n]{0,40})?\}/g, "");
  s = mark(s, "*", "\u0001");
  s = mark(s, "-", "~~");
  s = mark(s, "+", "");
  s = s.replace(/\u0001/g, "**").replace(/\\\\/g, "  \n");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => kept[Number(i)]);
}

/** The cells of a table line ("||a||b||" or "|a|b|"); links keep their own bar. */
function wikiCells(line: string): string[] {
  const inline = wikiInline(line.replace(/\|\|/g, "|"));
  return inline.replace(/^\|/, "").replace(/\|\s*$/, "").split("|").map((c) => c.trim());
}

/** Wiki markup as Markdown. */
export function wikiToMarkdown(source: string): string {
  const out: string[] = [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let quoting = false;
  const push = (s: string) => out.push(quoting ? quote(s) : s);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const block = line.match(/^\s*\{(code|noformat)(?::([^}]{0,200}))?\}(.*)$/);
    if (block) {
      const end = `{${block[1]}}`;
      const code: string[] = [];
      let rest: string | undefined = block[3];
      while (rest !== undefined && !rest.includes(end)) {
        code.push(rest);
        rest = lines[++i];
      }
      if (rest !== undefined) code.push(rest.slice(0, rest.indexOf(end)));
      while (code.length && !code[0].trim()) code.shift();
      const language = (block[2] ?? "").split("|").find((x) => !x.includes("=")) ?? (block[2] ?? "").match(/language=(\w+)/)?.[1] ?? "";
      push(fence(code.join("\n"), block[1] === "code" ? language : ""));
      const after = rest?.slice(rest.indexOf(end) + end.length).trim();
      if (after) push(wikiInline(after));
      continue;
    }
    let text = line;
    if (/^\s*\{quote\}/.test(text)) {
      quoting = !quoting;
      text = text.replace(/^\s*\{quote\}/, "");
      if (!text.trim()) continue;
    }
    const closes = quoting && /\{quote\}\s*$/.test(text);
    if (closes) text = text.replace("{quote}", "");
    text = text.replace(/\{panel(?::[^}]{0,300})?\}/g, "");
    const heading = text.match(/^\s*h([1-6])\.\s+(.*)$/);
    const item = text.match(/^\s*([*#-]{1,10})\s+(\S.*)$/);
    if (heading) push(`${"#".repeat(Number(heading[1]))} ${wikiInline(heading[2])}`);
    else if (/^\s*-{4,}\s*$/.test(text)) push("---");
    else if (/^\s*bq\.\s/.test(text)) push(quote(wikiInline(text.replace(/^\s*bq\.\s+/, ""))));
    else if (/^\s*\|/.test(text)) {
      const header = /^\s*\|\|/.test(text);
      const rows = [wikiCells(text.trim())];
      while (/^\s*\|/.test(lines[i + 1] ?? "")) rows.push(wikiCells(lines[++i].trim()));
      push(markdownTable(header ? rows : [rows[0].map(() => ""), ...rows]));
    } else if (item) push(`${"   ".repeat(item[1].length - 1)}${item[1].endsWith("#") ? "1." : "-"} ${wikiInline(item[2])}`);
    else push(wikiInline(text));
    if (closes) quoting = false;
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
