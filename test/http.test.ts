import { afterEach, expect, it, vi } from 'vitest';
import { assertAllowedDocumentUrl, fetchDocument } from '../src/http.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('says why a connection failed, not only that it did', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('read'), { code: 'ECONNRESET' }) });
  });
  const failed = expect(fetchDocument('https://dps.psx.com.pk/download/document/1.pdf')).rejects.toMatchObject({ code: 'download_failed', message: expect.stringContaining('ECONNRESET') });
  await vi.runAllTimersAsync();
  await failed;
});

it("opens a company's own site for its own task only", () => {
  const ok = (url: string, site: string | null) => {
    try { return Boolean(assertAllowedDocumentUrl(url, site)); } catch { return false; }
  };
  expect(ok('https://www.example.com.pk/pattern.pdf', 'example.com.pk')).toBe(true);
  expect(ok('https://www.example.com.pk/pattern.pdf', null)).toBe(false);
  expect(ok('https://notexample.com.pk/pattern.pdf', 'example.com.pk')).toBe(false);
  expect(ok('http://example.com.pk/pattern.pdf', 'example.com.pk')).toBe(false);
  expect(ok('https://example.com.pk:8443/pattern.pdf', 'example.com.pk')).toBe(false);
  expect(ok('https://169.254.169.254/latest', '169.254.169.254')).toBe(false);
  expect(ok('https://localhost/a.pdf', 'localhost')).toBe(false);
  expect(ok('https://metadata.google.internal/a.pdf', 'metadata.google.internal')).toBe(false);
});
