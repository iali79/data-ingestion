import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Statement } from '../financials/definitions.js';
import { buildPeriods, droppedItemKeys, type PeriodFigures, type PriceLookup, type ReportedValue } from '../financials/derive.js';
import { analysePdf, ocrWholePages, readDrawnStatements, readUnreadablePages, type DocumentAnalysis } from './analyse.js';
import { classifyPages, type Classification, type SelectedStatement } from './classify.js';
import { applyPageHints, applyUnitHint, readHints } from './hints.js';
import { matchRows, normalizeLabel } from './labels.js';
import { buildStatementTable, printedYearEnd, type StatementRow, type StatementTable } from './normalize.js';
import { readNotes } from './notes.js';
import { readFiscalYearEnd, readListedShares, readTaskPeriod } from './period.js';
import { subsetPages } from './subset.js';
import { extractTables, wordReadings, type PageTables, type TableExtraction } from './tables.js';
import { applyChecks, confirmTotals, valuesFromMatches, type Drop } from './validate.js';
import { buildConstraints, ratioProblems, sharedFigures } from './constraints.js';
import { cellKey, cellValue, residual, type CellRef, type Correction, type Reading } from './constraint-types.js';
import { applyCorrections, repairCells, type RepairResult } from './repair.js';
import { rereadCells } from './reread.js';
import { settleUnits } from './units.js';
import type { ProofTable } from './equity.js';
import { proveFiling, type ProofResult, type Unproven } from './proof.js';

/**
 * One filing through every stage:
 *   1 analyse -> 2 classify -> 3 subset -> 4 tables -> 5 normalize -> 6 validate -> 7 derive
 * Each stage's output is written to `workDir` (analysis.json, classification.json, tables.json,
 * statements.json, validation.json), so any delivered or missing figure can be traced to the
 * stage that produced it.
 */
export interface FilingResult {
  periods: PeriodFigures[];
  /** Pages the reported figures came from, with their text: the layout text of a native page, the OCRed rows of a scanned one. */
  evidence: Array<{ pageNumber: number; method: 'pdftotext' | 'docling-ocr'; text: string }>;
  analysis: DocumentAnalysis;
  classification: Classification;
  statements: StatementSummary[];
  drops: Drop[];
  /** Cells the repair stage (R7) proved misread and corrected. */
  corrections: Correction[];
  /** Failing relations the repair stage could not prove a correction for. */
  unresolved: RepairResult['unresolved'];
  /** Plausibility problems (S1-S9) of the delivered periods, for review. */
  plausibility: string[];
  /** Things the server should correct or know, e.g. an impossible task period (rule C14). Empty when none. */
  flags: string[];
  /** Statements read but not published, each with the reason its basis or arithmetic is not proven (BA1-BA5). */
  unproven: Unproven[];
  timings: Record<string, number>;
}

export interface StatementSummary {
  statementType: string;
  basis: string;
  pages: number[];
  method: string;
  unitScale: number;
  columns: Array<{ header: string; periodEnd: string | null; months: number | null; kept: boolean; reason?: string }>;
  rows: number;
  matched: number;
  /** Rows with figures that no label rule claims -- where the rules can grow. */
  unmatched: string[];
  confirmedRows: number;
  problems: string[];
}

const KIND = { income_statement: 'income', balance_sheet: 'balance', cash_flow: 'cash_flow' } as const satisfies Record<string, Statement>;

