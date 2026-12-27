import { readFile } from 'node:fs/promises';
import type { PDFDocument } from 'pdf-lib';

type PdfLibModule = typeof import('pdf-lib');
type FontkitPlugin = Parameters<PDFDocument['registerFontkit']>[0];

let pdfLibPromise: Promise<PdfLibModule> | undefined;
let fontkitPromise: Promise<FontkitPlugin> | undefined;

const REGULAR_FONT_URL = new URL('../../../assets/fonts/DejaVuSans.ttf', import.meta.url);
const BOLD_FONT_URL = new URL('../../../assets/fonts/DejaVuSans-Bold.ttf', import.meta.url);

let regularFontPromise: Promise<Buffer> | undefined;
let boldFontPromise: Promise<Buffer> | undefined;

export function loadPdfLib(): Promise<PdfLibModule> {
  pdfLibPromise ??= import('pdf-lib');
  return pdfLibPromise;
}

export function loadFontkit(): Promise<FontkitPlugin> {
  fontkitPromise ??= import('@pdf-lib/fontkit').then((mod) => {
    const resolved = (mod as unknown as { default?: FontkitPlugin }).default ?? (mod as unknown as FontkitPlugin);
    return resolved;
  });
  return fontkitPromise;
}

export function loadDejaVuFontBytes(): Promise<[Buffer, Buffer]> {
  regularFontPromise ??= readFile(REGULAR_FONT_URL);
  boldFontPromise ??= readFile(BOLD_FONT_URL);
  return Promise.all([regularFontPromise, boldFontPromise]);
}
