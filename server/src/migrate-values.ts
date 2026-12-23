/**
 * What the importers of the migration read alike: the names tools give to points and start dates, and the dates of
 * their CSV exports.
 */
import type { SourceValue } from "./migrate.js";
import { norm } from "./pipe-io.js";

export const unique = (list: string[]) => [...new Set(list)];

export const POINT_NAMES = ["story points", "story point estimate", "story point", "points de story", "points d'effort", "estimation des story points", "puntos de historia", "pontos de historia", "punti storia"];
export const START_NAMES = ["start date", "date de debut", "fecha de inicio", "data de inicio", "startdatum", "data di inizio"];
export const PRIORITY_NAMES = ["priority", "priorite", "prioridad", "prioridade", "prioritat", "priorita", "task priority"];

/** A positive number as written in a tool; null when it is none. */
export const asNumber = (v: SourceValue) => {
  const n = typeof v === "number" ? v : Number(String(v).replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** What a task receives from one of its sub-tasks: the text under the sub-task's name. */
export const partText = (name: string, text: string) => `**${name.replace(/[*\n]/g, " ")}**\n\n${text}`;

const MONTHS: string[][] = [
  ["jan", "janv", "ene", "gen"], ["feb", "fevr", "fev"], ["mar", "mars", "marz", "mrz"], ["apr", "avr", "abr"], ["may", "mai", "mag", "mayo", "maio"],
  ["jun", "juin", "giu", "juni"], ["jul", "juil", "lug", "juli"], ["aug", "aout", "ago"], ["sep", "sept", "set"], ["oct", "okt", "out", "ott"], ["nov"], ["dec", "dez", "dic"],
];

/** A date of the export ("12/Jan/26 3:45 PM", "2026-01-12 15:45", "12.01.2026"…), as YYYY-MM-DD; `monthFirst` for US numbers. */
export function csvDate(s: string, monthFirst = false): string | null {
  const v = norm(s);
  const iso = v.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
  let parts: [number, number, number] | null = iso ? [Number(iso[1]), Number(iso[2]), Number(iso[3])] : null;
  const m = iso ? null : v.match(/^(\d{1,2})[/. -]([a-z]{3,5}|\d{1,2})[/. -]{1,2}(\d{4}|\d{2})(?!\d)/);
  if (m) {
    const named = MONTHS.findIndex((names) => names.includes(m[2])) + 1;
    const year = Number(m[3]) + (m[3].length === 2 ? 2000 : 0);
    if (named) parts = [year, named, Number(m[1])];
    else if (/^\d/.test(m[2])) parts = monthFirst ? [year, Number(m[1]), Number(m[2])] : [year, Number(m[2]), Number(m[1])];
  }
  // "January 12, 2026", as Notion writes them.
  const words = parts ? null : v.match(/^([a-z]{3,9})\.? (\d{1,2}),? (\d{4})(?!\d)/);
  const month = words ? MONTHS.findIndex((names) => names.includes(words[1].slice(0, 3))) + 1 : 0;
  if (words && month) parts = [Number(words[3]), month, Number(words[2])];
  if (!parts) return null;
  const date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  return date.getUTCMonth() === parts[1] - 1 && date.getUTCDate() === parts[2] ? date.toISOString().slice(0, 10) : null;
}

/** Whether the numeric dates of the export put the month first: some day could not be a month. */
export const usesMonthFirst = (dates: string[]) => dates.some((d) => {
  const m = d.match(/^\d{1,2}\/(\d{1,2})\/\d{2,4}/);
  return Boolean(m && Number(m[1]) > 12);
});
