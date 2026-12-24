import { describe, expect, it } from 'vitest';
import type { ReportedValue } from '../src/financials/derive.js';
import { readNotes } from '../src/pipeline/notes.js';
import type { StatementTable } from '../src/pipeline/normalize.js';
import type { PageTables } from '../src/pipeline/tables.js';

/** The inventory split read from a stock-in-trade note, in rupees; `stock` is the balance sheet's line in thousands. */
function split(lines: Array<[string, string, string]>, stock: [number, number]): Record<string, number> {
  const rows: Array<[string, string, string]> = [['7. STOCK-IN-TRADE', '', ''], ...lines];
  const page: PageTables = {
    pageNumber: 9,
    method: 'docling-pdf',
    size: [600, 800],
    texts: [],
    tables: [
      {
        bbox: [40, 100, 560, 700],
        rows: rows.length + 1,
        cols: 3,
        cells: [['', '2026', '2025'], ...rows].flatMap((cells, row) =>
          cells.flatMap((text, col) => (text ? [{ row, col, rowSpan: 1, colSpan: 1, text, header: row === 0, bbox: [col * 100, row * 10, col * 100 + 90, row * 10 + 9] as [number, number, number, number] }] : [])),
        ),
      },
    ],
  } as unknown as PageTables;
  const column = (index: number, periodEnd: string) => ({ index, header: periodEnd.slice(0, 4), periodEnd, months: 0, kept: true });
  const balance: StatementTable = {
    statementType: 'balance_sheet', basis: 'unknown', pages: [3], method: 'docling-pdf', title: '', unitScale: 1000, unitPrinted: true,
    columns: [column(0, '2026-06-30'), column(1, '2025-06-30')], rows: [], problems: [], basisSignals: [],
  };
  const values = stock.map((value, index): ReportedValue => ({
    statement: 'balance', key: 'total_inventory', periodEnd: balance.columns[index]!.periodEnd!, months: 0, basis: 'unknown', value: value * 1000, page: 3, text: '',
  }));
  const read = readNotes([{ topic: 'stock_in_trade', basis: 'unknown', pages: [9], number: '7' }], [page], { pageCount: 0, ms: 0, pages: [] }, [balance], values, []);
  return Object.fromEntries(read.filter((item) => item.periodEnd === '2026-06-30').map((item) => [item.key, item.value]));
}

describe('inventory split', () => {
  it('nets each line of the provision under it and adds packing to raw material', () => {
    expect(split([
      ['Raw materials', '300', '250'], ['Provision for obsolescence', '(20)', '(10)'], ['', '280', '240'],
      ['Packing materials', '100', '90'], ['Provision for obsolescence', '(5)', '(5)'], ['', '95', '85'],
      ['Work-in-process', '50', '40'],
      ['Finished goods', '400', '380'], ['Provision for obsolescence', '(25)', '(15)'], ['', '375', '365'],
      ['', '800', '730'],
    ], [800, 730])).toEqual({ inventory_raw_materials: 375_000, inventory_work_in_progress: 50_000, inventory_finished_goods: 375_000 });
  });

  it('never reports packing material alone as raw material', () => {
    expect(split([['Packing materials', '80', '45'], ['Finished goods', '40', '20'], ['', '120', '65']], [120, 65])).toEqual({ inventory_finished_goods: 40_000 });
  });

  it('takes a provision against the whole stock as a line of its own', () => {
    expect(split([['Raw materials', '60', '50'], ['Finished goods', '40', '30'], ['', '100', '80'], ['Provision for slow moving stock', '(10)', '(5)'], ['', '90', '75']], [90, 75]))
      .toEqual({ inventory_raw_materials: 60_000, inventory_finished_goods: 40_000 });
  });
});
