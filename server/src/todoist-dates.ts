/**
 * Todoist's dates as people write them ("every other monday at 9am", "tous les 15 du mois"), in the languages of the
 * app. A repetition is only told when each of its words is understood; else its text is kept as it is.
 */
import type { Rule } from "./recurrence.js";
import { nextDate } from "./recurrence.js";
import { csvDate } from "./migrate-values.js";
import { addDays, isDay } from "./time.js";

type Weekday = NonNullable<Rule["weekdays"]>[number];
type Lang = "en" | "fr" | "es" | "pt" | "de" | "it";

/** Words by what they mean: E every, d w m y periods, K working (day), L last, X other, f of, "" said for nothing, 1-4 ordinals. */
const WORDS: Record<Lang, Record<string, string>> = {
  en: { E: "every ev each", d: "day days", w: "week weeks", m: "month months", y: "year years", K: "workday workdays weekday weekdays", L: "last", X: "other", f: "of", "": "the on and", 1: "first", 3: "third", 4: "fourth", Ad: "daily", Aw: "weekly", Am: "monthly", Ay: "yearly annually" },
  fr: { E: "chaque tous toutes tout", d: "jour jours", w: "semaine semaines", m: "mois", y: "an ans annee annees", K: "ouvrable ouvrables ouvre ouvres", L: "dernier derniere", f: "du de des", "": "le la les et", 1: "premier premiere", 2: "deuxieme", 3: "troisieme", 4: "quatrieme" },
  es: { E: "cada todos todas", d: "dia dias", w: "semana semanas", m: "mes meses", y: "ano anos", K: "laborable laborables", L: "ultimo ultima", f: "de del", "": "el la los las y", 1: "primer primero", 2: "segundo", 3: "tercer tercero", 4: "cuarto" },
  pt: { E: "cada todo toda todos todas", d: "dia dias", w: "semana semanas", m: "mes meses", y: "ano anos", K: "util uteis", L: "ultimo ultima", f: "de do da", "": "o a os as e feira feiras", 1: "primeiro primeira", 2: "segundo", 3: "terceiro terceira", 4: "quarto" },
  de: { E: "jeder jede jeden jedes alle", d: "tag tage", w: "woche wochen", m: "monat monate", y: "jahr jahre", L: "letzter letzte letzten letztes", f: "des", "": "der die das den am und", 1: "erster erste ersten", 2: "zweiter zweite zweiten", 3: "dritter dritte dritten", 4: "vierter vierte vierten", Ad: "taglich", Aw: "wochentlich", Am: "monatlich", Ay: "jahrlich" },
  it: { E: "ogni tutti tutte", d: "giorno giorni", w: "settimana settimane", m: "mese mesi", y: "anno anni", L: "ultimo ultima", f: "di del", "": "il lo la i gli le e", 1: "primo prima", 2: "secondo", 3: "terzo", 4: "quarto" },
};

/** Before a time of day; "alle" is "at" in Italian, "every" in German. */
const AT: Record<Lang, string> = { en: "at|@", fr: "a", es: "a las?", pt: "as", de: "um", it: "alle" };
const END = /\b(until|till|ending|ends|for|jusqu|pendant|hasta|durante|ate|bis|fino|per)\b/;
const START = /\b(starting|from|a partir d[eu]|a partire da|desde|ab)\b.*$/;

const plain = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const langOf = (s: string): Lang | null => {
  const l = s.toLowerCase().slice(0, 2);
  return l in WORDS ? (l as Lang) : null;
};

const known = new Map<Lang, Map<string, string>>();
/** Every word of a language, days (D1 Monday…) and months (M1…) included; one that has two meanings is left out. */
function words(lang: Lang): Map<string, string> {
  const done = known.get(lang);
  if (done) return done;
  const out = new Map<string, string>();
  const add = (word: string, code: string) => out.set(word, out.has(word) && out.get(word) !== code ? "?" : code);
  for (const style of ["long", "short"] as const) {
    const day = new Intl.DateTimeFormat(lang, { weekday: style, timeZone: "UTC" });
    const month = new Intl.DateTimeFormat(lang, { month: style, timeZone: "UTC" });
    // 2024 started on a Monday.
    for (let i = 1; i <= 7; i++) add(plain(day.format(Date.UTC(2024, 0, i))).split(/[-.]/)[0], `D${i}`);
    for (let i = 1; i <= 12; i++) add(plain(month.format(Date.UTC(2024, i - 1, 1))).split(".")[0], `M${i}`);
  }
  for (const [code, list] of Object.entries(WORDS[lang])) for (const w of list.split(" ")) out.set(w, /^\d$/.test(code) ? `O${code}` : code);
  known.set(lang, out);
  return out;
}

