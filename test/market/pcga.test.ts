import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseAsOf, parseCottonArrivals, parseCount } from '../../src/market/pcga.js';

const sample = readFileSync(new URL('../../samples/market/pcga/arrivals-2026-11-03.txt', import.meta.url), 'utf8');

describe('parseCount', () => {
  it.each([
    ['1,998,944', 1998944],
    ['(33,694)', -33694],
    ['0', 0],
  ])('reads %s', (token, n) => expect(parseCount(token)).toBe(n));
  it('reads a dash as nothing', () => expect(parseCount('-')).toBeNull());
});

describe('parseAsOf', () => {
  it('reads the date arrivals are counted to, not the date of the circular', () => {
    expect(parseAsOf('ARRIVALS IN FACTORIES OF PAKISTAN AS ON: 31 Oct 2026.')).toBe('2026-10-31');
  });

  it('reads the ordinal days of reports before Aug 2024', () => {
    expect(parseAsOf('ARRIVALS IN FACTORIES OF PAKISTAN AS ON: 30TH NOVEMBER 2023.')).toBe('2023-11-30');
    expect(parseAsOf('ARRIVALS IN FACTORIES OF PAKISTAN AS ON: 1ST. NOVEMBER 2016.')).toBe('2016-11-01');
    expect(parseAsOf('ARRIVALS IN FACTORIES OF PAKISTAN AS ON: 15TH OCTOBER 2020.')).toBe('2020-10-15');
  });
});

describe('the 3 Nov 2026 report', () => {
  const out = parseCottonArrivals(sample);
  const row = (region: string, district: string) => out.rows.find((r) => r.region === region && r.district === district);

  it('passes every check: districts add to the printed totals', () => {
    expect(out.checks.filter((c) => !c.ok)).toEqual([]);
    expect(out.asOf).toBe('2026-10-31');
    expect(out.season).toBe('2026-27');
  });

  it('delivers 21 Punjab and 12 Sindh districts plus the three totals', () => {
    expect(out.rows.filter((r) => r.region === 'punjab' && r.district !== 'TOTAL')).toHaveLength(21);
    expect(out.rows.filter((r) => r.region === 'sindh' && r.district !== 'TOTAL')).toHaveLength(12);
    expect(out.rows.filter((r) => r.district === 'TOTAL')).toHaveLength(3);
  });

  it('matches the figures AHL republishes (Punjab 1,999k, Sindh 2,744k, Pakistan 4,743k bales)', () => {
    expect(row('punjab', 'TOTAL')?.arrivals).toBe(1998944);
    expect(row('sindh', 'TOTAL')?.arrivals).toBe(2743686);
    expect(row('pakistan', 'TOTAL')?.arrivals).toBe(4742630);
    expect(row('pakistan', 'TOTAL')?.unsold).toBe(338240);
  });

  it('reads a full district row, including names with spaces and brackets', () => {
    expect(row('punjab', 'MULTAN')).toMatchObject({ arrivals: 28242, pressed: 27442, soldTextiles: 24409, unsold: 3033, unginned: 800, lastYearArrivals: 24637, flow: 4265, factories: 5 });
    expect(row('punjab', 'DERA GHAZI KHAN')?.soldExporters).toBe(600);
    expect(row('sindh', 'MIRPUR KHAS (THARPARKAR)')?.arrivals).toBe(60350);
    expect(row('sindh', 'BALUCHISTAN')?.arrivals).toBe(204132);
  });

  it('reads a district with nothing reported (dashes for the difference)', () => {
    expect(row('punjab', 'PAKPATTAN')).toMatchObject({ arrivals: 0, lastYearArrivals: 0, factories: 0 });
  });

  it('does not take "last year" total rows for districts', () => {
    expect(out.rows.filter((r) => r.region === 'pakistan')).toHaveLength(1);
  });
});

describe('a report that does not add up', () => {
  it('delivers nothing when a district figure is altered', () => {
    const tampered = sample.replace('28,242', '38,242');
    expect(tampered).not.toBe(sample);
    const out = parseCottonArrivals(tampered);
    expect(out.rows).toEqual([]);
    expect(out.checks.find((c) => c.id === 'punjab:arrivals')).toMatchObject({ ok: false });
  });

  it('delivers nothing from a different document', () => {
    const out = parseCottonArrivals('Off Market Transactions\nBROKER TO BROKER\n');
    expect(out.rows).toEqual([]);
    expect(out.checks.some((c) => !c.ok)).toBe(true);
  });
});

