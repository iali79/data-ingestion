import type { Statement } from '../financials/definitions.js';
import type { StatementRow } from './normalize.js';

/**
 * Stage 5b -- printed row labels to canonical items, deterministically.
 *
 * Each statement has an ordered list of label rules; the first rule a row satisfies decides its
 * item, so specific wording is listed before general ("current maturity of lease liabilities"
 * before "lease liabilities"). A rule may also require where the row sits: the balance-sheet side
 * (assets / equity and liabilities), the heading it is under ("CURRENT ASSETS"), or the cash-flow
 * section (operating / investing / financing). Rows no rule claims are reported as unmatched, so
 * the rules grow from evidence rather than guesswork.
 *
 * Uncaptioned total rows ("                 7,816,272   10,244,793") are claimed by the heading
 * they close: the last uncaptioned row under "CURRENT ASSETS" is total current assets.
 */
export type Side = 'assets' | 'claims';
export type Section = 'operating' | 'investing' | 'financing';
export type Under =
  | 'current_assets'
  | 'non_current_assets'
  | 'current_liabilities'
  | 'non_current_liabilities'
  | 'equity'
  // A bank prints no current / non-current split: ASSETS, LIABILITIES, a NET ASSETS line, REPRESENTED BY.
  | 'bank_assets'
  | 'bank_liabilities'
  | 'bank_equity';

export interface LabelRule {
  item: string;
  label: RegExp;
  side?: Side;
  section?: Section;
  under?: Under;
  not?: RegExp;
  /** Only below the activity sections (the reconciliation of cash at the foot of a cash flow). */
  outside?: boolean;
}

export interface Placement {
  side?: Side;
  section?: Section;
  under?: Under;
}

export interface Match {
  row: StatementRow;
  items: string[];
  rule: string;
}

const rule = (item: string, label: RegExp, extra: Omit<LabelRule, 'item' | 'label'> = {}): LabelRule => ({ item, label, ...extra });

/** "gain", "(loss) / gain", "gain / (loss)": filers bracket whichever way they do not expect. */
const GAIN_LOSS = String.raw`\(?(?:gain|loss)\)?(?: ?\/ ?\(?(?:gain|loss)\)?)?`;
/**
 * "Cash and cash equivalents at July 01," opens a period and "... at September 30," closes one (POL): a
 * period starts on a month's first day and ends on its last. A comparative's opening printed as the day
 * before gives two closing lines, which rule R5 refuses.
 */
const cashOn = (day: string) => {
  const month = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
  return String.raw`^cash (?:and|&) cash equivalents? (?:as )?(?:at|on) (?:${month} ${day}|${day} ${month}),?(?: 20\d{2})?$`;
};
const CASH_HELD = 'cash (?:and|&) (?:cash equivalents?|bank balances?)';

/**
 * "Net cash flow (used in) / generated from operating activities" and the wordings around it: the
 * verb group may name one direction or two, with or without brackets, and "from" may follow
 * either. "Net cash used in other operating activities" is a sub-line and does not match.
 */
const FLOW_VERB = String.raw`\(? ?(?:generated|used in|from|inflow(?: from)?|outflow(?: from)?)\)?(?: from)?`;
const sectionTotal = (section: 'operating' | 'investing' | 'financing'): RegExp => new RegExp(String.raw`^(?:(?:net|total) cash ?(?:flows? ?)?|net )${FLOW_VERB}(?: ?/ ?${FLOW_VERB})? (?:all )?${section} activities$`, 'u');

/**
 * Any caption that ends in a section's name, whatever verb leads to it ("utilized in", "outflows from",
 * "(used)/generated in", "flows towards") and whatever OCR or a wrapped line made of it ("used in)
 * operating activities", "nancing activities"), or named for continuing operations (IML): any discontinued part breaks F4. Position decides whether it is the total (closingTotals).
 */
const SECTION_CAPTION = /^(.*?)\b(operating|operational|investing|(?:fi)?nancing) ?act[a-z]{4,9}(?: (?:\( ?)?[a-z]{1,2}(?: ?\))?|(?: ?[-–] ?| )(?:from )?continuing(?: operations)?)?$/u;
/** The words before the section's name say it is the net figure: "net cash", "total cash", and OCR's "not cash", "nel cash". */
const NET_LEAD = /^(?:[a-z]{1,5} |net)c[a-z]{2}h/u;
/** "increase", "decrease" and what OCR makes of them ("Decrase"). */
const RISE = String.raw`\(?(?:i\p{L}{1,4}cr\p{L}{2,6}|decr\p{L}{2,6})(?: in ?)?\)?`;
/** The wordings are loose because the line is only published when it bridges opening and closing cash (F5) or adds up the sections (F4). */
const NET_CHANGE = new RegExp(
  String.raw`^net cash (?:flows? )?(?:\(?(?:used in|generated from|inflow|outflow)\)?(?: ?\/ ?)?)* ?(?:from )?all activities$|` +
  String.raw`^(?:n[eo]t )?(?:${RISE}(?: ?[/il|]? ?${RISE})?|change) ?(?:in|from)? ?${CASH_HELD}(?: (?:for|during) the (?:year|period|quarter))?(?: \(? ?a ?[+t] ?b ?[+t] ?c ?\)?)?$`,
  'u',
);
const cashAt = (when: string) => String.raw`^${CASH_HELD}(?:,| -)? (?:(?:as )?at )?(?:the )?${when}(?: of(?: the)?(?: (?:year|period|quarter))?)?$`;

const PROFIT = String.raw`\(?(?:profit|loss|income|earnings)\)?(?:\s*/\s*\(?(?:profit|loss|income|earnings)\)?)?`;

/** "Share of profit attributable to:" run into the caption below it. */
const ATTRIBUTABLE = String.raw`(?:(?:share of )?(?:${PROFIT} )?attributable to:? )?`;

/**
 * How a bank names the price of money, alone or in the slashed form conventional and Islamic
 * banks print: "mark-up", "mark-up / interest", "profit / return", "mark-up / return / interest".
 */
