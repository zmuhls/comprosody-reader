import { posix } from 'node:path';
import { Readability } from '@mozilla/readability';
import JSZip from 'jszip';
import { parseHTML } from 'linkedom';
import { NetError, safeGet } from './net.ts';

/** About 330,000 words, or a day and a half of audio. Longer texts are cut at a paragraph. */
export const MAX_DOC_CHARS = 2_000_000;
const MAX_EPUB_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_EPUB_SPINE_ITEMS = 3000;

export class ExtractError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ExtractError';
    this.status = status;
  }
}

export interface Extracted {
  title: string;
  text: string;
}

/** Normalise text for reading aloud: keep paragraph breaks, collapse the rest. */
export function cleanText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/\r\n?/gu, '\n')
    .replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/gu, '') // soft hyphens and zero-width marks
    .replace(/[^\S\n]+/gu, ' ') // every kind of horizontal space
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/gu, '') // stray control characters
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

/** Cut an over-long text at a paragraph (or word) boundary and say so. */
export function capText(text: string, max = MAX_DOC_CHARS): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  let cut = text.lastIndexOf('\n\n', max);
  if (cut < max * 0.9) cut = text.lastIndexOf(' ', max);
  if (cut < max * 0.9) cut = max;
  let kept = text.slice(0, cut);
  const last = kept.charCodeAt(kept.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1); // half of a surrogate pair
  return { text: kept.trimEnd(), truncated: true };
}

/**
 * Plain text is often wrapped at a fixed column (Project Gutenberg, old
 * e-mails). Read aloud, each of those line ends becomes a pause mid-sentence.
 * A text counts as wrapped when nearly every line ends exactly where the next
 * word would no longer fit; only those line ends are joined, so short lines
 * (lists, verse, headings) keep their breaks.
 */
export function unwrapHardWrapped(text: string): string {
  const lines = text.split('\n');
  const lengths = lines.map((l) => l.length).filter((n) => n > 0).sort((a, b) => a - b);
  if (lengths.length < 20) return text;
  const width = lengths[Math.floor(lengths.length * 0.98)] as number;
  if (width < 40 || width > 100) return text;
  const wouldNotFit = (i: number): boolean => {
    const next = (lines[i + 1] as string).trimStart();
    const firstWord = next.slice(0, next.search(/\s|$/u));
    return (lines[i] as string).length + 1 + firstWord.length > width;
  };
  let pairs = 0;
  let wrapped = 0;
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!lines[i] || !lines[i + 1]) continue;
    pairs += 1;
    if (wouldNotFit(i)) wrapped += 1;
  }
  if (pairs < 15 || wrapped / pairs < 0.8) return text;
  let out = lines[0] as string;
  for (let i = 0; i < lines.length - 1; i += 1) {
    const joinable = lines[i] && lines[i + 1] && wouldNotFit(i);
    out += (joinable ? ' ' : '\n') + (lines[i + 1] as string);
  }
  return out;
}

