import type { ConsolidationBasis, StatementType } from '../parser.js';
import {
  BASIS_WORD,
  HEADING_LINES,
  MIN_FIGURE_LINES,
  OTHER_TITLE,
  SUMMARY_PAGE,
  TITLE_PREFIX,
  basisFrom,
  statementTitle,
  figureLines,
  headingSegments,
  sideBySideColumns,
  titleBlock,
  titleOffsets,
  unwrapSideBySideTitles,
} from '../statements/pages.js';
import type { DocumentAnalysis, PageAnalysis } from './analyse.js';
import { basisSignals, independentSignals, type BasisSignal } from './basis.js';

/**
 * Stage 2 -- page classifier. Decides, for every page, what it is, and keeps only the pages the
 * later stages need: the three primary statements per consolidation basis, and the few notes
 * that carry items the statements do not (share count, inventory split, fixed assets,
 * dividends). Everything else -- chairman's review, graphs, "six years at a glance", auditors'
 * report, the remaining notes -- is dropped here and never reaches table extraction.
 *
 * Selection is positive: a page is kept only when it is recognised. A chart page is never
 * "detected and removed"; it simply never scores as a statement. Every decision records its
 * reasons, so a wrong selection can be explained from `classification.json` alone.
 */
export type PageClass =
  | 'balance_sheet'
  | 'income_statement'
  | 'comprehensive_income'
  | 'cash_flow'
  | 'equity_changes'
  | 'note'
  | 'ignore';

export type NoteTopic = 'share_capital' | 'stock_in_trade' | 'fixed_assets' | 'dividends';

export interface PageDecision {
  pageNumber: number;
  class: PageClass;
  basis: ConsolidationBasis;
  topic?: NoteTopic;
  selected: boolean;
  reasons: string[];
}

export interface SelectedStatement {
  statementType: StatementType;
  basis: ConsolidationBasis;
  /** One page, or more when the statement continues onto the next page. */
  pages: number[];
  /** Character columns of this statement when printed beside another (layout text). */
  columns?: [number, number];
  /** Pages set by a reviewer's hint (hints.ts), not found by the classifier. */
  hinted?: boolean;
  /** What on the page says which basis this is (basis.ts); judged after the statement is read. */
  signals?: BasisSignal[];
}

/**
 * A comprehensive income or changes in equity statement. Never published (the contract has no
 * items for them) but read, so the profit and the closing equity they print can be tied to the
 * statements that are (rule BA4, proof.ts).
 */
export interface ProofStatement {
  type: 'comprehensive_income' | 'equity_changes';
  basis: ConsolidationBasis;
  pages: number[];
  signals: BasisSignal[];
}

export interface SelectedNote {
  topic: NoteTopic;
  basis: ConsolidationBasis;
  pages: number[];
  /** The note number printed in its heading ("16 ISSUED, SUBSCRIBED AND PAID-UP CAPITAL"). */
  number: string;
}

export interface Classification {
  pages: PageDecision[];
  statements: SelectedStatement[];
  /**
   * Further pages that passed every check for a statement already selected (same type and basis),
   * at most MAX_ALTERNATES each, in page order. They are read only when the selected page delivers
   * nothing, and kept only if their arithmetic closes (rule P10).
   */
  alternates?: SelectedStatement[];
  /** Comprehensive income and equity statements, read only as proof of the others. */
  proofs?: ProofStatement[];
  notes: SelectedNote[];
  /** Every page any later stage reads, ascending. */
  selectedPages: number[];
}

/**
 * Captions that only appear on one kind of statement. A title alone can sit on a page with no
 * table (a divider, a contents list); a statement page also prints its own captions.
 */
const ANCHORS: Record<StatementType, RegExp[]> = {
  balance_sheet: [/\btotal\s+assets\b/iu, /\bshare\s+capital\b/iu, /\bcurrent\s+liabilities\b/iu, /\bnon[-\s]?current\s+assets\b/iu, /\b(?:equity|capital)\s+(?:and|&)\s+liabilities\b/iu, /\btrade\s+debts\b/iu, /\bcash\s+and\s+bank\b/iu],
  income_statement: [/\bgross\s+(?:profit|loss)\b/iu, /\b(?:profit|loss)\)?\s+before\s+(?:income\s+)?tax/iu, /\b(?:earnings|loss)\)?\s+per\s+(?:share|certificate)\b/iu, /\bcost\s+of\s+(?:sales|revenue|goods)\b/iu, /\b(?:net\s+)?(?:sales|revenue)\b/iu, /\btaxation\b/iu],
  cash_flow: [/\bnet\s+cash\b/iu, /\boperating\s+activities\b/iu, /\binvesting\s+activities\b/iu, /\bfinancing\s+activities\b/iu, /\bcash\s+and\s+cash\s+equivalents\b/iu, /\bcash\s+generated\s+from\s+operations\b/iu],
};

/** Captions a statement's last page prints; without them the statement continues overleaf. */
const CLOSING: Record<StatementType, RegExp> = {
  balance_sheet: /\b(?:equity|capital)\s+(?:and|&)\s+liabilities\b|\btotal\s+liabilities\b/iu,
  income_statement: /\b(?:earnings|loss)\s+per\s+share\b|\b(?:profit|loss)\s+(?:after\s+tax(?:ation)?|for\s+the\s+(?:year|period|quarter))\b/iu,
  cash_flow: /\bcash\s+and\s+cash\s+equivalents\s+at\s+(?:the\s+)?end\b|\bend\s+of\s+the\s+(?:year|period|quarter)\b/iu,
};

/** "Current liabilities", not "Non-current liabilities". */
const CURRENT_LIABILITIES = /(?<!non[-\s]*)\bcurrent\s+liabilities\b/iu;

/**
 * Whether the page prints the statement's last captions. On a balance sheet "EQUITY AND LIABILITIES"
 * is also the heading the claims side opens with, so it closes the sheet only with figures beside
 * it, or above current liabilities that end in a total with no caption.
 */
