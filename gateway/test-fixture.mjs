import { randomBytes, scryptSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { start } from '../app/server.js';
import { createGateway } from './server.mjs';

export const password = 'temporary-fixture-password';

export async function fixture({ browser = false, now } = {}) {
  const configDir = await mkdtemp(join(tmpdir(), 'lw-mobile-'));
  const dbPath = join(configDir, 'workbench.db');
  const seed = fileURLToPath(new URL('../app/seed.js', import.meta.url));
  execFileSync(process.execPath, [seed], {
    env: { ...process.env, TZ: 'Asia/Shanghai', WORKBENCH_DB: dbPath },
  });

  const salt = randomBytes(16);
  const N = 1024;
  const r = 8;
  const p = 1;
  const keylen = 32;
  const hash = scryptSync(password, salt, keylen, { N, r, p });
  await writeFile(join(configDir, 'password.json'), JSON.stringify({
    algo: 'scrypt', N, r, p, keylen, salt: salt.toString('base64'), hash: hash.toString('base64'),
  }), { mode: 0o600 });

  const upstream = await start({ dbPath });
  let port = 0;
  if (browser) {
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
  }
  const publicOrigin = browser ? `http://127.0.0.1:${port}` : 'https://mobile.example.test';
  const gateway = await createGateway({ publicOrigin, upstream: upstream.url, configDir, now });
  gateway.listen(port, '127.0.0.1');
  await once(gateway, 'listening');
  const origin = `http://127.0.0.1:${gateway.address().port}`;
  async function close() {
    const closed = once(gateway, 'close');
    gateway.close();
    gateway.closeAllConnections();
    await closed;
    const upstreamClosed = once(upstream.server, 'close');
    upstream.server.close();
    upstream.server.closeAllConnections();
    await upstreamClosed;
    await rm(configDir, { recursive: true, force: true });
  }
  const login = (value = password, { ip, next = '/', origin: loginOrigin = publicOrigin } = {}) => fetch(origin + '/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: loginOrigin, ...(ip ? { 'x-forwarded-for': ip } : {}) },
    body: new URLSearchParams({ password: value, next }),
  });
  return { origin, publicOrigin, login, upstream, close };
}
