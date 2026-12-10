// Outbound HTTP for addresses the app does not control (imported links, the
// Qwen voice server). Every connection is pinned to a public address: the DNS
// answer is checked inside the socket's own lookup, so a name cannot resolve
// to a public address for the check and a private one for the connection.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http, { type IncomingHttpHeaders } from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';

export type NetErrorCode = 'bad_url' | 'blocked' | 'too_large' | 'timeout' | 'network' | 'redirects';

export class NetError extends Error {
  readonly code: NetErrorCode;
  constructor(code: NetErrorCode, message: string) {
    super(message);
    this.name = 'NetError';
    this.code = code;
  }
}

export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number) as [number, number, number];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  const v6 = address.toLowerCase();
  if (v6.startsWith('::ffff:')) {
    const mapped = v6.slice(7);
    if (isIP(mapped) === 4) return isPrivateAddress(mapped);
    return true; // hex-form mapped addresses: refuse rather than decode
  }
  return (
    v6 === '::' || v6 === '::1' ||
    v6.startsWith('fc') || v6.startsWith('fd') || // unique local
    /^fe[89ab]/u.test(v6) || // link local
    v6.startsWith('ff') || // multicast
    v6.startsWith('64:ff9b:') // NAT64 can front private IPv4
  );
}

const INTERNAL_NAME = /(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/iu;

export interface SafeRequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Whole-request deadline. */
  timeoutMs?: number;
  /** Cap on the decoded response body. */
  maxBytes?: number;
  signal?: AbortSignal;
  /** Tests only: allow loopback and private addresses. */
  allowPrivate?: boolean;
}

export interface SafeResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  url: URL;
}

export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, result) => {
    if (error) return callback(error, '', 0);
    const addresses = result as LookupAddress[];
    if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
      const blocked = Object.assign(new Error('address is not public'), { code: 'EBLOCKED' });
      return callback(blocked as NodeJS.ErrnoException, '', 0);
    }
    if ((options as { all?: boolean }).all) return callback(null, addresses);
    const first = addresses[0] as LookupAddress;
    callback(null, first.address, first.family);
  });
};

/** One request, no redirects followed. A 3xx resolves with an empty body. */
export function safeRequest(url: URL, options: SafeRequestOptions = {}): Promise<SafeResponse> {
  const { method = 'GET', timeoutMs = 20_000, maxBytes = 30 * 1024 * 1024, allowPrivate = false } = options;
  return new Promise((resolve, reject) => {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return reject(new NetError('bad_url', 'Only http(s) links are supported'));
    }
    if (url.username || url.password) return reject(new NetError('bad_url', 'Links with credentials are not allowed'));
    const host = url.hostname.replace(/^\[|\]$/gu, '');
    if (!allowPrivate && ((isIP(host) && isPrivateAddress(host)) || INTERNAL_NAME.test(host))) {
      return reject(new NetError('blocked', 'That address is not public'));
    }

    let settled = false;
    const finish = (error: NetError | null, value?: SafeResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        req.destroy();
        reject(error);
      } else resolve(value as SafeResponse);
    };

    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      url,
      {
        method,
        agent: false,
        lookup: allowPrivate ? undefined : guardedLookup,
        signal: options.signal,
        headers: {
          'Accept-Encoding': 'gzip, deflate, br',
          // State the length, so simple servers need not handle chunked bodies.
          ...(options.body !== undefined ? { 'Content-Length': String(Buffer.byteLength(options.body)) } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return finish(null, { status, headers: res.headers, body: Buffer.alloc(0), url });
        }
        const declared = Number(res.headers['content-length'] ?? 0);
        if (declared > maxBytes) return finish(new NetError('too_large', 'The response is too large'));

        const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
        let stream: Readable = res;
        if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
        else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
        else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());

        const chunks: Buffer[] = [];
        let size = 0;
        stream.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) finish(new NetError('too_large', 'The response is too large'));
          else chunks.push(chunk);
        });
        stream.on('end', () => finish(null, { status, headers: res.headers, body: Buffer.concat(chunks), url }));
        stream.on('error', () => finish(new NetError('network', 'The response could not be read')));
        res.on('error', () => finish(new NetError('network', 'The connection dropped')));
      },
    );
    const timer = setTimeout(() => finish(new NetError('timeout', 'The request timed out')), timeoutMs);
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EBLOCKED') finish(new NetError('blocked', 'That address is not public'));
      else if (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') finish(new NetError('network', 'That address could not be found'));
      else finish(new NetError('network', 'Could not connect'));
    });
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** GET that follows up to five redirects, checking every hop. */
export async function safeGet(url: URL, options: Omit<SafeRequestOptions, 'method' | 'body'> = {}): Promise<SafeResponse> {
  const deadline = Date.now() + (options.timeoutMs ?? 20_000);
  let current = url;
  for (let hop = 0; hop <= 5; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new NetError('timeout', 'The request timed out');
    const res = await safeRequest(current, { ...options, method: 'GET', timeoutMs: remaining });
    const location = res.headers.location;
    if (res.status >= 300 && res.status < 400 && location) {
      try {
        current = new URL(location, current);
      } catch {
        throw new NetError('bad_url', 'The page redirected to an invalid address');
      }
      continue;
    }
    return res;
  }
  throw new NetError('redirects', 'The page redirected too many times');
}