const upland = '1 UPLAND   120  120  0  0  41  41  79  0  100  20  INCREASE  20.00%  15  4';
const inventedReport = `AS ON: 12 Nov 2026
${upland}
TOTAL OF PUNJAB   120  120  0  0  41  41  79  0  100  20  INCREASE  20.00%  15  4
1 RIVERBANK   90  70  2  3  25  30  40  20  75  15  INCREASE  20.00%  10  2
2 LOWER RIVER (EASTERN DIVISION)   45  30  1  4  12  17  13  15  50  (5)  (SHORT)  (10.00%)  5  1
TOTAL OF SINDH   135  100  3  7  37  47  53  35  125  10  INCREASE  8.00%  15  3
TOTAL OF PAKISTAN   255  220  3  7  78  88  132  35  225  30  INCREASE  13.33%  30  7`;

describe('the invented 2026 layout', () => {
  it('includes the one-space district in the Sindh totals', () => {
    const text = inventedReport.replace('DIVISION)   45', 'DIVISION) 45');
    const out = parseCottonArrivals(text);
    expect(out.checks.filter((check) => ['sindh:arrivals', 'sindh:pressed', 'sindh:soldTotal'].includes(check.id))).toEqual([
      { id: 'sindh:arrivals', ok: true },
      { id: 'sindh:pressed', ok: true },
      { id: 'sindh:soldTotal', ok: true },
    ]);
    expect(out.rows.find((row) => row.district === 'LOWER RIVER (EASTERN DIVISION)')).toMatchObject({
      region: 'sindh', arrivals: 45, pressed: 30, soldTotal: 17,
    });
  });

  it('delivers an all-zero district with a blank exporters cell', () => {
    const text = inventedReport.replace(upland, `${upland}\n2 HIGH PLAIN   0  0  0    0  0  0  0  0  -  -  -  0  0`);
    const out = parseCottonArrivals(text);
    expect(out.checks.filter((check) => !check.ok)).toEqual([]);
    expect(out.rows.find((row) => row.district === 'HIGH PLAIN')).toMatchObject({
      region: 'punjab', arrivals: 0, soldExporters: 0, lastYearArrivals: 0, flow: 0, factories: 0,
    });
  });

  it('delivers a nonzero district when only the unginned cell can be blank', () => {
    const text = inventedReport.replace(upland, '1 UPLAND   120  120  0  0  41  41  79    100  20  INCREASE  20.00%  15  4');
    const out = parseCottonArrivals(text);
    expect(out.checks.filter((check) => !check.ok)).toEqual([]);
    expect(out.rows.find((row) => row.district === 'UPLAND')).toEqual({
      region: 'punjab', district: 'UPLAND', arrivals: 120, pressed: 120, soldTcp: 0, soldExporters: 0,
      soldTextiles: 41, soldTotal: 41, unsold: 79, unginned: 0, lastYearArrivals: 100, flow: 15, factories: 4,
    });
  });

  it.each([
    ['two distinct repairs', '1 UPLAND 120  120  0    41  41  79  0  100  20  INCREASE  20.00%  15  4'],
    ['no valid repair', '1 UPLAND 120  120  0  0  41  42  79    100  20  INCREASE  20.00%  15  4'],
    ['no flow', '1 UPLAND 120  120  0  0  41  41  79  0  100  20  INCREASE  20.00%    4'],
    ['no factories', '1 UPLAND 120  120  0  0  41  41  79  0  100  20  INCREASE  20.00%  15'],
    ['the legacy layout', '1 UPLAND 120  120  0  0  41  41  79  0  15  4'],
  ])('rejects and names a district row with %s', (_case, row) => {
    const out = parseCottonArrivals(inventedReport.replace(upland, row));
    expect(out.rows).toEqual([]);
    expect(out.checks).toContainEqual(expect.objectContaining({ id: 'punjab:UPLAND', ok: false }));
  });

  it('fails a named district check when the values are entirely unreadable', () => {
    const text = inventedReport.replace(upland, `${upland}\n2 HIGH PLAIN`);
    const out = parseCottonArrivals(text);
    expect(out.checks).toContainEqual(expect.objectContaining({ id: 'punjab:HIGH PLAIN', ok: false }));
    expect(out.rows).toEqual([]);
  });
});
