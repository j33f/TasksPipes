/**
 * Reads the sheets of an Excel workbook (.xlsx) as lines of text cells, like a CSV file: what Monday.com, Wrike or
 * Microsoft Planner export. A workbook is a zip of XML files, read here with a small linear scanner (no regular
 * expression runs over the whole document). Dates come out as YYYY-MM-DD, numbers as written, booleans as
 * TRUE/FALSE.
 */
import { HttpError } from "./errors.js";
import { unzip } from "./unzip.js";

export interface Sheet {
  name: string;
  rows: string[][];
}

const MAX_ROWS = 100_000;
const MAX_COLUMNS = 500;

// ---------------------------------------------------------------------------
// XML scanning

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** Text with its character and entity references replaced. */
export function decodeXml(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/g, (m, ref: string) => {
    if (ref[0] !== "#") return ENTITIES[ref] ?? m;
    const code = ref[1] === "x" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

/** The attributes of a tag (the text between its name and its end), names without their prefix. */
function attributes(s: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[m[1].replace(/^.*:/, "")] = decodeXml(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

interface Handlers {
  open?: (name: string, attrs: Record<string, string>, empty: boolean) => void;
  close?: (name: string) => void;
  text?: (text: string) => void;
}

/** Goes through a document once, calling the handlers; tag names lose their prefix ("x:row" is "row"). */
export function scanXml(xml: string, h: Handlers) {
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      h.text?.(decodeXml(xml.slice(i)));
      break;
    }
    if (lt > i) h.text?.(decodeXml(xml.slice(i, lt)));
    if (xml.startsWith("<!--", lt)) {
      const e = xml.indexOf("-->", lt + 4);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const e = xml.indexOf("]]>", lt + 9);
      h.text?.(xml.slice(lt + 9, e < 0 ? n : e));
      i = e < 0 ? n : e + 3;
      continue;
    }
    const gt = xml.indexOf(">", lt + 1);
    if (gt < 0) break;
    const tag = xml.slice(lt + 1, gt);
    i = gt + 1;
    if (tag[0] === "?" || tag[0] === "!") continue;
    if (tag[0] === "/") {
      h.close?.(tag.slice(1).trim().replace(/^.*:/, ""));
      continue;
    }
    const empty = tag.endsWith("/");
    const body = empty ? tag.slice(0, -1) : tag;
    const sp = body.search(/\s/);
    const name = (sp < 0 ? body : body.slice(0, sp)).replace(/^.*:/, "");
    h.open?.(name, sp < 0 ? {} : attributes(body.slice(sp)), empty);
    if (empty) h.close?.(name);
  }
}

// ---------------------------------------------------------------------------
// Workbook parts

/** Shared strings: the text of each <si>, its runs together, phonetic hints left out. */
function sharedStrings(xml: string | undefined): string[] {
  const out: string[] = [];
  if (!xml) return out;
  let cur: string | null = null;
  let inT = false;
  let phonetic = 0;
  scanXml(xml, {
    open: (name, _a, empty) => {
      if (name === "si") cur = "";
      else if (name === "t" && !empty) inT = true;
      else if (name === "rPh") phonetic++;
    },
    close: (name) => {
      if (name === "si" && cur !== null) {
        out.push(cur);
        cur = null;
      } else if (name === "t") inT = false;
      else if (name === "rPh") phonetic--;
    },
    text: (t) => {
      if (inT && !phonetic && cur !== null) cur += t;
    },
  });
  return out;
}

/** Built-in number formats that are dates (ECMA-376, 18.8.30). */
const DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

/** Whether a custom format code shows a date: it holds d or y outside quoted text, [colours] and escapes. */
const isDateCode = (code: string) => /[dy]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ""));

/** For each cell style (its index), whether it shows a date. */
function dateStyles(xml: string | undefined): boolean[] {
  if (!xml) return [];
  const custom = new Map<number, string>();
  const styles: boolean[] = [];
  let inXfs = false;
  scanXml(xml, {
    open: (name, a) => {
      if (name === "numFmt") custom.set(Number(a.numFmtId), a.formatCode ?? "");
      else if (name === "cellXfs") inXfs = true;
      else if (name === "xf" && inXfs) {
        const id = Number(a.numFmtId ?? 0);
        styles.push(DATE_FORMATS.has(id) || (custom.has(id) && isDateCode(custom.get(id)!)));
      }
    },
    close: (name) => {
      if (name === "cellXfs") inXfs = false;
    },
  });
  return styles;
}

/** A serial day number as YYYY-MM-DD (and its time, if any), from 1900 (or 1904 when the workbook says so). */
export function serialDate(serial: number, date1904 = false): string {
  // Excel counts a 29 February 1900 that never was: days before March 1900 are one off, and rare.
  const d = new Date(Math.round((serial - (date1904 ? 24107 : 25569)) * 86_400_000));
  if (Number.isNaN(d.getTime())) return String(serial);
  const iso = d.toISOString();
  return iso.slice(11, 19) === "00:00:00" ? iso.slice(0, 10) : `${iso.slice(0, 10)}T${iso.slice(11, 16)}`;
}

