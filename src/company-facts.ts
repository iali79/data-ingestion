/**
 * Two facts an annual report prints about the company itself: the authorised share capital and the
 * number of employees. Each is returned only with a proof on the same page, otherwise null.
 */
import type { ReadablePage } from './shareholding.js';

export interface EmployeeCount {
  atYearEnd: number;
  /** Null for a bank, whose note prints its parts instead. */
  average: number | null;
  /** Last year's count as this report repeats it, for checking against last year's own report. */
  previous: number | null;
}

const NUMBER = /\d{1,3}(?:,\d{2,3})+|\d+/g;
const FACE_VALUE = /\b(?:of|@)\s*(?:rs|re|rupees|pkr)\.?\s*(\d{1,4}(?:\.\d{1,2})?)\s*(?:\/|-|=)*\s*(?:each|per share)?/i;
/** No listed company is authorised for less: a smaller figure is a misread one. */
const MIN_CAPITAL = 1_000_000;
const UNITS = [1, 1_000, 1_000_000];
const AMOUNTS_IN_THOUSANDS = /(rupees|\brs\.?|pkr|shares?)\s+(in\s+)?(['‘’`]\s*000|thousands?\b)/i;

const integersIn = (text: string): number[] => (text.match(NUMBER) ?? []).map((n) => Number(n.replaceAll(',', '')));

/** Words every company's name carries, printed in full in one place and shortened or left out in the next. */
const NAME_FILLER = /\b(the|limited|ltd|private|pvt|company|co|plc|corporation|corp|and)\b/g;
const plainName = (text: string): string => ` ${text.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(NAME_FILLER, ' ').replace(/\s+/g, ' ').trim()} `;

/** Whether the text prints the company's name. */
export function printsName(text: string, companyName: string): boolean {
  const name = plainName(companyName);
  return name.trim().length >= 3 && plainName(text).includes(name);
}

/**
 * In rupees. The proof is the note's own arithmetic: so many shares of so many rupees each make the
 * printed amount in one of the units statements use. Several classes of share are added together.
 */
export function readAuthorisedCapital(pages: ReadablePage[]): number | null {
  for (const page of pages) {
    const rows = page.text.split('\n');
    for (const [i, row] of rows.entries()) {
      if (!/authori[sz]ed\s+(share\s+)?capital/i.test(row)) continue;
      const block: string[] = [];
      for (const next of rows.slice(i, i + 14)) {
        if (block.length > 0 && /\bissued\b|subscribed|paid[- ]?up/i.test(next)) break;
        block.push(next.replace(/[|\t]/g, '  '));
      }
      const text = block.join('\n')
        .replace(/\((?:[^()]*?20\d{2}\s*:?[^()]*?)\)/g, ' ')
        .replace(/\b\d{1,3}(?: \d{3}){2,}\b/g, (spaced) => spaced.replaceAll(' ', ''));
      // The columns' own heading is above the row.
      const inThousands = AMOUNTS_IN_THOUSANDS.test([...rows.slice(Math.max(0, i - 6), i), text].join('\n'));
      const total = sumOfClasses(text, inThousands);
      if (total !== null && total >= MIN_CAPITAL) return total;
    }
  }
  return null;
}

/** When the amounts are in thousands and equal shares times face value as printed, the shares are in thousands too. */
function sumOfClasses(text: string, inThousands: boolean): number | null {
  const faces = [...text.matchAll(new RegExp(FACE_VALUE, 'gi'))];
  if (faces.length === 0) return null;
  let total = 0;
  for (const [i, face] of faces.entries()) {
    const value = Number(face[1]);
    const before = text.slice(i === 0 ? 0 : faces[i - 1]!.index + faces[i - 1]![0].length, face.index);
    const after = text.slice(face.index + face[0].length, faces[i + 1]?.index ?? text.length);
    const counts = [...integersIn(before).slice(-3), ...integersIn(after).slice(0, 2)].filter((n) => n >= 10_000);
    const amounts = integersIn(after).slice(0, 6);
    const count = counts.find((shares) => amounts.some((amount) => amount >= 100 && UNITS.some((unit) => amount * unit === shares * value)));
    // A class the page does not prove makes the whole sum wrong, unless it only repeats a face value in passing.
    if (count === undefined) {
      if (counts.length > 0) return null;
      continue;
    }
    const amount = count * value;
    total += inThousands && amounts.includes(amount) ? amount * 1_000 : amount;
  }
  return total > 0 ? total : null;
}

const EMPLOYEES_HEADING = /(number|no\.?|strength) of (the )?(company's )?(employees|persons? employed|staff)|staff strength|employees at (the )?(year|end)/i;
/** Lines about part of the staff, or about something else that is counted in employees. */
const PART_OF_STAFF = /factory|field|female|male\b|trained|scheme|fund|covered|eligible|outsourc|abroad|leav|ratio|expected|entitled|turnover|more than|less than|up to|offer themselves/i;
const AT_YEAR_END = /(as (at|on|of)\b|at (the )?((year|period)\b|end|reporting)|end of|year[- ]end|total (number of )?(employees|persons|staff)|total staff strength|own staff strength|(employees|persons employed|staff)( as)? (at|on)\b)/i;
const DATE_WORDS = /\b(january|february|march|april|may|june|july|august|september|october|november|december)\b,?\s*(\d{1,2}(st|nd|rd|th)?\b,?)?\s*(20\d{2})?|\b\d{1,2}(st|nd|rd|th)?\s+(january|february|march|april|may|june|july|august|september|october|november|december)\b,?\s*(20\d{2})?|\b20\d{2}\b(?=\s*:|\s+(and|was|were|are|is)\b)/gi;

/**
 * The company's own staff at the year end. The proof is the average the note has to print beside it,
 * which stays close to it, or a bank's permanent and contract staff adding up to the total. A group's
 * figure is larger than its company's, so of several notes the smallest is the company's own.
 */
export function readEmployees(pages: ReadablePage[]): EmployeeCount | null {
  const proven: EmployeeCount[] = [];
  const unproven: number[] = [];
  for (const page of pages) {
    const rows = page.text.split('\n');
    for (let i = 0; i < rows.length; i++) {
      if (!EMPLOYEES_HEADING.test(rows[i]!)) continue;
      const block = rows.slice(i, i + 12);
      const read = readTable(block) ?? readSentence(block.join(' '));
      const parts = readBreakdown(rows.slice(i, i + 24));
      if (parts && (!read || read.atYearEnd < parts.atYearEnd)) {
        proven.push(parts);
        i += 40;
        continue;
      }
      if (!read) continue;
      if (read.average !== null ? close(read.atYearEnd, read.average) : addsUp(block, read.atYearEnd)) {
        proven.push(read);
        // A group's note goes on to name each of its companies.
        i += 40;
      } else unproven.push(read.atYearEnd);
    }
  }
  const best = proven.sort((a, b) => a.atYearEnd - b.atYearEnd)[0];
  return best && unproven.every((count) => count >= best.atYearEnd) ? best : null;
}

const close = (a: number, b: number): boolean => Math.abs(a - b) <= 10 || Math.max(a, b) <= Math.min(a, b) * 1.6;

function addsUp(rows: string[], total: number): boolean {
  const parts = rows.filter((row) => /^\W*(permanent|(on )?(bank['’]?s? )?contract(ual)?)\b/i.test(row)).map((row) => ownColumns(columnFigures(row.replace(/[|\t]/g, '   ').trim()))[0]);
  return parts.length === 2 && parts[0]! + parts[1]! === total;
}

function readTable(rows: string[]): EmployeeCount | null {
  let atYearEnd: number[] | null = null;
  let average: number[] | null = null;
  for (const row of rows) {
    if (PART_OF_STAFF.test(row)) continue;
    const text = row.replace(/[|\t]/g, '   ').replace(DATE_WORDS, ' ');
    const label = /employees|persons|staff|average|as at|as on|at (the )?(year|end)/i.exec(text);
    if (!label) continue;
    const figures = ownColumns(columnFigures(text.slice(label.index)));
    if (figures.length === 0) continue;
    // This year and last. A third column is a subsidiary's or a group's, and nothing in the row says which is whose.
    if (figures.length > 2 && (AT_YEAR_END.test(row) || /average/i.test(text))) return null;
    if (figures.length > 2) continue;
    if (/average/i.test(text)) average ??= figures;
    else if (AT_YEAR_END.test(row) && !/permanent employees|(?<!including |incl\. |and )contractual/i.test(row)) atYearEnd ??= figures;
  }
  return atYearEnd && { atYearEnd: atYearEnd[0]!, previous: atYearEnd[1] ?? null, average: average?.[0] ?? null };
}

const sums = (parts: number[][]): number[] => parts[0]!.map((_, column) => parts.reduce((sum, part) => sum + (part[column] ?? Number.NaN), 0));
const sumTo = (parts: number[][], total: number[]): boolean =>
  parts.length >= 2 && total.every((figure, column) => sums(parts)[column] === figure);

/**
 * Staff printed by kind (permanent and contractual, head office and factory, management and other), with their
 * total on a line of its own. The proof is that the kinds add up to it in every column. Four columns are the
 * year end this year and last, then the averages.
 */
function readBreakdown(rows: string[]): EmployeeCount | null {
  let section: 'year' | 'average' | null = null;
  let parts: number[][] = [];
  let atYearEnd: number[] | null = null;
  let average: number[] | null = null;
  const heading = rows.slice(0, 5).join(' ');
  for (const [i, row] of rows.entries()) {
    // The next note of the accounts.
    if (i > 0 && /^\s*\d{2}(\.\d+)?\.?\s+[A-Z]{3}/.test(row)) break;
    if (/designed|capacity|provident|rupees/i.test(row)) break;
    const text = row.replace(/[|\t]/g, '   ').replace(DATE_WORDS, ' ').replace(/\b20\d{2}\b/g, ' ');
    const label = text.replace(/\s{2,}[\d,\s-]+$/, '').trim();
    const figures = columnFigures(/^\s*[\d,]/.test(text) ? `x   ${text.trim()}` : text.trim());
    if (/average/i.test(label) && !/(as at|at the end|year[- ]end)/i.test(label)) {
      if (section === 'year' && parts.length >= 2) atYearEnd ??= sums(parts);
      section = 'average';
      parts = [];
      if (figures.length > 0) average ??= figures;
      continue;
    }
    if (figures.length === 0) {
      if (AT_YEAR_END.test(row) || EMPLOYEES_HEADING.test(row)) {
        section ??= 'year';
        parts = [];
      }
      continue;
    }
    if (section === null || figures.length === 3 || figures.length > 4) return atYearEnd ? done() : null;
    if (/[a-z]{3}/i.test(label) && !/^\W*total\b/i.test(label)) {
      parts.push(figures);
      continue;
    }
    if (!sumTo(parts, figures)) return atYearEnd ? done() : null;
    if (figures.length === 4) {
      if (!/average/i.test(heading)) return null;
      return { atYearEnd: figures[0]!, previous: figures[1]!, average: figures[2]! };
    }
    if (section === 'year') atYearEnd ??= figures;
    else average ??= figures;
    parts = [];
  }
  return atYearEnd ? done() : null;

  /** Without an average to compare with, the two columns can be anything: permanent and contractual, men and women. */
  function done(): EmployeeCount | null {
    const mean = average?.[0] ?? (section === 'average' && parts.length >= 2 ? sums(parts)[0]! : null);
    return mean !== null && close(atYearEnd![0]!, mean) ? { atYearEnd: atYearEnd![0]!, previous: atYearEnd![1] ?? null, average: mean } : null;
  }
}

/** A bank's staff at home, abroad and in total ("26,326  394  26,720"), this year and last: the totals. */
const ownColumns = (figures: number[]): number[] =>
  figures.length >= 3 && figures[0]! + figures[1]! === figures[2] ? [figures[2]!, ...(figures.length >= 6 && figures[3]! + figures[4]! === figures[5] ? [figures[5]!] : [])] : figures;

/** The whole-number columns after a label; "1 160" is one figure when wider gaps separate the columns. */
function columnFigures(text: string): number[] {
  const cells = text.trim().split(/\s{2,}/).slice(1);
  const figures: number[] = [];
  for (const cell of cells) {
    if (/^\d{1,3}([, ]\d{3})*$|^\d+$/.test(cell)) figures.push(Number(cell.replace(/\D/g, '')));
    else if (figures.length > 0) break;
  }
  return figures;
}

/** "Total number of employees as at June 30, 2025 was 277 (2024: 236) and average number … was 260 (2024: 230)." */
function readSentence(raw: string): EmployeeCount | null {
  const text = raw.replace(/[|\t]/g, ' ').replace(/\s+/g, ' ');
  // "… at year end and average number … were 765 (2024: 765) and 830 (2024: 903) respectively", in either order.
  const both = /\b(?:was|were|are|is)\s*(\d[\d,]*)\s*(?:\([^():]*?20\d{2}\s*:\s*(\d[\d,]*)\s*\))?\s*and\s*(\d[\d,]*)\s*(?:\([^():]*?20\d{2}\s*:\s*(\d[\d,]*)\s*\))?\s*,?\s*respectively/i.exec(text);
  if (both) {
    const lead = text.slice(0, both.index);
    const [end, mean] = [lead.search(AT_YEAR_END), lead.search(/average/i)];
    if (end < 0 || mean < 0 || PART_OF_STAFF.test(lead)) return null;
    const pick = (i: number): number | null => (both[i] ? Number(both[i]!.replaceAll(',', '')) : null);
    return end < mean ? { atYearEnd: pick(1)!, previous: pick(2), average: pick(3) } : { atYearEnd: pick(3)!, previous: pick(4), average: pick(1) };
  }
  const figure = /\b(?:was|were|are|is)\s*(\d[\d,]*)\s*(?:\([^():]*?20\d{2}\s*:\s*(\d[\d,]*)\s*\))?/i;
  const averageAt = text.search(/average/i);
  const first = figure.exec(averageAt > 0 ? text.slice(0, averageAt) : text);
  if (!first || PART_OF_STAFF.test(text.slice(0, first.index))) return null;
  const second = averageAt > 0 ? figure.exec(text.slice(averageAt, averageAt + 160)) : null;
  const number = (value: string | undefined): number | null => (value ? Number(value.replaceAll(',', '')) : null);
  return { atYearEnd: number(first[1])!, previous: number(first[2]), average: number(second?.[1]) };
}
