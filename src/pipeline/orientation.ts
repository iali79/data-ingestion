import { readFile, rm, writeFile } from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';
import { runCommand } from '../extraction.js';

/**
 * Scanned pages arrive sideways or upside down (a landscape page scanned as a portrait one). OCR of
 * such a page reads noise, so no title is found and the statement is lost (rule P7). Tesseract's
 * orientation detection (`--psm 0`) needs a page image of about 300 dpi; at 150 dpi it reports
 * nothing. A rotated page is rendered upright once and every later stage reads that image.
 */
export type Rotation = 0 | 90 | 180 | 270;

/** Tesseract's own scale: below this the detection is a guess (a clean sideways page scores 15 or more). */
const MIN_CONFIDENCE = 3;
const DETECT_DPI = 300;

/** The turn clockwise that makes the page upright, from `tesseract --psm 0` output; null when it is not sure. */
export function parseOrientation(output: string): Rotation | null {
  const rotate = /^Rotate:\s*(\d+)/mu.exec(output)?.[1];
  const confidence = Number(/^Orientation confidence:\s*([\d.]+)/mu.exec(output)?.[1]);
  if (rotate === undefined || !(confidence >= MIN_CONFIDENCE)) return null;
  const turn = Number(rotate);
  return turn === 0 || turn === 90 || turn === 180 || turn === 270 ? turn : null;
}

/** A grayscale bitmap (the PGM pdftoppm writes with -gray): rows of bytes, white 255. */
export interface Gray {
  width: number;
  height: number;
  data: Buffer;
}

export function parsePgm(buffer: Buffer): Gray {
  // "P5\n<width> <height>\n<max>\n" then the bytes; comments are not written by poppler.
  const header = /^P5\s+(\d+)\s+(\d+)\s+255\s/u.exec(buffer.subarray(0, 40).toString('latin1'));
  if (!header) throw new Error('not an 8-bit binary PGM');
  const [width, height] = [Number(header[1]), Number(header[2])];
  const data = buffer.subarray(header[0].length, header[0].length + width * height);
  if (data.length !== width * height) throw new Error('truncated PGM');
  return { width, height, data };
}

/** The image turned clockwise by `degrees`. */
export function rotateGray(image: Gray, degrees: Rotation): Gray {
  if (degrees === 0) return image;
  const { width, height, data } = image;
  const swap = degrees !== 180;
  const out = Buffer.alloc(data.length);
  const outWidth = swap ? height : width;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Where pixel (x, y) lands after a clockwise turn.
      const [nx, ny] = degrees === 90 ? [height - 1 - y, x] : degrees === 180 ? [width - 1 - x, height - 1 - y] : [y, width - 1 - x];
      out[ny * outWidth + nx] = data[y * width + x]!;
    }
  }
  return { width: outWidth, height: swap ? width : height, data: out };
}

/** The top `share` of the image's height. */
export function topOf(image: Gray, share: number): Gray {
  const height = Math.max(1, Math.ceil(image.height * share));
  return { width: image.width, height, data: image.data.subarray(0, height * image.width) };
}

/** An 8-bit grayscale PNG, which tesseract and the table model both read. */
export function encodePng(image: Gray): Buffer {
  const chunk = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(image.width, 0);
  ihdr.writeUInt32BE(image.height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const rows = Buffer.alloc((image.width + 1) * image.height);
  for (let y = 0; y < image.height; y++) image.data.copy(rows, y * (image.width + 1) + 1, y * image.width, (y + 1) * image.width);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * One page of the filing as a PNG at `dpi`, upright: rendered, turned by `rotation`, and cut to its
 * top `share` when asked. An upright page without a cut is rendered by poppler straight to PNG.
 */
export async function renderUpright(pdf: string, pageNumber: number, dpi: number, rotation: Rotation, prefix: string, share = 1): Promise<string> {
  const page = ['-f', String(pageNumber), '-l', String(pageNumber), '-r', String(dpi), '-gray', '-singlefile'];
  if (rotation === 0 && share === 1) {
    await runCommand('pdftoppm', [...page, '-png', pdf, prefix]);
    return `${prefix}.png`;
  }
  await runCommand('pdftoppm', [...page, pdf, prefix]);
  const raw = `${prefix}.pgm`;
  try {
    const turned = rotateGray(parsePgm(await readFile(raw)), rotation);
    await writeFile(`${prefix}.png`, encodePng(share < 1 ? topOf(turned, share) : turned));
  } finally {
    await rm(raw, { force: true });
  }
  return `${prefix}.png`;
}

/** The turn that makes a scanned page upright; null when Tesseract is unsure or cannot tell (no OSD data, too little text). */
export async function detectRotation(pdf: string, pageNumber: number, prefix: string): Promise<Rotation | null> {
  const image = await renderUpright(pdf, pageNumber, DETECT_DPI, 0, prefix);
  try {
    const { stdout } = await runCommand('tesseract', [image, 'stdout', '--psm', '0'], 60_000, { OMP_THREAD_LIMIT: '1' });
    return parseOrientation(stdout);
  } catch {
    return null;
  } finally {
    await rm(image, { force: true });
  }
}
