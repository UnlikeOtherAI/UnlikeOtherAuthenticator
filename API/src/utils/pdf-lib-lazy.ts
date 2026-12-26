import { readFile } from 'node:fs/promises';

type PdfLibModule = typeof import('pdf-lib');
type FontkitModule = typeof import('@pdf-lib/fontkit');

let pdfLibPromise: Promise<PdfLibModule> | undefined;
let fontkitPromise: Promise<FontkitModule['default']> | undefined;

const REGULAR_FONT_URL = new URL('../../../assets/fonts/DejaVuSans.ttf', import.meta.url);
const BOLD_FONT_URL = new URL('../../../assets/fonts/DejaVuSans-Bold.ttf', import.meta.url);

let regularFontPromise: Promise<Buffer> | undefined;
let boldFontPromise: Promise<Buffer> | undefined;

export function loadPdfLib(): Promise<PdfLibModule> {
  pdfLibPromise ??= import('pdf-lib');
  return pdfLibPromise;
}

export function loadFontkit(): Promise<FontkitModule['default']> {
  fontkitPromise ??= import('@pdf-lib/fontkit').then((mod) => mod.default);
  return fontkitPromise;
}

export function loadDejaVuFontBytes(): Promise<[Buffer, Buffer]> {
  regularFontPromise ??= readFile(REGULAR_FONT_URL);
  boldFontPromise ??= readFile(BOLD_FONT_URL);
  return Promise.all([regularFontPromise, boldFontPromise]);
}
