import { DIAGNOSIS_STATEMENTS, type FilingDiagnosis } from './diagnosis.js';
import type { Statement } from './financials/definitions.js';

type DiagnosisCount = { code: FilingDiagnosis['statements'][Statement] } & Record<Statement, number>;

export function diagnosisReport(filings: ReadonlyArray<{ id: string; diagnosis: FilingDiagnosis | null }>) {
  const byCode = new Map<DiagnosisCount['code'], DiagnosisCount>();
  for (const { diagnosis } of filings) {
    if (!diagnosis) continue;
    for (const statement of DIAGNOSIS_STATEMENTS) {
      const code = diagnosis.statements[statement];
      const row = byCode.get(code) ?? { code, income: 0, balance: 0, cash_flow: 0 };
      row[statement]++;
      byCode.set(code, row);
    }
  }
  const counts = [...byCode.values()].sort((a, b) => a.code.localeCompare(b.code));
  const markdown = [
    '## Statement diagnosis',
    '',
    '| Code | Income | Balance | Cash flow |',
    '|---|---:|---:|---:|',
    ...counts.map(({ code, income, balance, cash_flow }) => `| ${code} | ${income} | ${balance} | ${cash_flow} |`),
    '',
    '| Filing | Income | Balance | Cash flow | Failure codes |',
    '|---|---|---|---|---|',
    ...filings.map(({ id, diagnosis }) => {
      const filing = id.replace(/\|/gu, '\\|').replace(/[\r\n]+/gu, ' ');
      if (!diagnosis) return `| ${filing} | — | — | — | Diagnosis unavailable |`;
      const { income, balance, cash_flow } = diagnosis.statements;
      return `| ${filing} | ${income} | ${balance} | ${cash_flow} | ${diagnosis.codes.join(', ') || '—'} |`;
    }),
    '',
  ].join('\n');
  return { counts, markdown };
}
