import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EXTRACTOR_VERSION, LIMITS, type ClaimedTask } from '../contract.js';
import { diagnoseFiling, type FilingDiagnosis } from '../diagnosis.js';
import { DocumentExtractionError, type ExtractionErrorCode } from '../errors.js';
import { downloadDocument } from '../extraction.js';
import { extractFilingFinancials, type FilingResult } from '../pipeline/filing.js';
import type { PeriodFigures } from './derive.js';
import { FINANCIALS_SCHEMA_VERSION, financialsPayload, type FinancialsPayload } from './payload.js';

/**
 * A financial-statement task through the staged pipeline (schema version 2): download the filing,
 * run analyse -> classify -> subset -> tables -> normalize -> validate -> derive, and return the
 * result the ingest webhook receives. Market-based items are left to the server (`source:
 * "runtime"`), so no price is looked up here.
 */
export interface FinancialsLog {
  diagnosis: FilingDiagnosis;
  timings: Record<string, number>;
  pagesKept: Array<{ page: number; class: string; basis: string; topic?: string }>;
  statements: Array<{
    statementType: string;
    basis: string;
    pages: number[];
    method: string;
    unitScale: number;
    rows: number;
    matched: number;
    confirmedRows: number;
    columns: string[];
    unmatched: string[];
    problems: string[];
  }>;
  drops: Array<{ item: string; reason: string }>;
  /** Cells the repair stage (R7) corrected: the reading replaced, the value proven, and the relations that prove it. */
  repairs: Array<{ cell: string; from: number | null; to: number; how: string; proof: string[] }>;
  /** Relations that still fail after repair, and why no correction was proven. */
  unresolved: Array<{ constraint: string; reason: string }>;
  /** Plausibility warnings (S1-S9) on the delivered figures; never a reason to drop. */
  plausibility: string[];
  /** Present only when something needs the server's attention, e.g. the task's period was impossible and read as unknown (rule C14). */
  flags?: string[];
  /** Statements read but withheld because their basis or arithmetic is not proven (BA1-BA5), with the reason. Absent when none. */
  unproven?: Array<{ statement: string; basis: string; reason: string }>;
}

interface Envelope {
  schemaVersion: typeof FINANCIALS_SCHEMA_VERSION;
  taskId: string;
  leaseToken: string;
  extractorVersion: typeof EXTRACTOR_VERSION;
}

export type FinancialsResult =
  | (Envelope & {
      outcome: 'extracted';
      document: FinancialsPayload['document'];
      periods: PeriodFigures[];
      pages: FinancialsPayload['pages'];
      log: FinancialsLog;
    })
  | (Envelope & { outcome: 'failed'; error: { code: ExtractionErrorCode; message: string } });

/** Room after the index pointer for the padding some scanners append. */
const FILE_END_BYTES = 2048;

type StatementTask = Extract<ClaimedTask, { kind: 'financial_statement' }>;