const SPREAD = String.raw`(?:mark[- ]?up|interest|return|profit)(?: ?/ ?(?:mark[- ]?up|interest|return|profit))*`;
/** The Islamic-bank wording of the same pair of lines: financing income and the return paid on deposits. */
const ISLAMIC_EARNED = String.raw`(?: on financings?,? investments?,? (?:and|&) placements)?`;

const EXCHANGE = new RegExp(String.raw`^(?:net )?(?:foreign )?exchange (?:differences?|${GAIN_LOSS})(?: on (?:translating )?${CASH_HELD})?$|^e(?:ff|ﬀ)ects? of (?:foreign )?exchange rate changes|^e(?:ff|ﬀ)ects? of (?:movements?|changes?) in (?:foreign )?exchange rates?|^(?:currency|exchange) translation differences? on ${CASH_HELD}$|^exchange differences on translation of foreign operations$`, 'u');

export const LABEL_RULES: Record<Statement, LabelRule[]> = {
  income: [
    rule('cost_of_sales', /^(?:less:?\s*)?cost of (?:sales|revenue|goods sold|services)\b|^direct (?:costs?|expenses)$/u),
    rule('revenue', /^(?:net )?(?:sales|revenue|turnover)(?: from contracts? with customers)?(?: - net| net|, net)?(?: \(net\))?$|^(?:net )?(?:sales|revenue)\b.*\bnet$/u, { not: /cost|gross/u }),
    rule('gross_profit', /^gross (?:\(?(?:profit|loss)\)?)/u),
    rule('selling_admin_expenses', /^(?:selling|distribution|marketing)[a-z ,&]*(?:and|&) (?:general )?administrative|^administrative[a-z ,&]*(?:and|&) (?:selling|distribution|marketing)/u),
    rule('distribution_cost', /^(?:selling,? )?(?:distribution|selling|marketing)(?: and (?:selling|distribution|marketing))?(?: costs?| expenses?)?$/u),
    rule('admin_expenses', /^(?:general and )?administrati(?:ve|on)(?: and general)?(?: expenses?| costs?)?$/u),
    rule('rd_expenses', /^research and development/u),
    rule('other_operating_expenses', /^other (?:operating )?(?:expenses?|charges)$/u),
    rule('other_income', /^other (?:operating )?income(?: - net)?$/u),
    rule('operating_profit', new RegExp(String.raw`^operating ${PROFIT}$|^${PROFIT} from operations$`, 'u')),
    rule('finance_cost', new RegExp(String.raw`^(?:finance|financial) (?:costs?|charges)(?: - net)?$|^mark[- ]?up (?:expense|on borrowings)|^interest expense|^${SPREAD} expensed$|^return on deposits and other dues expensed$`, 'u')),
    rule('net_interest_income', new RegExp(String.raw`^net ${SPREAD} income$|^net spread earned$`, 'u')),
    rule('interest_income', new RegExp(String.raw`^(?:finance|interest|mark[- ]?up) income$|^(?:profit|return|interest|mark[- ]?up) on (?:bank )?(?:deposits|balances|savings accounts?)$|^${SPREAD} earned${ISLAMIC_EARNED}$`, 'u')),
    rule('operating_expenses', /^total non[- ]?mark[- ]?up ?(?:\/ ?interest )?expenses$/u),
    rule('levies', /^(?:levy|levies)\b|^(?:minimum|final) tax(?:es| differential)?(?: - net)?$/u, { not: /\b(?:before|after)\b/u }),
    rule('profit_before_tax', new RegExp(String.raw`^${PROFIT} before (?:income )?tax(?:ation)?(?: from continuing operations)?$`, 'u')),
    rule('taxation', /^(?:taxation|income tax(?: expense)?|tax(?:ation)? (?:expense|charge)|provision for taxation)(?: - net| for the (?:year|period|quarter))?(?: \(?(?:expense|charge)\)? ?\/ ?\(?credit\)?| \(?credit\)? ?\/ ?\(?(?:expense|charge)\)?)?$/u),
    rule('profit_after_tax', new RegExp(String.raw`^(?:net )?${PROFIT} (?:after (?:income )?tax(?:ation)?(?: for the (?:year|period|quarter))?|for the (?:year|period|quarter))$`, 'u')),
    // Many groups print their own name: "Owners of Pakistan Oilfields Limited (POL)".
    rule('net_income_to_owners', new RegExp(String.raw`^${ATTRIBUTABLE}(?:the )?(?:equity (?:holders|shareholders)|owners|shareholders) of (?:the )?(?:parent(?: company)?|holding(?: company| co)?|company|bank|group|[a-z][a-z ]+ (?:limited|ltd)(?: \([a-z]+\))?(?: - holding company)?)$`, 'u')),
    rule('net_income_to_minority', new RegExp(String.raw`^${ATTRIBUTABLE}non(?:[- ]| - )?controlling interests?$`, 'u')),
    rule('eps_basic', new RegExp(String.raw`^(?:(?:basic|diluted)(?: and (?:basic|diluted))? )?${PROFIT} per share\b`, 'u')),
  ],
  balance: [
    rule('right_of_use_assets', /^right[- ]of[- ]use (?:of )?assets?$/u, { side: 'assets' }),
    rule('investment_property', /^investment propert(?:y|ies)$/u, { side: 'assets' }),
    rule('net_ppe', /^(?:property,? plant (?:and|&) equipment|property (?:and|&) equipment|operating fixed assets|fixed assets - tangible)$/u, { side: 'assets' }),
    rule('intangible_assets', /^intangible assets?$/u, { side: 'assets' }),
    rule('goodwill', /^goodwill$/u, { side: 'assets' }),
    rule('long_term_investments', /^(?:long[- ]term investments?|investments? in (?:subsidiar|associate|joint))/u, { side: 'assets' }),
    rule('long_term_loans_advances', /^long[- ]term (?:loans?|advances?)(?: and advances)?(?: to employees)?(?: - considered good)?$/u, { side: 'assets' }),
    rule('deferred_tax_asset', /^deferred tax(?:ation)?(?: assets?)?(?: - net)?$/u, { side: 'assets' }),
    rule('stores_and_spares', /^stores(?:,? spares)?(?: (?:and|&) (?:spares|loose tools))?(?: and loose tools)?$/u, { side: 'assets' }),
    rule('total_inventory', /^(?:stock[- ]in[- ]trade|inventor(?:y|ies))(?: - net)?$/u, { side: 'assets' }),
    rule('net_receivables', /^trade (?:debts|receivables?)(?: - net| - considered good)?$/u, { side: 'assets' }),
    rule('loans_and_advances', /^(?:(?:loans and )?advances|(?:islamic )?financings?(?: and related assets)?)(?: - (?:considered good|net(?: of provisions?)?))?$/u, { side: 'assets', under: 'current_assets' }),
    rule('deposits_and_prepayments', /^(?:trade )?deposits,? (?:and )?(?:short[- ]term )?prepayments$|^deposits and prepayments$/u, { side: 'assets' }),
    rule('other_receivables', /^other receivables?(?: - considered good)?$/u, { side: 'assets' }),
    rule('short_term_investments', /^short[- ]term investments?$/u, { side: 'assets' }),
    rule('tax_refunds_due', /^(?:taxation|income tax)(?: - net| refunds? due(?: from (?:the )?government)?| recoverable)?$|^tax refunds? due/u, { side: 'assets', under: 'current_assets' }),
    rule('cash_and_equivalents', /^cash (?:and|&) (?:bank balances?|cash equivalents|bank)$/u, { side: 'assets' }),
    rule('total_current_assets', /^total current assets$/u, { side: 'assets' }),
    rule('total_non_current_assets', /^total non[- ]?current assets$/u, { side: 'assets' }),
    rule('total_assets', /^total assets$/u),
    rule('share_capital', /^(?:issued,? subscribed and paid[- ]up (?:share )?capital|(?:issued )?share capital|paid[- ]up (?:share )?capital)$/u, { side: 'claims' }),
    rule('additional_paid_in_capital', /^share premium(?: account| reserve)?$/u, { side: 'claims' }),
    rule('retained_earnings', /^(?:unappropriated profits?|accumulated (?:profit|loss)(?:es)?|retained earnings)(?: \/ \(?(?:accumulated loss(?:es)?|unappropriated profit)\)?)?$|^\(?accumulated loss(?:es)?\)? \/ unappropriated profit$/u, { side: 'claims' }),
    rule('reserves', /^reserves$/u, { side: 'claims' }),
    rule('treasury_stock', /^treasury (?:shares|stock)$/u, { side: 'claims' }),
    rule('minority_interest', /^non[- ]?controlling interests?$/u, { side: 'claims' }),
    rule('total_equity', /^total equity$/u, { side: 'claims' }),
    rule('shareholders_equity', /^(?:share ?holders?'?s?'?|owners?'?s?'?) equity$|^total (?:shareholders'?|owners'?)? ?equity(?: attributable to (?:the )?(?:owners|equity holders|shareholders).*)?$|^equity attributable to (?:the )?(?:owners|equity holders|shareholders)/u, { side: 'claims' }),
    rule('current_portion_lease_liabilities', /^current (?:portion|maturity) of (?:lease liabilit|liabilit(?:y|ies) against assets subject to finance lease)/u, { side: 'claims' }),
    rule('current_portion_long_term_debt', /^current (?:portion|maturity) of long[- ]term (?:financ|loans?|borrow)/u, { side: 'claims' }),
    rule('lease_liabilities_non_current', /^lease liabilit(?:y|ies)$|^liabilit(?:y|ies) against assets subject to finance lease$/u, { side: 'claims', under: 'non_current_liabilities' }),
    rule('long_term_debt_excl_leases', /^(?:long[- ]term (?:financ(?:e|es|ing)|loans?|borrowings?|musharaka)(?: - secured)?|term finance certificates|sukuks?|diminishing musharaka(?: - secured)?)$/u, { side: 'claims', under: 'non_current_liabilities' }),
    rule('deferred_taxes', /^deferred tax(?:ation)?(?: liabilit(?:y|ies))?(?: - net)?$/u, { side: 'claims' }),
    rule('employee_benefits', /^(?:staff retirement benefits?|employee benefits?(?: obligations?)?|(?:defined benefit|gratuity)(?: obligations?| plan)?|retirement benefit obligations?)$/u, { side: 'claims' }),
    rule('accounts_payable', /^(?:trade and other payables|trade creditors|creditors,? accrued and other liabilities)$/u, { side: 'claims' }),
    rule('bank_overdraft', /^bank overdrafts?$/u, { side: 'claims' }),
    rule('short_term_borrowings', /^(?:short[- ]term (?:borrowings?|financ(?:e|es|ing)|loans?|running finance)|running finance(?: under mark[- ]up arrangements?)?)(?: - secured)?$/u, { side: 'claims' }),
    rule('total_current_liabilities', /^total current liabilities$/u, { side: 'claims' }),
    rule('total_non_current_liabilities', /^total non[- ]?current liabilities$/u, { side: 'claims' }),
    rule('total_liabilities', /^total liabilities$/u, { side: 'claims' }),
  ],
  cash_flow: [
    rule('cf_profit_before_tax', new RegExp(String.raw`^${PROFIT} before (?:income )?tax(?:ation)?$`, 'u'), { section: 'operating' }),
    rule('cf_depreciation_amortization', /^depreciation(?: (?:and|&) amorti[sz]ation)?$/u, { section: 'operating' }),
    rule('cash_generated_from_operations', /^cash (?:generated from|\(used in\) \/ generated from|generated from \/ \(used in\)|used in|from) operations$/u, { section: 'operating' }),
    rule('change_in_receivables', /^trade (?:debts|receivables?)$/u, { section: 'operating' }),
    rule('change_in_inventory', /^(?:stock[- ]in[- ]trade|inventor(?:y|ies))$/u, { section: 'operating' }),
    rule('change_in_payables', /^trade and other payables\b|^trade creditors$/u, { section: 'operating' }),
    rule('income_tax_paid', /^(?:income )?tax(?:es|ation)? paid$/u, { section: 'operating' }),
    rule('finance_cost_paid', /^(?:finance costs?|financial charges|mark[- ]?up|interest)(?: on borrowings)? paid$/u, { section: 'operating' }),
    rule('cf_interest_income', /^(?:interest|mark[- ]?up|profit|return) (?:income )?received(?: on (?:bank )?(?:deposits|balances|savings accounts?))?$/u, { section: 'operating' }),
    rule('cash_from_operations', sectionTotal('operating')),
    rule('capital_expenditure', /^(?:fixed )?capital expenditure(?: incurred)?$|^(?:purchase|acquisition|additions?) (?:of|to) (?:property,? plant (?:and|&) equipment|fixed assets|operating fixed assets)$/u, { section: 'investing' }),
    rule('sale_of_assets', /^(?:sale )?proceeds from (?:the )?(?:sale|disposal) of (?:property,? plant (?:and|&) equipment|fixed assets|operating fixed assets?)$|^sale proceeds (?:of|from) (?:(?:the )?(?:sale|disposal) of )?(?:property,? plant (?:and|&) equipment|fixed assets|operating fixed assets?)$/u, { section: 'investing' }),
    rule('purchase_of_investments', /^(?:investments? made|purchase of (?:short[- ]term )?investments?)$/u, { section: 'investing' }),
    rule('sale_of_investments', /^(?:proceeds from )?(?:sale|disposal|redemption|encashment|maturity) of (?:short[- ]term )?investments?$/u, { section: 'investing' }),
    rule('cash_from_investing', sectionTotal('investing')),
    rule('dividends_paid', /^dividends? paid(?: to (?:the )?(?:ordinary )?shareholders)?$/u, { section: 'financing' }),
    rule('lease_payments', /^(?:repayment of )?(?:principal portion of )?lease (?:liabilit(?:y|ies)|rentals?|payments?)(?: paid)?$|^payments? (?:of|against) lease liabilit(?!.*\b(?:payments?|repayments?|proceeds|purchase|dividends?)\b)/u, { section: 'financing' }),
    rule('debt_repaid', /^repayments? of (?:(?:principal portion(?: of)? )?long[- ]term )?(?:financ(?:e|ing)|loans?|borrowings?)/u, { section: 'financing', not: /lease/u }),
    rule('debt_issued', /^(?:proceeds from |long[- ]term )?(?:long[- ]term )?(?:financ(?:e|ing)|loans?|borrowings?) (?:obtained|received|availed|drawn)$|^proceeds from (?:long[- ]term )?(?:financ(?:e|ing)|loans?|borrowings?)$/u, { section: 'financing' }),
    rule('cash_from_financing', sectionTotal('financing')),
    rule('net_change_in_cash', NET_CHANGE),
    rule('fx_adjustments', EXCHANGE, { outside: true }),
    rule('cash_at_beginning', new RegExp(String.raw`${cashAt('(?:beginning|start)')}|^opening ${CASH_HELD}$|${cashOn('0?1(?:st)?')}`, 'u')),
    rule('cash_at_end', new RegExp(String.raw`${cashAt('(?:end|close)')}|^closing ${CASH_HELD}$|${cashOn('(?:28|29|30|31)(?:st|th)?')}|^${CASH_HELD} (?:as )?at (?:the )?(?:year|period|quarter) end(?:ed)?(?: \w+ \d{1,2},? 20\d{2})?$`, 'u')),
  ],
};

