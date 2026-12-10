import { accessSync, constants, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.ts';

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = resolve(process.env.DATA_DIR || './data');
const production = process.env.NODE_ENV === 'production';
const log = (line: string) => console.log(line);

try {
  mkdirSync(DATA_DIR, { recursive: true });
  accessSync(DATA_DIR, constants.W_OK);
} catch {
  console.error(`DATA_DIR ${DATA_DIR} is not writable. Mount a volume there or point DATA_DIR elsewhere.`);
  process.exit(1);
}

const { app, close, authEnabled, providerId, voiceKitReady } = createApp({
  dataDir: DATA_DIR,
  password: process.env.APP_PASSWORD?.trim() || undefined,
  production,
  log,
});

const server = app.listen(PORT, () => {
  log(`comprosody-lite on :${PORT} (provider: ${providerId() ?? 'none'}, auth: ${authEnabled ? 'on' : 'off'}, voice kit: ${voiceKitReady ? 'ready' : 'off'})`);
  if (!authEnabled) log('note: no APP_PASSWORD is set, so anyone with this address can use the app and its voice credit');
  if (production) void selfCheck();
});

/**
 * One-time startup report in the logs: the app answers on its own port, the
 * page carries its security policy, and the voice provider is reachable.
 */
async function selfCheck(): Promise<void> {
  const probe = async (url: string, init?: RequestInit) => {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
      await res.arrayBuffer().catch(() => undefined);
      return res;
    } catch {
      return null;
    }
  };
  const base = `http://127.0.0.1:${PORT}`;
  const [health, page, script, eleven] = await Promise.all([
    probe(`${base}/api/health`),
    probe(`${base}/`),
    probe(`${base}/app.js`),
    probe('https://api.elevenlabs.io/v2/voices?page_size=1'), // 401 without a key: reachable
  ]);
  const csp = page?.headers.get('content-security-policy') ? 'yes' : 'no';
  log(
    `selfcheck: health=${health?.status ?? 'down'} page=${page?.status ?? 'down'} script=${script?.status ?? 'down'} ` +
      `csp=${csp} elevenlabs=${eleven ? `reachable(${eleven.status})` : 'unreachable'}`,
  );
}

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log(`${signal} received, shutting down`);
  // Give in-flight requests a moment, then close the database cleanly.
  const force = setTimeout(() => process.exit(0), 10_000);
  force.unref();
  server.close(() => {
    try {
      close();
    } catch {
      // already closed
    }
    process.exit(0);
  });
  server.closeIdleConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (error) => {
  console.error('[uncaughtException]', error);
  process.exit(1); // the platform restarts the service
});
