import { readFileSync } from 'node:fs';
import { normaliseProduct, type NormalisedProduct } from './normalise.js';

/** Reads a products/list response file (the pack's provider-products.json). */
export function loadCatalogueFile(path = 'provider-products.json'): unknown[] {
  const body = JSON.parse(readFileSync(path, 'utf8')) as { code?: string; data?: { list?: unknown[] } };
  if (body.code !== undefined && body.code !== '0000') throw new Error(`catalogue response code ${body.code}`);
  const list = body.data?.list;
  if (!Array.isArray(list)) throw new Error('catalogue file has no data.list');
  return list;
}

export function loadNormalisedCatalogue(path?: string): NormalisedProduct[] {
  return loadCatalogueFile(path).map(normaliseProduct);
}