/** The column index of a cell reference ("B7" → 1). */
function columnOf(ref: string | undefined): number | null {
  const m = ref?.match(/^([A-Z]{1,3})\d*$/i);
  if (!m) return null;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

interface Cell {
  col: number;
  type: string;
  style: number;
  v: string;
  inline: string;
}

/** The cells of a sheet, as lines of text (empty lines kept, trailing empty cells dropped). */
function sheetRows(xml: string, strings: string[], dates: boolean[], date1904: boolean): string[][] {
  const rows: string[][] = [];
  let row: string[] | null = null;
  let rowIndex = -1;
  let cell: Cell | null = null;
  let col = -1;
  let inV = false;
  let inInline = 0;
  let inT = false;
  scanXml(xml, {
    open: (name, a, empty) => {
      if (name === "row") {
        const r = Number(a.r);
        rowIndex = Number.isInteger(r) && r > 0 ? r - 1 : rowIndex + 1;
        if (rowIndex >= MAX_ROWS) throw new HttpError(400, "At most {n} lines can be read from a sheet", { n: MAX_ROWS });
        row = [];
        col = -1;
      } else if (name === "c" && row) {
        col = columnOf(a.r) ?? col + 1;
        cell = { col, type: a.t ?? "n", style: Number(a.s ?? 0), v: "", inline: "" };
      } else if (cell && name === "v" && !empty) inV = true;
      else if (cell && name === "is") inInline++;
      else if (cell && inInline && name === "t" && !empty) inT = true;
    },
    close: (name) => {
      if (name === "v") inV = false;
      else if (name === "t") inT = false;
      else if (name === "is") inInline = Math.max(0, inInline - 1);
      else if (name === "c" && cell && row) {
        if (cell.col < MAX_COLUMNS) {
          while (row.length < cell.col) row.push("");
          row[cell.col] = cellText(cell, strings, dates, date1904);
        }
        cell = null;
      } else if (name === "row" && row) {
        while (rows.length < rowIndex) rows.push([]);
        while (row.length && !row[row.length - 1]) row.pop();
        rows[rowIndex] = row;
        row = null;
      }
    },
    text: (t) => {
      if (!cell) return;
      if (inV) cell.v += t;
      else if (inT) cell.inline += t;
    },
  });
  while (rows.length && !rows[rows.length - 1].some((c) => c.trim())) rows.pop();
  return rows;
}

function cellText(c: Cell, strings: string[], dates: boolean[], date1904: boolean): string {
  switch (c.type) {
    case "s":
      return strings[Number(c.v)] ?? "";
    case "inlineStr":
      return c.inline;
    case "str":
      return c.v;
    case "b":
      return c.v === "1" ? "TRUE" : "FALSE";
    case "e":
      return "";
    default: {
      const v = c.v.trim();
      if (!v) return "";
      const n = Number(v);
      if (dates[c.style] && Number.isFinite(n)) return serialDate(n, date1904);
      return v;
    }
  }
}

/** The sheets of a workbook (name and target part), in their order. */
function workbookSheets(workbook: string, rels: string | undefined) {
  const targets = new Map<string, string>();
  if (rels) {
    scanXml(rels, {
      open: (name, a) => {
        if (name === "Relationship" && a.Id && a.Target) targets.set(a.Id, a.Target);
      },
    });
  }
  const sheets: { name: string; part: string }[] = [];
  let date1904 = false;
  scanXml(workbook, {
    open: (name, a) => {
      if (name === "workbookPr") date1904 = a.date1904 === "1" || a.date1904 === "true";
      if (name !== "sheet") return;
      const target = targets.get(a.id ?? "") ?? `worksheets/sheet${sheets.length + 1}.xml`;
      const part = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
      sheets.push({ name: a.name ?? `Sheet${sheets.length + 1}`, part });
    },
  });
  return { sheets, date1904 };
}

/** Every sheet of an .xlsx workbook, as lines of text cells. */
export function readXlsx(buf: Buffer): Sheet[] {
  const files = unzip(buf, (n) => n.startsWith("xl/") && (n.endsWith(".xml") || n.endsWith(".rels")));
  const text = (name: string) => files.get(name)?.toString("utf8");
  const workbook = text("xl/workbook.xml");
  if (!workbook) throw new HttpError(400, "This is not an Excel workbook (.xlsx)");
  const { sheets, date1904 } = workbookSheets(workbook, text("xl/_rels/workbook.xml.rels"));
  const strings = sharedStrings(text("xl/sharedStrings.xml"));
  const dates = dateStyles(text("xl/styles.xml"));
  return sheets.map((s) => ({ name: s.name, rows: sheetRows(text(s.part) ?? "", strings, dates, date1904) }));
}
