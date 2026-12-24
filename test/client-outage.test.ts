import { afterEach, expect, it, vi } from 'vitest';
import { IngestClient } from '../src/client.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('waits out a site restart of three minutes', async () => {
  vi.useFakeTimers();
  vi.stubEnv('GITHUB_ACTIONS', '');
  vi.stubEnv('INGEST_DEV_TOKEN', 'local');
  const back = Date.now() + 180_000;
  vi.stubGlobal('fetch', async () => (Date.now() < back ? new Response('', { status: 504 }) : Response.json({ data: { task: null } })));
  const claim = new IngestClient('https://site.test', 'audience').claim(['financial_statement']);
  await Promise.all([expect(claim).resolves.toBeNull(), vi.advanceTimersByTimeAsync(400_000)]);
});
