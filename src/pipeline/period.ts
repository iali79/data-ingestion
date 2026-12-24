/**
 * What the task says about the filing's period, read defensively. The portal's metadata is typed
 * by hand upstream and has carried impossible periods ("2109", "3022", "2925-09-30"): the document
 * is fine, but every column then falls outside the 18-month window (rule C2) and nothing is read.
 */

export interface TaskPeriod {
  /** The task's period when it is possible, else null: nothing is guessed in its place. */
  periodEnded: string | null;
  /** Why the period was set aside, for the result's flags and the server to repair its record. */
  flag: string | null;
}

const FIRST_YEAR = 2000;

/** An annual task carries the year ("2026"), an interim one the period end ("2026-03-31"). */
export function readTaskPeriod(periodEnded: unknown, today: Date): TaskPeriod {
  const text = typeof periodEnded === 'string' ? periodEnded.trim() : '';
  const lastYear = today.getUTCFullYear() + 1;
  const impossible = (why: string): TaskPeriod => ({ periodEnded: null, flag: `task period "${text.slice(0, 20)}" is impossible (${why}); read as unknown` });
  const annual = /^(\d{4})$/u.exec(text);
  if (annual) {
    const year = Number(annual[1]);
    return year >= FIRST_YEAR && year <= lastYear ? { periodEnded: text, flag: null } : impossible(`year outside ${FIRST_YEAR}-${lastYear}`);
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(text);
  if (!date) return impossible('not a year or a date');
  const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
  if (year < FIRST_YEAR || year > lastYear) return impossible(`year outside ${FIRST_YEAR}-${lastYear}`);
  const real = new Date(Date.UTC(year, month - 1, day));
  if (real.getUTCMonth() !== month - 1 || real.getUTCDate() !== day) return impossible('not a calendar date');
  return { periodEnded: text, flag: null };
}

/**
 * The company's financial year-end from the task context ("06-30"), as the column rules write a
 * month-day ("-06-30"); null when absent or not a calendar day. A year-end that is not a month's
 * last day is accepted (some filers end on the 28th): the hint says where the year ends, the
 * printed columns still have to agree with it.
 */
export function readListedShares(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : null;
}

export function readFiscalYearEnd(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = /^(\d{2})-(\d{2})$/u.exec(raw.trim());
  if (!match) return null;
  const [month, day] = [Number(match[1]), Number(match[2])];
  // 2024 is a leap year: 02-29 is a possible year-end.
  const real = new Date(Date.UTC(2024, month - 1, day));
  return month >= 1 && month <= 12 && real.getUTCMonth() === month - 1 && real.getUTCDate() === day ? `-${match[1]}-${match[2]}` : null;
}
