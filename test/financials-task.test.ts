import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/extraction.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/extraction.js')>()),
  downloadDocument: vi.fn(),
}));

import { downloadDocument } from '../src/extraction.js';
import { downloadFiling, processFinancialsTask } from '../src/financials/task.js';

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

describe('a filing the financials portal does not hand over', () => {
  const portal = 'https://financials.psx.com.pk/lib/DownloadPDF.php?id=285640';
  const twin = 'https://dps.psx.com.pk/download/document/285640.pdf';
  const whole = Buffer.from('%PDF-1.5 pages startxref 116 %%EOF');
  const serve = (files: Record<string, Buffer | Error>) =>
    vi.mocked(downloadDocument).mockImplementation(async (url: string) => {
      const file = files[url];
      if (file instanceof Error || !file) throw file ?? new Error(`unexpected request: ${url}`);
      return { buffer: file, contentType: null };
    });
  beforeEach(() => {
    vi.mocked(downloadDocument).mockReset();
  });

  it.each([
    ['an empty body', Buffer.alloc(0)],
    ['a line saying the file is missing', Buffer.from('Requested File does not exist')],
    ['a PDF cut short', Buffer.concat([Buffer.from('%PDF-1.7 pages'), Buffer.alloc(5000)])],
    ['a server error', new Error('HTTP 502')],
  ])('is read from the data portal after %s', async (_case, body) => {
    serve({ [portal]: body, [twin]: whole });
    expect((await downloadFiling(portal)).equals(whole)).toBe(true);
  });

  it('is not asked for twice when the first copy is whole', async () => {
    serve({ [portal]: whole });
    expect((await downloadFiling(portal)).equals(whole)).toBe(true);
  });

  it('is a download to retry when neither site has it', async () => {
    const missing = Buffer.from('Requested File does not exist');
    serve({ [portal]: missing, [twin]: missing });
    await expect(downloadFiling(portal)).rejects.toMatchObject({ code: 'download_failed' });
  });

  it('says what each site answered when neither gives it', async () => {
    serve({ [portal]: Buffer.alloc(0), [twin]: new Error('download failed with HTTP 429') });
    await expect(downloadFiling(portal)).rejects.toMatchObject({ code: 'download_failed', message: expect.stringMatching(/no file for this filing.*HTTP 429/u) });
  });

  it('is the shortened copy when the other site has nothing better', async () => {
    const short = Buffer.from('%PDF-1.7 pages');
    serve({ [portal]: short, [twin]: Buffer.alloc(0) });
    expect((await downloadFiling(portal)).equals(short)).toBe(true);
  });
});
