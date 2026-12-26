import { createRequire } from 'node:module';
import type { getDomain as TldtsGetDomain, getPublicSuffix as TldtsGetPublicSuffix } from 'tldts';

const requireFromHere = createRequire(import.meta.url);

type TldtsModule = {
  getDomain: typeof TldtsGetDomain;
  getPublicSuffix: typeof TldtsGetPublicSuffix;
};

let cachedTldts: TldtsModule | undefined;

function tldts(): TldtsModule {
  cachedTldts ??= requireFromHere('tldts') as TldtsModule;
  return cachedTldts;
}

export function getRegistrableDomain(
  url: string,
  options?: Parameters<typeof TldtsGetDomain>[1],
): ReturnType<typeof TldtsGetDomain> {
  return tldts().getDomain(url, options);
}

export function getDomainPublicSuffix(
  url: string,
  options?: Parameters<typeof TldtsGetPublicSuffix>[1],
): ReturnType<typeof TldtsGetPublicSuffix> {
  return tldts().getPublicSuffix(url, options);
}
