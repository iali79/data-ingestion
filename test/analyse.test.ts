import { describe, expect, it } from 'vitest';
import { unreadableTextLayer } from '../src/pipeline/analyse.js';

const page = (text: string, kind: 'native' | 'scanned' | 'blank' = 'native', imageCoverage = 0) => ({ kind, text, chars: text.replace(/\s+/gu, '').length, imageCoverage });

const statement = [
  'Quarry Cement Limited',
  'Condensed Interim Statement of Financial Position',
  'As at September 30, 2026',
  '                                        Note        Un-audited        Audited',
  'NON-CURRENT ASSETS',
  'Property, plant and equipment              5     1,204,331,870     1,198,004,112',
  'Long term deposits                                    4,220,000         4,220,000',
  'CURRENT ASSETS',
  'Stores, spares and loose tools                      312,880,413       298,120,005',
  'Stock-in-trade                             6       911,204,662       870,331,410',
  'Trade debts                                         402,118,970       388,402,113',
  'Cash and bank balances                               61,004,228        55,812,904',
  'TOTAL ASSETS                                      2,895,764,143     2,814,890,544',
  'EQUITY AND LIABILITIES',
  'Issued, subscribed and paid-up capital             500,000,000       500,000,000',
  'Unappropriated profit                            1,102,880,410     1,050,114,312',
  'Trade and other payables                           611,004,100       590,320,866',
  'TOTAL EQUITY AND LIABILITIES                      2,895,764,143     2,814,890,544',
].join('\n');

// An embedded OCR layer of poor quality, as a scanner's software writes it over the image.
const garbledLayer = [
  "QUARRl CEMENl' UMlTEO",
  "C0!\\'D NSEO lNTERlM STA~MENT 0F flNANClAl. P0Sl'l'l0N (UN-AUDlTED)",
  "AS AT SEPl'EMBEIl 3O, 2O26",
  "Pr0p~rly. pl;mt ;md eqUlpm<nl        5    1,2O4,331,87O",
  "L0ng l<rm d<p0sllS  4,22O,OOO   4,22O,OOO",
  "S\"0reS. Sp;\\r<S ;\\nd l00Se l00lS   312,88O,413",
  "Sl0ck-ln-lr;\\de   6   911,2O4,662   87O,331,41O",
  "Tr;\\de d<blS   4O2,118,97O   388,4O2,113",
  "C;\\Sh ;\\nd b;\\nk b;\\l;\\nc<S   61,OO4,228",
  "T0T;\\l. ;\\SS<TS   2,895,764,143   2,814,89O,544",
  "<QUlTY ;\\ND l.l;\\BlllTl<S  lSSU<D. SUBSCRlB<D ;\\ND P;\\lD-UP C;\\PlT;\\l.",
  "Un;\\ppr0prl;\\l<d pr0fll   1,1O2,88O,41O  Tr;\\d< ;\\nd 0lh<r p;\\y;\\bl<S",
].join('\n');

describe('unreadable text layers', () => {
  it('finds a page whose letters are drawn: next to no text layer and no image', () => {
    expect(unreadableTextLayer(page('12\n'))).toBe('drawn');
    expect(unreadableTextLayer(page('', 'blank'))).toBe('drawn');
  });

  it('finds a garbled layer, and leaves a real statement page and a scan alone', () => {
    expect(unreadableTextLayer(page(garbledLayer, 'native', 1))).toBe('garbled');
    expect(unreadableTextLayer(page(statement))).toBeNull();
    expect(unreadableTextLayer(page('12\n', 'scanned', 1))).toBeNull();
  });

  it('does not judge a page with few Latin words, such as a review printed in Urdu', () => {
    const urdu = 'ڈائریکٹرز کی جائزہ رپورٹ\n'.repeat(30) + 'PSX 2026\n';
    expect(unreadableTextLayer(page(urdu))).toBeNull();
  });
});
