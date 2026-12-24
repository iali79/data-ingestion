import type { ConsolidationBasis } from '../parser.js';
import { basisFrom } from '../statements/pages.js';

/**
 * Basis proof (rule BA1-BA3). A statement is published under a basis label only when the page's
 * own evidence for it agrees. Each source of evidence is a signal:
 *
 *   title      the basis word in the statement's title ("Unconsolidated Statement of ...")
 *   line       the basis on a heading line of its own above the title
 *   footer     "... form an integral part of these <basis> financial statements", printed on the page
 *   banner     the basis of the section, set by an earlier page (it can be stale: weakest signal)
 *   structure  a non-controlling interest balance or share, which only group statements print
 *   pair       the filing prints two complete sets, one titled consolidated and one with no basis word:
 *              the plain one is the company's own (classify.ts, P12)
 *   hint       a reviewer named the basis (H2); decided by a person, so it is not judged here
 */
export type ExplicitBasis = 'consolidated' | 'unconsolidated';

export interface BasisSignal {
  source: 'title' | 'line' | 'footer' | 'banner' | 'structure' | 'pair' | 'hint';
  basis: ExplicitBasis;
}

/** proven: an explicit signal and no contradiction. weak: only a banner. conflict: signals disagree. unlabelled: no signal. */
export type BasisStanding = 'proven' | 'weak' | 'conflict' | 'unlabelled';

export interface BasisVerdict {
  standing: BasisStanding;
  reason: string;
}

const FOOTER = /\b(?:these|integral\s+part\s+of\s+the)\s+(?:(?:condensed|interim|un-?audited)\s+)*(un-?consolidated|separate|stand-?alone|company\s+only|consolidated|group)\s+(?:(?:condensed|interim|un-?audited)\s+)*financial\s+statements\b/giu;

/** The bases the page's own closing sentence names ("... integral part of these unconsolidated condensed interim financial statements"). */
export function footerBases(text: string): ExplicitBasis[] {
  const found = new Set<ExplicitBasis>();
  for (const match of text.normalize('NFKC').matchAll(FOOTER)) {
    const basis = basisFrom(match[1]);
    if (basis !== 'unknown') found.add(basis);
  }
  return [...found];
}

/** Signals from a statement page's title strip and the page text, in the order the classifier read them. */
export function basisSignals(input: { title: ConsolidationBasis | null; line: ConsolidationBasis | null; banner: ConsolidationBasis; text: string }): BasisSignal[] {
  const signals: BasisSignal[] = [];
  const explicit = (basis: ConsolidationBasis | null): basis is ExplicitBasis => basis === 'consolidated' || basis === 'unconsolidated';
  if (explicit(input.title)) signals.push({ source: 'title', basis: input.title });
  if (explicit(input.line)) signals.push({ source: 'line', basis: input.line });
  // The banner belongs to an earlier page: a title or heading line of this page outranks it, and a
  // banner that disagrees with a title is the normal state at the start of the next section.
  if (!explicit(input.title) && !explicit(input.line) && explicit(input.banner)) signals.push({ source: 'banner', basis: input.banner });
  for (const basis of footerBases(input.text)) signals.push({ source: 'footer', basis });
  return signals;
}

/**
 * The verdict on one statement's label. Signals must agree with each other and with the label; a
 * label backed only by a banner is weak (it needs an arithmetic tie to a statement of the same
 * basis, proof.ts); no signal is unlabelled.
 */
export function judgeBasis(label: ConsolidationBasis, signals: BasisSignal[]): BasisVerdict {
  if (signals.some((signal) => signal.source === 'hint')) return { standing: 'proven', reason: 'basis named by a reviewer hint' };
  const seen = [...new Set(signals.map((signal) => signal.basis))];
  if (seen.length > 1) {
    return { standing: 'conflict', reason: `basis signals disagree (${signals.map((signal) => `${signal.source}: ${signal.basis}`).join(', ')})` };
  }
  if (seen.length === 0) {
    return label === 'unknown'
      ? { standing: 'unlabelled', reason: 'no basis is printed for this statement' }
      : { standing: 'weak', reason: `labelled ${label} without any signal on the page` };
  }
  if (label !== 'unknown' && seen[0] !== label) {
    return { standing: 'conflict', reason: `labelled ${label} but the page says ${seen[0]} (${signals.map((signal) => signal.source).join(', ')})` };
  }
  const independent = signals.filter((signal) => signal.source !== 'banner');
  return independent.length > 0
    ? { standing: 'proven', reason: `${seen[0]} by ${[...new Set(independent.map((signal) => signal.source))].join(' and ')}` }
    : { standing: 'weak', reason: `${seen[0]} only from a banner printed on an earlier page` };
}

/** Independent explicit signals of a verdict's statement: two agreeing ones prove a label without a tie. */
export function independentSignals(signals: BasisSignal[]): number {
  return new Set(signals.filter((signal) => signal.source !== 'banner').map((signal) => signal.source)).size;
}
