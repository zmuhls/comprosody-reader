import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Readability } from '@mozilla/readability';
import JSZip from 'jszip';
import { parseHTML } from 'linkedom';

export const MAX_DOC_CHARS = 400_000;

export class ExtractError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface Extracted {
  title: string;
  text: string;
}

/** Normalise whitespace: keep paragraph breaks, collapse everything else. */
export function cleanText(raw: string): string {
  return raw
    .replace(/\r\n?/gu, '\n')
    .replace(/[\t\f\v  ]+/gu, ' ')
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
    .slice(0, MAX_DOC_CHARS);
}

/** Text of an HTML fragment with block elements turned into paragraph breaks. */
export function htmlToText(html: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  document.querySelectorAll('script,style,noscript,svg,figure figcaption').forEach((n: Element) => n.remove());
  document.querySelectorAll('br').forEach((n: Element) => n.replaceWith('\n'));
  document
    .querySelectorAll('p,div,li,h1,h2,h3,h4,h5,h6,blockquote,pre,tr,section,article')
    .forEach((n: Element) => n.append('\n\n'));
  return cleanText(document.body.textContent || '');
}

// ---------- URL import (with a guard against reaching private networks) ----------

function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number) as [number, number];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = address.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
}

async function assertPublicUrl(url: URL): Promise<void> {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ExtractError(400, 'Only http(s) links can be imported');
  if (url.username || url.password) throw new ExtractError(400, 'Links with credentials are not allowed');
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((r) => r.address);
  if (addresses.length === 0) throw new ExtractError(400, 'That address could not be found');
  if (addresses.some(isPrivateAddress)) throw new ExtractError(400, 'That address is not public');
}

export async function extractFromUrl(raw: string): Promise<Extracted> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ExtractError(400, 'Not a valid link');
  }
  let res: Response | undefined;
  for (let hop = 0; hop < 5; hop += 1) {
    await assertPublicUrl(url);
    res = await fetch(url, {
      redirect: 'manual',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; comprosody-lite/0.1)', Accept: 'text/html,application/xhtml+xml,application/pdf' },
      signal: AbortSignal.timeout(20_000),
    }).catch(() => {
      throw new ExtractError(502, 'Could not fetch that page');
    });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      url = new URL(location, url);
      continue;
    }
    break;
  }
  if (!res || !res.ok) throw new ExtractError(502, `The page returned ${res?.status ?? 'no response'}`);
  const type = res.headers.get('content-type') || '';
  const length = Number(res.headers.get('content-length') || 0);
  if (length > 30 * 1024 * 1024) throw new ExtractError(413, 'That page is too large');
  const body = Buffer.from(await res.arrayBuffer());
  if (type.includes('application/pdf') || url.pathname.toLowerCase().endsWith('.pdf')) {
    return extractPdf(body, decodeURIComponent(url.pathname.split('/').pop() || 'PDF'));
  }
  if (!type.includes('html') && !type.includes('text/plain')) throw new ExtractError(415, 'That link is not a web page or PDF');
  if (type.includes('text/plain')) return { title: url.hostname, text: cleanText(body.toString('utf8')) };

  const { document } = parseHTML(body.toString('utf8'));
  const article = new Readability(document as unknown as Document).parse();
  if (!article?.content) throw new ExtractError(422, 'No readable article found on that page');
  const text = htmlToText(article.content);
  if (!text) throw new ExtractError(422, 'No readable article found on that page');
  return { title: (article.title || url.hostname).trim(), text };
}

// ---------- Files ----------

export async function extractPdf(data: Buffer, filename: string): Promise<Extracted> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  let pages: string[];
  try {
    const pdf = await getDocumentProxy(new Uint8Array(data));
    ({ text: pages } = await extractText(pdf, { mergePages: false }));
  } catch {
    throw new ExtractError(422, 'Could not read that PDF');
  }
  // PDF text arrives as hard-wrapped lines; rejoin lines inside a paragraph.
  const text = cleanText(
    pages
      .map((page) => page.replace(/-\n(?=\p{Ll})/gu, '').replace(/([^\n.!?:])\n(?=[^\n])/gu, '$1 '))
      .join('\n\n'),
  );
  if (!text) throw new ExtractError(422, 'That PDF has no text layer (scanned images are not supported)');
  return { title: filename.replace(/\.pdf$/iu, ''), text };
}

export async function extractEpub(data: Buffer, filename: string): Promise<Extracted> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    throw new ExtractError(422, 'Could not read that EPUB');
  }
  const container = await zip.file('META-INF/container.xml')?.async('string');
  const opfPath = container?.match(/full-path="([^"]+)"/u)?.[1];
  const opf = opfPath ? await zip.file(opfPath)?.async('string') : undefined;
  if (!opfPath || !opf) throw new ExtractError(422, 'That EPUB has no package file');
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const title = opf.match(/<dc:title[^>]*>([^<]+)<\/dc:title>/u)?.[1]?.trim();
  const manifest = new Map<string, string>();
  for (const m of opf.matchAll(/<item\b[^>]*>/gu)) {
    const id = m[0].match(/\bid="([^"]+)"/u)?.[1];
    const href = m[0].match(/\bhref="([^"]+)"/u)?.[1];
    if (id && href) manifest.set(id, href);
  }
  const parts: string[] = [];
  let total = 0;
  for (const m of opf.matchAll(/<itemref\b[^>]*\bidref="([^"]+)"/gu)) {
    const href = manifest.get(m[1] as string);
    if (!href) continue;
    const path = decodeURIComponent(base + href.split('#')[0]);
    const xhtml = await zip.file(path)?.async('string');
    if (!xhtml) continue;
    const bodyHtml = xhtml.match(/<body[^>]*>([\s\S]*)<\/body>/iu)?.[1] ?? xhtml;
    const text = htmlToText(bodyHtml);
    if (text) {
      parts.push(text);
      total += text.length;
      if (total > MAX_DOC_CHARS) break;
    }
  }
  const text = cleanText(parts.join('\n\n'));
  if (!text) throw new ExtractError(422, 'That EPUB has no readable text');
  return { title: title || filename.replace(/\.epub$/iu, ''), text };
}
