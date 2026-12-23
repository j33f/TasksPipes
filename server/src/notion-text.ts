/**
 * Notion's Markdown (its API's "v2" and the pages of its exports) as plain Markdown: the tags it adds for what
 * Markdown lacks (callouts, columns, mentions, dates, files…) become their closest equivalent, or their text.
 */
import { markdownUrl } from "./jira-text.js";
import { decodeXml } from "./xlsx.js";

export interface NotionTextOptions {
  /** The name of a person mentioned by id. */
  person?: (id: string) => string | undefined;
  /** Whether a file is stored by Notion: it is then given to `file`, and only its name stays in the text. */
  stored?: (url: string) => boolean;
  file?: (url: string, name: string) => void;
}

interface Open {
  name: string;
  attrs: Record<string, string>;
  out: string;
}

const MEDIA = new Set(["image", "file", "pdf", "audio", "video"]);
const HIDDEN = new Set(["table-of-contents", "colgroup", "col", "custom-block"]);
const isWeb = (url: string) => /^https?:\/\//i.test(url);

/** The name of a file, from its address. */
export function fileName(url: string): string {
  const last = url.replace(/[?#].*$/, "").split("/").pop() ?? "";
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

const block = (s: string) => (s.trim() ? `\n\n${s.trim()}\n\n` : "");
const mark = (s: string, m: string) => {
  const core = s.trim();
  return core ? s.replace(core, () => `${m}${core}${m}`) : s;
};
const under = (s: string, head: string) => `${head}${s.trim().split("\n").join(`\n${" ".repeat(head.trimEnd().length > 2 ? 2 : head.length)}`)}`;

export function notionMarkdown(source: string, o: NotionTextOptions = {}): string {
  const stack: Open[] = [{ name: "", attrs: {}, out: "" }];
  const add = (s: string) => {
    stack[stack.length - 1].out += s;
  };
  const link = (label: string, url: string) => {
    const shown = label.trim().replace(/[[\]\n]/g, " ");
    return isWeb(url) ? `[${shown || markdownUrl(url)}](${markdownUrl(url)})` : shown;
  };
  const media = (caption: string, url: string) => {
    const name = fileName(url);
    if (isWeb(url) && !o.stored?.(url)) return link(caption || name, url);
    if (isWeb(url)) o.file?.(url, name || "file");
    return caption.trim() && caption.trim() !== name ? `${caption.trim()} (${name})` : name;
  };

  const render = ({ name, attrs, out }: Open): string => {
    if (HIDDEN.has(name)) return "";
    if (MEDIA.has(name)) return block(media(out, attrs.source ?? ""));
    switch (name) {
      case "b": case "strong": return mark(out, "**");
      case "i": case "em": return mark(out, "_");
      case "s": case "del": return mark(out, "~~");
      case "br": return stack.some((x) => x.name === "table") ? " " : "  \n";
      case "p": return block(out);
      case "h1": case "h2": case "h3": case "h4": return block(`${"#".repeat(Number(name[1]))} ${out.trim()}`);
      case "toggle": return block(/^h[1-4]$/.test(attrs.heading ?? "") ? `${"#".repeat(Number(attrs.heading[1]))} ${out.trim()}` : out);
      case "quote": case "callout": case "aside":
        return block(`${attrs.icon && !isWeb(attrs.icon) ? `${attrs.icon} ` : ""}${out.trim()}`.replace(/^/gm, "> "));
      case "ul": case "ol": return block(out);
      case "li": {
        const parent = stack.findLast((x) => x.name === "ul" || x.name === "ol");
        return `\n${under(out, parent?.name === "ol" ? "1. " : "- ")}`;
      }
      case "todo": return `\n${under(out, `- [${attrs.checked === "true" ? "x" : " "}] `)}\n`;
      case "equation": return block(`$$\n${out.trim()}\n$$`);
      case "td": case "th": return ` ${out.trim().replace(/\s*\n\s*/g, " ").replace(/(?<!\\)\|/g, "\\|")} |`;
      case "tr": {
        const row = `| ${out.trim()}`;
        const table = stack.findLast((x) => x.name === "table");
        const first = table && !table.out.trim();
        return `\n${row}${first ? `\n|${" --- |".repeat(Math.max(1, row.split(/(?<!\\)\|/).length - 2))}` : ""}`;
      }
      case "table": return block(out);
      case "mention": {
        const url = attrs.url ?? "";
        if (isWeb(url)) return link(out, url);
        const who = out.trim() || (url.startsWith("user://") ? o.person?.(url.slice("user://".length)) : "");
        return who ? `@${who.replace(/^@/, "")}` : "";
      }
      case "date": {
        const at = (d?: string, t?: string) => [d, t].filter(Boolean).join(" ");
        return [at(attrs.start, attrs["start-time"]), at(attrs.end, attrs["end-time"])].filter(Boolean).join(" → ");
      }
      case "page": case "database": case "folder": case "bookmark": case "embed": case "link-preview": return block(link(out, attrs.url ?? attrs.source ?? ""));
      case "span": case "u": case "a": case "sub": case "sup": return out;
      default: return block(out);
    }
  };

  const text = (s: string) => {
    // Code and escaped characters are copied; what is a tag of Notion's opens or closes; the rest is text.
    const token = /`[^`\n]*`|\\\n|\\[^\n]|!\[([^\]\n]*)\]\(([^)\n]*)\)|(?<!!)\[([^\]\n]*)\]\(([^)\n]*)\)|<(\/?)([a-z][a-z0-9-]*)((?:\s+[a-z-]+="[^"]*")*)\s*(\/?)>/g;
    let from = 0;
    for (const m of s.matchAll(token)) {
      add(s.slice(from, m.index));
      from = m.index + m[0].length;
      if (m[2] !== undefined) add(media(m[1], m[2].replace(/\s+"[^"]*"$/, "")));
      else if (m[4] !== undefined) add(isWeb(m[4]) || m[4].startsWith("mailto:") ? m[0] : m[3]);
      else if (m[0] === "\\\n") add("  \n");
      else if (!m[6]) add(m[0]);
      else if (m[5]) {
        const at = stack.findLastIndex((x) => x.name === m[6]);
        // A tag closed without being opened says nothing; those left open inside another end with it.
        while (at > 0 && stack.length > at) add(render(stack.pop()!));
      } else {
        const attrs = Object.fromEntries([...m[7].matchAll(/([a-z-]+)="([^"]*)"/g)].map((a) => [a[1], decodeXml(a[2])]));
        const open = { name: m[6], attrs, out: "" };
        if (m[8] || m[6] === "br" || m[6] === "col") add(render(open));
        else if (stack.length < 100) stack.push(open);
      }
    }
    add(s.slice(from));
  };

  // Fenced code is copied as it is, whatever it holds.
  let plain: string[] = [];
  let fence = "";
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  for (const line of lines) {
    const start = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence) {
      add(`${line}\n`);
      if (start && start.startsWith(fence) && !line.trim().slice(start.length)) fence = "";
    } else if (start) {
      text(plain.map((l) => `${l}\n`).join(""));
      plain = [];
      add(`${line}\n`);
      fence = start;
    } else plain.push(line);
  }
  text(plain.join("\n"));
  while (stack.length > 1) add(render(stack.pop()!));
  return stack[0].out.replace(/\n[ \t]+\n/g, "\n\n").replace(/\n{3,}/g, "\n\n").trim();
}