/** A text's words as codes; null when one is not understood. */
function codes(text: string, lang: Lang): string[] | null {
  const dictionary = words(lang);
  const out: string[] = [];
  for (const w of text.match(/\d+(?:st|nd|rd|th|er|ere|e|eme|o|a|\.)?(?![a-z\d])|[a-z\d]+/g) ?? []) {
    const n = w.match(/^(\d+)(.*)$/);
    if (n && (!n[2] || /^(st|nd|rd|th|er|ere|e|eme|o|a|\.)$/.test(n[2]))) out.push(`${n[2] ? "O" : "N"}${Number(n[1])}`);
    else {
      const code = dictionary.get(w) ?? dictionary.get(w.replace(/s$/, ""));
      if (code === undefined || code === "?") return null;
      if (code) out.push(code);
    }
  }
  return out;
}

/** The time of day a text says ("at 9am", "à 9h30"), as HH:MM, and the text without it. */
export function timeIn(text: string, language: string): { time: string | null; rest: string } {
  const lang = langOf(language) ?? "en";
  const s = plain(text);
  const m = s.match(new RegExp(`(?:^|\\s)(?:${AT[lang]})\\s*(\\d{1,2})(?:[:h.](\\d{2})|h)?\\s*(am|pm|uhr|h)?(?=$|[\\s,])`)) ?? s.match(/(?:^|\s)(\d{1,2})[:h](\d{2})\s*(am|pm|uhr)?(?=$|[\s,])/) ?? s.match(/(?:^|\s)(\d{1,2})()\s*(am|pm|uhr|h)(?=$|[\s,])/);
  if (!m) return { time: null, rest: s };
  const hour = m[3] === "am" || m[3] === "pm" ? (Number(m[1]) % 12) + (m[3] === "pm" ? 12 : 0) : Number(m[1]);
  if (hour > 23 || Number(m[2] || 0) > 59) return { time: null, rest: s };
  return { time: `${String(hour).padStart(2, "0")}:${m[2] || "00"}`, rest: `${s.slice(0, m.index)} ${s.slice(m.index! + m[0].length)}`.trim() };
}

/**
 * A repetition Todoist tells in words, as a rule of TasksPipes with the date of its first task: `date` (the task's own),
 * else, when the words are enough to know it, the first one from `today`. Null when it is not understood, or not the
 * same here: an end, or a period counted from the day the task is done ("every! 3 days").
 */
export function repetition(text: string, language: string, date: string | null, today: string): { rule: Rule; date: string } | null {
  const lang = langOf(language);
  if (!lang) return null;
  let { rest } = timeIn(text, language);
  if (END.test(rest)) return null;
  // Where it started does not matter once the current date is known.
  if (date) rest = rest.replace(START, "");
  const fromDone = rest.includes("!");
  const list = codes(rest.replace(/!/g, " "), lang);
  if (!list) return null;
  const found = ruleOf(list, date);
  if (!found || (fromDone && !(found.rule.freq === "daily" && found.rule.interval === 1))) return null;
  if (date) return { rule: found.rule, date };
  if (found.on) {
    const [year] = today.split("-");
    const day = (y: number) => `${y}-${String(found.on![0]).padStart(2, "0")}-${String(found.on![1]).padStart(2, "0")}`;
    const next = day(Number(year)) >= today ? day(Number(year)) : day(Number(year) + 1);
    return isDay(next) && addDays(next, 0) === next ? { rule: found.rule, date: next } : null;
  }
  // Every other week, or every month without its day: only the date would tell.
  return found.rule.interval === 1 && !found.dated ? { rule: found.rule, date: nextDate(found.rule, today, addDays(today, -1)) } : null;
}

interface Found {
  rule: Rule;
  /** The month and day of a yearly date. */
  on?: [number, number];
  /** The words alone do not tell the day. */
  dated?: boolean;
}

