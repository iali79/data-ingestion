import { describe, expect, it } from 'vitest';
import { matchRows } from '../src/pipeline/labels.js';
import { describeColumns, parseFigure, toGrid } from '../src/pipeline/normalize.js';

const cell = (row: number, col: number, text: string, columnHeader = false) => ({ row, col, rowSpan: 1, colSpan: 1, text, columnHeader });

describe('a period printed as "Jul-2025 to Sep-2025"', () => {
  it('is three months ending in September, and twelve ending in June', () => {
    const columns = describeColumns(['Jul-2025 to Sep-2025', 'Jul-2024 to Sep-2024 (Restated)'], 'Statement of cash flows', 'cash_flow', { periodEnded: '2025-09-30' });
    expect(columns.map((column) => `${column.periodEnd}/${column.months}/${column.kept}`)).toEqual(['2025-09-30/3/true', '2024-09-30/3/true']);
    const annual = describeColumns(['Jul-2024 to Jun-2025', 'Jul-2023 to Jun-2024'], 'Statement of cash flows', 'cash_flow', { periodEnded: '2025' });
    expect(annual.map((column) => `${column.periodEnd}/${column.months}/${column.kept}`)).toEqual(['2025-06-30/12/true', '2024-06-30/12/true']);
  });

  it('is read when each part stands on a line of its own', () => {
    const grid = toGrid({
      rows: 4, cols: 3,
      cells: [
        cell(0, 1, 'Jul-2025'), cell(0, 2, 'Jul-2024'), cell(1, 1, 'to'), cell(1, 2, 'to'), cell(2, 1, 'Sep-2025'), cell(2, 2, 'Sep-2024'),
        cell(3, 0, 'Sales'), cell(3, 1, '5,200'), cell(3, 2, '4,100'),
      ],
    } as never);
    expect(grid.bodyStart).toBe(3);
    expect(grid.valueHeaders([1, 2])).toEqual(['Jul-2025 to Sep-2025', 'Jul-2024 to Sep-2024']);
  });
});

describe('a cash flow total named for continuing operations', () => {
  const row = (label: string, figure: string, headings: string[] = []) => ({ id: label, page: 1, label, cells: [figure], values: [parseFigure(figure)], note: null, headings, ocr: false });
  const items = (rows: ReturnType<typeof row>[]) =>
    Object.fromEntries(matchRows('cash_flow', rows as never).matches.filter(({ items: [item] }) => /^cash_from/u.test(item!)).map((match) => [match.items[0], match.row.label]));

  it('is the section total, and the discontinued line is not', () => {
    expect(items([
      row('Receipts', '1,200', ['CASH FLOWS FROM OPERATING ACTIVITIES']),
      row('Net cash used in operating activities-continuing operations', '1,000'),
      row('Plant bought', '(500)', ['CASH FLOWS FROM INVESTING ACTIVITIES']),
      row('Net cash generated from investing activities-Continuing operations', '(500)'),
      row('Net cash generated from investing activities-Discontinued operations', '-'),
      row('Net increase in cash and cash equivalents', '500'),
    ])).toMatchObject({
      cash_from_operations: 'Net cash used in operating activities-continuing operations',
      cash_from_investing: 'Net cash generated from investing activities-Continuing operations',
    });
  });

  it('gives way to a plain total of the whole section', () => {
    expect(items([
      row('Net cash generated from operating activities - continuing operations', '900', ['CASH FLOWS FROM OPERATING ACTIVITIES']),
      row('Net cash generated from operating activities - discontinued operations', '100'),
      row('Net cash generated from operating activities', '1,000'),
      row('Net increase in cash and cash equivalents', '1,000'),
    ]).cash_from_operations).toBe('Net cash generated from operating activities');
  });
});

describe('the total of a cash flow section', () => {
  const row = (label: string, figure: string, headings: string[] = [], id = label || 'uncaptioned') => ({ id, page: 1, label, cells: [figure], values: [parseFigure(figure)], note: null, headings, ocr: false });
  const totals = (rows: ReturnType<typeof row>[]) =>
    Object.fromEntries(matchRows('cash_flow', rows as never).matches.filter(({ items: [item] }) => /^cash_from/u.test(item!)).map((match) => [match.items[0], match.row.values[0]]));

  it('is not the running total of two sections printed under it', () => {
    expect(totals([
      row('Receipts', '800', ['CASH FLOW FROM OPERATING ACTIVITIES']),
      row('Net cash (outflow)/inflow from operating activities', '800'),
      row('Plant sold', '300', ['CASH FLOW FROM INVESTING ACTIVITIES']),
      row('Net cash (outflow)/inflow from investing activities', '300'),
      row('', '1,100'),
      row('Dividend', '(200)', ['CASH FLOW FROM FINANCING ACTIVITIES']),
      row('Net cash used in financing activities', '(200)'),
      row('Net increase in cash and cash equivalents', '900'),
    ])).toEqual({ cash_from_operations: 800, cash_from_investing: 300, cash_from_financing: -200 });
  });

  it('may be named for operational activities', () => {
    expect(totals([
      row('Cash flows generated from operations', '900'),
      row('Finance costs', '(100)', ['Payments for:']),
      row('Net cash flows generated from / (used in) operational activities', '800'),
      row('Plant bought', '(300)', ['CASH FLOWS FROM INVESTING ACTIVITIES']),
      row('Net cash flows (used in) / generated from investing activities', '(300)'),
    ])).toMatchObject({ cash_from_operations: 800, cash_from_investing: -300 });
  });
});