/** Never throws: any failure becomes a `failed` result with a code the API knows. */
export async function processFinancialsTask(task: StatementTask): Promise<FinancialsResult> {
  const envelope: Envelope = { schemaVersion: FINANCIALS_SCHEMA_VERSION, taskId: task.id, leaseToken: task.leaseToken, extractorVersion: EXTRACTOR_VERSION };
  const workDir = await mkdtemp(path.join(tmpdir(), 'filing-'));
  try {
    const buffer = await downloadFiling(task.sourceUrl);
    const pdf = path.join(workDir, 'source.pdf');
    await mkdir(workDir, { recursive: true });
    await writeFile(pdf, buffer);
    const result = await extractFilingFinancials(pdf, { periodEnded: task.context.periodEnded, hints: task.context.hints, reportType: task.context.reportType, fiscalYearEnd: task.context.fiscalYearEnd, listedShares: task.context.listedShares }, () => null, path.join(workDir, 'stages'));
    const payload = financialsPayload(
      { symbol: task.context.symbol, reportType: task.context.reportType, periodEnded: task.context.periodEnded, sourceUrl: task.sourceUrl },
      result,
    );
    return { ...envelope, outcome: 'extracted', document: payload.document, periods: payload.periods.slice(0, 40), pages: payload.pages, log: financialsLog(result) };
  } catch (error) {
    const known = error instanceof DocumentExtractionError;
    return {
      ...envelope,
      outcome: 'failed',
      error: { code: known ? error.code : 'extract_failed', message: (known ? error.message : 'unexpected extraction error').slice(0, LIMITS.errorMessageChars) },
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * The filing's PDF. The financials portal answers some filings with an empty 200, with the words
 * "Requested File does not exist", or with a file cut short, for weeks or for good; PSX's data portal
 * keeps the same document under the same number, so that copy is read instead. Missing from both is a
 * failed download to retry later, not a document type that will never be readable.
 */
export async function downloadFiling(sourceUrl: string): Promise<Buffer> {
  const number = /^https:\/\/financials\.psx\.com\.pk\/lib\/DownloadPDF\.php\?id=(\d+)$/u.exec(sourceUrl)?.[1];
  const refused: unknown[] = [];
  let cutShort: Buffer | null = null;
  for (const url of number ? [sourceUrl, `https://dps.psx.com.pk/download/document/${number}.pdf`] : [sourceUrl]) {
    try {
      const { buffer } = await downloadDocument(url);
      if (buffer.subarray(0, 4).toString('ascii') === '%PDF') {
        // A whole PDF ends with a pointer to its index. Without one it may still open, so it is kept
        // for when the other copy is no better.
        if (buffer.includes('startxref', -FILE_END_BYTES)) return buffer;
        cutShort ??= buffer;
      } else {
        const missing = buffer.length === 0 || /^\s*Requested File does not exist/u.test(buffer.subarray(0, 100).toString('latin1'));
        refused.push(missing
          ? new DocumentExtractionError('download_failed', 'the portal has no file for this filing')
          : new DocumentExtractionError('unsupported_type', 'the filing is not a PDF'));
      }
    } catch (error) {
      refused.push(error);
    }
  }
  if (cutShort) return cutShort;
  // The second site's answer is why the filing could not be read at all, so it is reported too.
  const [first, second] = refused;
  if (second instanceof Error && first instanceof DocumentExtractionError) throw new DocumentExtractionError(first.code, `${first.message}; the data portal: ${second.message}`);
  throw first;
}

/** What each stage did, for the admin panel's history. Labels and reasons only, never page text. */
export function financialsLog(result: FilingResult): FinancialsLog {
  return {
    diagnosis: diagnoseFiling(result),
    timings: result.timings,
    pagesKept: result.classification.pages
      .filter((page) => page.selected)
      .slice(0, 60)
      .map((page) => ({ page: page.pageNumber, class: page.class, basis: page.basis, ...(page.topic ? { topic: page.topic } : {}) })),
    statements: result.statements.slice(0, 12).map((statement) => ({
      statementType: statement.statementType,
      basis: statement.basis,
      pages: statement.pages,
      method: statement.method,
      unitScale: statement.unitScale,
      rows: statement.rows,
      matched: statement.matched,
      confirmedRows: statement.confirmedRows,
      columns: statement.columns.map((column) => `${column.periodEnd ?? '?'}/${column.months ?? '?'}${column.kept ? '' : ` dropped: ${column.reason ?? ''}`}`.slice(0, 120)),
      unmatched: statement.unmatched.slice(0, 40).map((label) => label.slice(0, 120)),
      problems: statement.problems.slice(0, 10).map((problem) => problem.slice(0, 200)),
    })),
    drops: result.drops.slice(0, 200).map((drop) => ({ item: drop.item.slice(0, 120), reason: drop.reason.slice(0, 200) })),
    repairs: result.corrections.slice(0, 100).map((fix) => ({
      cell: `${fix.cell.row} column ${fix.cell.column + 1}`.slice(0, 60),
      from: fix.from,
      to: fix.to,
      how: fix.how.slice(0, 120),
      proof: fix.proof.slice(0, 8).map((id) => id.slice(0, 80)),
    })),
    unresolved: result.unresolved.slice(0, 50).map((item) => ({ constraint: item.constraint.slice(0, 120), reason: item.reason.slice(0, 200) })),
    plausibility: result.plausibility.slice(0, 50).map((problem) => problem.slice(0, 200)),
    ...(result.flags.length > 0 ? { flags: result.flags.slice(0, 5).map((flag) => flag.slice(0, 200)) } : {}),
    ...(result.unproven.length > 0 ? { unproven: result.unproven.slice(0, 12).map((item) => ({ statement: item.statement, basis: item.basis, reason: item.reason.slice(0, 240) })) } : {}),
  };
}
