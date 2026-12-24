import { describe, expect, it } from 'vitest';
import { readFiscalYearEnd, readTaskPeriod } from '../src/pipeline/period.js';

const today = new Date('2026-12-13T00:00:00Z');

describe('task period (rule C14)', () => {
  it('keeps a possible year or date as given', () => {
    expect(readTaskPeriod('2026', today)).toEqual({ periodEnded: '2026', flag: null });
    expect(readTaskPeriod('2019', today)).toEqual({ periodEnded: '2019', flag: null });
    expect(readTaskPeriod('2026-03-31', today)).toEqual({ periodEnded: '2026-03-31', flag: null });
    expect(readTaskPeriod('2024-02-29', today)).toEqual({ periodEnded: '2024-02-29', flag: null });
  });

  it.each(['2109', '3022', '2925-09-30', '1999', '2026-02-30', '2026-13-01', '26-03-31', '', 'june 2026'])('sets "%s" aside and says so, inventing nothing', (text) => {
    const period = readTaskPeriod(text, today);
    expect(period.periodEnded).toBeNull();
    expect(period.flag).toMatch(/is impossible .* read as unknown/u);
  });

  it('allows next year (a filing is never early, but a December year-end may be read in January)', () => {
    expect(readTaskPeriod('2027', today).periodEnded).toBe('2027');
    expect(readTaskPeriod('2028', today).periodEnded).toBeNull();
  });

  it('sets aside a period that is not text', () => {
    expect(readTaskPeriod(undefined, today).periodEnded).toBeNull();
    expect(readTaskPeriod(2026, today).periodEnded).toBeNull();
  });
});

describe('fiscal year-end hint (rule C13)', () => {
  it('reads a calendar month-day as the column rules write it', () => {
    expect(readFiscalYearEnd('06-30')).toBe('-06-30');
    expect(readFiscalYearEnd('12-31')).toBe('-12-31');
    expect(readFiscalYearEnd('02-29')).toBe('-02-29');
  });

  it.each([undefined, null, 630, '6-30', '2026-06-30', '13-01', '04-31', '00-10', 'June 30'])('ignores %j', (raw) => {
    expect(readFiscalYearEnd(raw)).toBeNull();
  });
});
