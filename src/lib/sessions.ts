import type { CollectionEntry } from "astro:content";
import type { Locale } from "../i18n/ui";

type SessionData = CollectionEntry<"sessions">["data"];

const DAY = 24 * 60 * 60 * 1000;

/**
 * Status as of `now`. A call-open session whose deadline has passed reads as
 * call-closed; the deadline day itself (UTC) still counts as open. Once the
 * session has ended, call-open and call-closed read as completed. "announced"
 * stays: a past announced session is a postponed one, not a held one. The site is
 * static, so this only changes when the site is rebuilt: a daily rebuild keeps
 * it current.
 */
export function currentStatus(d: SessionData, now: Date = new Date()): SessionData["status"] {
  if ((d.status === "call-open" || d.status === "call-closed") && hasEnded(d, now)) return "completed";
  if (d.status === "call-open" && d.applyDeadline && now.getTime() >= d.applyDeadline.getTime() + DAY) {
    return "call-closed";
  }
  return d.status;
}

/** Whether the session is over as of `now`. endDate is midnight UTC, so its last day (UTC) still counts as running. */
export function hasEnded(d: SessionData, now: Date = new Date()): boolean {
  return now.getTime() >= d.endDate.getTime() + DAY;
}

/** Whether a session is published on `locale`'s pages. `lang: "az"` keeps it off /en/, and vice versa. */
export function showsIn(d: SessionData, locale: Locale): boolean {
  return d.lang === "both" || d.lang === locale;
}

/**
 * Title, theme, summary and venue in `locale`. On the AZ pages each Azerbaijani field
 * is used when filled in, otherwise the English one.
 */
export function sessionText(d: SessionData, locale: Locale) {
  const az = locale === "az";
  const pick = (azText: string | undefined, en: string | undefined) => (az && azText?.trim()) || en;
  return {
    title: pick(d.titleAz, d.title)!,
    theme: pick(d.themeAz, d.theme)!,
    summary: pick(d.summaryAz, d.summary),
    venue: pick(d.venueAz, d.venue)!,
  };
}

/** The Azerbaijani description, when the AZ page should show it instead of the entry body. */
export function azBody(d: SessionData, locale: Locale): string | undefined {
  return locale === "az" && d.bodyAz?.trim() ? d.bodyAz : undefined;
}

/** Sessions still to come (or running) on `locale`'s pages: open calls first, so an open call is never buried under a merely announced later session, then by date. */
export function upcomingSessions<T extends { data: SessionData }>(all: T[], locale: Locale, now: Date = new Date()): T[] {
  const openFirst = (s: T) => (currentStatus(s.data, now) === "call-open" ? 0 : 1);
  return all
    .filter(({ data }) => !data.draft && showsIn(data, locale) && !hasEnded(data, now))
    .sort((a, b) => openFirst(a) - openFirst(b) || a.data.startDate.valueOf() - b.data.startDate.valueOf());
}

/** The latest sessions that were held and have artwork, newest first: shown on Home and Sessions while nothing is announced. */
export function recentSessions<T extends { data: SessionData }>(all: T[], locale: Locale, count: number, now: Date = new Date()): T[] {
  return all
    .filter(({ data }) => !data.draft && showsIn(data, locale) && data.cover && currentStatus(data, now) === "completed" && hasEnded(data, now))
    .sort((a, b) => b.data.startDate.valueOf() - a.data.startDate.valueOf())
    .slice(0, count);
}

/** Keeps "2-ci" and "2026-cı" on one line: a word joiner after the hyphen stops the break. */
export function keepOrdinals(s: string): string {
  return s.replace(/(\d-)(?=\p{L})/gu, "$1\u2060");
}
