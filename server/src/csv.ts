/**
 * CSV (RFC 4180) without a dependency: reading with quoted fields and line breaks, the separator guessed from the
 * header line; writing with a byte order mark (spreadsheets then read UTF-8) and cells that a spreadsheet would run
 * as formulas neutralised.
 */

const SEPARATORS = [",", ";", "\t"] as const;
export type Separator = (typeof SEPARATORS)[number];

/** The separator used by the header line: the one found most often outside quotes. */
export function guessSeparator(text: string): Separator {
  const line = text.slice(0, text.search(/\r?\n|$/));
  const counts = new Map<Separator, number>(SEPARATORS.map((s) => [s, 0]));
  let quoted = false;
  for (const c of line) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && counts.has(c as Separator)) counts.set(c as Separator, counts.get(c as Separator)! + 1);
  }
  const [best, n] = [...counts].sort((a, b) => b[1] - a[1])[0];
  return n ? best : ",";
}

/**
 * Rows of a CSV text, each a list of cells. Empty lines are kept (as empty rows), so that rows are numbered as a
 * spreadsheet shows them; only the end of the file is trimmed.
 */
export function parseCsv(text: string, sep: Separator = guessSeparator(text)): string[][] {
  const s = text.replace(/^\uFEFF/, "");
  const p: CsvState = { rows: [], row: [], cell: "", quoted: false };
  for (let i = 0; i < s.length; i++) {
    if (p.quoted) i = quotedChar(p, s, i);
    else i = plainChar(p, s, i, sep);
  }
  p.row.push(p.cell);
  p.rows.push(p.row);
  while (p.rows.length && p.rows[p.rows.length - 1].every((x) => x === "")) p.rows.pop();
  return p.rows;
}

interface CsvState {
  rows: string[][];
  row: string[];
  cell: string;
  quoted: boolean;
}

/** A character inside quotes: a doubled quote is one quote, a single one ends the quotes. The index reached. */
function quotedChar(p: CsvState, s: string, i: number): number {
  const c = s[i];
  if (c !== '"') p.cell += c;
  else if (s[i + 1] === '"') {
    p.cell += '"';
    return i + 1;
  } else p.quoted = false;
  return i;
}

/** A character outside quotes: opening quote, separator, end of line (\n, \r or \r\n) or text. The index reached. */
function plainChar(p: CsvState, s: string, i: number, sep: string): number {
  const c = s[i];
  if (c === '"' && p.cell === "") p.quoted = true;
  else if (c === sep) {
    p.row.push(p.cell);
    p.cell = "";
  } else if (c === "\n" || c === "\r") {
    p.row.push(p.cell);
    p.rows.push(p.row);
    p.row = [];
    p.cell = "";
    if (c === "\r" && s[i + 1] === "\n") return i + 1;
  } else p.cell += c;
  return i;
}

/** One cell: quoted when needed; a value a spreadsheet would run as a formula starts with a quote mark instead. */
export function csvCell(value: unknown, sep: Separator = ","): string {
  let v = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return v.includes(sep) || /["\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** A whole file, with a byte order mark and CRLF line ends. */
export const toCsv = (rows: unknown[][], sep: Separator = ",") =>
  "\uFEFF" + rows.map((r) => r.map((c) => csvCell(c, sep)).join(sep)).join("\r\n") + "\r\n";