export async function extractFilingFinancials(
  pdf: string,
  filing: { periodEnded: string; hints?: unknown; reportType?: string; fiscalYearEnd?: unknown; listedShares?: unknown },
  price: PriceLookup,
  workDir: string,
  today: Date = new Date(),
): Promise<FilingResult> {
  await mkdir(workDir, { recursive: true });
  const timings: Record<string, number> = {};
  const time = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const started = Date.now();
    try {
      return await run();
    } finally {
      timings[name] = Date.now() - started;
    }
  };

  // An impossible task period is set aside, not repaired (rule C14); the year-end hint is optional (C13).
  const taskPeriod = readTaskPeriod(filing.periodEnded, today);
  const listedShares = readListedShares(filing.listedShares);
  const columnsFiling = {
    periodEnded: taskPeriod.periodEnded,
    annual: taskPeriod.periodEnded === null ? filing.reportType === 'annual' : undefined,
    fiscalYearEnd: readFiscalYearEnd(filing.fiscalYearEnd),
    listedShares,
  };
  const analysis = await time('analyse', () => analysePdf(pdf));
  // A reviewer's hints for this filing, if well-formed for this document (rule H0).
  const hints = readHints(filing.hints, analysis.pageCount);
  let classification = applyPageHints(classifyPages(analysis), hints);
  // A statement not found: look again at pages whose text layer cannot show one (drawn as outlines,
  // or a garbled layer), reading them as scans. Only then, so a complete filing costs no OCR here.
  if (missingStatement(classification) && (await time('unreadable-pages', () => readUnreadablePages(pdf, analysis)))) {
    classification = applyPageHints(classifyPages(analysis), hints);
  }
  // Still missing: pages whose title is drawn as outlines over a readable table (P8), or whose table is
  // drawn under a real title (P9).
  if (missingStatement(classification) && (await time('drawn-statements', () => readDrawnStatements(pdf, analysis, classification)))) {
    classification = applyPageHints(classifyPages(analysis), hints);
  }
  // A scanned filing whose title strips did not show every statement, or whose cited notes sit
  // below the strip: read the scanned pages in full (low resolution) and classify again.
  if (analysis.pages.some((page) => page.kind === 'scanned') && needsWholePages(classification)) {
    await time('ocr-pages', () => ocrWholePages(pdf, analysis.pages));
    classification = applyPageHints(classifyPages(analysis), hints);
  }
  await writeJson(workDir, 'analysis.json', { pageCount: analysis.pageCount, ms: analysis.ms, pages: analysis.pages.map(({ text, overlay, ...page }) => ({ ...page, head: text.slice(0, 200) })) });
  await writeJson(workDir, 'classification.json', classification);

  const subset = await time('subset', () => subsetPages(pdf, analysis, classification.selectedPages, workDir));
  const statementPages = (chosen: Classification) => new Set(chosen.statements.flatMap((statement) => statement.pages));
  let tables: TableExtraction = await time('tables', () => extractTables(subset, workDir, new Set([...statementPages(classification), ...(classification.proofs ?? []).flatMap((proof) => proof.pages)])));

  // One reading of the filing's statements, from the pages as read: build, apply the admin unit hint,
  // verify and repair, validate. Run again with another candidate page when a statement delivers nothing.
  const read = async (chosen: Classification, pages: PageTables[]) => {
    const drops: Drop[] = [];
    const statementTables = buildStatements(chosen.statements, pages, columnsFiling, analysis);
    if (taskPeriod.flag) for (const table of statementTables) table.problems.push(taskPeriod.flag);
    applyUnitHint(statementTables, hints);
    const verified = await verifyStatements(statementTables, drops, (suspect, cells) => rereadCells(pdf, analysis, suspect, cells, path.join(workDir, 'reread')), listedShares);
    // The gate runs here, before the fallback below looks at what was delivered: a statement it
    // withholds delivered nothing, and its alternate page deserves a reading.
    const proved = proveStatements(chosen, pages, columnsFiling, analysis, verified, hints?.unitScale);
    return { drops, verified, proved };
  };
  let current = await time('verify', () => read(classification, tables.pages));

  await time('word-readings', async () => {
    const again = await readFromWords(classification.statements, tables.pages, current, (pages) => read(classification, pages), workDir);
    current = again.current;
    tables = { ...tables, pages: again.pages };
  });

  // P10: a statement that delivered nothing is read again from the next page that passed the same checks
  // (at most MAX_ALTERNATES per statement), and the new reading is kept only if its arithmetic closes and
  // nothing delivered before is lost.
  for (const statement of classification.statements.filter((item) => !item.hinted && deliveredFigures(current.proved.values, item) === 0)) {
    for (const [index, alternate] of (classification.alternates ?? []).filter((item) => item.statementType === statement.statementType && item.basis === statement.basis).entries()) {
      const altDir = path.join(workDir, `alternate-${statement.statementType}-${statement.basis}-${index + 1}`);
      await mkdir(altDir, { recursive: true });
      const extra = await time(`alternate-${statement.statementType}`, async () => extractTables(await subsetPages(pdf, analysis, alternate.pages, altDir), altDir, new Set(alternate.pages)));
      const pages = [...tables.pages.filter((page) => !alternate.pages.includes(page.pageNumber)), ...extra.pages].sort((a, b) => a.pageNumber - b.pageNumber);
      const swapped = swapStatement(classification, statement, alternate);
      const trial = await read(swapped, pages);
      if (!improves(current.proved.values, trial.proved.values, statement)) continue;
      current = trial;
      classification = swapped;
      tables = { ...tables, pages };
      break;
    }
  }
  await writeJson(workDir, 'tables.json', tables);
  await writeJson(workDir, 'classification.json', classification);

  const { drops, verified, proved } = current;
  const statementTables = verified.tables;
  const { summaries, corrections, unresolved } = verified;
  // BA1-BA5: only statements whose basis and arithmetic are proven are published.
  const values = proved.values;
  // Notes last: they are delivered only when they reconcile with the checked statements.
  values.push(...readNotes(classification.notes, tables.pages, analysis, statementTables, values, drops));
  await writeJson(workDir, 'statements.json', { statements: summaries, tables: statementTables });
  await writeJson(workDir, 'validation.json', { drops, values, corrections, unresolved });

  const periods = buildPeriods(values, price, droppedItemKeys(drops));
  // S1-S9: plausibility of the delivered figures. Never proof and never a reason to drop (a small
  // profit under minimum tax, a bonus issue restating EPS are real); recorded for review.
  const plausibility = periods.flatMap((period) => ratioProblems(period).map((problem) => `${period.periodEnd}/${period.months} ${period.basis}: ${problem}`));
  const evidencePages = [...new Set(values.map((value) => value.page).filter((page): page is number => page !== null))].sort((a, b) => a - b);
  const evidence = evidencePages.map((pageNumber) => pageEvidence(pageNumber, analysis, statementTables));
  return { periods, evidence, analysis, classification, statements: summaries, drops, corrections, unresolved, plausibility, flags: taskPeriod.flag ? [taskPeriod.flag] : [], unproven: proved.unproven, timings };
}