/** Uncaptioned totals are claimed by the heading they close. */
const HEADING_TOTAL: Record<Under, string> = {
  current_assets: 'total_current_assets',
  non_current_assets: 'total_non_current_assets',
  current_liabilities: 'total_current_liabilities',
  non_current_liabilities: 'total_non_current_liabilities',
  equity: 'shareholders_equity',
  bank_assets: 'total_assets',
  bank_liabilities: 'total_liabilities',
  bank_equity: 'total_equity',
};

/** A printed label in comparable form: lower case, OCR punctuation removed, spaces collapsed. */
export function normalizeLabel(label: string): string {
  return label
    // "Profit beforeTaxation": a space the text layer lost.
    .replace(/(\p{Ll})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .toLowerCase()
    .replace(/[‘’`´]/gu, "'")
    .replace(/[“”]/gu, '"')
    .replace(/[–—]/gu, '-')
    .replace(/\s*&\s*/gu, ' and ')
    .replace(/(?<=\w)[.:](?=\s|$)/gu, '')
    .replace(/^[^a-z(]+/u, '')
    // "long-term" is one word; "stock-in-trade - net" and "trade debts- net" are separated.
    .replace(/(\w)(\s*)-(\s*)(?=\w)/gu, (_, before: string, left: string, right: string) => (left || right ? `${before} - ` : `${before}-`))
    .replace(/\bnon - current\b/gu, 'non-current')
    // A font that maps its "ti" ligature to nothing: "Liabili\uFFFDes" (FCL).
    .replace(/(?<=\p{L})\uFFFD(?=\p{L})/gu, 'ti')
    // The same ligature left as a space: "opera ng ac vi es" (AGL).
    .replace(/\bopera (?=ng\b|ons?\b)|\binves (?=ng\b)/gu, (start) => `${start.trim()}ti`)
    .replace(/\bac vi es\b/gu, 'activities')
    .replace(/\bequiv(?!alents?\b)[a-z]{3,8}\b/gu, 'equivalents')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Where each row sits: balance-sheet side and heading, cash-flow section. Unknown when the table
 * prints no such heading, in which case position is not required.
 */
export function placeRows(rows: StatementRow[]): Map<string, Placement> {
  const claims = /(?:equity|capital) and liabilities|liabilities and (?:equity|capital)|share capital and reserves|capital and reserves/u;
  const hasClaims = rows.some((row) => [...row.headings, row.label].some((text) => claims.test(normalizeLabel(text))));
  const placed = new Map<string, Placement>();
  let side: Side | undefined = hasClaims ? 'assets' : undefined;
  let section: Section | undefined;
  let under: Under | undefined;
  // The bank layout is told by its NET ASSETS line; "ASSETS" alone as a heading means the whole
  // asset side only there, since every other balance sheet follows it with a current / non-current one.
  const bank = rows.some((row) => /^net assets$/u.test(normalizeLabel(row.label)));
  for (const row of rows) {
    for (const heading of row.headings.map(normalizeLabel)) {
      if (bank && heading === 'assets') under = 'bank_assets';
      else if (bank && heading === 'liabilities') under = 'bank_liabilities';
      else if (bank && heading === 'represented by') under = 'bank_equity';
      if (/non[- ]?current assets/u.test(heading)) under = 'non_current_assets';
      else if (/current assets/u.test(heading)) under = 'current_assets';
      else if (/non[- ]?current liabilities/u.test(heading)) under = 'non_current_liabilities';
      else if (/current liabilities/u.test(heading)) under = 'current_liabilities';
      else if (/share capital and reserves|^equity$|shareholders' equity|capital and reserves/u.test(heading)) under = 'equity';
      // Crossing to equity and liabilities closes the assets headings.
      if (hasClaims && claims.test(heading)) {
        side = 'claims';
        if (under === 'current_assets' || under === 'non_current_assets') under = /share capital and reserves|capital and reserves/u.test(heading) ? 'equity' : undefined;
      }
      // A side can also open under its own word alone: an insurer prints no "equity and liabilities"
      // heading, and a balance sheet may print its claims first.
      if (/^(?:non[- ]?current |current )?lia[bh]\w+$|^represented by\b/u.test(heading)) side = 'claims';
      else if (/^(?:(?:non[- ]?current |current |fixed |propert(?:y|ies) and )?assets)$/u.test(heading)) side = 'assets';
      // "FIXED ASSETS" over the first of the non-current lines (POL) is no heading for them all.
      if (heading === 'fixed assets' && under !== 'non_current_assets') under = undefined;
      if (/operat(?:ing|ional) activities/u.test(heading)) section = 'operating';
      if (/investing activities/u.test(heading)) section = 'investing';
      if (/financing activities/u.test(heading)) section = 'financing';
    }
    const label = normalizeLabel(row.label);
    if (hasClaims && claims.test(label)) side = 'claims';
    placed.set(row.id, { ...(side ? { side } : {}), ...(section ? { section } : {}), ...(under ? { under } : {}) });
    // A section total closes its section: "Net cash ... operating activities" is the last row of it. The
    // net change closes the last one, which can hold a single line and no total (POL's dividend).
    if (/^net (?:cash |used in ).*activities$/u.test(label) || NET_CHANGE.test(label)) section = undefined;
  }
  return placed;
}

/**
 * The item for each row (rules R1-R5): the first label rule that fits the row's wording and
 * position; for an uncaptioned total, the heading it closes. One row is one item (a combined
 * "basic and diluted" EPS line is both EPS items).
 */
export function matchRows(kind: Statement, rows: StatementRow[]): { matches: Match[]; unmatched: StatementRow[] } {
  const placed = placeRows(rows);
  const matches: Match[] = [];
  const unmatched: StatementRow[] = [];
  for (const [index, row] of rows.entries()) {
    const where = placed.get(row.id) ?? {};
    // A bank's whole-side headings say nothing about current or non-current, so they place no rule.
    const heading = where.under?.startsWith('bank_') ? undefined : where.under;
    const label = wholeCaption(row);
    if (!label) {
      const total = uncaptionedTotal(kind, rows, index, placed);
      if (total) matches.push({ row, items: [total.item], rule: total.rule });
      continue;
    }
    // Banks still print this line, nil, from before IFRS 16; their lease liabilities are inside other
    // liabilities, so its nil is not "no lease liabilities".
    if (where.under === 'bank_liabilities' && /subject to finance lease$/u.test(label) && row.values.every((value) => !value)) {
      unmatched.push(row);
      continue;
    }
    const found = LABEL_RULES[kind].find(
      (candidate) =>
        candidate.label.test(label) &&
        !candidate.not?.test(label) &&
        (!candidate.side || !where.side || candidate.side === where.side) &&
        (!candidate.section || !where.section || candidate.section === where.section) &&
        (!candidate.under || !heading || candidate.under === heading) &&
        (!candidate.outside || !where.section),
    );
    // On the first line of a modaraba's or a fund manager's statement (FPRM) it is what came in, before any cost.
    const topLine = kind === 'income' && label === 'operating income' && !rows.slice(0, index).some((above) => above.values.some((value) => value !== null));
    if (!found || topLine) {
      unmatched.push(row);
      continue;
    }
    const items = found.item === 'eps_basic' ? epsItems(label) : [found.item];
    matches.push({ row, items, rule: `label "${label}"` });
  }
  if (kind === 'cash_flow') for (const match of closingTotals(rows, matches)) {
    matches.push(match);
    // A single line keeps its own item as well, so it may already be matched.
    if (unmatched.includes(match.row)) unmatched.splice(unmatched.indexOf(match.row), 1);
  }
  if (kind === 'cash_flow') for (const match of matches.filter(({ items }) => items.some((item) => SECTION_ITEM.test(item)))) {
    const total = totalUnderPartTotal(rows, match.row, matches);
    if (!total) continue;
    unmatched.push(match.row);
    match.row = total;
    match.rule = 'the uncaptioned line that closes the section';
  }
  const whole = kind === 'income' ? wholeProfit(rows, matches) : null;
  if (whole) {
    matches.splice(matches.indexOf(whole.continuing), 1);
    unmatched.push(whole.continuing.row);
    if (!matches.some((match) => match.items.includes('profit_after_tax'))) {
      matches.push({ row: whole.total, items: ['profit_after_tax'], rule: 'total of continuing and discontinued profit' });
    }
  }
  const earlier = kind === 'balance' ? [] : [...earlierStages(matches), ...(kind === 'income' ? otherShares(rows, matches) : [])];
  return { matches: matches.filter((match) => !earlier.includes(match)), unmatched: [...unmatched, ...earlier.map((match) => match.row)] };
}

/**
 * Rule R17: "Profit for the period" with "Profit from discontinued operations" straight under it, and a
 * line further down that is their sum in every column. That line is the net profit and the first is the
 * continuing operations' alone, whatever its caption says (NATF earned ten times more from the business
 * it sold). Without such a line the discontinued result may be a part already included, so nothing changes.
 */
function wholeProfit(rows: StatementRow[], matches: Match[]): { continuing: Match; total: StatementRow } | null {
  for (const continuing of matches.filter(({ items }) => items.includes('profit_after_tax'))) {
    const at = rows.indexOf(continuing.row);
    const discontinued = rows[at + 1];
    if (!discontinued || !DISCONTINUED_RESULT.test(normalizeLabel(discontinued.label)) || !discontinued.values.some((value) => value)) continue;
    const total = rows.slice(at + 2).find((row) => row.values.some((value) => value) && row.values.every((value, column) =>
      value === null ? (continuing.row.values[column] ?? null) === null : Math.abs((continuing.row.values[column] ?? 0) + (discontinued.values[column] ?? 0) - value) <= 1));
    if (total) return { continuing, total };
  }
  return null;
}

const ATTRIBUTION = new Set(['net_income_to_owners', 'net_income_to_minority']);

/**
 * The owners' and minority's lines that divide something other than the profit. The same captions
 * return under "Total comprehensive income attributable to:" and under "Earnings per share
 * attributable to:", so the line last named above them says what they divide.
 */
function otherShares(rows: StatementRow[], matches: Match[]): Match[] {
  const byRow = new Map(matches.map((match) => [match.row.id, match]));
  const others: Match[] = [];
  let dividesProfit = true;
  for (const row of rows) {
    const match = byRow.get(row.id);
    const attribution = match?.items.some((item) => ATTRIBUTION.has(item)) ? match : undefined;
    for (const text of [...row.headings, row.label].map(normalizeLabel)) {
      if (/comprehensive|per share/u.test(text)) dividesProfit = false;
      else if (/\b(?:profit|loss)\b.*\battri?butable to\b/u.test(text) || match?.items.includes('profit_after_tax')) dividesProfit = true;
    }
    if (attribution && !dividesProfit) others.push(attribution);
  }
  return others;
}

const DISCONTINUED_RESULT = /^(?:\(?profit|loss|income)\)?.*\bdiscontinued operations?\b/u;

/** The caption of the stage an item is defined at, when a statement prints the item at two. */
const DEFINED_STAGE: Record<string, RegExp> = {
  revenue: /^net\b|\bnet\)?$/u,
  profit_before_tax: /\bbefore income tax/u,
  // Insurers total underwriting and other operating cash flows (RICL).
  cash_from_operations: /\ball operating activities$/u,
};

/**
 * Rule R5a: "Sales", less sales tax, "Net sales"; "Profit before taxation", less levies, "Profit
 * before income tax". Both rows fit the item, which is the last one, so the rows above it are not
 * the item. Two rows captioned alike stay ambiguous (R5).
 */
function earlierStages(matches: Match[]): Match[] {
  return Object.entries(DEFINED_STAGE).flatMap(([item, stage]) => {
    const found = matches.filter((match) => match.items.includes(item));
    const last = found.pop();
    const defined = (match: Match) => stage.test(normalizeLabel(match.row.label));
    return last && defined(last) && !found.some(defined) ? found : [];
  });
}

function epsItems(label: string): string[] {
  if (/diluted/u.test(label) && /basic/u.test(label)) return ['eps_basic', 'eps_diluted'];
  if (/diluted/u.test(label)) return ['eps_diluted'];
  return ['eps_basic'];
}

/**
 * Whether a row is the authorised capital: printed under the equity heading, but not part of
 * equity. Either its caption says so, or the last heading above it to name a kind of capital does
 * ("Authorised capital" over "20,000,000 shares of Rs. 10 each"); an issued capital line further
 * below the heading is not.
 */
export function isAuthorisedCapital(row: Pick<StatementRow, 'label' | 'headings'>): boolean {
  const label = normalizeLabel(row.label);
  if (/\bauthori[sz]ed\b/u.test(label)) return true;
  if (/\b(?:issued|paid)\b/u.test(label)) return false;
  return /\bauthori[sz]ed\b/u.test(row.headings.map(normalizeLabel).findLast((heading) => /\b(?:authori[sz]ed|issued|paid)\b/u.test(heading)) ?? '');
}

/**
 * R12: a section whose total is captioned without "net" (POL: "Cash provided by operating activities").
 * The caption alone does not tell it from "Cash generated from operating activities" above the tax and
 * finance cost paid, so it is the total only as the section's last row, where no other row is.
 */
const SECTION_TOTAL: Record<Section, string> = { operating: 'cash_from_operations', investing: 'cash_from_investing', financing: 'cash_from_financing' };

function closingTotals(rows: StatementRow[], matches: Match[]): Match[] {
  const taken = new Set(matches.flatMap((match) => match.items));
  const placed = placeRows(rows);
  const captions = rows.flatMap((row, index) => {
    // The sum under a section's last line, printed with no caption (DFSM).
    const section = placed.get(row.id)?.section;
    if (section && !normalizeLabel(row.label) && closesSection(rows[index + 1])) return taken.has(SECTION_TOTAL[section]) ? [] : [{ row, item: SECTION_TOTAL[section], net: false, closes: true }];
    const [, lead = '', name = ''] = SECTION_CAPTION.exec(normalizeLabel(row.label)) ?? [];
    const item = SECTION_TOTAL[({ nancing: 'financing', operational: 'operating' } as const)[name] ?? (name as Section)];
    if (!name || taken.has(item) || /\b(?:other|before|after)\b/u.test(lead) || !row.values.some((value) => value !== null)) return [];
    return [{ row, item, net: NET_LEAD.test(lead), closes: closesSection(rows[index + 1]) }];
  });
  // A section of a single line prints no total: that line is it (POL's financing is "Dividend paid").
  const lines = (section: string) => rows.filter((row) => placed.get(row.id)?.section === section && row.values.some((value) => value !== null) && !belowSections(row));
  const single = Object.entries(SECTION_TOTAL).flatMap(([section, item]) => {
    const [only, ...others] = lines(section);
    const alone = only && others.length === 0 && !taken.has(item) && !captions.some((caption) => caption.item === item) && closesSection(rows[rows.indexOf(only) + 1]);
    return alone ? [{ row: only, items: [item], rule: 'the section\u2019s only line' }] : [];
  });
  return [...single, ...[...new Set(captions.map(({ item }) => item))].flatMap((item) => {
    const named = captions.filter((caption) => caption.item === item);
    const net = named.filter((caption) => caption.net);
    const totals = net.length > 0 ? net : named.filter((caption) => caption.closes);
    return totals.length === 1 && !matches.some((match) => match.row === totals[0]!.row) ? [{ row: totals[0]!.row, items: [item], rule: 'the section\u2019s only total' }] : [];
  })];
}

const SECTION_ITEM = /^cash_from_(?:operations|investing|financing)$/u;

/**
 * R15: FECM captions only the last part of its operating section "Net cash used in operating
 * activities" and prints the section's total under it with no caption. The captioned row is a part
 * when the uncaptioned line right under it closes the section and, in every column, is that row
 * plus one earlier line of the statement. When that line is another section's total, it is a
 * running total instead (TSMF: operating and investing together, under the investing total).
 */
function totalUnderPartTotal(rows: StatementRow[], captioned: StatementRow, matched: Match[]): StatementRow | undefined {
  const index = rows.indexOf(captioned);
  const total = rows[index + 1];
  if (!total || normalizeLabel(total.label) || !(closesSection(rows[index + 2]) || SECTION_NAME.test(normalizeLabel(rows[index + 2]?.label ?? '')))) return undefined;
  const adds = (part: StatementRow) => part.values.some((value) => !!value) && total.values.length > 0 && total.values.every((value, column) => {
    const [a, b] = [captioned.values[column] ?? null, part.values[column] ?? null];
    return value !== null && a !== null && b !== null && Math.abs(a + b - value) <= 1;
  });
  const parts = rows.slice(0, index).filter(adds);
  const running = matched.some((match) => parts.includes(match.row) && match.items.some((item) => SECTION_ITEM.test(item)));
  return parts.length > 0 && !running ? total : undefined;
}

const SECTION_NAME = /(?:operating|operational|investing|financing) activities/u;

/** The net change in cash and the exchange difference: lines of the statement, not of any section. */
const belowSections = (row: StatementRow) => [NET_CHANGE, EXCHANGE].some((line) => line.test(normalizeLabel(row.label)));

/** Whether a section ends above this row: it opens the next one, or is the net change in cash or the exchange difference printed before it (APL). */
function closesSection(next: StatementRow | undefined): boolean {
  return !!next && (next.headings.some((heading) => SECTION_NAME.test(normalizeLabel(heading))) || belowSections(next));
}

/** "Net decrease in cash and cash equivalents" over "during the year": a caption wrapped before its figures, the first line read as a heading. */
function wholeCaption(row: StatementRow): string {
  const label = normalizeLabel(row.label);
  const wrapped = /^(?:during|for) the (?:year|period|quarter)$/u.test(label) ? row.headings.at(-1) : undefined;
  return wrapped ? normalizeLabel(`${wrapped} ${row.label}`) : label;
}

function addsUpUnder(rows: StatementRow[], index: number, under: string, placed: Map<string, Placement>): boolean {
  return addsUp(rows[index]!, rows.slice(0, index).filter((item) => placed.get(item.id)?.under === under && normalizeLabel(item.label) && !isAuthorisedCapital(item)));
}

const SUBTOTAL_OF_ASSETS = /^total (?:non[- ]?)?current assets$/u;

/**
 * JDWS prints its grand totals with no caption: the line is total assets when it adds up every
 * captioned line of an assets side that has current assets, lines before them (under "NON-CURRENT
 * ASSETS" or no such heading, POL) and no captioned total of its own.
 * Of two such lines (assets held for sale printed between them) the last is the total.
 * It is also total assets when it closes its side with the figures that close the other (R14).
 */
function closesAssets(rows: StatementRow[], index: number, placed: Map<string, Placement>): boolean {
  if (placed.get(rows[index]!.id)?.side !== 'assets' || rows.some((row) => /^total assets$/u.test(normalizeLabel(row.label)))) return false;
  if (closesBothSides(rows, index, placed)) return true;
  const lines = rows.slice(0, index).filter((row) => placed.get(row.id)?.side === 'assets' && normalizeLabel(row.label) && !SUBTOTAL_OF_ASSETS.test(normalizeLabel(row.label)));
  const headings = new Set(lines.map((row) => placed.get(row.id)?.under));
  if (!headings.has('current_assets') || headings.size < 2 || !addsUp(rows[index]!, lines)) return false;
  return !rows.slice(index + 1).some((row, offset) => !normalizeLabel(row.label) && closesAssets(rows, index + 1 + offset, placed));
}

/**
 * R14: a sheet with a line OCR could not read adds up nowhere, but its two sides still close on one
 * figure. Both closing lines must be uncaptioned, and total assets the largest line of its side.
 */
function closesBothSides(rows: StatementRow[], index: number, placed: Map<string, Placement>): boolean {
  const [assets, claims] = [closingLine(rows, placed, 'assets'), closingLine(rows, placed, 'claims')];
  if (!assets || !claims || assets !== rows[index] || !sameTotals(assets, claims)) return false;
  const lines = rows.slice(0, index).filter((row) => placed.get(row.id)?.side === 'assets');
  return lines.length > 2 && lines.every((line) => line.values.every((value, column) => (value ?? 0) <= (assets.values[column] ?? Infinity)));
}

/** The last line of a side that prints a figure, when it has no caption. A nil contingencies line below the total is none. */
export function closingLine(rows: StatementRow[], placed: Map<string, Placement>, side: Side): StatementRow | undefined {
  const last = rows.findLast((row) => placed.get(row.id)?.side === side && row.values.some((value) => !!value));
  return last && !normalizeLabel(last.label) ? last : undefined;
}

/** Two printings of one total: every column read in both agrees, to the rounding filers leave between the sides (LSEVL: 3,275,789 and 3,275,790). */
export function sameTotals(a: StatementRow, b: StatementRow): boolean {
  const pairs = a.values.flatMap((value, column) => (value === null || (b.values[column] ?? null) === null ? [] : [[value, b.values[column]!] as const]));
  return pairs.length > 0 && pairs.every(([x, y]) => Math.abs(x - y) <= 1);
}

/** Whether the lines that print a figure add up to `row` in a column where every one of them was read. */
function addsUp(row: StatementRow, lines: StatementRow[]): boolean {
  const parts = lines.filter((item) => item.values.some((value) => value !== null));
  if (parts.length === 0) return false;
  return row.values.some((value, column) =>
    value !== null && value !== undefined && parts.every((item) => item.values[column] !== null && item.values[column] !== undefined) &&
    Math.abs(parts.reduce((total, item) => total + item.values[column]!, 0) - value) <= 0.5 * parts.length + 0.5);
}

/**
 * An uncaptioned row is a total. On the balance sheet it is the total of the heading it closes --
 * only the last uncaptioned row before the next heading, since a heading can hold a sub-subtotal
 * ("Fixed assets" inside non-current assets). On the income statement, an uncaptioned row right
 * after split tax lines ("Taxation - current / - prior / - deferred") is the tax total.
 */
function uncaptionedTotal(kind: Statement, rows: StatementRow[], index: number, placed: Map<string, Placement>): { item: string; rule: string } | null {
  const row = rows[index]!;
  if (kind === 'balance') {
    if (closesAssets(rows, index, placed)) return { item: 'total_assets', rule: 'uncaptioned total of every line of the assets side' };
    const under = placed.get(row.id)?.under;
    if (!under) return null;
    // It must add up: the captioned rows under the heading, down to it, sum to it in a column where
    // every one of them was read; of several that do (a "fixed assets" subtotal inside non-current
    // assets), the last is the heading's total. The last uncaptioned row under "CURRENT
    // LIABILITIES" can be the grand total printed below "Contingencies and commitments", which adds
    // up to nothing under the heading. (Which of the row's figures are right is for validate.ts.)
    if (!addsUpUnder(rows, index, under, placed)) return null;
    for (let later = index + 1; later < rows.length; later++) {
      if (placed.get(rows[later]!.id)?.under !== under) break;
      if (!normalizeLabel(rows[later]!.label) && addsUpUnder(rows, later, under, placed)) return null;
    }
    return { item: HEADING_TOTAL[under], rule: `uncaptioned total closing ${under.replace(/_/gu, ' ')}` };
  }
  if (kind === 'income') {
    // The tax lines directly above: "Taxation - current", "- prior", "- deferred".
    const above: StatementRow[] = [];
    for (let i = index - 1; i >= 0; i--) {
      const label = normalizeLabel(rows[i]!.label);
      // "Movement in surplus ... - net of tax" in a comprehensive-income table is not income tax.
      if (!/\btax/u.test(label) || /before|after|net of (?:deferred )?tax/u.test(label)) break;
      above.unshift(rows[i]!);
    }
    if (above.length >= 2) {
      return { item: 'taxation', rule: 'uncaptioned total of the tax lines above' };
    }
    if (closesDiscontinued(rows, index)) return { item: 'profit_after_tax', rule: 'uncaptioned total of continuing and discontinued profit' };
  }
  if (kind === 'cash_flow' && leadsToClosingCash(rows, index)) return { item: 'net_change_in_cash', rule: 'uncaptioned line from opening to closing cash' };
  return null;
}

/** CJPL prints the net change in cash with no caption, right above opening cash: it is what opening cash lacks of closing cash. */
function leadsToClosingCash(rows: StatementRow[], index: number): boolean {
  const [change, opening] = [rows[index]!, rows[index + 1]];
  const cash = (item: string, row: StatementRow) => LABEL_RULES.cash_flow.find((rule) => rule.item === item)!.label.test(wholeCaption(row));
  const closing = rows.slice(index + 2).find((row) => cash('cash_at_end', row));
  if (!opening || !closing || !cash('cash_at_beginning', opening) || rows.some((row) => cash('net_change_in_cash', row))) return false;
  return change.values.some((value) => !!value) && change.values.every((value, column) => {
    const [from, to] = [opening.values[column] ?? null, closing.values[column] ?? null];
    return value !== null && from !== null && to !== null && Math.abs(from + value - to) <= 1;
  });
}

/**
 * An uncaptioned row under "profit after taxation from continuing operations" and "profit from
 * discontinued operations" is the profit for the year, but only when it is their sum in every
 * column it prints: a bank with a disposed subsidiary prints no caption on this line, and the
 * continuing-operations line alone is not the year's profit in the comparative column.
 */
function closesDiscontinued(rows: StatementRow[], index: number): boolean {
  const row = rows[index]!;
  const discontinued = rows[index - 1];
  const continuing = rows[index - 2];
  if (!discontinued || !continuing) return false;
  if (!DISCONTINUED_RESULT.test(normalizeLabel(discontinued.label))) return false;
  if (!/^(?:\(?profit|loss|income)\)?.*\bafter tax(?:ation)? from continuing operations$/u.test(normalizeLabel(continuing.label))) return false;
  const printed = row.values.flatMap((value, column) => (value === null || value === undefined ? [] : [column]));
  return printed.length > 0 && printed.every((column) => {
    const a = continuing.values[column];
    const b = discontinued.values[column];
    return a !== null && a !== undefined && b !== null && b !== undefined && Math.abs(a + b - row.values[column]!) <= 1.5;
  });
}
