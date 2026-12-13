import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/extraction.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/extraction.js')>()),
  downloadDocument: vi.fn(),
}));

import { downloadDocument } from '../src/extraction.js';
import { processFinancialsTask } from '../src/financials/task.js';

const task = {
  id: 'task-1',
  leaseToken: 'lease',
  kind: 'financial_statement',
  sourceUrl: 'https://example.invalid/filing.pdf',
  context: { symbol: 'ABCD', reportType: 'quarterly', periodEnded: '2026-03-31', hints: [] },
} as unknown as Parameters<typeof processFinancialsTask>[0];

const download = (bytes: Buffer) => vi.mocked(downloadDocument).mockResolvedValue({ buffer: bytes } as never);

describe('a filing download that is not a readable PDF', () => {
  beforeEach(() => vi.mocked(downloadDocument).mockReset());

  it('is a retryable download failure when the portal sends an empty body', async () => {
    download(Buffer.alloc(0));
    const result = await processFinancialsTask(task);
    expect(result).toMatchObject({ outcome: 'failed', error: { code: 'download_failed' } });
  });

  it('stays a permanent unsupported type when the body is a web page', async () => {
    download(Buffer.from('<html>Not found</html>'));
    const result = await processFinancialsTask(task);
    expect(result).toMatchObject({ outcome: 'failed', error: { code: 'unsupported_type' } });
  });
});