/**
 * The publication gate (proof.ts) over a reading of the filing: the comprehensive income and equity
 * statements are read as proof tables first. Production and the offline replay both call this, so
 * what the replay publishes is what a run publishes.
 */
export function proveStatements(
  classification: Classification | null,
  pages: PageTables[],
  filing: { periodEnded: string | null; annual?: boolean; fiscalYearEnd?: string | null },
  analysis: DocumentAnalysis | null,
  verified: Pick<Verified, 'tables' | 'values'>,
  unitHint?: number,
): ProofResult {
  // The year-end the columns were dated with (buildStatements): the first balance sheet's, else the task's.
  const balance = verified.tables.find((table) => table.statementType === 'balance_sheet');
  const period = { annual: annualPeriod(filing), yearEnd: (balance ? financialYearEnd(balance, filing) : null) ?? filing.fiscalYearEnd ?? null };
  return proveFiling(verified.tables, verified.values, classification ? readProofTables(classification, pages, filing, analysis, verified.tables, unitHint) : [], period);
}

/**
 * The comprehensive income and equity statements, read with the table builder like any other
 * statement (their columns are not dated, which only the income statement's need). They publish
 * nothing; proof.ts uses their arithmetic and the figures they carry from the other statements.
 */
export function readProofTables(
  classification: Classification,
  pages: PageTables[],
  filing: { periodEnded: string | null; annual?: boolean; fiscalYearEnd?: string | null },
  analysis: DocumentAnalysis | null,
  statements: StatementTable[],
  unitHint?: number,
): ProofTable[] {
  const printed = new Set(statements.filter((table) => table.unitPrinted).map((table) => table.unitScale));
  return (classification.proofs ?? []).map((proof) => {
    const table = buildStatementTable({ statementType: 'income_statement', basis: proof.basis, pages: proof.pages, signals: proof.signals }, pages, { periodEnded: filing.periodEnded, annual: filing.annual, yearEndMonthDay: filing.fiscalYearEnd ?? null }, layoutText(analysis));
    if (unitHint) table.unitScale = unitHint;
    else if (statements.some((statement) => statement.unitOverruled) && table.unitScale === 1_000) table.unitScale = 1;
    else if (!table.unitPrinted && printed.size === 1) table.unitScale = [...printed][0]!;
    return { type: proof.type, basis: proof.basis, signals: proof.signals, table };
  });
}

