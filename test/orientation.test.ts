import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readableWords } from '../src/pipeline/analyse.js';
import { encodePng, parseOrientation, parsePgm, rotateGray, topOf, type Gray } from '../src/pipeline/orientation.js';

const osd = (rotate: number, confidence: number) =>
  `Page number: 0\nOrientation in degrees: ${(360 - rotate) % 360}\nRotate: ${rotate}\nOrientation confidence: ${confidence}\nScript: Latin\nScript confidence: 2.49\n`;

// 3 pixels wide, 2 tall:  1 2 3 / 4 5 6
const image: Gray = { width: 3, height: 2, data: Buffer.from([1, 2, 3, 4, 5, 6]) };
const rows = (gray: Gray) => Array.from({ length: gray.height }, (_, y) => [...gray.data.subarray(y * gray.width, (y + 1) * gray.width)]);

describe('page orientation (rule P7)', () => {
  it('reads the turn Tesseract is sure of, and nothing when it is not', () => {
    expect(parseOrientation(osd(90, 16.95))).toBe(90);
    expect(parseOrientation(osd(180, 12.5))).toBe(180);
    expect(parseOrientation(osd(270, 3))).toBe(270);
    expect(parseOrientation(osd(0, 12.96))).toBe(0);
    // A guess: the detection ran on too little text.
    expect(parseOrientation(osd(90, 1.2))).toBeNull();
    expect(parseOrientation('')).toBeNull();
    expect(parseOrientation('Warning. Invalid resolution 0 dpi. Using 70 instead.\nError during processing.')).toBeNull();
  });

  it('turns a bitmap clockwise', () => {
    expect(rows(rotateGray(image, 90))).toEqual([[4, 1], [5, 2], [6, 3]]);
    expect(rows(rotateGray(image, 180))).toEqual([[6, 5, 4], [3, 2, 1]]);
    expect(rows(rotateGray(image, 270))).toEqual([[3, 6], [2, 5], [1, 4]]);
    expect(rotateGray(image, 0)).toBe(image);
    expect(rotateGray(image, 90)).toMatchObject({ width: 2, height: 3 });
  });

  it('turning four times in quarters gives the page back', () => {
    let turned = image;
    for (let quarter = 0; quarter < 4; quarter++) turned = rotateGray(turned, 90);
    expect(rows(turned)).toEqual(rows(image));
  });

  it('cuts the top share of a bitmap, rounding the height up', () => {
    const cut = topOf({ width: 3, height: 4, data: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) }, 0.35);
    expect(rows(cut)).toEqual([[1, 2, 3], [4, 5, 6]]);
  });

  it('reads the bitmap poppler writes', () => {
    const pgm = Buffer.concat([Buffer.from('P5\n3 2\n255\n', 'latin1'), Buffer.from([1, 2, 3, 4, 5, 6])]);
    expect(rows(parsePgm(pgm))).toEqual([[1, 2, 3], [4, 5, 6]]);
    expect(() => parsePgm(Buffer.from('P6\n1 1\n255\nabc'))).toThrow();
    expect(() => parsePgm(Buffer.concat([Buffer.from('P5\n3 2\n255\n', 'latin1'), Buffer.from([1, 2])]))).toThrow(/truncated/u);
  });

  it('writes a grayscale PNG a reader can decode: signature, size, filtered rows', () => {
    const png = encodePng(image);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.readUInt32BE(16)).toBe(3);
    expect(png.readUInt32BE(20)).toBe(2);
    expect([png[24], png[25]]).toEqual([8, 0]);
    const idat = png.indexOf('IDAT', 8, 'latin1');
    const length = png.readUInt32BE(idat - 4);
    // Each row: filter byte 0, then the pixels.
    expect([...inflateSync(png.subarray(idat + 4, idat + 4 + length))]).toEqual([0, 1, 2, 3, 0, 4, 5, 6]);
    expect(png.subarray(-8, -4).toString('latin1')).toBe('IEND');
  });

  it('tells an upright strip from noise by its words', () => {
    expect(readableWords('ADAM SUGAR MILLS LIMITED\nCONDENSED INTERIM STATEMENT OF FINANCIAL POSITION\nAS AT SEPTEMBER 30, 2025')).toBe(10);
    expect(readableWords('lI, ,.. ~ eEeE Tt ;; |||| xqz7 Zv_y')).toBe(0);
  });
});
