/**
 * Who, by name, holds a company's shares: annual reports list the associated companies, banks,
 * insurers, funds and holders of a tenth after the groups (shareholding.ts).
 *
 * The lists are set in one column or two, with or without folio numbers and percentages, so a name is
 * returned only when its own line or its list proves it: the printed percentage is its shares over all
 * shares, or the shares of its list make the sum printed below them.
 */
import type { ReadablePage } from './shareholding.js';

export interface NamedHolder {
  name: string;
  shares: number;
}

export interface NamedHolders {
  /** The shares the holdings are parts of. */
  totalShares: number;
  holders: NamedHolder[];
}

/** Below this a printed percentage is 0.00 or 0.01 and proves nothing. */
const MIN_PERCENT = 0.01;
/** A private person is named only as a major shareholder, never for a small holding. */
const MAJOR_PERCENT = 5;
/** Fewer proven lines than this on a page is not a list of holders, unless the page is titled as one. */
const MIN_LINES = 3;
const MIN_LISTED = 8;
const MAX_HOLDERS = 400;
/** Any company, on the page after a list: banks and foreign companies follow the funds. */
const NAMED = /\b(limited|ltd|bank|company|corporation|plc|llc|inc|fund|trust)\b[^\n]*\d{1,3}(,\d{3})+/gi;
const TITLE = /(pattern|categor(y|ies)|composition|information|details?) of (the )?(ordinary )?share ?hold|share ?holders?['’]? (list|categor)|list of share ?holders|key share ?holding/i;

const INTEGER = /^\d{1,3}(,\d{2,3})+$|^\d+$/;
const PERCENT = /^\(?(\d{1,3}\.(\d+))\s?%?\)?$/;
const FOLIO = /^\d{1,8}(-\d+)+$|^0\d+$/;
const ORDINAL = /^\(?\d{1,4}[.)]*\s+(?=\S*[A-Za-z(])/;
const LEADING_FOLIO = /^\d[\d-]{3,}\s+(?=\S*[A-Za-z(])/;
const GLUED_FIGURE = /^(.*[A-Za-z).])\s+(\d{1,3}(?:,\d{3})+)$/;

/** A kind of holder or a heading, not a holder. */
const KIND = /\b(companies|undertakings|institutions|banks|directors?['’]?s?|executives?|share ?holders?|holders|holdings? (of|more)|general public|totals?|others|modarabas|categor(y|ies)|spouses?|children|individuals?|sponsors?|non-?residents?|percentage|trusts|parties|joint stock|foreign investors?)\b|\bfunds$|^(modaraba|employees|government( holdings?)?|local|foreign|public|insurance|nit|icp|nit (and|&) icp|number|name)\W*$/i;
const INSTITUTION = /\b(limited|ltd|bank|funds?|trust|trustees?|insurance|takaful|modaraba|foundation|government|govt|gop|company|corporation|holdings?|plc|inc|llc|llp|l\.?p|s\.?a|n\.?v|a\.?g|b\.?v|gmbh|authority|ministry|commission|division|society|university|securities|capital|invest\w*|partners|pension|provident|gratuity|welfare|association|institute|board|army|president of|group|international|etf|portfolio|index|enterprises?|industries|mills|services|brothers|waqf|federation|hospital|school|college|exchange)\b/i;
const PERSON = /^[A-Z][A-Za-z.'’-]*( [A-Z(][A-Za-z.'’()-]*){1,6}$/;

/** Pages of accounts hold as many names and figures as a list of holders does. */
const ACCOUNTS = /\b(rupees|rs\.?|pkr)\s*(in\b|["'‘’`(]*\s*0{3})|0{3}\s*['’]/i;
/** Continuation pages of a list often have no title, but name trustees, funds and insurers on most lines. */
const LISTED = /\b(trustee|modaraba|insurance|assurance|pension|provident|equity (sub )?fund|stock fund|securities)\b[^\n]*\d{1,3}(,\d{3})+/gi;

const SUBSIDIARY = /share ?holding\W{1,5}(of )?subsidiar/i;

interface Entry extends NamedHolder {
  page: number;
}

/** Cuts a printed line into names, each with the whole numbers and the percentage after it. */
function readEntries(line: string): Array<{ name: string; integers: number[]; percent: { value: number; places: number } | null }> {
  const entries: ReturnType<typeof readEntries> = [];
  let open = true;
  for (const cell of line.replace(/[|\t]/g, '   ').replace(/[–—]/g, '-').trim().split(/\s{2,}/).flatMap((part) => part.trim().split(/\s+/).every((word) => INTEGER.test(word) || PERCENT.test(word) || FOLIO.test(word) || word === '-') ? part.trim().split(/\s+/) : [part.trim()])) {
    const percent = PERCENT.exec(cell);
    const last = entries.at(-1);
    if (percent) {
      if (last && open) last.percent = { value: Number(percent[1]), places: percent[2]!.length };
      open = false;
    } else if (INTEGER.test(cell) && !/^0\d/.test(cell)) {
      if (!last) entries.push({ name: '', integers: [Number(cell.replaceAll(',', ''))], percent: null });
      else if (open) last.integers.push(Number(cell.replaceAll(',', '')));
    } else if (/[A-Za-z]{2}/.test(cell) && !FOLIO.test(cell)) {
      const [, words = cell, figure] = GLUED_FIGURE.exec(cell) ?? [];
      entries.push({ name: words.replace(ORDINAL, '').replace(LEADING_FOLIO, '').replace(ORDINAL, '').replace(/^.*\bholding: /, '').trim(), integers: figure ? [Number(figure.replaceAll(',', ''))] : [], percent: null });
      open = true;
    }
  }
  return entries;
}

const letters = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

export function parseHolders(pages: ReadablePage[], totalShares: number): NamedHolder[] {
  const share = (shares: number): number => (shares / totalShares) * 100;
  const isHolder = (name: string, shares: number): boolean =>
    /^[A-Z(]/.test(name) && name.length >= 4 && name.length <= 140 && !KIND.test(name) && (INSTITUTION.test(name) || (share(shares) >= MAJOR_PERCENT && PERSON.test(name)));
  const proven: Entry[] = [];
  /** The lines above, still waiting for their sum. */
  let listed: Entry[] = [];
  let continues = false;

  for (const page of pages) {
    const titled = TITLE.test(page.text) && !SUBSIDIARY.test(page.text);
    const accounts = ACCOUNTS.test(page.text);
    if (accounts ? !titled : !titled && (page.text.match(continues ? NAMED : LISTED)?.length ?? 0) < (continues ? MIN_LINES : MIN_LISTED)) {
      listed = [];
      continues = false;
      continue;
    }
    continues = !accounts;
    const onPage: Entry[] = [];
    for (const line of page.text.split('\n')) {
      for (const { name, integers, percent } of readEntries(line)) {
        if (percent) {
          // A line with a percentage stands or falls by it: in a subsidiary's table it is of other shares.
          const shares = integers.findLast((n) => share(n) >= MIN_PERCENT && Math.abs(share(n) - percent.value) <= 10 ** -percent.places);
          if (shares && name && percent.places >= 2 && (!accounts || share(shares) >= MAJOR_PERCENT)) onPage.push({ name, shares, page: page.pageNumber });
          if (shares === undefined && (integers.length === 0 || percent.value >= MIN_PERCENT)) continue;
        }
        const figure = integers.at(-1);
        if (figure === undefined || accounts) continue;
        if (name && !/^(sub[- ]?)?total/i.test(name)) {
          listed.push({ name, shares: figure, page: page.pageNumber });
          continue;
        }
        for (let from = listed.length - 1, sum = 0; from >= 0 && sum < figure; from--) {
          sum += listed[from]!.shares;
          if (sum !== figure || listed.length - from < 2) continue;
          proven.push(...listed.slice(from));
          listed = [];
          break;
        }
      }
    }
    if (titled || onPage.length >= MIN_LINES) proven.push(...onPage);
  }

  const kept: NamedHolder[] = [];
  for (const { name, shares } of proven) {
    if (share(shares) < MIN_PERCENT || share(shares) > 100 || !isHolder(name, shares)) continue;
    // The summary, the list and the note on major holders name the same holding again.
    if (kept.some((other) => other.shares === shares && (shares % 1000 !== 0 || letters(other.name).slice(0, 12) === letters(name).slice(0, 12)))) continue;
    kept.push({ name, shares });
  }
  const fits = (holders: NamedHolder[]) => holders.reduce((sum, { shares }) => sum + shares, 0) <= totalShares;
  // "Bestway Group 64%" and then the companies in it (UBL): the companies are the holders.
  const holders = [kept, kept.filter(({ name }) => !/\bgroup\b/i.test(name))].find(fits) ?? [];
  return holders.sort((a, b) => b.shares - a.shares).slice(0, MAX_HOLDERS);
}

/** Against the total the report's own table prints, or the listed count where that table is unread or is a subsidiary's. */
export function readHolders(pages: ReadablePage[], tableTotal: number | null, listedShares: number | null): NamedHolders | null {
  for (const totalShares of new Set([tableTotal, listedShares])) {
    const holders = totalShares ? parseHolders(pages, totalShares) : [];
    if (holders.length > 0) return { totalShares: totalShares!, holders };
  }
  return null;
}
