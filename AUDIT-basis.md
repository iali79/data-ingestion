# Audit: basis labels, statement identity and arithmetic proof (extractor v13)

Read against `feature/extractor-version-13` (a0b132f). No real filing text is quoted.

## 1. How basis is decided today

`classify.ts` gives each selected statement ONE basis label, taken in this order:
`titleBasis ?? lineBasis ?? bannerBasis`.

| Signal | Where | Strength |
|---|---|---|
| title word ("Unconsolidated Statement of ...") | `titlesIn`, `TITLE_PREFIX` | explicit, on the page |
| heading line of its own above the title | `basisLine` | explicit, on the page |
| banner / "Notes to the <basis> ..." running head / last statement that printed a basis | `bannerBasis` (`BASIS_BANNER`, `NOTES_BASIS`) | carried over from an EARLIER page |

`basisFrom` maps unconsolidated, separate and standalone to `unconsolidated`, everything else to
`consolidated`; no word gives `unknown`.

Gaps:
- G1. Only the first 14 heading lines of a page are read. The sentence printed on every statement
  page ("the annexed notes form an integral part of these <basis> financial statements") is never used.
- G2. A statement whose title and heading line print no basis takes the banner of whichever earlier
  page set it. One stale or misread banner relabels every statement after it (the HMB class of
  failure: both sets swapped together). Nothing checks that the label agrees with a second signal.
- G3. The signals are never compared. When title says one thing and the banner another, the title
  wins silently; disagreement is not reported and not blocking.
- G4. No structural signal: a balance sheet printing a non-controlling-interest balance labelled
  unconsolidated is accepted.
- G5. "group" is not read as a basis word at all; "company only" is not either.
- G6. `unknown` is delivered like any basis (`derive.ts` groups by basis). It is accepted even when
  other statements of the same filing carry a real basis, so an unlabelled set can sit beside a
  labelled one.
- G7. No cross-statement rule: nothing requires both bases to have a complete set, nothing compares
  the two sets, and no arithmetic tie is tried across the two bases to detect a swap.
- G8. Hinted statements (H2) bypass every signal. That is intended (a reviewer decided), and is kept.

## 2. How the statement type and the reporting entity are decided

`TITLES`/`titlesIn` match a heading (P2); `ANCHORS` and the figure-line count confirm the page (P3).
Comprehensive income and changes in equity are recognised by `OTHER_TITLES` and then dropped:
"not extracted". Only comprehensive income standing in for a missing profit and loss statement is read.

Entity: `ENTITY_LINE`/`sameEntity` compare a page's name line with the FIRST statement's name (P6);
`WINDOW_TAKAFUL` skips a page naming "window takaful".

Gaps:
- G9. `filer` is the first page that printed a name, not the best-supported one. A sub-entity
  statement that happens to come first sets the reference.
- G10. Only "window takaful" is recognised as a sub-entity. Operator's fund (OPF), participants'
  takaful fund (PTF), sub-fund, segment, associate and joint-venture tables are not.
- G11. A page with no name line is accepted; the first page for a type and basis wins, with no
  preference for the main entity when several candidates exist (alternates are kept in page order).
- G12. The comprehensive-income and equity pages are not read, so they cannot be used as proof.

## 3. Arithmetic: what is proven, what only warns

Statement  | Rule | Enforcement
---|---|---
Balance sheet | A1 column sums; B1 assets = equity + liabilities; B2, B3, B4; B5 assets = printed equity and liabilities | failure drops its inputs, EXCEPT when advisory (a printed line the rule leaves out)
Income statement | A1; I1 gross profit; I2/I4 tax and levies; I3 attribution; I5 operating profit; E1 EPS | same
Cash flow | A1 section sums; F4 sections = net change; F5 opening + change (+fx) = closing | F4/F5 advisory when another line sits between
Ties | X1 PBT (always advisory), X3 PAT, X4 closing cash = balance sheet cash, X5 same item twice | X4 downgrades to advisory when neither form holds
Comprehensive income | none (not read) | -
Changes in equity | none (not read) | -