/** The rule a list of codes stands for. */
function ruleOf(list: string[], date: string | null): Found | null {
  const num = (c: string | undefined) => Number(c?.slice(1));
  const all = list.join(" ");
  const ofMonth = all.match(/^(?:E )?[NO](\d+) f (?:E )?m$/);
  const monthDay = (day: number, interval = 1): Found | null => (day >= 1 && day <= 31 ? { rule: { freq: "monthly", interval, monthly: { kind: "day", day } } } : null);
  if (ofMonth) return monthDay(Number(ofMonth[1]));
  const s = list.filter((c) => c !== "f").join(" ");
  const adverb = s.match(/^A([dwmy])$/);
  const period = adverb ?? s.match(/^E (?:(N\d+|X) )?([dwmy])(?: (.+))?$/);
  if (period) {
    const [every, unit, more] = adverb ? [undefined, adverb[1], undefined] : period.slice(1);
    const interval = every === "X" ? 2 : every ? num(every) : 1;
    if (interval < 1 || interval > 99) return null;
    if (unit === "d" && !more) return { rule: { freq: "daily", interval }, dated: interval > 1 };
    if (unit === "w" && !more) return date ? { rule: { freq: "weekly", interval, weekdays: [weekdayOf(date)] } } : null;
    if (unit === "w" && /^D\d( D\d)*$/.test(more!)) return { rule: { freq: "weekly", interval, weekdays: days(more!) }, dated: interval > 1 };
    if (unit === "m" && !more) return date ? monthDay(Number(date.slice(8)), interval) : null;
    if (unit === "m" && /^[NO]\d+$/.test(more!)) return monthDay(num(more), interval);
    if (unit === "m") return nth(more!, interval);
    if (unit === "y" && !more) return date ? { rule: { freq: "yearly", interval } } : null;
    // "todo dia 15": the 15th of each month.
    if (unit === "d" && !every && /^[NO]\d+$/.test(more!)) return monthDay(num(more));
  }
  if (/^E (d )?K( d)?$/.test(s)) return { rule: { freq: "weekly", interval: 1, weekdays: [1, 2, 3, 4, 5] } };
  const onDays = s.match(/^E (X )?(D\d(?: D\d)*)$/);
  if (onDays) return { rule: { freq: "weekly", interval: onDays[1] ? 2 : 1, weekdays: days(onDays[2]) }, dated: Boolean(onDays[1]) };
  if (/^E [NO]\d+$/.test(s)) return monthDay(num(list.at(-1)));
  const yearly = s.match(/^E (?:y )?(?:M(\d+) [NO](\d+)|[NO](\d+) M(\d+))$/);
  if (yearly) {
    const on: [number, number] = [Number(yearly[1] ?? yearly[4]), Number(yearly[2] ?? yearly[3])];
    // A year's rule falls on the task's own date: one moved elsewhere would move them all.
    return !date || date.slice(5) === on.map((n) => String(n).padStart(2, "0")).join("-") ? { rule: { freq: "yearly", interval: 1 }, on } : null;
  }
  return s.startsWith("E ") ? nth(s.slice(2).replace(/ m$/, ""), 1) : null;
}

/** "the third friday", "the last day", "the last working day" of the month. */
function nth(s: string, interval: number): Found | null {
  const monthly = (m: Rule["monthly"]): Found => ({ rule: { freq: "monthly", interval, monthly: m } });
  if (s === "L d") return monthly({ kind: "day", day: 31 });
  if (/^L (d )?K( d)?$/.test(s)) return monthly({ kind: "lastBusinessDay" });
  const m = s.match(/^(?:O([1-4])|L) D(\d)$/);
  return m ? monthly({ kind: "weekday", nth: m[1] ? (Number(m[1]) as 1 | 2 | 3 | 4) : -1, weekday: Number(m[2]) as Weekday }) : null;
}

const weekdayOf = (day: string) => (new Date(`${day}T00:00:00Z`).getUTCDay() || 7) as Weekday;
const days = (s: string) => [...new Set(s.split(" ").map((d) => Number(d.slice(1)) as Weekday))].sort();

/** A date written in the export ("2026-01-05", "5 Jan", "janv. 5 2026"): Todoist leaves out the year when it is the current one. */
export function writtenDate(text: string, language: string, today: string): string | null {
  const { rest } = timeIn(text, language);
  const numeric = csvDate(rest);
  if (numeric) return numeric;
  const lang = langOf(language);
  const list = lang && codes(rest, lang)?.filter((c) => c !== "f");
  const m = list && list.join(" ").match(/^(?:M(\d+) [NO](\d{1,2})|[NO](\d{1,2}) M(\d+))(?: N(\d{4}))?$/);
  if (!m) return null;
  const day = `${m[5] ?? today.slice(0, 4)}-${(m[1] ?? m[4]).padStart(2, "0")}-${(m[2] ?? m[3]).padStart(2, "0")}`;
  return isDay(day) && addDays(day, 0) === day ? day : null;
}
