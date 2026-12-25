/**
 * The "pattern of shareholding" of an annual report: how many shares each kind of holder has.
 *
 * Every company prints it differently, but the groups must add up to the printed total. That sum is
 * the proof here: a reading is returned only when its groups make exactly the total the page prints,
 * so a misread digit, a missed group or a group counted twice gives nothing instead of a wrong table.
 */

export const HOLDER_GROUPS = [
  'directors', 'sponsors', 'associated', 'executives', 'government', 'nit_icp', 'financials', 'banks', 'insurance',
  'funds', 'foreign', 'public', 'public_foreign', 'companies', 'ten_percent', 'others',
] as const;
export type HolderGroup = (typeof HOLDER_GROUPS)[number];

export interface ShareholdingRow {
  group: HolderGroup;
  shares: number;
  /** How many shareholders are in the group, when the page says. */
  holders: number | null;
}

export interface Shareholding {
  /** The date the pattern describes, as printed; null when the page names none. */
  asOf: string | null;
  totalShares: number;
  rows: ShareholdingRow[];
  page: number;
}

/** Fewer groups than this is not the table. */
const MIN_GROUPS = 3;

/** A group's heading, matched at the start of a line. Order matters: the first that matches wins. */
const HEADINGS: Array<[HolderGroup, RegExp]> = [
  ['ten_percent', /^(major )?(share ?holders?|holders?|persons?|shareholding|holding|members?)\b.{0,60}?\b(5|10|five|ten)(\.0+)?\s*(%|per ?cent)|^(share ?holders? )?(more than|10 ?%|5 ?%)/],
  ['directors', /^(directo(r|rs|s)\b(?! general)|chief executive|ceo\b|c\.e\.o|spouses?\b)/],
  ['sponsors', /^spons[oe]rs?\b/],
  ['associated', /^(associat[a-z]* (compan|under)|related part|holding compan|parent compan|undertakings? and related)/],
  ['executives', /^(executives?\b|employees\b)/],
  ['nit_icp', /^(nit\b|n\.i\.t|icp\b|national investment trust|investment corporation of pak|investmetn corporation)/],
  ['government', /^(public sector|govt\b|gop\b|government( (of|institution|compan|bod|holding)|:?$)|federal government|state owned|president of (the islamic republic of )?pakistan|ministry of|finance division)/],
  ['banks', /^(banks?(,| &| and\b| dev| dfi|\/|$|\s*$)|commercial banks|development fin|financial institution|nbfcs?\b|nbfis?\b|dfis?\b|non[- ]banking|leasing compan)/],
  ['insurance', /^insurance compan(y|ies)\b(?!.*\b(ltd|limited)\b)|^takaful/],
  ['funds', /^(m[ou]dara?bah?s?\b(?!.*\b(ltd|limited)\b)|mutu?al (& other |and other )?funds?\b|provident funds? ?&|(pension |investment )?funds?$)/],
  ['foreign', /^(international gdrs?\b|foreign (compan|funds?\b|invest|share|entit|corp|institution)|foreigners?\b|foreingers?\b|non[- ]?residents?\b)/],
  ['public_foreign', /^((general )?public.{0,25}foreign|individuals?.{0,15}foreign)/],
  ['public', /^(general public|public\b(?! and other compan)|individuals?\b|local individuals?)/],
  ['companies', /^(public and other compan|(others? - )?joint stock|other compan|companies\b|investment compan|corporate bod|private limited|public limited|limited compan)/],
  ['others', /^(others?\b|trusts?\b|charitable|co-?operative|miscellaneous|(employees?'? )?(trusts?|retirement|pension) ?\/? ?funds?|employees?'? trusts?|strategic invest|ex-? ?employees|provident|gratuity|abandoned)/],
];
const FOREIGN_LINE = /^(foreign(er)?s?|non[- ]?residents?)\b(?!.*(compan|invest|corp|institution))/;
/** Local by definition, so they end a list of foreign holders. */
const LOCAL_COMPANIES = /^(joint stock|other compan)/;
const LOCAL_LINE = /^(locals?|residents?|pakistani)\b/;
/** The rest of a heading broken over two lines ("Banks, development finance institutions, non-banking / finance companies"). */
const HEADING_REST = /^and\b|^(financ|banking|institut|undertakings?\b|related\b|part(y|ies)\b|their\b|spouses?\b|minor\b|takaful|companies,)/;
const UNFINISHED = /(,|\band)$/;
const SUB_TOTAL_LINE = /^sub ?-? ?totals?\b/;
/** A person listed by name: "Mr. Tariq", "Syed Musharaf", "Lt Gen (R) Ali". */
const PERSON = /^(m\/s\.? )?(mr|mrs|ms|miss|dr|syed|engr|lt\.? gen|maj\.? gen|brig|justice)\b\.?/;
/** "Running Total   Directors, Chief Executive Officer 10,192,866": a registrar's print-out closes each group by name. */
const RUNNING_TOTAL = /^running total +(?=[a-z])/;
/** "Najam Ali   Director   15,645,836": the relation printed beside the name. */
const NAMED_RELATION = /\S+ .*\b(director|chief executive( officer)?|ceo|children|spouse)$/;
const TOTAL_LINE = /^((grand|company) )?totals?\b/;
const TITLE = /(pattern|categor(y|ies)|catagor(y|ies)|composition|classification) of (the )?(share ?hold|holding of shares)|pattern of holding|share ?holders?['’]? categor(y|ies)/gi;

interface Line {
  /** The words before the figures, lower-cased, without a serial number. */
  label: string;
  integers: number[];
  percent: number | null;
}

const INTEGER = /^\(?\d{1,3}(,\d{2,3})+\)?$|^\d+$/;
const DECIMAL = /^\d{1,3}(\.\d+)?%$|^\d{0,3}\.\d+%?$/;

const NUMBERING = /^(\(?(\d{1,2}(\.\d{1,2})+\.?|[ivx]{1,5}[.)]+|[ivx]{1,4}(?= )|\d{1,2}|[a-z] ?[.)])\)?[.)]?(\s*-\s*|\s+|(?<=[.)]))|[-*•]\s*|o\s{2,})(?=\S*[A-Za-z(])/i;

/** A figure broken by a stray space ("5 ,715,463", "0 .07", "5 97,751") or with a footnote number stuck to it ("2116,397,592"). */
const mendFigures = (raw: string): string => raw
  .replace(/(\d) (?=[,.]\d|%)/g, '$1')
  .replace(/(?<=\s{2}\d{1,2}) (?=\d{1,2},\d{3}\b)/g, '')
  .replace(/(?<=\s)\d(?=\d{3},\d{3}\b)/g, '');

/**
 * Splits a printed line at its wide gaps into words and figures. `loose` also mends broken figures and
 * takes shares printed after their percentage.
 */
function readLine(raw: string, loose = false): Line {
  let text = (loose ? mendFigures(raw) : raw).replace(/[|\t]/g, '  ').replace(/[–—]/g, '-')
    .replace(/\b(holding|holders?|than|over|held|of) (5|10)(\.0+)? ?%/gi, '$1 $2 percent').trim();
  // "2.3.8 - A. General Public", "vi) Banks", "5.4 Banks", "9 General Public": the numbering is not a figure.
  for (let i = 0; i < 3; i++) text = text.replace(NUMBERING, '');
  const integers: number[] = [];
  let percent: number | null = null;
  const words: string[] = [];
  let figures = false;
  for (const token of text.split(/\s+/)) {
    if (INTEGER.test(token) && (token.includes(',') || words.length === 0 || figures || / {2,}\S*$/.test(text.slice(0, text.indexOf(token, words.join(' ').length) + token.length)))) {
      integers.push(Number(token.replace(/\D/g, '')));
      figures = true;
    } else if (DECIMAL.test(token) && !/^\d+$/.test(token)) {
      percent = Number(token.replace('%', ''));
      figures = true;
      // What follows a percentage belongs to another column of the page, unless the shares are still to come.
      if (!loose || integers.length > 1) break;
    } else if (/^-+$/.test(token) && (figures || words.length > 0) && / {2,}-+( |$)/.test(text)) {
      integers.push(0);
      figures = true;
    } else if (/^nil$/i.test(token)) {
      integers.push(0);
      figures = true;
    } else {
      if (figures) break;
      words.push(token);
    }
  }
  return { label: words.join(' ').toLowerCase().replace(/[’`]/g, "'").replace(/^[-*•:.&/ ]+|^[a-z] ?[-:] ?(?=[a-z]{4})/g, '').replace(/^shares held by (the )?/, '').trim(), integers, percent };
}

interface Figure {
  shares: number;
  holders: number | null;
  /** Its printed share of the total, which has to agree with the total the groups make. */
  percent?: number | null;
}

interface Found {
  group: HolderGroup;
  heading: string;
  /** Every figure that could be the group's shares, with the holders printed beside it. */
  options: Figure[];
  items: number;
  itemHolders: number;
  /** Set on "General public" when its local and foreign parts follow: its own figure is then their sum, or one of them. */
  parts: boolean;
  part: boolean;
  /** Lines below a group that already has its figure: usually its members. */
  extra?: boolean;
}

const groupOf = (label: string): HolderGroup | null => HEADINGS.find(([, pattern]) => pattern.test(label))?.[0] ?? null;

/** Shares are the last whole number before the percentage; the count of holders, when given, comes first. */
function sharesOf(line: Line, sharesFirst: boolean): Figure | null {
  let numbers = line.integers;
  // A percentage printed whole ("42,859  0"): the last figure of several, and too small to be the shares.
  if (line.percent === null && numbers.length > 1 && numbers.at(-1)! <= 100 && numbers.at(-2)! > numbers.at(-1)!) numbers = numbers.slice(0, -1);
  if (numbers.length === 0) return null;
  if (sharesFirst) numbers = numbers.toReversed();
  return { shares: numbers.at(-1)!, holders: numbers.length > 1 ? numbers[0]! : null, percent: line.percent };
}

/** Reads the groups from the lines after a title, up to and including the total. */
function readGroups(lines: Line[]): { found: Found[]; totals: number[] } {
  const found: Found[] = [];
  const totals: number[] = [];
  let current: Found | null = null;
  let publicSeen = false;
  /** Under "Foreign:" the individuals and companies listed next are the foreign ones. */
  let foreignSection = false;
  /** Groups before this one are inside a sub-total already. */
  let closed = 0;
  // A few tables print the shares before the holders; their total shows it.
  const sharesFirst = lines.some(({ label, integers }) => TOTAL_LINE.test(label) && integers.length > 1 && integers[0]! > integers[1]! && integers[1]! > 0);

  for (const line of lines) {
    // The serial number of a heading that wraps, alone on its line.
    if (line.label === '' && line.percent === null && line.integers.length === 1 && line.integers[0]! < 100 && current && UNFINISHED.test(current.heading)) continue;
    const figure = sharesOf(line, sharesFirst);
    // A group that owns most of the company, printed first under its own name ("Example Group 64.00%"), is its parent.
    if (found.length === 0 && figure && (figure.percent ?? 0) > 50 && figure.percent! < 100 && /\b(group|holdings?)\b/.test(line.label) && !groupOf(line.label)) {
      found.push({ group: 'associated', heading: 'holding company', options: [figure], items: 0, itemHolders: 0, parts: false, part: false });
      continue;
    }
    if (RUNNING_TOTAL.test(line.label) && figure) {
      const group = groupOf(line.label.replace(RUNNING_TOTAL, ''));
      const start = found.findLastIndex((f) => f.group === group && !f.extra);
      if (start < 0) continue;
      found.splice(start, found.length - start, { ...found[start]!, options: [figure], items: 0 });
      current = null;
      continue;
    }
    if (SUB_TOTAL_LINE.test(line.label)) {
      if (!figure) continue;
      const open = found.slice(closed).filter((f) => f.options.length > 0 || f.items > 0);
      // The sub-total of one group's members is that group's figure; one over several groups repeats them.
      if (current && current.options.length === 0 && (open.length === 1 || current.items === figure.shares)) current.options.push(figure);
      else if (current && open.length === 0) current.options.push(figure);
      closed = found.length;
      continue;
    }
    // Directors named one by one with no heading of their own open some tables.
    if (found.length === 0 && figure && figure.shares > 0 && line.integers.length <= 2 && PERSON.test(line.label)) {
      current = { group: 'directors', heading: 'directors', options: [], items: figure.shares, itemHolders: 1, parts: false, part: false };
      found.push(current);
      continue;
    }
    if (TOTAL_LINE.test(line.label) && figure) {
      totals.push(figure.shares);
      if (figure.shares > 0 && found.length >= 3 && Math.abs((line.percent ?? 0) - 100) < 0.5) break;
      current = null;
      continue;
    }
    if (line.label === '' && figure && (line.percent !== null ? Math.abs(line.percent - 100) < 0.05 : false)) {
      totals.push(figure.shares);
      if (found.length >= 3) break;
      continue;
    }
    if (figure && NAMED_RELATION.test(line.label) && !HEADING_REST.test(line.label) && !groupOf(line.label)) {
      if (current?.group === 'directors' && current.options.length === 0) {
        current.items += figure.shares;
        current.itemHolders += figure.holders ?? 1;
        continue;
      }
      current = { group: 'directors', heading: 'directors', options: [figure], items: 0, itemHolders: 1, parts: false, part: false };
      found.push(current);
      continue;
    }
    let group = groupOf(line.label);
    const part = publicSeen && (FOREIGN_LINE.test(line.label) ? 'public_foreign' : LOCAL_LINE.test(line.label) ? 'public' : null);
    if (part) {
      const last = found.at(-1);
      if (last?.group === 'public' && !last.part) last.parts = true;
      group = part;
      foreignSection = part === 'public_foreign' && !figure;
    } else if (group) {
      if (foreignSection && group === 'public') group = 'public_foreign';
      else if (foreignSection && group === 'companies' && !LOCAL_COMPANIES.test(line.label)) group = 'foreign';
      else foreignSection = false;
    }
    const openHeading: Found | null = !part && current && current.options.length === 0 && current.items === 0 ? current : null;
    if (openHeading && (UNFINISHED.test(openHeading.heading) || ((figure || /^companies,/.test(line.label)) && HEADING_REST.test(line.label) && (!group || group === openHeading.group || group === 'companies')))) {
      openHeading.heading += ` ${line.label}`;
      if (figure) openHeading.options.push(figure);
      continue;
    }
    // Under a heading with no figure of its own, "Directors' spouses" is one more line of the directors.
    if (group && !part && current && group === current.group && figure && current.options.length === 0) {
      current.items += figure.shares;
      current.itemHolders += figure.holders ?? 1;
      continue;
    }
    // "Director's Spouse" inside the directors' own list.
    const last = found.findLast((f) => !f.extra);
    if (group === 'directors' && !figure && last?.group === group && last.options.some((o) => o.percent != null)) continue;
    // Someone named is one holder, or a few accounts of his; a line for many is a group we have no name for.
    if (!group && line.label !== '' && figure && (figure.holders ?? 0) > 9 && current?.group !== 'others') group = 'others';
    if (group) {
      if (group === 'public' && !part) publicSeen = true;
      current = { group, heading: line.label, options: figure ? [figure] : [], items: 0, itemHolders: 0, parts: false, part: Boolean(part) };
      found.push(current);
      continue;
    }
    if (!current) continue;
    if (figure) {
      if (line.label === '') current.options.push(figure);
      else if (current.options.some((o) => o.percent != null || o.holders !== null) && current.items === 0 && (figure.percent != null || figure.holders !== null)) {
        // The group already has its figure: this line is part of it, or a group under a name we do not know.
        current = { group: 'others', heading: line.label, options: [], items: figure.shares, itemHolders: figure.holders ?? 1, parts: true, part: false, extra: true };
        found.push(current);
      } else {
        current.items += figure.shares;
        current.itemHolders += figure.holders ?? 1;
      }
    } else if (current.items === 0) {
      current.heading += ` ${line.label}`;
    }
  }
  // "Others 3,824,444" with its own kinds listed below it: the kinds are counted, not both.
  const othersAt = found.findIndex((f) => /^others?\b/.test(f.heading) && f.options.length > 0);
  const kinds = othersAt < 0 ? 0 : found.slice(othersAt + 1).reduce((sum, f) => sum + (f.options[0]?.shares ?? f.items), 0);
  if (kinds > 0 && found[othersAt]!.options.some((o) => o.shares === kinds)) found[othersAt]!.parts = true;
  return { found, totals };
}

/** Printed percentages are rounded, or cut, to one to four places. */
const agrees = (figure: Figure, total: number): boolean => figure.percent == null || Math.abs((figure.shares / total) * 100 - figure.percent) <= 0.06;

/** More than this under a name the reader does not know, and the table would mislead rather than inform. */
const MAX_UNNAMED = 0.05;

/** The one choice of figure per group that makes `total`; null when none does, or two different ones do. */
function balance(found: Found[], total: number, percents = true): ShareholdingRow[] | null {
  const choices = found.map((f) => {
    const options = new Map<number, number | null>();
    for (const o of f.options) if (o.shares <= total && (!percents || agrees(o, total))) options.set(o.shares, options.get(o.shares) ?? o.holders);
    if (f.items > 0 && f.items <= total && !options.has(f.items)) options.set(f.items, f.itemHolders);
    // The holders of a tenth are usually named again below the groups they already belong to.
    if (options.size === 0 || f.group === 'ten_percent' || f.parts) options.set(0, null);
    return [...options].map(([shares, holders]) => ({ shares, holders }));
  });
  const rest: number[] = new Array(choices.length + 1).fill(0);
  for (let i = choices.length - 1; i >= 0; i--) rest[i] = rest[i + 1]! + Math.max(...choices[i]!.map((c) => c.shares));
  if (choices.reduce((n, c) => n * c.length, 1) > 200_000) return null;

  const solutions: Array<Array<{ shares: number; holders: number | null }>> = [];
  const walk = (i: number, left: number, picked: Array<{ shares: number; holders: number | null }>): void => {
    if (solutions.length > 1 || left < 0 || left > rest[i]!) return;
    if (i === choices.length) {
      if (left === 0) solutions.push([...picked]);
      return;
    }
    for (const choice of choices[i]!) walk(i + 1, left - choice.shares, [...picked, choice]);
  };
  walk(0, total, []);
  if (solutions.length !== 1) return null;
  const unnamed = solutions[0]!.reduce((sum, { shares }, i) => sum + (groupOf(found[i]!.heading.trim()) === null && !found[i]!.part ? shares : 0), 0);
  if (unnamed > total * MAX_UNNAMED) return null;

  const rows = new Map<HolderGroup, ShareholdingRow>();
  for (const [i, { shares, holders }] of solutions[0]!.entries()) {
    if (shares === 0) continue;
    const group = finalGroup(found[i]!);
    const row = rows.get(group);
    rows.set(group, { group, shares: (row?.shares ?? 0) + shares, holders: row ? (row.holders === null || holders === null ? null : row.holders + holders) : holders });
  }
  return [...rows.values()];
}

const figureOf = (f: Found): number => f.options[0]?.shares ?? f.items;

/**
 * A group's members are often named below it by kind ("Banks, DFIs … 2,329,242" then "Financial institutions
 * 2,165,021", "Modaraba 125", "Pension funds 164,096"). Lines that make exactly the figure above them are its parts.
 */
function withoutMembers(found: Found[]): Found[] {
  const kept: Found[] = [];
  for (let i = 0; i < found.length; i++) {
    kept.push(found[i]!);
    const own = found[i]!.options[0]?.shares ?? 0;
    if (own === 0) continue;
    for (let j = i + 1, sum = 0; j < found.length && sum < own; j++) {
      sum += figureOf(found[j]!);
      if (sum === own) i = j;
    }
  }
  return kept;
}

/** Figures printed under one heading without names of their own ("Others" with a figure per wrapped line) belong to it together. */
const withLooseFigures = (found: Found[]): Found[] => found.map((f) =>
  f.options.length > 1 && f.options.length < 8 ? { ...f, options: [...f.options, { shares: f.options.reduce((sum, o) => sum + o.shares, 0), holders: null }] } : f);

/**
 * A second look at a table the plain reading could not prove: member lines and lines after the table may be
 * left out. The groups still have to make the total to the last share, in exactly one way. A misprinted
 * percentage is ignored only when that total is the company's own share count, which a subsidiary's table
 * or a page of accounts cannot be.
 */
function balanceKnown(found: Found[], total: number, listed: boolean): ShareholdingRow[] | null {
  // Groups printed with their percentage, members below them without.
  const withPercent = found.filter((f) => f.options.some((o) => o.percent != null));
  for (const table of [found, withoutMembers(found), withLooseFigures(withoutMembers(found)), withPercent]) {
    for (const percents of listed ? [true, false] : [true]) {
      for (let end = table.length; end >= MIN_GROUPS; end--) {
        const rows = balance(table.slice(0, end), total, percents);
        if (rows && rows.length >= MIN_GROUPS) return rows;
      }
    }
  }
  return null;
}

/** Printed counts leave out a few odd shares. */
const SAME_SHARES = 0.002;

/** "Banks, DFIs, insurance companies, takaful and modarabas" printed as one group is not the banks alone. */
function finalGroup({ group, heading }: Found): HolderGroup {
  if (!['banks', 'insurance', 'funds'].includes(group)) return group;
  const kinds = [/bank|dfi|nbf|financ/, /insurance|takaful/, /modara?ba|mutual fund/].filter((kind) => kind.test(heading)).length;
  return kinds >= 2 ? 'financials' : group;
}

/**
 * The official form has no total line. Its groups then prove themselves: added together they must
 * give back every percentage printed beside them. What follows the table is left out until they do.
 */
function impliedTotal(found: Found[]): number | null {
  for (let end = found.length; end >= MIN_GROUPS; end--) {
    const own = found.slice(0, end).filter((f) => f.group !== 'ten_percent' && !f.parts).map((f): Figure | null => f.options.findLast((o) => o.percent != null) ?? f.options[0] ?? (f.items > 0 ? { shares: f.items, holders: f.itemHolders } : null));
    const printed = own.filter((o): o is Figure => o !== null && o.shares > 0 && o.percent != null);
    const total = own.reduce((sum, o) => sum + (o?.shares ?? 0), 0);
    if (printed.length >= MIN_GROUPS && printed.every((o) => Math.abs((o.shares / total) * 100 - o.percent!) <= 0.006)) {
      found.length = end;
      return total;
    }
  }
  return null;
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** "as at June 30, 2024", "As on:- 30-June-2024", "31.12.2024". */
export function readAsOf(text: string): string | null {
  const flat = text.replace(/\s+/g, ' ').toLowerCase();
  const named = /\b([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? ?(20\d{2})\b/.exec(flat);
  const dayFirst = /\b(\d{1,2})(?:st|nd|rd|th)?[ -]([a-z]{3,9})\.?,?[ -](20\d{2})\b/.exec(flat);
  const numeric = /\b(\d{1,2})[./-](\d{1,2})[./-](20\d{2})\b/.exec(flat);
  const month = (name: string) => MONTHS.findIndex((m) => m === name || (name.length >= 3 && m.startsWith(name))) + 1;
  const found = [
    named && { at: named.index, d: Number(named[2]), m: month(named[1]!), y: named[3]! },
    dayFirst && { at: dayFirst.index, d: Number(dayFirst[1]), m: month(dayFirst[2]!), y: dayFirst[3]! },
    numeric && { at: numeric.index, d: Number(numeric[1]), m: Number(numeric[2]), y: numeric[3]! },
  ].filter((c) => c && c.m >= 1 && c.m <= 12 && c.d >= 1 && c.d <= 31).sort((a, b) => (a as { at: number }).at - (b as { at: number }).at)[0];
  return found ? `${found.y}-${String(found.m).padStart(2, '0')}-${String(found.d).padStart(2, '0')}` : null;
}

export interface ReadablePage {
  pageNumber: number;
  text: string;
}

/** Room for the serial number printed before a label. */
const NUMBERING_WIDTH = 6;

/**
 * Where a second table starts to the right of this one: columns at which several lines begin a new run
 * of words after a wide gap.
 */
function rightTables(rows: string[]): number[] {
  const starts = new Map<number, number>();
  for (const row of rows.slice(0, 60)) {
    for (const match of row.matchAll(/ {3,}(?=(?:\d{1,3} +)?\S*[A-Za-z]{3})/g)) {
      const column = match.index + match[0].length;
      if (column > 50) starts.set(column, (starts.get(column) ?? 0) + 1);
    }
  }
  const words = [...starts].filter(([, count]) => count >= 4).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([column]) => column);
  // The usual neighbour is the list of holdings by size ("754   1   to   100   22,270").
  const sizeColumns = rows.slice(0, 60).map((row) => row.search(/(?<= {3})[\d,]+ {2,}[\d,]+ +to +[\d,]+/i)).filter((column) => column > 50);
  return sizeColumns.length >= 4 ? [...words, Math.min(...sizeColumns)] : words;
}

/** The table as plainly printed, or failing that as a looser reading makes it; the total proves either. */
export function parseShareholding(pages: ReadablePage[], listedShares: number | null = null): Shareholding | null {
  const isListed = (reading: Shareholding | null) => reading !== null && listedShares !== null && Math.abs(reading.totalShares / listedShares - 1) <= SAME_SHARES;
  const plain = findShareholding(pages, false, listedShares) ?? findShareholding(pages, true, listedShares);
  if (plain === null || !listedShares || isListed(plain)) return plain ?? knownShareholding(pages, listedShares);
  // Not the listed count: a report from before a bonus or right, or a subsidiary's table.
  return knownShareholding(pages, listedShares) ?? plain;
}

const knownShareholding = (pages: ReadablePage[], listedShares: number | null): Shareholding | null =>
  findShareholding(pages, false, listedShares, true) ?? findShareholding(pages, true, listedShares, true);

function findShareholding(pages: ReadablePage[], loose: boolean, listedShares: number | null, known = false): Shareholding | null {
  const nearListed = (total: number): boolean => listedShares !== null && Math.abs(total / listedShares - 1) <= SAME_SHARES;
  const readings: Shareholding[] = [];
  for (const [i, page] of pages.entries()) {
    const rows = page.text.split('\n');
    const starts = rows.flatMap((row, line) => [...row.matchAll(TITLE)].map((m) => ({ line, column: m.index })));
    if (starts.length === 0 && new Set(rows.map((row) => groupOf(readLine(row, loose).label)).filter(Boolean)).size < MIN_GROUPS) continue;
    for (const { line, column } of starts.length > 0 ? starts : [{ line: 0, column: 0 }]) {
      const heading = rows.slice(Math.max(0, line - 4), line + 6);
      // A title far to the right heads the second of two tables printed side by side.
      const windows: Array<[number, number?]> = column > 40 ? [[0], [Math.max(0, column - 12)]] : [[0]];
      if (loose) windows.push(...rightTables(rows.slice(line)).flatMap((second): Array<[number, number?]> => [[0, second], [second - NUMBERING_WIDTH]]));
      for (const [left, right] of windows) {
        // Tables that name every member run over several pages.
        for (const follow of [0, 1, 2, 3]) {
          const text = [rows.slice(line), ...pages.slice(i + 1, i + 1 + follow).map((p) => p.text.split('\n'))].flat();
          const { found, totals } = readGroups(text.map((row) => readLine(row.slice(left, right), loose)));
          if (found.length < MIN_GROUPS) continue;
          const implied = totals.length === 0 ? impliedTotal(found) : null;
          const before = readings.length;
          const candidates = known ? [...totals, ...(implied ? [implied] : []), ...(listedShares ? [listedShares] : [])] : implied ? [implied] : totals;
          for (const total of new Set(candidates)) {
            const balanced = total > 0 ? (known ? balanceKnown(found, total, nearListed(total)) : balance(found, total)) : null;
            if (balanced && balanced.length >= MIN_GROUPS) readings.push({ asOf: readAsOf(heading.map((row) => row.slice(left, right)).join('\n')) ?? readAsOf(heading.join('\n')), totalShares: total, rows: balanced, page: page.pageNumber });
          }
          if (readings.length > before) break;
        }
      }
    }
  }
  // Preference shares have a smaller table of their own; of two tables of the same shares, the fuller one is kept.
  // The same table is also reached from a title pages before it: the start that has the date, then the nearest, is its own.
  return readings.sort((a, b) => Number(nearListed(b.totalShares)) - Number(nearListed(a.totalShares)) || b.totalShares - a.totalShares || b.rows.length - a.rows.length || Number(b.asOf !== null) - Number(a.asOf !== null) || b.page - a.page)[0] ?? null;
}