/**
 * Stage 5 for every selected statement, in the order production needs: the balance sheet first,
 * since its comparative column gives the financial year-end, which dates interim columns that do
 * not print their length (rule C7); then rule U1 across the filing. An admin unit hint (rule H3) is
 * not applied here: the caller applies it after. Production (`extractFilingFinancials`) and the
 * offline replay's `--rebuild` (`replay.ts`) call this one function, so a stage 5 change measured
 * on the corpus is the change production makes.
 *
 * `analysis` gives the native pages' text layer, from which rule R4c rebuilds rows the table
 * model fused or shifted; a scanned page has none.
 */
export function buildStatements(
  statements: SelectedStatement[],
  pages: PageTables[],
  filing: { periodEnded: string | null; annual?: boolean; fiscalYearEnd?: string | null; listedShares?: number | null },
  analysis: DocumentAnalysis | null,
): StatementTable[] {
  const ordered = [...statements].sort((a, b) => Number(b.statementType === 'balance_sheet') - Number(a.statementType === 'balance_sheet'));
  // The task's year-end hint (rule C13) stands in only where the balance sheet cannot give one; a
  // printed year-end that disagrees with it wins, as it always did, and says so.
  const hinted = filing.fiscalYearEnd ?? (annualPeriod(filing) ? printedYearEnd(analysis?.pages.map((page) => page.text) ?? [], filing.periodEnded) : null);
  let yearEndMonthDay: string | null = ordered.some((statement) => statement.statementType === 'balance_sheet') ? null : hinted;
  const out: StatementTable[] = [];
  for (const statement of ordered) {
    const table = buildStatementTable(statement, pages, { periodEnded: filing.periodEnded, annual: filing.annual, yearEndMonthDay, fiscalYearEnd: hinted }, layoutText(analysis));
    if (statement.hinted) table.problems.push(`pages ${statement.pages.join('+')} from an admin hint`);
    if (statement.statementType === 'balance_sheet' && !yearEndMonthDay) {
      const printed = financialYearEnd(table, filing);
      if (printed && hinted && printed !== hinted) table.problems.push(`the balance sheet prints a year-end of ${printed.slice(1)}, not the task's ${hinted.slice(1)}; the printed one is used`);
      yearEndMonthDay = printed ?? hinted;
    }
    out.push(table);
  }
  inheritUnits(out);
  const { values } = matchStatements(out, []);
  settleUnits(out, values, sharedFigures(out, values), filing.listedShares);
  // Two headings that disagreed may agree now, and give the statements that print none their unit.
  inheritUnits(out);
  return out;
}

/** A native page's `pdftotext -layout` text, by page number; null for a scanned or blank page. */
function layoutText(analysis: DocumentAnalysis | null): (page: number) => string | null {
  return (page) => {
    const found = analysis?.pages[page - 1];
    return found && found.kind === 'native' && found.textSource === 'pdftotext' ? found.text : null;
  };
}

/**
 * Stage 6 over a filing's statement tables, from the built tables onward: label rules (R1-R5),
 * table arithmetic (A1), reported values with the printed cell each came from, then every relation
 * of constraints.ts and the delivery rule (I1-I6, B1-B5, F4-F5, X1-X5, E1, V6) on the deduplicated
 * values. Pure: it reads only the tables, and records every removal in
 * `drops`. Production (`extractFilingFinancials`) and the offline replay (`replay.ts`, which feeds
 * it the `statements.json` tables a run saved) call this one function, so a figure the replay
 * counts is a figure production would deliver from the same tables.
 *
 * `tables` must already carry their final unit scale (rule U1 and any admin unit hint applied),
 * and their order fixes each value's `cell.table`. Notes are not read here: they need the page
 * grids and text, and reconcile against the values this returns (see `readNotes`).
 */