Delivery rule V6: a figure needs at least one confirming relation. A1 alone is enough.

Gaps:
- G13. A statement is delivered even when none of its own closing identities held: a balance sheet
  with total assets confirmed only by its A1 column sum is published although B1 and B5 never
  held (equity or liabilities unmatched, or the identity advisory).
- G14. A cash flow is delivered with closing cash confirmed by neither F5 nor X4 (X4 is advisory
  when neither form holds).
- G15. The opening cash balance is not tied to the balance sheet of the same basis.
- G16. No comprehensive income identity (total comprehensive income = profit + other comprehensive
  income) and no equity roll-forward (opening + movements = closing; closing = balance sheet equity).
- G17. The profit line is tied only to the cash flow's first line (X1 advisory, X3 only when it
  starts from profit after tax). Not tied to the statements of comprehensive income or equity.
- G18. Cross-basis tie matrix absent: a cash flow tied to the other basis's balance sheet is not noticed.
- G19. Two sets whose figures are identical are published under both labels.

## 4. What this branch does

| Gap | Closed by |
|---|---|
| G1, G2, G3, G4, G6 | `basis.ts` signals (title, heading line, closing sentence, banner, non-controlling interest); `proof.ts` BA1, BA2, BA3 |
| G5 | "group" reads as consolidated and "company only" as unconsolidated (`BASIS_WORD`) |
| G7, G18, G19 | BA2 (complete sets, identical sets), BA3 (cash flow tied to the other basis's balance sheet) |
| G9, G10, G11 | P11: modal filer, sub-entity regex (operator's / participants' fund, sub-fund, segment, associate, joint venture, window takaful) |
| G12, G16, G17 | comprehensive income and equity pages are read as proof only: OC1, EQ1, profit and closing-equity ties (BA4) |
| G13, G14 | BA5: a balance sheet period needs B1 or B5, a cash flow period needs F4, F5 or X4 |
| G15 | opening cash tied to the balance sheet at the start of the period (BA3) |
| G8 | unchanged: a reviewer hint decides the basis |
| Review of the branch on real filings | the sub-entity words, the entity and the basis line are read from the title block only (above the first table row); a banner-only label is credited by a tie only through a partner another signal proves; net-assets balance sheets close by B6/B7 and bank cash flows by their own F5; BA7 checks the period length; the gate runs before the alternate-page decision |

Still not proven (stated, not hidden):
- A set labelled the same way on every signal but swapped as a whole (both bases' titles, closing
  sentences and banners all wrong together) can only be caught when a tie lands on the other basis's
  figures. With no equity or cash-flow evidence it stands.
- Equity and comprehensive income figures are not published at all (the contract has no items); they
  prove the others and nothing more.
- Scanned pages carry the closing sentence only when read in full (`ocrWholePages`); on a title-strip
  read the footer signal is absent and the label needs a second independent signal or a tie.
- A consolidated statement of a company whose subsidiaries are wholly owned prints no non-controlling
  interest, so the structural signal says nothing there.
- Income statement: no new closing identity; V6 plus I1 to I5 and A1 stand (a statement whose profit
  chain cannot be evaluated is still published when A1 confirms its totals).
- The per-column judgement of BA5 publishes a period that closes beside one that does not.
- BA5 counts F4 alone as proof of closing cash, though F4 compares the section totals with the net
  change, not with the closing balance; F5 or X4 is what ties the closing cash.
- A bank's cash flow does not tie to the balance sheet's cash lines on the face (overdrawn
  balances and allowances sit in the note), so X4 does not apply to it; its proof is F5 and F4.
- Coincidence of a stale banner with another statement that carries a real signal is not excluded:
  a banner-only statement is published when it ties to a titled partner of the same label.