function closes(type: StatementType, text: string): boolean {
  if (type !== 'balance_sheet') return CLOSING[type].test(text);
  return text.split('\n').some((line) => CLOSING.balance_sheet.test(line) && figureLines(line) > 0) || (CLOSING.balance_sheet.test(text) && CURRENT_LIABILITIES.test(text));
}

/** The assets side of a balance sheet: its totals, or a bank's bare "ASSETS" heading. */
const ASSETS_SIDE = /\b(?:total|non[-\s]?current|current)\s+assets\b|^\s*assets\s*$/imu;

const CLAIMS_SIDE = /\b(?:non[-\s]*)?current\s+liabilities\b|\b(?:equity|capital)\s+(?:and|&)\s+liabilities\b/iu;

const OTHER_TITLES: Array<[PageClass, RegExp]> = [
  ['comprehensive_income', /^statement\s+of\s+(?:other\s+)?comprehensive\s+income\b/iu],
  ['equity_changes', /^statement\s+of\s+changes\s+in\s+(?:shareholders['’]?\s+)?equity\b/iu],
];

/** How each note's heading, and the balance sheet caption that refers to it, read. */
const NOTE_TOPICS: Array<[NoteTopic, RegExp]> = [
  ['share_capital', /(?:issued,?\s+subscribed\s+and\s+paid[-\s]?up\s+(?:share\s+)?capital|share\s+capital)\b/iu],
  ['stock_in_trade', /(?:stock[-\s]in[-\s]trade|inventor(?:y|ies))\b/iu],
  ['fixed_assets', /(?:property,?\s+plant\s+and\s+equipment|operating\s+(?:fixed\s+)?assets|fixed\s+assets)\b/iu],
  ['dividends', /(?:events?\s+(?:after|subsequent\s+to)\s+(?:the\s+)?(?:reporting\s+(?:period|date)|balance\s+sheet\s+date|statement\s+of\s+financial\s+position\s+date|year[-\s]end)|non[-\s]adjusting\s+events?|subsequent\s+events?|dividends?(?:\s+and\s+appropriations)?)\b/iu],
];

/** What may follow a statement title on its line. */
// "and" alone: the title wraps ("STATEMENT OF PROFIT OR LOSS AND" / "OTHER COMPREHENSIVE INCOME").
// "[": OGDC prints "Condensed Interim Statement of Profit or Loss [unaudited]".
// ".": "STATEMENT OF CASH FLOW." closed by a full stop. "&" for "and", and a wrap after "& Other".
// A lone mark after a space: OCR reading a border or smudge ("... Financial Position =").
// A comma after the combined title: a sentence listing the statements, not a heading.
const TITLE_TAIL = /^(?:\s*\.?\s*$|\s+[^\p{L}\p{N}\s]{1,3}\s*$|\s*(?:and|&)(?:\s+other)?\s*$|\s*(?:(?:and|&)\s+other\s+comprehensive\s+income(?!\s*,)|account|[([]|for\s+the\b|as\s+(?:at|on)\b|[-–—:]|\d))/iu;

/**
 * Title words a print can split ("STA TEMENT OF CASH FLOWS", kerning read as a space) or misspell
 * by one letter ("CONDENSED INERIM", "COMPERHENSIVE"; a typo in the filing or an OCR misread).
 * Only long words: a one-letter change to a short word ("cash", "loss") can make another word.
 */
const TITLE_WORDS = ['statement', 'financial', 'position', 'comprehensive', 'condensed', 'interim', 'consolidated', 'unconsolidated', 'separate', 'standalone', 'balance', 'account'];
/** Letter-spaced titles ("C A S H F LO W S TAT E M E N T") split short words too; joining them back cannot change a letter. */
const SPLIT_WORDS = [...TITLE_WORDS, 'profit', 'income', 'flows', 'flow', 'cash', 'loss', 'sheet'].map((word) => new RegExp(`\\b${[...word].join(' ?')}\\b`, 'giu'));

const INCOME_FROM_COMPREHENSIVE = 3;
/** Pages kept in reserve per statement and basis (P10). */
export const MAX_ALTERNATES = 2;

/**
 * An insurer's window takaful operations print their own set of statements after the company's;
 * when the company's own title was not read, the window's would otherwise be taken for it.
 */
const WINDOW_TAKAFUL = /\bwindow\s+takaful\b/iu;

/**
 * Other reporting entities whose statements follow the company's: an operator's or participants'
 * fund, a sub-fund, a segment, an associate or joint venture. Their tables carry the same captions
 * as the company's, so only the heading tells them apart (rule P11). The acronyms are
 * case-sensitive: "ptf" and "opf" are not words, but nor are they printed in lower case.
 */
const SUB_ENTITY = /\bwindow\s+takaful\b|\b(?:operators?['’]?s?|participants?['’]?s?)\s+(?:takaful\s+)?(?:sub[-\s]?)?fund\b|\bsub[-\s]?funds?\b|\bsegment(?:al)?\s+(?:statement|results|report)|\b(?:associate(?:d)?\s+compan(?:y|ies)|joint\s+ventures?)\b/iu;
const SUB_ENTITY_ACRONYM = /\b(?:OPF|PTF|PIF|PSF)\b/u;
/** Basis words that also head a column of a segment or related-party table. */
const COLUMN_HEADER_WORD = /^(?:group|company\s+only|separate|stand-?alone)$/iu;

/** OCR drops a small word of a title: "STATEMENT CASH FLOWS" is "STATEMENT OF CASH FLOWS". Only before a title's own next word, and only on OCRed text. */
const LOST_OF = /\b(statement)\s+(?=cash\s*flows?\b|financial\s*position\b|profit\s+(?:or|and|&)\s+loss\b)/iu;

/** A line OCR made of noise: up to four characters with no digit and no capitalised or long word. */
const NOISE_LINE = /^[^\p{N}]{1,4}$/u;

/** Leading one- or two-character marks that are not words, or a lone letter. */
const STRAY_MARKS = /^(?:(?:[^\p{L}\p{N}\s]{1,2}|\p{L})\s+)+/u;
/**
 * On an OCRed page, up to two leading tokens a logo or border makes: marks, one or two letters, or
 * a short token with no lower-case letter ("4 HUBCO STATEMENT OF ...", "sd Statement of ...").
 */
const OCR_MARKS = /^(?:(?:[^\p{L}\p{N}\s]{1,3}|\p{L}{1,2}|[^\p{Ll}\s]{1,6})\s+){1,2}/u;

/**
 * A heading line that is only a reporting entity's name ("EQUITY TEXTILES LIMITED", "FIRST EQUITY
 * MODARABA"). A filing may append another entity's statements (an investee, a subsidiary); a page
 * headed by a name unlike the one on the filing's first statement is not the filer's.
 */
const ENTITY_LINE = /^[\p{L}&.,'’() -]{3,80}?\b(?:limited|ltd\.?|modaraba)$/iu;
const SAME_ENTITY = 0.5;
const COMPREHENSIVE_TITLE = /statement\s+of\s+(?:other\s+)?comprehensive\s+income/iu;
const CONTENTS_HEAD = /^(?:table\s+of\s+)?contents$/iu;
/** "Notes to the Unconsolidated Condensed Interim Financial Statements": the notes' running head names their basis. */
const NOTES_BASIS = /^notes\s+to\s+(?:and\s+forming\s+part\s+of\s+)?the\s+(?:(?:condensed|interim)\s+)*(un-?consolidated|separate|standalone|consolidated)\s+(?:(?:condensed|interim)\s+)*financial\s+statements\b/iu;
const NOTES_HEAD = /^notes\s+to\s+(?:and\s+forming\s+part\s+of\s+)?the\b/iu;
/** A note's number opening a line ("29.", "30. RECLASSIFICATION"). */
const NOTE_NUMBER = /^\d{1,2}\.(?:\s|$)/u;

/** A year header ("2025 2024"), as the top of a scanned statement shows it. */
const YEAR_HEADER = /\b(?:19|20)\d{2}\b[^\n]{0,40}\b(?:19|20)\d{2}\b/u;

/** A basis banner: "Consolidated Financial Statements" printed as a divider or running title. */
const BASIS_BANNER = /^(un-?consolidated|separate|consolidated)\s+(?:condensed\s+)?(?:interim\s+)?financial\s+statements\b/iu;

/** A company name before the title on the same line, as OCR reads a letterhead: "ADAM SUGAR MILLS LIMITED STATEMENT OF ...". */
const COMPANY_SUFFIX = /\b(?:limited|ltd)\b\.?\)?\s*/giu;

/** Anchor captions a page's body must print before its image is read for a title the text layer lacks (P8). */
const BODY_ANCHORS = 3;

/**
 * The statement a page's body looks like, with no regard to its title: a table of figure lines
 * printing at least BODY_ANCHORS of one statement's own captions. Only a reason to read the page's
 * image for the title the text layer does not carry; it never selects a page.
 */
export function bodyLooksLike(text: string): { type: StatementType; anchors: number } | null {
  if (figureLines(text) < MIN_FIGURE_LINES) return null;
  const found = (Object.keys(ANCHORS) as StatementType[])
    .map((type) => ({ type, anchors: ANCHORS[type].filter((anchor) => anchor.test(text)).length }))
    .sort((a, b) => b.anchors - a.anchors)[0];
  return found && found.anchors >= BODY_ANCHORS ? found : null;
}

export function classifyPages(document: DocumentAnalysis): Classification {
  const analysis = { ...document, pages: document.pages.map((page) => (page.kind === 'native' ? { ...page, text: unwrapSideBySideTitles(page.text) } : page)) };
  const decisions: PageDecision[] = [];
  const statements: SelectedStatement[] = [];
  const alternates: SelectedStatement[] = [];
  const comprehensive: Array<{ index: number; basis: ConsolidationBasis; text: string; signals: BasisSignal[] }> = [];
  const proofs: ProofStatement[] = [];
  let bannerBasis: ConsolidationBasis = 'unknown';
  // The name most statement pages are headed with, not the first one printed: an appended
  // sub-entity that comes first must not become the reference (rule P11).
  const filer = modalFiler(analysis);

  for (const [index, page] of analysis.pages.entries()) {
    const decision: PageDecision = { pageNumber: page.pageNumber, class: 'ignore', basis: bannerBasis, selected: false, reasons: [] };
    decisions.push(decision);
    if (page.kind === 'blank') {
      decision.reasons.push('blank page');
      continue;
    }
    const text = page.text.normalize('NFKC');
    const { segments, joined } = headingCandidates(text);
    // A heading, not a sentence that wraps to start a line ("unconsolidated financial statements of the Company ..."),
    // nor an entry of a contents page, which lists every section, not the one that starts here.
    const contents = segments.some((segment) => CONTENTS_HEAD.test(segment));
    const banner = contents
      ? undefined
      : segments
          .map((segment) => BASIS_BANNER.exec(stripCompany(segment)) ?? NOTES_BASIS.exec(stripCompany(segment)))
          .find((found) => found && TITLE_TAIL.test(found.input.slice(found[0].length)));
    if (banner) {
      bannerBasis = basisFrom(banner[1]);
      decision.basis = bannerBasis;
    }
    const headingText = titleHeading(text);
    if (isSubEntity(headingText)) {
      decision.reasons.push(WINDOW_TAKAFUL.test(headingText) ? "window takaful operations: another reporting entity's statements, not the company's" : "a fund, segment or associate: another reporting entity's statements, not the company's (P11)");
      continue;
    }
    if (SUMMARY_PAGE.test(segments.join('\n'))) {
      decision.reasons.push('summary or analysis page (highlights, years at a glance, horizontal/vertical analysis)');
      continue;
    }

    // A title drawn as outlines is not in the text layer: read from the page image (rule P8).
    const image = page.imageTitle ? headingCandidates(page.imageTitle.normalize('NFKC')) : null;
    const titles = titlesIn([...segments, ...joined, ...(image?.segments ?? []), ...(image?.joined ?? [])], page.kind === 'scanned' || image !== null);
    if (titles.length === 0) titles.push(...titlesIn([undoubled(segments)]));
    // Under a "Notes to the ... financial statements" running head or a numbered note, a statement title
    // is a note's caption (a Shariah, segment or reclassification disclosure), not the statement.
    const notesAt = segments.findIndex((segment) => NOTES_HEAD.test(stripCompany(segment)) || NOTE_NUMBER.test(segment));
    const titleAt = segments.findIndex((segment) => titlesIn([segment], page.kind === 'scanned').length > 0);
    if (titles.length > 0 && notesAt >= 0 && (titleAt < 0 || notesAt < titleAt)) {
      decision.reasons.push(`title "${titles[0]!.text.slice(0, 80)}" under a notes heading: a note's caption`);
      titles.length = 0;
    }
    const other = otherTitle([...segments, ...joined]);
    const lineBasis = basisLine(headingCandidates(titleBlock(text)).lines, page.kind === 'scanned', titles.length > 0 || other !== null, image !== null);
    if (titles.length === 0) {
      if (other) {
        decision.class = other.type;
        decision.reasons.push(`title: ${other.type.replace('_', ' ')} (not extracted)`);
        const signals = basisSignals({ title: other.basis, line: lineBasis, banner: bannerBasis, text });
        const otherBasis = labelFrom(other.basis, lineBasis, bannerBasis, signals);
        if (other.type === 'comprehensive_income') comprehensive.push({ index, basis: otherBasis, text: other.text, signals });
        const entity = segments.map((segment) => ENTITY_LINE.exec(segment)?.[0]).find(Boolean) ?? null;
        const own = !entity || !filer || sameEntity(entity, filer);
        const printsTable = page.kind !== 'native' || figureLines(text) >= MIN_FIGURE_LINES;
        if ((other.type === 'comprehensive_income' || other.type === 'equity_changes') && own && printsTable && !proofs.some((item) => item.type === other.type && item.basis === otherBasis)) {
          proofs.push({ type: other.type, basis: otherBasis, pages: [page.pageNumber], signals });
          decision.basis = otherBasis;
          decision.selected = true;
          decision.reasons.push('read only as proof of the statements that are published (BA4)');
        }
      } else decision.reasons.push('no statement title in the heading');
      continue;
    }

    const entity = segments.map((segment) => ENTITY_LINE.exec(segment)?.[0]).find(Boolean) ?? null;
    if (entity && filer && !sameEntity(entity, filer)) {
      decision.reasons.push(`headed "${entity}", not the filer named on its first statement ("${filer}"): another entity's statements`);
      continue;
    }
    const figures = figureLines(text);
    const offsets = page.kind === 'native' ? titleOffsets(page.text) : [];
    // ISIL prints a balance sheet over a spread with its title on both halves: one statement, not two side by side.
    const spread = (type: StatementType) => type !== 'income_statement' && offsets.every((item) => item.type === type) && new Set(titles.map((item) => item.basis)).size === 1;
    const columnsOf = (type: StatementType) => (offsets.length > 1 && !spread(type) ? sideBySideColumns(offsets, type) : undefined);
    for (const { type, basis: titleBasis, text: title } of titles) {
      const signals = basisSignals({ title: titleBasis, line: lineBasis, banner: bannerBasis, text });
      // A page that prints no basis in its heading but names one in its closing sentence is that basis's.
      const basis = labelFrom(titleBasis, lineBasis, bannerBasis, signals);
      const anchors = ANCHORS[type].filter((anchor) => anchor.test(text)).length;
      const reasons = [`title "${title.slice(0, 80)}"`, `${anchors} anchor caption(s)`, `${figures} figure line(s)`, page.kind, ...(image ? ['title read from the page image'] : [])];
      // A native statement page is a table of its own captions; a scanned page's title strip holds
      // only the top of the page, so its table is confirmed at extraction instead.
      if (page.kind === 'native' && (figures < MIN_FIGURE_LINES || anchors === 0)) {
        decision.reasons.push(`${reasons.join(', ')}: title without a statement table`);
        continue;
      }
      if (page.kind === 'scanned' && anchors === 0 && figures < 2 && !YEAR_HEADER.test(text)) {
        decision.reasons.push(`${reasons.join(', ')}: title strip shows no figures, year header or statement caption`);
        continue;
      }
      // The same statement found twice for one basis: the first is the statement itself (the
      // statements precede the notes, which may repeat a title as a sub-heading).
      if (statements.some((item) => item.statementType === type && item.pages.includes(page.pageNumber))) continue;
      if (statements.some((item) => item.statementType === type && item.basis === basis)) {
        decision.reasons.push(`${reasons.join(', ')}: repeat of an earlier ${type.replace('_', ' ')} (${basis})`);
        if (alternates.filter((item) => item.statementType === type && item.basis === basis).length < MAX_ALTERNATES) {
          const pages = [page.pageNumber];
          const next = analysis.pages[index + 1];
          if (titles.length === 1 && next && continuesOnto(type, page, next)) pages.push(next.pageNumber);
          const columns = columnsOf(type);
          alternates.push({ statementType: type, basis, pages, signals, ...(columns ? { columns } : {}) });
        }
        continue;
      }
      // Beside another statement on the same heading line (read or not -- changes in equity, notes).
      const columns = columnsOf(type);
      const pages = [page.pageNumber];
      const next = analysis.pages[index + 1];
      if (titles.length === 1 && next && continuesOnto(type, page, next)) {
        pages.push(next.pageNumber);
        reasons.push(`continues on p.${next.pageNumber}`);
      }
      statements.push({ statementType: type, basis, pages, signals, ...(columns ? { columns } : {}) });
      // A statement that prints its basis opens that basis's section: the notes after it are its notes.
      if (titleBasis ?? lineBasis) bannerBasis = basis;
      decision.class = type;
      decision.basis = basis;
      decision.selected = true;
      decision.reasons.push(reasons.join(', '));
    }
  }

  comprehensiveAsIncome(analysis, comprehensive, statements, decisions);
  // A comprehensive income page that stands in for the income statement is that statement, not a proof.
  for (const proof of [...proofs]) {
    if (statements.some((item) => item.pages.includes(proof.pages[0]!))) proofs.splice(proofs.indexOf(proof), 1);
  }

  for (const statement of statements) {
    for (const pageNumber of statement.pages.slice(1)) {
      const decision = decisions[pageNumber - 1]!;
      if (decision.selected) continue;
      Object.assign(decision, { class: statement.statementType, basis: statement.basis, selected: true });
      decision.reasons.push(`continuation of the ${statement.statementType.replace('_', ' ')} on p.${statement.pages[0]}`);
    }
  }

  const notes = findNotes(analysis, statements, decisions);
  if (companySetBesideGroup(statements)) {
    const own: BasisSignal = { source: 'pair', basis: 'unconsolidated' };
    for (const item of [...statements, ...alternates, ...proofs, ...notes, ...decisions]) {
      if (item.basis !== 'unknown') continue;
      item.basis = 'unconsolidated';
      if ('signals' in item) item.signals = [...(item.signals ?? []), own];
    }
  }
  const selectedPages = [...new Set([...statements.flatMap((item) => item.pages), ...proofs.flatMap((item) => item.pages), ...notes.flatMap((item) => item.pages)])].sort((a, b) => a - b);
  return { pages: decisions, statements, alternates, proofs, notes, selectedPages };
}

const PRIMARY_STATEMENTS: StatementType[] = ['balance_sheet', 'income_statement', 'cash_flow'];

/**
 * Rule P12: OGDC, FFC and POL title the company's own statements plainly ("Condensed Interim
 * Statement of Financial Position") and only the group's with a basis word. When all three
 * statements are printed once each way and nothing is titled unconsolidated, each plain statement
 * has a consolidated twin, so it can only be the company's. With one missing on either side the
 * plain one could be a group statement whose title lost its basis word, and stays unlabelled.
 */
function companySetBesideGroup(statements: SelectedStatement[]): boolean {
  if (statements.some((item) => item.basis === 'unconsolidated')) return false;
  return PRIMARY_STATEMENTS.every(
    (type) =>
      statements.some((item) => item.statementType === type && item.basis === 'unknown') &&
      statements.some((item) => item.statementType === type && item.basis === 'consolidated' && independentSignals(item.signals ?? []) > 0),
  );
}

/**
 * A balance sheet printed over two pages with its title repeated on both (FFC: equity and
 * liabilities, then assets). Read as a repeat of the first page, the second was dropped and no
 * total assets were ever found.
 */
function otherSideOf(page: string, next: string): boolean {
  const sides = (text: string) => [ASSETS_SIDE.test(text), CLAIMS_SIDE.test(text)] as const;
  const [assets, claims] = sides(page);
  const [nextAssets, nextClaims] = sides(next);
  return assets !== claims && nextAssets !== nextClaims && assets === nextClaims;
}

/** How each statement opens; a page that prints it starts a statement, not the rest of one. */
const OPENING: Partial<Record<StatementType, RegExp>> = {
  balance_sheet: ASSETS_SIDE,
  cash_flow: /\b(?:profit|loss)\)?\s+before\s+(?:levies|(?:income\s+)?tax)|\boperating\s+activities\b/iu,
};

/** The same title over the lines that close the statement (MFL's financing section, JSGCL's liabilities). */
function closesOverleaf(type: StatementType, page: string, next: string): boolean {
  const opening = OPENING[type];
  return !!opening && opening.test(page) && !closes(type, page) && !opening.test(next) && closes(type, next) && figureLines(next) >= 2;
}

/**
 * The statement goes on overleaf when this page lacks its closing captions and the next page
 * carries a table with no title of its own, or the same title over the other side of the balance sheet.
 */
function continuesOnto(type: StatementType, page: PageAnalysis, next: PageAnalysis): boolean {
  const pageText = page.text.normalize('NFKC');
  const nextText = next.text.normalize('NFKC');
  const { segments, joined } = headingCandidates(nextText);
  if (next.kind === 'blank') return false;
  const nextTitles = titlesIn([...segments, ...joined], next.kind === 'scanned');
  if (nextTitles.length > 0) {
    const heading = headingCandidates(pageText);
    const title = titlesIn([...heading.segments, ...heading.joined], page.kind === 'scanned').find((item) => item.type === type);
    const [only, ...more] = nextTitles;
    if (only!.type !== type || more.length > 0 || only!.basis !== (title?.basis ?? null)) return false;
    return (type === 'balance_sheet' && otherSideOf(pageText, nextText)) || closesOverleaf(type, pageText, nextText);
  }
  if (titlesIn([undoubled(segments)]).length > 0) return false;
  if (OTHER_TITLE.test(segments.join(' '))) return false;
  // An OCRed heading can carry a logo's letters before the title ("av '0 STATEMENT OF CHANGES IN EQUITY").
  // Comprehensive income still follows the profit or loss statement, as it does on native pages.
  if (next.kind === 'scanned' && segments.some((segment) => OTHER_TITLE.test(segment.replace(OCR_MARKS, '')) && !COMPREHENSIVE_TITLE.test(segment))) return false;
  if (page.kind === 'native') {
    // A balance sheet may print equity and liabilities first (OGDC): "Total liabilities" closes it
    // only once the assets side has been printed too.
    const closed = closes(type, pageText) && (type !== 'balance_sheet' || ASSETS_SIDE.test(pageText));
    // A cash flow's last lines alone on the next page (ASHT: the net change and the closing cash).
    const ending = type === 'cash_flow' && CLOSING[type].test(nextText) && figureLines(nextText) >= 2;
    return !closed && (ending || figureLines(nextText) >= MIN_FIGURE_LINES) && ANCHORS[type].some((anchor) => anchor.test(nextText));
  }
  // Scanned: only the title strips are read so far. The next page continues the statement when
  // its strip already shows figures (a table from the top) and closing captions.
  return next.kind === 'scanned' && figureLines(nextText) >= 3 && CLOSING[type].test(nextText);
}

/**
 * The heading block as title candidates. `segments`: each line's side-by-side column headings, as
 * headingSegments reads them, with title words mended. `joined`: each pair of consecutive
 * single-column lines read as one, for a title wrapped over two lines ("Condensed Interim
 * Unconsolidated Profit and Loss" / "Account"); tried after the lines themselves.
 */
function headingCandidates(text: string): { segments: string[]; joined: string[]; lines: string[][] } {
  const lines = text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .slice(0, HEADING_LINES)
    .map((line) => headingSegments(line).map(mended));
  const joined: string[] = [];
  for (const [index, line] of lines.entries()) {
    const next = lines[index + 1];
    if (line.length === 1 && next?.length === 1) joined.push(`${line[0]} ${next[0]}`);
    // A stray mark or a few letters of noise between the two halves of a wrapped title
    // ("Statement Of Financial" / "eae" / "Position"): skipped, never part of the title.
    const after = lines[index + 2];
    if (line.length === 1 && next?.length === 1 && after?.length === 1 && NOISE_LINE.test(next[0]!)) joined.push(`${line[0]} ${after[0]}`);
  }
  return { segments: lines.flat(), joined, lines };
}

/**
 * The basis printed on a heading line of its own above the title ("CONDENSED INTERIM CONSOLIDATED" /
 * "STATEMENT OF PROFIT OR LOSS"). It names this page's statement, so it outranks a banner seen on an
 * earlier page. `lead` is the title block only (never a table row), and the page must carry a
 * statement title: a bare basis word on a page with none is a column header or a label.
 * "Group", "company only", "separate" and "standalone" double as the column headers of segment and
 * related-party notes, so they count only above the title and only as the whole of their line.
 */
function basisLine(lines: string[][], ocr: boolean, hasTitle: boolean, titleFromImage: boolean): ConsolidationBasis | null {
  if (!hasTitle) return null;
  const segments = lines.flat();
  // A title wrapped over two lines starts at the first; a basis line above a title is not that title's first half.
  const prefixOnly = (segment: string) => TITLE_PREFIX.exec(`${segment} `)?.[0].length === segment.length + 1;
  const titleAt = titleFromImage ? segments.length : segments.findIndex((segment, index) => titlesIn([segment, ...(prefixOnly(segment) ? [] : [`${segment} ${segments[index + 1] ?? ''}`])], ocr).length > 0 || otherTitle([segment]) !== null);
  // "Unconsolidated Financial Statements | Consolidated Financial Statements": a report's navigation bar
  // or a column header, on one line or wrapped, names both bases, so neither is this page's.
  const bases = (line: string[]) => new Set(line.flatMap((segment) => (TITLE_PREFIX.exec(`${segment} `)?.[0].match(BASIS_WORD) ?? []).slice(0, 1)).map((word) => basisFrom(word)));
  let at = 0;
  for (const line of lines) {
    if (bases(line).size > 1) {
      at += line.length;
      continue;
    }
    for (const segment of line) {
      const text = `${(ocr ? segment.replace(OCR_MARKS, '') : segment).trim()} `;
      const prefix = TITLE_PREFIX.exec(text)?.[0] ?? '';
      const word = BASIS_WORD.exec(prefix)?.[1];
      const index = at++;
      if (!word || prefix.length !== text.length) continue;
      // The column header of a segment table is one cell among others on its line.
      if (COLUMN_HEADER_WORD.test(word) && (titleAt < 0 || index >= titleAt || line.length > 1)) continue;
      return basisFrom(word);
    }
  }
  return null;
}

/** Heading text of the title block (see `titleBlock`), title words mended, for the sub-entity test. */
function titleHeading(text: string): string {
  return headingCandidates(titleBlock(text)).segments.join(' ');
}

function isSubEntity(heading: string): boolean {
  return SUB_ENTITY.test(heading) || SUB_ENTITY_ACRONYM.test(heading);
}

function otherTitle(segments: string[]): { type: PageClass; basis: ConsolidationBasis | null; text: string } | null {
  for (const segment of segments) {
    const candidate = stripCompany(segment);
    const prefix = TITLE_PREFIX.exec(candidate)?.[0] ?? '';
    const type = OTHER_TITLES.find(([, title]) => title.test(candidate.slice(prefix.length)))?.[0];
    if (!type) continue;
    const word = BASIS_WORD.exec(prefix)?.[1];
    return { type, basis: word ? basisFrom(word) : null, text: candidate };
  }
  return null;
}

/**
 * A filing that prints no profit or loss statement for a basis, only a "Statement of Comprehensive
 * Income" (insurers, modarabas, older formats), has its profit or loss on that page. Taken only
 * when the page carries the income statement's own captions: at least INCOME_FROM_COMPREHENSIVE of
 * them (revenue, gross profit, profit before tax, taxation, earnings per share ...). The usual
 * comprehensive income statement, which starts from the profit for the period, prints one or two.
 */
function comprehensiveAsIncome(
  analysis: DocumentAnalysis,
  candidates: Array<{ index: number; basis: ConsolidationBasis; text: string; signals: BasisSignal[] }>,
  statements: SelectedStatement[],
  decisions: PageDecision[],
): void {
  for (const { index, basis, text: title, signals } of candidates) {
    // An income statement of unknown basis may be this basis's: the page is then the usual one.
    if (statements.some((item) => item.statementType === 'income_statement' && (item.basis === basis || item.basis === 'unknown' || basis === 'unknown'))) continue;
    const page = analysis.pages[index]!;
    const text = page.text.normalize('NFKC');
    const anchors = ANCHORS.income_statement.filter((anchor) => anchor.test(text)).length;
    const figures = figureLines(text);
    const decision = decisions[index]!;
    const reasons = [`title "${title.slice(0, 80)}"`, `${anchors} anchor caption(s)`, `${figures} figure line(s)`, page.kind];
    if (anchors < INCOME_FROM_COMPREHENSIVE || (page.kind === 'native' && figures < MIN_FIGURE_LINES)) {
      decision.reasons.push(`${reasons.join(', ')}: comprehensive income without the income statement's captions`);
      continue;
    }
    statements.push({ statementType: 'income_statement', basis, pages: [page.pageNumber], signals });
    Object.assign(decision, { class: 'income_statement' as const, basis, selected: true });
    decision.reasons.push(`${reasons.join(', ')}: comprehensive income read as the income statement (no profit or loss statement for this basis)`);
  }
}

/**
 * Notes are found by the number the balance sheet prints beside a caption ("Stock-in-trade 12"
 * leads to the page whose line starts "12 STOCK-IN-TRADE"). Without a printed reference (a
 * scanned balance sheet, or the dividends note, which no caption cites) the first whole-numbered
 * heading on the topic is taken: "2.3 Property, plant and equipment" is an accounting policy, not
 * the note. One note per topic and basis, searched after that basis's statements. The fixed
 * assets note takes the next page too: its schedule of cost and depreciation usually runs over two.
 */
function findNotes(analysis: DocumentAnalysis, statements: SelectedStatement[], decisions: PageDecision[]): SelectedNote[] {
  const notes: SelectedNote[] = [];
  const sections = statements
    .map((statement) => ({ basis: statement.basis, last: Math.max(...statement.pages) }))
    .sort((a, b) => a.last - b.last);
  if (sections.length === 0) return notes;
  const references = new Map<string, string>();
  for (const statement of statements) {
    if (statement.statementType !== 'balance_sheet') continue;
    for (const pageNumber of statement.pages) {
      for (const [topic, number] of noteReferences(analysis.pages[pageNumber - 1]!.text)) {
        if (!references.has(`${topic}|${statement.basis}`)) references.set(`${topic}|${statement.basis}`, number);
      }
    }
  }
  for (const page of analysis.pages) {
    const decision = decisions[page.pageNumber - 1]!;
    // Statement pages carry no notes; a page kept for one note may start another.
    if ((decision.selected && decision.class !== 'note') || page.kind === 'blank') continue;
    const section = sections.filter((item) => item.last < page.pageNumber).at(-1);
    if (!section) continue;
    for (const [topic, words] of NOTE_TOPICS) {
      if (notes.some((note) => note.topic === topic && note.basis === section.basis)) continue;
      const cited = references.get(`${topic}|${section.basis}`);
      const number = noteHeading(page.text, words, cited);
      if (!number) continue;
      if (topic === 'dividends' && !/\bdividend/iu.test(page.text)) continue;
      const pages = [page.pageNumber];
      if (topic === 'fixed_assets' && page.pageNumber < analysis.pageCount) pages.push(page.pageNumber + 1);
      notes.push({ topic, basis: section.basis, pages, number });
      for (const pageNumber of pages) {
        const target = decisions[pageNumber - 1]!;
        if (target.selected) continue;
        Object.assign(target, { class: 'note' as const, topic, basis: section.basis, selected: true });
        target.reasons.push(`note ${number} heading: ${topic.replace(/_/gu, ' ')}${cited ? ' (cited by the balance sheet)' : ''}`);
      }
    }
  }
  return notes;
}

/**
 * Note numbers printed beside balance sheet captions: "Stock-in-trade   12   4,312,764",
 * "Stock-in-trade - net  10  6,617,315", or as OCR reads a scan, "Stock in trade 9 4,244,944,640".
 */
function noteReferences(text: string): Array<[NoteTopic, string]> {
  const found: Array<[NoteTopic, string]> = [];
  for (const line of text.split('\n')) {
    for (const [topic, words] of NOTE_TOPICS) {
      if (topic === 'dividends' || found.some(([seen]) => seen === topic)) continue;
      const caption = words.exec(line);
      if (!caption) continue;
      // Caption, any qualifier ("- net", "- considered good"), the note number, then a figure.
      const reference = /^[^\d\n]{0,80}?\s(\d{1,2}(?:\.\d{1,2})?)\s+(?:\(?\d{1,3}(?:[,.]\d{3})+|-\s)/u.exec(line.slice(caption.index + caption[0].length));
      if (reference) found.push([topic, reference[1]!]);
    }
  }
  return found;
}

/**
 * The note number when a heading on the topic starts a line, or a layout column of a two-column
 * page ("...investment properties or for      10   STOCK-IN-TRADE - net"): the cited number, or
 * any whole number when nothing cites the note.
 */
function noteHeading(text: string, words: RegExp, cited: string | undefined): string | null {
  const start = /(?:^\s*|\s{3,})(\d{1,2}(?:\.\d{1,2})?)\.?\s{1,12}(?=\S)/gu;
  for (const line of text.split('\n')) {
    for (const match of line.matchAll(start)) {
      const number = match[1]!;
      const rest = line.slice(match.index + match[0].length);
      const topic = words.exec(rest.slice(0, 80));
      const topical = topic !== null && topic.index < 5;
      if (cited ? number === cited && (topical || /^[A-Z][A-Z ,&'’()-]{6,}/u.test(rest)) : topical && /^\d{1,2}$/u.test(number)) return number;
    }
  }
  return null;
}

function titlesIn(segments: string[], ocr = false): Array<{ type: StatementType; basis: ConsolidationBasis | null; text: string }> {
  const titles: Array<{ type: StatementType; basis: ConsolidationBasis | null; text: string }> = [];
  for (const segment of segments) {
    // OCR reads a page border or a smudge before the title as a stray mark ("Z CONDENSED INTERIM ...").
    const unmarked = [...new Set([segment.replace(STRAY_MARKS, ''), ...(ocr ? [segment.replace(OCR_MARKS, ''), segment.replace(LOST_OF, '$1 of ')] : [])])].filter((item) => item !== segment);
    for (const candidate of [segment, ...unmarked, ...afterCompany(segment)]) {
      const title = statementTitle(candidate);
      if (!title || titles.some((item) => item.type === title.type)) continue;
      // A title stands alone on its line or runs into its period ("... as at June 30, 2025");
      // "statement of profit or loss, ..." is the auditor's report listing the statements.
      if (!TITLE_TAIL.test(title.tail)) continue;
      titles.push({ type: title.type, basis: title.basis, text: candidate });
      break;
    }
  }
  return titles;
}

/**
 * The heading read once, when the PDF prints its title twice a few points apart (UBL's consolidated
 * statements: a wrapped side banner over the full title). pdftotext interleaves the copies, "STATEMENT
 * OF FINANCIAL OF FINANCIAL POSITION", so no line carries the title; each word kept at its first
 * appearance restores it. Tried only when no line carries a title, and the page must still pass the
 * anchor and figure-line checks.
 */
export function undoubled(segments: string[]): string {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const word of segments.join(' ').split(/\s+/u)) {
    const key = word.toLowerCase();
    if (!word || seen.has(key)) continue;
    seen.add(key);
    words.push(word);
  }
  return words.join(' ');
}

/** The text after each "LIMITED" / "LTD" in a heading line. */
/** A running header printed above the title on every page: "ANNUAL REPORT 2025", "Half Yearly Report 2026". */
const RUNNING_HEADER = /\b(?:annual|half[-\s]?yearly|quarterly|interim)\s+report(?:\s+(?:19|20)\d{2}(?:\s*[-–/]\s*\d{2,4})?)?\s*/giu;

function afterCompany(segment: string): string[] {
  return [...segment.matchAll(COMPANY_SUFFIX), ...segment.matchAll(RUNNING_HEADER)]
    .map((match) => segment.slice(match.index + match[0].length))
    .filter((rest) => rest.length > 0);
}

/** A heading segment with split and one-letter-wrong title words restored (TITLE_WORDS). */
export function mended(segment: string): string {
  let text = segment;
  for (const split of SPLIT_WORDS) text = text.replace(split, (found) => found.replace(/ /gu, ''));
  text = text.replace(/\p{L}{6,}/gu, (token) => {
    const lower = token.toLowerCase();
    const word = TITLE_WORDS.find((candidate) => candidate !== lower && `${candidate}s` !== lower && oneEditApart(lower, candidate));
    if (!word) return token;
    return token === token.toUpperCase() ? word.toUpperCase() : word;
  });
  return text.replace(/[\p{L}\d|]{6,}/gu, (token) => {
    if (!/\p{L}/u.test(token)) return token;
    const word = confusedTitleWord(token.toLowerCase());
    if (!word) return token;
    return token === token.toUpperCase() ? word.toUpperCase() : word;
  });
}

/**
 * OCR's regular confusions: two letters read for one ("ni" for m, "ii" for h, "rn" for m, "vv" for w,
 * "cl" for d) and digits or bars for letters. Tried one place at a time, and only when the result
 * is exactly a title word: a damaged title is restored, no other word is ever turned into one.
 */
const OCR_CONFUSIONS: Array<[string, string]> = [['ni', 'm'], ['ii', 'h'], ['rn', 'm'], ['vv', 'w'], ['cl', 'd'], ['li', 'h'], ['1', 'l'], ['1', 'i'], ['0', 'o'], ['5', 's'], ['|', 'l'], ['|', 'i'], ['!', 'i']];

export function confusedTitleWord(lower: string): string | null {
  if (TITLE_WORDS.includes(lower)) return null;
  for (const [from, to] of OCR_CONFUSIONS) {
    for (let at = lower.indexOf(from); at >= 0; at = lower.indexOf(from, at + 1)) {
      const candidate = `${lower.slice(0, at)}${to}${lower.slice(at + from.length)}`;
      const word = TITLE_WORDS.find((item) => item === candidate || `${item}s` === candidate);
      if (word) return word;
    }
  }
  return null;
}

/** One letter inserted, deleted, replaced, or two neighbours swapped. */
function oneEditApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const restA = a.slice(start, endA);
  const restB = b.slice(start, endB);
  if (restA.length <= 1 && restB.length <= 1) return true;
  return restA.length === 2 && restB.length === 2 && restA[0] === restB[1] && restA[1] === restB[0];
}

/** Two spellings of a name are one entity when their letter pairs mostly agree (OCR noise, "The", "Ltd"). */
function sameEntity(a: string, b: string): boolean {
  const key = (name: string) => name.toLowerCase().replace(/\b(?:the|limited|ltd)\b/gu, '').replace(/[^\p{L}]/gu, '');
  const [x, y] = [key(a), key(b)];
  if (x.includes(y) || y.includes(x)) return true;
  const pairs = (word: string) => Array.from({ length: Math.max(0, word.length - 1) }, (_, index) => word.slice(index, index + 2));
  const left = pairs(x);
  const right = pairs(y);
  let shared = 0;
  for (const pair of left) {
    const at = right.indexOf(pair);
    if (at >= 0) {
      right.splice(at, 1);
      shared++;
    }
  }
  return (2 * shared) / (left.length + pairs(y).length) >= SAME_ENTITY;
}

function stripCompany(segment: string): string {
  return afterCompany(segment).at(-1) ?? segment;
}

function stripPrefix(segment: string): string {
  return segment.slice((TITLE_PREFIX.exec(segment)?.[0] ?? '').length);
}

/**
 * The entity most statement pages are headed with. Pages of sub-entities (fund, segment,
 * associate) do not vote; a name that is a spelling of another's counts for it.
 */
function modalFiler(analysis: DocumentAnalysis): string | null {
  const votes: Array<{ name: string; count: number }> = [];
  for (const page of analysis.pages) {
    if (page.kind === 'blank') continue;
    const { segments, joined } = headingCandidates(page.text.normalize('NFKC'));
    if (isSubEntity(titleHeading(page.text.normalize('NFKC')))) continue;
    if (titlesIn([...segments, ...joined], page.kind === 'scanned').length === 0 && !otherTitle([...segments, ...joined])) continue;
    const entity = segments.map((segment) => ENTITY_LINE.exec(segment)?.[0]).find(Boolean);
    if (!entity) continue;
    const known = votes.find((vote) => sameEntity(vote.name, entity));
    if (known) known.count++;
    else votes.push({ name: entity, count: 1 });
  }
  // The first name to reach the highest count: ties go to the one printed first.
  return votes.reduce<{ name: string; count: number } | null>((best, vote) => (!best || vote.count > best.count ? vote : best), null)?.name ?? null;
}

/** The label a statement carries: its own title, then its heading line, then the section's banner, then its closing sentence. */
function labelFrom(title: ConsolidationBasis | null, line: ConsolidationBasis | null, banner: ConsolidationBasis, signals: BasisSignal[]): ConsolidationBasis {
  return title ?? line ?? (banner !== 'unknown' ? banner : (signals.find((signal) => signal.source === 'footer')?.basis ?? 'unknown'));
}
