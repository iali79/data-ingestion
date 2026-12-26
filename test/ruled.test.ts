import { describe, expect, it } from 'vitest';
import { CELL, cellSheet, cellText, enlarge, eraseRules, formFigure, readPgm, writePgm, type GreyImage } from '../src/ruled.js';

/** "8" and "6" of the e-form at its own size, drawn as the form draws them. */
const EIGHT = ['.#####.', '##...##', '#.....#', '##...##', '..###..', '##...##', '#.....#', '#.....#', '##...##', '.#####.'];
const SIX = ['..####.', '.##...#', '##.....', '#......', '#.####.', '##...##', '#.....#', '#.....#', '.#...##', '..####.'];

function blank(width: number, height: number): GreyImage {
  return { width, height, data: new Uint8Array(width * height).fill(255) };
}

function draw(image: GreyImage, shape: string[], left: number, top: number): void {
  shape.forEach((line, y) => [...line].forEach((mark, x) => mark === '#' && (image.data[(top + y) * image.width + left + x] = 0)));
}

/** A table of two rows and three columns, 60 pixels a column and 30 a row, its right border light grey as the form draws it. */
function table(): GreyImage {
  const image = blank(220, 90);
  for (const y of [10, 40, 70]) for (let x = 10; x <= 190; x += 1) image.data[y * 220 + x] = 0;
  for (const x of [10, 70, 130, 190]) for (let y = 10; y <= 70; y += 1) image.data[y * 220 + x] = x === 190 ? 200 : 0;
  return image;
}

describe('a ruled table', () => {
  it('gives its rows and column edges, the light outer border included', () => {
    const { rows } = eraseRules(table(), 1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ top: 10, bottom: 40, edges: [10, 70, 130, 190] });
    expect(rows[1]).toEqual({ top: 40, bottom: 70, edges: [10, 70, 130, 190] });
  });

  it('counts a row under a doubled rule once', () => {
    const image = table();
    for (let x = 10; x <= 190; x += 1) image.data[46 * 220 + x] = 0;
    expect(eraseRules(image, 1).rows.map((row) => row.bottom)).toEqual([40, 70]);
  });

  it('is painted out while the figures touching it stay', () => {
    const image = table();
    draw(image, EIGHT, 74, 20);
    const { image: clean } = eraseRules(image, 1);
    expect(clean.data[25 * 220 + 70]).toBe(255);
    const dark = clean.data.reduce((n, v) => n + (v < 128 ? 1 : 0), 0);
    expect(dark).toBe(EIGHT.join('').replaceAll('.', '').length);
  });

  it('reads an eight as an eight and a six as a six by their pixels', () => {
    const image = table();
    draw(image, EIGHT, 74, 20);
    draw(image, SIX, 134, 20);
    const { image: clean, rows } = eraseRules(image, 1);
    const { sheet, cells } = cellSheet(clean, rows, 1);
    expect(cells.slice(0, 3).map((cell) => formFigure(sheet, cell))).toEqual([null, '8', '6']);
  });

  it('answers nothing for a cell with a shape that is not a figure', () => {
    const image = table();
    draw(image, EIGHT, 74, 20);
    draw(image, ['###', '#.#', '###'], 90, 24);
    const { image: clean, rows } = eraseRules(image, 1);
    const { sheet, cells } = cellSheet(clean, rows, 1);
    expect(formFigure(sheet, cells[1]!)).toBeNull();
  });

  it('finds no table in a page without rules', () => {
    const image = blank(220, 90);
    draw(image, EIGHT, 74, 20);
    expect(eraseRules(image, 1).rows).toEqual([]);
  });
});

it('puts the words of a cell back in reading order', () => {
  const cell = { row: 0, left: 0, right: 100, top: 0, bottom: 60 };
  const word = (text: string, left: number, top: number) => ({ text, left, top, width: 20, height: 10 });
  expect(cellText(cell, [word('Ali', 30, 6), word('(Director)', 2, 25), word('Sample', 2, 5), word('elsewhere', 300, 5)], 0)).toBe('Sample Ali (Director)');
  expect(CELL).not.toBe('|');
});

it('keeps a picture through a PGM file, and refuses a cut-off one', () => {
  const image = table();
  const file = writePgm(image);
  expect(readPgm(file)).toEqual(image);
  expect(() => readPgm(file.subarray(0, file.length - 5))).toThrow('truncated');
});

it('enlarges without moving what is drawn', () => {
  const image = blank(10, 10);
  for (let y = 4; y < 7; y += 1) for (let x = 4; x < 7; x += 1) image.data[y * 10 + x] = 0;
  const big = enlarge(image, 3);
  expect([big.width, big.height]).toEqual([30, 30]);
  expect(big.data[16 * 30 + 16]).toBe(0);
  expect(big.data[3 * 30 + 3]).toBe(255);
});