export function validateStatements(tables: StatementTable[], drops: Drop[], readings?: ReadonlyMap<string, Reading[]>, listedShares: number | null = null): { values: ReportedValue[]; summaries: StatementSummary[] } {
  const { values, summaries } = matchStatements(tables, drops);
  return { values: applyChecks(values, tables, drops, readings, listedShares), summaries };
}

/** Second readings of suspect cells, by cell key (reread.ts in production; none offline for OCR pages). */
export type Rereader = (tables: StatementTable[], cells: CellRef[]) => Promise<Map<string, Reading[]>>;

export interface Verified {
  /** The tables with every proven correction applied (the input tables are not modified). */
  tables: StatementTable[];
  values: ReportedValue[];
  summaries: StatementSummary[];
  corrections: Correction[];
  unresolved: RepairResult['unresolved'];
}

/**
 * Stage 6b, verify and repair, then stage 6 on the result:
 *   1. every relation the filing must satisfy is built over the tables as read (constraints.ts);
 *   2. the cells of each relation that fails, or cannot be evaluated because a printed cell is
 *      unreadable, are suspects: they get an independent second reading (the text layer of a
 *      native page, a 300 dpi OCR of a scanned one);
 *   3. the repair stage (R7, repair.ts) replaces a reading only when the arithmetic proves it: the
 *      new value makes two independent relations hold (or one, and a second reading agrees), no
 *      other value would, and nothing that held before breaks;
 *   4. stage 6 runs on the corrected tables, so a corrected figure is confirmed by the same
 *      checks as any other, and V6 delivers nothing unconfirmed.
 * A corrected figure carries an "R7" entry in its checks with the reading it replaced, so the
 * review panel shows what was changed and why.
 */
export async function verifyStatements(tables: StatementTable[], drops: Drop[], reread: Rereader | null, listedShares: number | null = null): Promise<Verified> {
  const first = matchStatements(tables, []);
  const constraints = buildConstraints(tables, first.values);
  const suspects = new Map<string, CellRef>();
  for (const constraint of constraints) {
    if (constraint.advisory) continue;
    const r = residual(tables, constraint);
    const unreadable = r === null && constraint.terms.some((term) => cellValue(tables, term.cell) === null && printedText(tables, term.cell) !== '');
    if (unreadable || (r !== null && Math.abs(r) > constraint.tolerance)) for (const term of constraint.terms) suspects.set(cellKey(term.cell), term.cell);
    // V7: a scanned figure whose sum closes only within rounding stands when a second engine reads it the same.
    else if (r !== null && Math.abs(r) >= 0.5) for (const term of constraint.terms) if (rowOf(tables, term.cell)?.ocr) suspects.set(cellKey(term.cell), term.cell);
  }
  let corrections: Correction[] = [];
  let unresolved: RepairResult['unresolved'] = [];
  let readings = new Map<string, Reading[]>();
  if (suspects.size > 0) {
    if (reread) readings = await reread(tables, [...suspects.values()]).catch(() => new Map<string, Reading[]>());
    ({ corrections, unresolved } = repairCells(tables, constraints, readings));
    if (corrections.length > 0) tables = applyCorrections(tables, corrections);
  }
  const { values, summaries } = validateStatements(tables, drops, readings, listedShares);
  for (const value of values) {
    if (value.repaired) {
      const from = value.repaired.from === null ? 'unreadable' : String(value.repaired.from);
      value.checks = [...(value.checks ?? []), `R7 corrected from ${from}: ${value.repaired.how}`.slice(0, 80)];
    }
    // The ingest API refuses a whole payload when a figure lists more than 20 checks: a figure
    // cross-checked by many relations keeps the first ones, and always its correction record.
    if ((value.checks?.length ?? 0) > MAX_CHECKS) {
      const repair = value.checks!.filter((check) => check.startsWith('R7 '));
      value.checks = [...value.checks!.filter((check) => !check.startsWith('R7 ')).slice(0, MAX_CHECKS - repair.length), ...repair];
    }
  }
  return { tables, values, summaries, corrections, unresolved };
}

