import { DocumentExtractionError } from './errors.js';

/**
 * The only hosts a document may be downloaded from. The ingest API applies the same allowlist
 * before handing a task out; this is the second, independent check, so a bad task row can never
 * turn the runner into a fetcher of arbitrary URLs.
 */
export const ALLOWED_DOCUMENT_HOSTS: ReadonlySet<string> = new Set([
  'financials.psx.com.pk',
  'dps.psx.com.pk',
  // Public market documents (`market_document` tasks): OGRA price publications, PCGA cotton arrivals,
  // SBP credit data.
  'www.ogra.org.pk',
  'www.pcga.org',
  'www.sbp.org.pk',
  // Fund companies' own monthly reports.
  'hblasset.com',
  'jsil.com',
  'alhabibfunds.com',
  'luckyinvestments.com.pk',
  'www.akdinvestment.com',
  'www.atlasfunds.com.pk',
  'www.pqamcl.com',
  'www.ublfunds.com.pk',
]);

/** The PSX hosts keep the request headers they have always been fetched with. */
const PSX_HOSTS: ReadonlySet<string> = new Set(['financials.psx.com.pk', 'dps.psx.com.pk']);

const MAX_REDIRECTS = 3;
const HEADER_TIMEOUT_MS = 30_000;
const RETRIES = 3;

/** Hosts added for market documents are fetched under an honest, identifiable user agent. */
const HONEST_HEADERS = {
  'user-agent': 'CapitalistExtractor/1.0 (+https://github.com/iali79/data-ingestion)',
  accept: 'application/pdf,application/vnd.ms-excel,*/*',
};

const HEADERS = {
  'user-agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  accept: 'application/pdf,text/html,text/plain,*/*',
};

/** A public DNS name: no address, no port, nothing that resolves inside a network. */
const PUBLIC_HOST = /^(?=.{4,253}$)(?!.*\.(local|localhost|internal|lan|home|corp|test)$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

/**
 * `siteHost` is the listed company's own site, named by the API for a report published there and
 * nowhere else; it opens that site for that one task.
 */
export function assertAllowedDocumentUrl(raw: string, siteHost: string | null = null): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DocumentExtractionError('host_not_allowed', 'document URL is not a valid URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !(ALLOWED_DOCUMENT_HOSTS.has(url.hostname) || isOnSite(url.hostname, siteHost))) {
    throw new DocumentExtractionError('host_not_allowed', `document host is not on the allowlist`);
  }
  return url;
}

const isOnSite = (host: string, siteHost: string | null): boolean =>
  siteHost !== null && PUBLIC_HOST.test(siteHost) && (host === siteHost || host.endsWith(`.${siteHost}`));

/**
 * GET a document, following redirects by hand so every hop is re-checked against the allowlist
 * (`redirect: 'follow'` would let an allowed URL bounce anywhere). Retries only transport errors
 * and 408/429/5xx -- any other 4xx means the request itself is wrong.
 */
export async function fetchDocument(raw: string, siteHost: string | null = null): Promise<Response> {
  let url = assertAllowedDocumentUrl(raw, siteHost);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetchWithRetry(url);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new DocumentExtractionError('download_failed', `redirect without a location`);
      url = assertAllowedDocumentUrl(new URL(location, url).toString(), siteHost);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new DocumentExtractionError('download_failed', `download failed with HTTP ${response.status}`);
    }
    return response;
  }
  throw new DocumentExtractionError('download_failed', `more than ${MAX_REDIRECTS} redirects`);
}

async function fetchWithRetry(url: URL): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEADER_TIMEOUT_MS);
    try {
      const response = await fetch(url, { headers: PSX_HOSTS.has(url.hostname) ? HEADERS : HONEST_HEADERS, redirect: 'manual', signal: controller.signal });
      if (!isRetryable(response.status) || attempt === RETRIES) return response;
      await response.body?.cancel();
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
      if (attempt === RETRIES) break;
    } finally {
      clearTimeout(timer);
    }
    await sleep(backoffMs(attempt));
  }
  throw new DocumentExtractionError('download_failed', `download failed: ${describe(lastError)}`);
}

function isRetryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function backoffMs(attempt: number): number {
  return Math.min(30_000, 1_000 * 2 ** attempt) + Math.floor(Math.random() * 500);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'timed out';
    // fetch says only "fetch failed"; whether the connection was refused, reset or timed out is in its cause.
    const code = (error.cause as { code?: unknown } | undefined)?.code;
    return `${error.message}${typeof code === 'string' ? ` (${code})` : ''}`.slice(0, 200);
  }
  return 'unknown error';
}
