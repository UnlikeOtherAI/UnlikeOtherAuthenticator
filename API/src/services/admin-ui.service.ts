import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AppError } from '../utils/errors.js';
import { readStaticFileUnderRoot, type StaticAsset } from '../utils/static-file.js';

function repoRootFrom(metaUrl: string): string {
  const here = path.dirname(fileURLToPath(metaUrl));
  return path.resolve(here, '../../../');
}

function adminDistDirFrom(metaUrl: string): string {
  return path.join(repoRootFrom(metaUrl), 'Admin', 'dist');
}

let cachedIndexHtml: string | null = null;
let cachedIndexAssets: { iconHref: string; stylesheetHref: string; entryScriptHref: string; linkHeader: string } | null = null;

async function inlineAdminStylesheets(distDir: string, html: string): Promise<string> {
  const linkRe = /<link\s+[^>]*rel=["']stylesheet["'][^>]*href=["'](\/admin\/assets\/[^"']+\.css)["'][^>]*>/gi;
  const matches = [...html.matchAll(linkRe)];
  if (matches.length === 0) return html;

  let result = html;
  for (const match of matches) {
    const fullTag = match[0];
    const href = match[1];
    if (!href) continue;
    try {
      const rel = href.replace(/^\/admin\/+/, '');
      const css = await readFile(path.join(distDir, rel), 'utf8');
      const safeCss = css.replace(/<\/style/gi, '<\\/style');
      result = result.replace(fullTag, () => `<style>${safeCss}</style>`);
    } catch {
      // Keep the external stylesheet link if the CSS file is unavailable on disk.
    }
  }
  return result;
}

export async function readAdminIndexHtml(): Promise<string> {
  if (cachedIndexHtml) return cachedIndexHtml;
  const distDir = adminDistDirFrom(import.meta.url);
  const diskHtml = await readFile(path.join(distDir, 'index.html'), 'utf8');
  cachedIndexHtml = await inlineAdminStylesheets(distDir, diskHtml);
  return cachedIndexHtml;
}

export async function readAdminIndexAssetUrls(): Promise<{
  iconHref: string;
  stylesheetHref: string;
  entryScriptHref: string;
  linkHeader: string;
}> {
  if (cachedIndexAssets) return cachedIndexAssets;
  let html: string;
  try {
    html = await readAdminIndexHtml();
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (process.env.NODE_ENV !== 'production' && code === 'ENOENT') {
      return { iconHref: '', stylesheetHref: '', entryScriptHref: '', linkHeader: '' };
    }
    throw err;
  }
  const iconHref = html.match(/<link[^>]+rel="icon"[^>]+href="([^"]+)"/i)?.[1] ?? '';
  const stylesheetHref =
    html.match(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/i)?.[1] ?? '';
  const entryScriptHref =
    html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/i)?.[1] ?? '';
  const preloads: string[] = [];
  if (stylesheetHref) preloads.push(`<${stylesheetHref}>; rel=preload; as=style; crossorigin`);
  if (entryScriptHref) preloads.push(`<${entryScriptHref}>; rel=modulepreload; crossorigin`);
  cachedIndexAssets = {
    iconHref,
    stylesheetHref,
    entryScriptHref,
    linkHeader: preloads.join(', '),
  };
  return cachedIndexAssets;
}

export function isAdminStaticAssetPath(relativePath: string): boolean {
  return Boolean(path.extname(relativePath));
}

export async function readAdminUiAsset(params: {
  relativePath: string;
}): Promise<StaticAsset> {
  const distDir = adminDistDirFrom(import.meta.url);
  return readStaticFileUnderRoot({ rootDir: distDir, relativePath: params.relativePath });
}

/**
 * Like {@link readAdminUiAsset} but returns null when the path looks like an asset yet no such
 * file exists. This lets the `/admin/*` SPA route fall back to index.html for deep links whose
 * last path segment merely contains dots (e.g. a domain name like `api.example.com`), which
 * `path.extname` otherwise mistakes for a file extension. Path-traversal and other errors still
 * propagate.
 */
export async function readAdminUiAssetIfExists(params: {
  relativePath: string;
}): Promise<StaticAsset | null> {
  try {
    return await readAdminUiAsset(params);
  } catch (err) {
    if (err instanceof AppError && err.statusCode === 404) return null;
    throw err;
  }
}