/** Reported figures of one statement and basis. */
function deliveredFigures(values: ReportedValue[], statement: Pick<SelectedStatement, 'statementType' | 'basis'>): number {
  return values.filter((value) => value.statement === KIND[statement.statementType] && value.basis === statement.basis).length;
}

/**
 * Rule T5: every native statement is read again from its pages' word boxes (wordReadings), kept on P10's
 * terms: it delivers more and nothing delivered before is lost or changed.
 */
export async function readFromWords<Reading extends { proved: ProofResult }>(
  statements: SelectedStatement[],
  pages: PageTables[],
  current: Reading,
  read: (pages: PageTables[]) => Promise<Reading>,
  dir: string,
): Promise<{ current: Reading; pages: PageTables[] }> {
  for (const statement of statements) {
    const own = pages.filter((page) => statement.pages.includes(page.pageNumber));
    const readings = await Promise.all(own.map((page) => wordReadings(page, path.join(dir, `native-${page.pageNumber}.pdf`))));
    for (let attempt = 0; attempt < Math.max(0, ...readings.map((found) => found.length)); attempt++) {
      const trialPages = pages.map((page) => readings[own.indexOf(page)]?.[attempt] ?? page);
      const trial = await read(trialPages);
      if (!improves(current.proved.values, trial.proved.values, statement)) continue;
      [current, pages] = [trial, trialPages];
      break;
    }
  }
  return { current, pages };
}

/**
 * Rule P10: the alternate page's reading replaces the selected one only when the statement then
 * delivers figures (each confirmed by the arithmetic, as V6 requires of every figure) and no
 * figure delivered before is lost or changed.
 */
export function improves(before: ReportedValue[], after: ReportedValue[], statement: Pick<SelectedStatement, 'statementType' | 'basis'>): boolean {
  if (deliveredFigures(after, statement) <= deliveredFigures(before, statement)) return false;
  return before.every((old) => after.some((value) => value.statement === old.statement && value.basis === old.basis && value.key === old.key && value.periodEnd === old.periodEnd && value.months === old.months && value.value === old.value));
}

/** The classification with `alternate` in place of `statement`; its pages are selected and the choice is recorded in their reasons. */
function swapStatement(classification: Classification, statement: SelectedStatement, alternate: SelectedStatement): Classification {
  const pages = classification.pages.map((decision) => {
    if (alternate.pages.includes(decision.pageNumber)) {
      return { ...decision, class: alternate.statementType, basis: alternate.basis, selected: true, reasons: [...decision.reasons, `chosen over p.${statement.pages[0]} for the ${alternate.statementType.replace('_', ' ')}: the earlier page delivered no figure (P10)`] };
    }
    return statement.pages.includes(decision.pageNumber) ? { ...decision, reasons: [...decision.reasons, 'replaced by an alternate page: this page delivered no figure (P10)'] } : decision;
  });
  const statements = classification.statements.map((item) => (item === statement ? alternate : item));
  const selectedPages = [...new Set([...classification.selectedPages.filter((page) => !statement.pages.includes(page) || alternate.pages.includes(page)), ...alternate.pages])].sort((a, b) => a - b);
  return { ...classification, pages, statements, selectedPages };
}

/** The ingest API's limit on a figure's checks (financialsPayloadProblems). */
const MAX_CHECKS = 20;

function rowOf(tables: StatementTable[], cell: CellRef): StatementRow | undefined {
  return tables[cell.table]?.rows.find((row) => row.id === cell.row);
}

function printedText(tables: StatementTable[], cell: CellRef): string {
  return rowOf(tables, cell)?.cells[cell.column]?.trim() ?? '';
}

