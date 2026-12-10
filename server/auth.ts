import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { createRateLimiter } from './limits.ts';

const COOKIE = 'comprosody_lite_session';
const MAX_AGE_S = 60 * 60 * 24 * 60; // 60 days
const MAX_FAILURES = 8;
const FAILURE_WINDOW_MS = 10 * 60_000;

function sign(value: string, secret: string): string {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) {
      try {
        return decodeURIComponent(v.join('='));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Optional single-user password gate. With no password the app is open to
 * anyone who has its address. With one, sign-in attempts are limited per
 * address so the password cannot be guessed by brute force.
 */
export function createAuth(password: string | undefined, now: () => number = Date.now) {
  // Changing the password invalidates every existing session.
  const secret = password ? createHmac('sha256', 'comprosody-lite-session').update(password).digest('hex') : '';
  const failures = createRateLimiter(MAX_FAILURES, FAILURE_WINDOW_MS, now);

  function valid(req: Request): boolean {
    if (!password) return true;
    const token = readCookie(req, COOKIE);
    if (!token) return false;
    const [expires, mac] = token.split('.');
    if (!expires || !mac || !/^\d+$/u.test(expires) || Number(expires) < now() / 1000) return false;
    return safeEqual(mac, sign(expires, secret));
  }

  return {
    enabled: Boolean(password),
    login(req: Request, res: Response): void {
      if (!password) return void res.json({ ok: true });
      const who = req.ip || 'unknown';
      const blocked = failures.blockedFor(who);
      if (blocked) {
        res.setHeader('Retry-After', String(blocked));
        return void res.status(429).json({ error: `Too many attempts. Try again in ${Math.ceil(blocked / 60)} min.` });
      }
      const given = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!safeEqual(sign(given, 'cmp'), sign(password, 'cmp'))) {
        failures.hit(who);
        return void res.status(401).json({ error: 'Wrong password' });
      }
      failures.clear(who);
      const expires = String(Math.floor(now() / 1000) + MAX_AGE_S);
      const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
      res.setHeader(
        'Set-Cookie',
        `${COOKIE}=${expires}.${sign(expires, secret)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_S}${secure ? '; Secure' : ''}`,
      );
      res.json({ ok: true });
    },
    logout(_req: Request, res: Response): void {
      res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
      res.json({ ok: true });
    },
    status(req: Request, res: Response): void {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ authenticated: valid(req), required: Boolean(password) });
    },
    require(req: Request, res: Response, next: NextFunction): void {
      if (valid(req)) next();
      else res.status(401).json({ error: 'Sign in first' });
    },
  };
}
