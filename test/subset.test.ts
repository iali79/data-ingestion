import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentAnalysis } from '../src/pipeline/analyse.js';

vi.mock('../src/extraction.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/extraction.js')>()), runCommand: vi.fn() }));
import { runCommand } from '../src/extraction.js';
import { subsetPages } from '../src/pipeline/subset.js';

const run = vi.mocked(runCommand);
const analysis = { pageCount: 2, ms: 0, pages: [1, 2].map((pageNumber) => ({ pageNumber, kind: 'native' })) } as unknown as DocumentAnalysis;
const done = { stdout: '', stderr: '' } as Awaited<ReturnType<typeof runCommand>>;

describe('cutting pages out of a filing', () => {
  beforeEach(() => run.mockReset());

  const cut = async (failure: string) => {
    let printed = 0;
    run.mockImplementation(async (command, args) => {
      if (command === 'pdftocairo') {
        printed++;
        await writeFile(args.at(-1)!, '');
      }
      if (command === 'pdfunite' && printed < 2) throw new Error(failure);
      return done;
    });
    const dir = await mkdtemp(path.join(tmpdir(), 'subset-'));
    return subsetPages('filing.pdf', analysis, [1, 2], dir);
  };

  it('prints the pages of a restricted filing to new files, which join', async () => {
    const subset = await cut("pdfunite exited 255: Unimplemented Feature: Could not merge encrypted files ('native-1.pdf')");
    expect(subset.nativePages).toEqual([1, 2]);
    expect(subset.nativePdf).toMatch(/native\.pdf$/u);
  });

  it('reports any other failure', async () => {
    await expect(cut('pdfunite exited 1: No space left on device')).rejects.toThrow('No space left');
  });
});