/** Matched rows to reported values, table by table (R1-R5, A1, U1-U4), deduplicated; no identities yet. */
function matchStatements(tables: StatementTable[], drops: Drop[]): { values: ReportedValue[]; summaries: StatementSummary[] } {
  const summaries: StatementSummary[] = [];
  const values: ReportedValue[] = [];
  for (const [tableIndex, table] of tables.entries()) {
    const kind = KIND[table.statementType];
    const { matches, unmatched } = matchRows(kind, table.rows);
    const confirmed = confirmTotals(table);
    values.push(...valuesFromMatches(kind, table, matches, confirmed, drops, tableIndex));
    summaries.push({
      statementType: table.statementType,
      basis: table.basis,
      pages: table.pages,
      method: table.method,
      unitScale: table.unitScale,
      columns: table.columns.map(({ header, periodEnd, months, kept, reason }) => ({ header, periodEnd, months, kept, ...(reason ? { reason } : {}) })),
      rows: table.rows.length,
      matched: matches.length,
      unmatched: unmatched.filter((row) => row.values.some((value) => value !== null)).map((row) => normalizeLabel(row.label)),
      confirmedRows: confirmed.size,
      problems: table.problems,
    });
  }
  return { values: dedupe(values), summaries };
}

function pageEvidence(pageNumber: number, analysis: DocumentAnalysis, tables: StatementTable[]): FilingResult['evidence'][number] {
  const page = analysis.pages[pageNumber - 1]!;
  if (page.kind === 'native') return { pageNumber, method: 'pdftotext', text: page.text };
  const rows = tables.flatMap((table) => table.rows.filter((row) => row.page === pageNumber));
  return { pageNumber, method: 'docling-ocr', text: rows.map((row) => [row.label, row.note ?? '', ...row.cells].filter(Boolean).join(' | ')).join('\n') };
}

/**
 * Rule U1: a statement that prints no unit takes the unit the filing's other statements print,
 * when they all print the same one. Otherwise nothing settles it, and proof.ts withholds it (U5).
 */
function inheritUnits(tables: StatementTable[]): void {
  const printed = new Set(tables.filter((table) => table.unitPrinted).map((table) => table.unitScale));
  for (const table of tables.filter((item) => !item.unitPrinted && item.unitAssumed !== false)) {
    if (printed.size === 1) {
      table.unitAssumed = false;
      table.unitScale = [...printed][0]!;
      table.problems.push(`no unit printed; took x${table.unitScale} from the filing's other statements`);
    } else if (!table.unitAssumed) {
      table.unitAssumed = true;
      table.problems.push(printed.size > 1 ? 'no unit printed, and the other statements disagree' : 'no unit printed on any statement');
    }
  }
}

/**
 * A primary statement missing, or no note found. The cash flow counts too: its title is often
 * printed below the strip, under a tall letterhead, or on a page whose strip OCR misreads it.
 */
export function needsWholePages(classification: Classification): boolean {
  return missingStatement(classification) || classification.notes.length === 0;
}

function missingStatement(classification: Classification): boolean {
  const types = new Set(classification.statements.map((statement) => statement.statementType));
  return !types.has('income_statement') || !types.has('balance_sheet') || !types.has('cash_flow');
}

/**
 * The financial year-end month-day from the balance sheet's columns: an interim balance sheet
 * compares with the last year-end (its second column); an annual one's own date is the year-end.
 */
function financialYearEnd(table: StatementTable, filing: { periodEnded: string | null; annual?: boolean }): string | null {
  const [first, second] = table.columns.filter((column) => column.periodEnd);
  const firstDay = first?.periodEnd?.slice(4) ?? null;
  const secondDay = second?.periodEnd?.slice(4) ?? null;
  if (firstDay && secondDay && firstDay !== secondDay) return secondDay;
  // An interim balance sheet's own date is no year-end (C18): counted from it, every period would be a full year.
  return annualPeriod(filing) || firstDay !== filing.periodEnded?.slice(4) ? firstDay : null;
}

const annualPeriod = (filing: { periodEnded: string | null; annual?: boolean }) => filing.annual ?? /^\d{4}$/u.test(filing.periodEnded ?? '');

/** The same figure read twice (a statement repeated in a filing) keeps its first reading. */
function dedupe(values: ReportedValue[]): ReportedValue[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = `${value.statement}|${value.key}|${value.periodEnd}|${value.months}|${value.basis}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function writeJson(dir: string, name: string, data: unknown): Promise<void> {
  await writeFile(path.join(dir, name), JSON.stringify(data, null, 1));
}
