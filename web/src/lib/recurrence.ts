/** Recurring tasks, in words: "Every 2 weeks on Monday, Thursday", "On the first Monday of every month"… */
import { prefs, t, tn } from "./i18n.svelte";
import type { Recurrence } from "./types";

type Rule = Recurrence["rule"];

/** The name of an ISO weekday (1 = Monday), in the page's language. */
export const weekdayName = (d: number, style: "long" | "short" = "long") =>
  new Intl.DateTimeFormat(prefs.lang, { weekday: style, timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, d))); // 1 January 2024 was a Monday

const nthName = (nth: number) =>
  nth === 1 ? t("first") : nth === 2 ? t("second") : nth === 3 ? t("third") : nth === 4 ? t("fourth") : t("last");

const dayMonth = (day: string) =>
  new Intl.DateTimeFormat(prefs.lang, { day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));

/** A rule in words; `start` gives the yearly date. */
export function describeRule(rule: Rule, start: string): string {
  const n = rule.interval;
  switch (rule.freq) {
    case "daily":
      return tn(n, "Every day", "Every {n} days");
    case "weekly":
      return tn(n, "Every week on {days}", "Every {n} weeks on {days}", { days: (rule.weekdays ?? []).map((d) => weekdayName(d)).join(", ") });
    case "monthly":
      return describeMonthly(rule.monthly ?? { kind: "day", day: Number(start.slice(8, 10)) }, n);
    case "yearly":
      return tn(n, "Every year on {date}", "Every {n} years on {date}", { date: dayMonth(start) });
  }
}

function describeMonthly(m: NonNullable<Rule["monthly"]>, n: number): string {
  if (m.kind === "day") return tn(n, "Every month on day {day}", "Every {n} months on day {day}", { day: m.day });
  if (m.kind === "lastBusinessDay") return tn(n, "On the last business day of every month", "On the last business day, every {n} months");
  return tn(n, "On the {nth} {weekday} of every month", "On the {nth} {weekday}, every {n} months", { nth: nthName(m.nth), weekday: weekdayName(m.weekday) });
}