/** Decode bytes to text using a declared charset, a BOM, or UTF-8. */
export function decodeBody(body: Buffer, contentType = ''): string {
  let charset = /charset\s*=\s*["']?([\w.:-]+)/iu.exec(contentType)?.[1];
  if (body[0] === 0xff && body[1] === 0xfe) charset = 'utf-16le';
  else if (body[0] === 0xfe && body[1] === 0xff) charset = 'utf-16be';
  else if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) charset = 'utf-8';
  if (!charset) {
    const head = body.subarray(0, 4096).toString('latin1');
    charset = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/iu.exec(head)?.[1] ?? /<\?xml[^>]+encoding\s*=\s*["']([\w.:-]+)/iu.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset || 'utf-8').decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

const PARA = '\u0001';
const LINE = '\u0002';
const BLOCKS = 'p,div,li,ul,ol,h1,h2,h3,h4,h5,h6,blockquote,pre,table,tr,section,article,header,footer,aside,main,dl,dt,dd,figure,hr,address';

/**
 * Text of an HTML fragment. Block elements become paragraph breaks, <br>
 * becomes a line break, and every other run of whitespace (including line
 * breaks in the source, which mean nothing in HTML) becomes one space.
 */
export function htmlToText(html: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${html.replace(/[\u0001\u0002]/gu, '')}</body></html>`);
  document
    .querySelectorAll('script,style,noscript,template,svg,math,iframe,form,button,figure figcaption,[aria-hidden="true"],.mw-editsection')
    .forEach((n: Element) => n.remove());
  // Footnote markers such as [3] are noise when read aloud.
  document.querySelectorAll('sup').forEach((n: Element) => {
    if (/^\s*\[?\s*(\d{1,3}|[a-z])\s*\]?\s*$/iu.test(n.textContent || '')) n.remove();
  });
  document.querySelectorAll('pre').forEach((n: Element) => {
    n.textContent = (n.textContent || '').replace(/\n/gu, LINE);
  });
  document.querySelectorAll('br').forEach((n: Element) => n.replaceWith(LINE));
  document.querySelectorAll('td,th').forEach((n: Element) => n.append(' '));
  document.querySelectorAll(BLOCKS).forEach((n: Element) => {
    n.prepend(PARA);
    n.append(PARA);
  });
  const text = (document.body.textContent || '')
    .replace(/\s+/gu, ' ')
    .replace(/ ?\u0002 ?/gu, '\n')
    .replace(/[ \n]*\u0001[ \n\u0001]*/gu, '\n\n')
    .replace(/\[\s*(edit|\d{1,3}|citation needed)\s*\]/giu, '') // wiki edit links and citation marks
    .replace(/\{\d{1,4}\}/gu, '') // page markers in transcribed books
    .replace(/\(\s*[,;]?\s*\)/gu, '') // parentheses emptied by the removals above
    .replace(/ +([,.;:!?])/gu, '$1');
  return cleanText(text);
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/gu, '&').replace(/&lt;/gu, '<').replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"').replace(/&#0*39;|&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_m, n: string) => String.fromCodePoint(Number(n)));
}

// ---------- URL import ----------

function fromNetError(error: unknown): ExtractError {
  if (!(error instanceof NetError)) return new ExtractError(502, 'Could not fetch that page');
  switch (error.code) {
    case 'blocked': return new ExtractError(400, 'That address is not public');
    case 'bad_url': return new ExtractError(400, error.message);
    case 'too_large': return new ExtractError(413, 'That page is too large');
    case 'timeout': return new ExtractError(504, 'That page took too long to respond');
    case 'redirects': return new ExtractError(502, 'That page redirected too many times');
    default: return new ExtractError(502, error.message === 'That address could not be found' ? error.message : 'Could not fetch that page');
  }
}

export function extractHtml(html: string, fallbackTitle: string): Extracted {
  const { document } = parseHTML(html);
  const oneLine = (value: string | null | undefined) => cleanText(value ?? '').replace(/\n+/gu, ' ').slice(0, 300);
  const pageTitle = oneLine(document.title);
  // The page's own headline is a better title than <title>, which usually
  // carries the site name too. Read it before the extractor rewrites the page.
  const h1 = oneLine(document.querySelector('h1')?.textContent);
  let article: { title?: string | null; content?: string | null } | null = null;
  try {
    article = new Readability(document as unknown as Document).parse();
  } catch {
    article = null; // malformed pages fall through to the whole-body text
  }
  let text = article?.content ? htmlToText(article.content) : '';
  if (text.length < 200) {
    // Not article-shaped (a plain document, a short note, a bare fragment):
    // read everything on the page.
    const body = parseHTML(html).document.body;
    const whole = htmlToText(body?.innerHTML || html);
    if (whole.length > text.length) text = whole;
  }
  if (!text) throw new ExtractError(422, 'No readable text found on that page');
  const articleTitle = oneLine(article?.title);
  // The extractor lifts the headline out of the body; read it first, as a
  // person would, unless the text already opens with it.
  const headline = h1 || (/ [|·»–—-] /u.test(articleTitle) ? '' : articleTitle);
  if (headline && !text.slice(0, 2000).toLowerCase().includes(headline.toLowerCase())) {
    text = cleanText(`${headline}\n\n${text}`);
  }
  return { title: h1 || articleTitle || pageTitle || fallbackTitle, text };
}

export async function extractFromUrl(raw: string, options: { allowPrivate?: boolean } = {}): Promise<Extracted> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ExtractError(400, 'That is not a valid link');
  }
  let res;
  try {
    res = await safeGet(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; comprosody-lite/0.2; read-aloud)',
        Accept: 'text/html,application/xhtml+xml,application/pdf,text/plain;q=0.9,*/*;q=0.5',
        'Accept-Language': 'en-US,en;q=0.8',
      },
      timeoutMs: 25_000,
      maxBytes: 30 * 1024 * 1024,
      allowPrivate: options.allowPrivate,
    });
  } catch (error) {
    throw fromNetError(error);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ExtractError(502, 'That site blocks automated readers or needs a sign-in. Paste the text instead.');
  }
  if (res.status === 404 || res.status === 410) throw new ExtractError(502, 'That page was not found');
  if (res.status === 429) throw new ExtractError(502, 'That site is limiting requests right now. Try again later.');
  if (res.status < 200 || res.status >= 300) throw new ExtractError(502, `That page returned an error (${res.status})`);

  const type = String(res.headers['content-type'] ?? '').toLowerCase();
  const name = decodeURIComponent(res.url.pathname.split('/').pop() || '').slice(0, 200) || res.url.hostname;
  const body = res.body;
  if (type.includes('application/pdf') || body.subarray(0, 5).toString('latin1') === '%PDF-') return extractPdf(body, name);
  if (type.includes('epub')) return extractEpub(body, name);
  if (type.includes('text/plain')) {
    const text = unwrapHardWrapped(cleanText(decodeBody(body, type)));
    if (!text) throw new ExtractError(422, 'No readable text found on that page');
    return { title: name, text };
  }
  if (type && !type.includes('html') && !type.includes('xml')) {
    throw new ExtractError(415, 'That link is not a web page, PDF, or text file');
  }
  return extractHtml(decodeBody(body, type), res.url.hostname);
}

// ---------- Files ----------

export function extractTextFile(data: Buffer, filename: string): Extracted {
  const sample = data.subarray(0, 8192);
  const utf16 = (sample[0] === 0xff && sample[1] === 0xfe) || (sample[0] === 0xfe && sample[1] === 0xff);
  if (!utf16 && sample.includes(0)) throw new ExtractError(415, 'That file is not plain text');
  return { title: filename.replace(/\.\w+$/u, ''), text: unwrapHardWrapped(cleanText(decodeBody(data))) };
}

/** Rejoin a PDF page's hard-wrapped lines into paragraphs. */
function reflowPdfPage(lines: string[]): string {
  return lines
    .join('\n')
    .replace(/-\n(?=\p{Ll})/gu, '') // words hyphenated across lines
    .replace(/([^\n.!?:])\n(?=[^\n])/gu, '$1 ');
}

const PAGE_NUMBER = /^\s*(page\s+)?\d{1,4}(\s*(of|\/)\s*\d{1,4})?\s*$/iu;

export async function extractPdf(data: Buffer, filename: string): Promise<Extracted> {
  const { getDocumentProxy } = await import('unpdf');
  const pages: string[][] = [];
  try {
    const pdf = await getDocumentProxy(new Uint8Array(data));
    let total = 0;
    for (let n = 1; n <= pdf.numPages && total < MAX_DOC_CHARS * 1.2; n += 1) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const text = content.items.map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join('');
      total += text.length;
      pages.push(text.split('\n').map((line) => line.trim()));
      page.cleanup();
    }
    const closer = pdf as unknown as { destroy?: () => Promise<void> };
    await closer.destroy?.().catch(() => {});
  } catch (error) {
    const name = (error as { name?: string })?.name ?? '';
    if (name === 'PasswordException') throw new ExtractError(422, 'That PDF is password-protected');
    throw new ExtractError(422, 'Could not read that PDF');
  }

  // Running headers and footers: the same first or last line on most pages.
  const repeated = new Set<string>();
  if (pages.length >= 4) {
    const counts = new Map<string, number>();
    for (const lines of pages) {
      const content = lines.filter(Boolean);
      for (const line of new Set([content[0], content.at(-1)])) {
        if (!line || line.length > 80) continue;
        const key = line.replace(/\d+/gu, '#');
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    for (const [key, count] of counts) if (count >= Math.max(3, pages.length * 0.5)) repeated.add(key);
  }
  const body = pages.map((lines) => {
    const kept = lines.filter(Boolean);
    const drop = (line: string | undefined) => line !== undefined && (PAGE_NUMBER.test(line) || repeated.has(line.replace(/\d+/gu, '#')));
    while (kept.length && drop(kept[0])) kept.shift();
    while (kept.length && drop(kept.at(-1))) kept.pop();
    return reflowPdfPage(kept);
  });

  const text = cleanText(body.filter(Boolean).join('\n\n'));
  if (!text) throw new ExtractError(422, 'That PDF has no text layer (scanned pages are not supported)');
  return { title: filename.replace(/\.pdf$/iu, ''), text };
}

export async function extractEpub(data: Buffer, filename: string): Promise<Extracted> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    throw new ExtractError(422, 'Could not read that EPUB');
  }
  /** Read one archive entry as text, refusing entries that unpack too large. */
  async function entryText(path: string): Promise<string | undefined> {
    const entry = zip.file(path);
    if (!entry) return undefined;
    const size = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
    if (typeof size === 'number' && size > MAX_EPUB_ENTRY_BYTES) return undefined;
    return decodeBody(Buffer.from(await entry.async('uint8array')));
  }

  const container = await entryText('META-INF/container.xml');
  const opfPath = container?.match(/full-path\s*=\s*["']([^"']+)["']/u)?.[1];
  const opf = opfPath ? await entryText(opfPath) : undefined;
  if (!opfPath || !opf) throw new ExtractError(422, 'That EPUB has no package file');
  // Font obfuscation is harmless; any other encryption means copy protection.
  const encryption = (await entryText('META-INF/encryption.xml')) ?? '';
  const algorithms = [...encryption.matchAll(/Algorithm\s*=\s*["']([^"']+)["']/gu)].map((m) => m[1] as string);
  const fontOnly = (a: string) => a.includes('idpf.org/2008/embedding') || a.includes('ns.adobe.com/pdf/enc#RC');
  if (zip.file('META-INF/rights.xml') || algorithms.some((a) => !fontOnly(a))) {
    throw new ExtractError(422, 'That EPUB is copy-protected and cannot be read');
  }
  const base = posix.dirname(opfPath);
  const title = opf.match(/<dc:title[^>]*>([^<]+)<\/dc:title>/u)?.[1]?.trim();

  const attr = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'u'))?.[1];
  const manifest = new Map<string, string>();
  for (const m of opf.matchAll(/<item\b[^>]*>/gu)) {
    const id = attr(m[0], 'id');
    const href = attr(m[0], 'href');
    if (id && href) manifest.set(id, href);
  }

  const parts: string[] = [];
  let total = 0;
  let seen = 0;
  for (const m of opf.matchAll(/<itemref\b[^>]*>/gu)) {
    if ((seen += 1) > MAX_EPUB_SPINE_ITEMS || total > MAX_DOC_CHARS) break;
    const href = manifest.get(attr(m[0], 'idref') ?? '');
    if (!href) continue;
    let path: string;
    try {
      path = posix.normalize(posix.join(base, decodeURIComponent(decodeEntities(href).split('#')[0] as string)));
    } catch {
      continue;
    }
    if (path.startsWith('..')) continue;
    const xhtml = await entryText(path);
    if (!xhtml) continue;
    const bodyHtml = xhtml.match(/<body[^>]*>([\s\S]*)<\/body>/iu)?.[1] ?? xhtml;
    const text = htmlToText(bodyHtml);
    if (text) {
      parts.push(text);
      total += text.length;
    }
  }
  const text = cleanText(parts.join('\n\n'));
  if (!text) throw new ExtractError(422, 'That EPUB has no readable text');
  return { title: decodeEntities(title || filename.replace(/\.epub$/iu, '')), text };
}
