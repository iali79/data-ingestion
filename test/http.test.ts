import { afterEach, expect, it, vi } from 'vitest';
import { fetchDocument } from '../src/http.js';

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
