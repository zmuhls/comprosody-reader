import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const COOKIE = 'comprosody_lite_session';
const MAX_AGE_S = 60 * 60 * 24 * 60; // 60 days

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
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

/**
 * Single-user password gate. Every API call spends TTS credit, so the app
 * refuses to run in production without APP_PASSWORD.
 */
export function createAuth(password: string | undefined) {
  // Changing the password invalidates every existing session.
  const secret = password ? createHmac('sha256', 'comprosody-lite-session').update(password).digest('hex') : '';

  function valid(req: Request): boolean {
    if (!password) return true;
    const token = readCookie(req, COOKIE);
    if (!token) return false;
    const [expires, mac] = token.split('.');
    if (!expires || !mac || !/^\d+$/u.test(expires) || Number(expires) < Date.now() / 1000) return false;
    return safeEqual(mac, sign(expires, secret));
  }

  return {
    enabled: Boolean(password),
    login(req: Request, res: Response): void {
      const given = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!password || !safeEqual(sign(given, 'cmp'), sign(password, 'cmp'))) {
        res.status(401).json({ error: 'Wrong password' });
        return;
      }
      const expires = String(Math.floor(Date.now() / 1000) + MAX_AGE_S);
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
      res.json({ authenticated: valid(req), required: Boolean(password) });
    },
    require(req: Request, res: Response, next: NextFunction): void {
      if (valid(req)) next();
      else res.status(401).json({ error: 'Sign in first' });
    },
  };
}
