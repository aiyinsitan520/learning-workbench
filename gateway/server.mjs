import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const sessionAge = 30 * 86400;
const cookieName = '__Host-lw-mobile';
const styles = new Set(['/tokens.css', '/skins.css']);
const reads = new Set([
  '/m.html', '/m.css', '/m.js', '/matrix.css', ...styles, '/js/skins.js', '/js/dom.js', '/js/icons.js', '/js/matrix.js',
  '/icon.png', '/api/health', '/api/view', '/api/month', '/api/task-note', '/api/events',
]);
const commandTypes = new Set([
  'createTask', 'saveSchedule', 'removeSchedule', 'setTaskCompleted', 'saveTaskNote', 'deleteTask', 'restoreTask',
  'createCategory', 'updateCategory', 'deleteCategory', 'reorderCategories', 'moveTask', 'setCategoryQuadrant', 'restoreQuadrants',
]);
const hopHeaders = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
];

function end(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, message }));
}

function redirect(res, location) {
  res.writeHead(303, { location });
  res.end();
}

function nextPage(value) {
  return value === '/' ? '/' : '/m.html';
}

function loginPage(res, next, status = 200, message = '') {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="zh-CN" data-skin="candy"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>学习工作台 · 登录</title>
<link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/skins.css">
<style>
body{margin:0;min-height:100dvh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:1rem var(--sans)}
form{box-sizing:border-box;width:min(24rem,calc(100% - 2rem));padding:1.5rem;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius-l)}
h1{font:1.6rem var(--heading);margin:0 0 1rem} label{display:block;margin-bottom:.4rem} p{color:var(--danger)}
input,button{box-sizing:border-box;width:100%;border-radius:var(--radius-m);padding:.75rem;font:inherit}
input{border:1px solid var(--line-strong);background:var(--surface-2);color:var(--ink)}
button{border:0;background:var(--accent);color:var(--on-accent);margin-top:1rem}
</style></head><body><form method="post" action="/login"><h1>学习工作台</h1>
${message ? `<p role="alert">${message}</p>` : ''}
<input type="hidden" name="next" value="${next}">
<label for="password">访问密码</label><input id="password" type="password" name="password" autocomplete="current-password" required>
<button>登录</button></form></body></html>`);
}

async function bodyBytes(req, maxSize) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxSize) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function cleanHeaders(source) {
  const headers = { ...source };
  const connectionHeaders = String(headers.connection ?? '').toLowerCase().split(',').map((v) => v.trim());
  for (const name of [...hopHeaders, ...connectionHeaders]) delete headers[name];
  return headers;
}

function proxy(req, res, upstream, body) {
  const headers = cleanHeaders(req.headers);
  for (const name of Object.keys(headers)) {
    if (name.startsWith('x-forwarded-')) delete headers[name];
  }
  delete headers.forwarded;
  delete headers.cookie;
  delete headers.authorization;
  delete headers.expect;
  delete headers['content-length'];
  headers.host = upstream.host;
  if (body) {
    headers.origin = upstream.origin;
    headers['content-length'] = body.length;
  }

  const outgoing = request(upstream, { method: req.method, path: req.url, headers }, (incoming) => {
    const reply = cleanHeaders(incoming.headers);
    delete reply['set-cookie'];
    delete reply['content-security-policy'];
    delete reply['x-content-type-options'];
    delete reply['referrer-policy'];
    reply['cache-control'] = 'no-store';
    res.writeHead(incoming.statusCode, reply);
    res.flushHeaders();
    incoming.on('error', () => res.destroy());
    incoming.pipe(res);
  });
  res.on('close', () => outgoing.destroy());
  outgoing.on('error', () => {
    if (res.headersSent) res.destroy();
    else if (!res.destroyed) end(res, 502, '工作台暂时连不上');
  });
  outgoing.end(body);
}

async function loadSecret(directory) {
  const path = join(directory, 'secret');
  try {
    await writeFile(path, randomBytes(32), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const secret = await readFile(path);
  if (secret.length !== 32) throw new Error('会话密钥文件长度有误');
  return secret;
}

export async function createGateway({
  publicOrigin,
  upstream = 'http://127.0.0.1:17322',
  configDir = join(homedir(), '.config', 'lw-mobile-gateway'),
  now = Date.now,
} = {}) {
  const origin = new URL(publicOrigin);
  const target = new URL(upstream);
  const loopback = origin.protocol === 'http:' && origin.hostname === '127.0.0.1';
  if (origin.origin !== publicOrigin || (!loopback && origin.protocol !== 'https:') ||
      target.protocol !== 'http:' || target.hostname !== '127.0.0.1' ||
      !target.port || target.href !== target.origin + '/') {
    throw new Error('请配置 HTTPS 公网地址和本机 HTTP 上游地址');
  }
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const record = JSON.parse(await readFile(join(configDir, 'password.json'), 'utf8'));
  const { algo, N, r, p, keylen } = record;
  const salt = Buffer.from(record.salt, 'base64');
  const hash = Buffer.from(record.hash, 'base64');
  if (algo !== 'scrypt' || ![N, r, p, keylen].every((value) => Number.isSafeInteger(value) && value > 0) ||
      keylen < 32 || hash.length !== keylen || salt.length < 16) {
    throw new Error('密码摘要文件格式有误');
  }
  const secret = await loadSecret(configDir);
  const sign = (expires) => createHmac('sha256', secret).update(expires).digest('base64url');

  function hasSession(req) {
    const cookie = req.headers.cookie?.split(/;\s*/).find((item) => item.startsWith(cookieName + '='));
    const match = cookie?.slice(cookieName.length + 1).match(/^(\d{1,12})\.([A-Za-z0-9_-]{43})$/);
    if (!match || Number(match[1]) <= Math.floor(now() / 1000)) return false;
    return timingSafeEqual(Buffer.from(match[2]), Buffer.from(sign(match[1])));
  }

  const cookie = (value, age) => `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
  const byIp = new Map();
  const globalFailures = [];
  const ipWindow = 15 * 60_000;
  const globalWindow = 60 * 60_000;
  let globalLock = 0;
  let pendingLogin = 0;

  async function login(req, res) {
    if (req.headers.origin !== publicOrigin) {
      req.resume();
      return end(res, 403, '来源不允许');
    }
    const started = now();
    for (const [ip, state] of byIp) {
      const lastFailure = state.failures.at(-1) ?? 0;
      if (state.pending === 0 && Math.max(state.lock, lastFailure + ipWindow) <= started) byIp.delete(ip);
    }
    while (globalFailures[0] <= started - globalWindow) globalFailures.shift();
    const ip = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress;
    const state = byIp.get(ip) ?? { failures: [], lock: 0, pending: 0 };
    state.failures = state.failures.filter((time) => time > started - ipWindow);
    const locked = Math.max(state.lock, globalLock);
    if (locked > started || pendingLogin >= 4 || state.failures.length + state.pending >= 5 ||
        globalFailures.length + pendingLogin >= 30) {
      req.resume();
      res.setHeader('retry-after', String(Math.max(1, Math.ceil((locked - started) / 1000))));
      return loginPage(res, '/m.html', 429, '请稍后再试');
    }
    byIp.set(ip, state);
    state.pending++;
    pendingLogin++;
    try {
      const bytes = await bodyBytes(req, 8192);
      if (!bytes) return end(res, 413, '登录资料过大');
      const form = new URLSearchParams(bytes.toString('utf8'));
      const next = nextPage(form.get('next'));
      const password = form.get('password') ?? '';
      const candidate = await derive(password, salt, keylen, { N, r, p, maxmem: 128 * 1024 * 1024 });
      if (!timingSafeEqual(candidate, hash)) {
        const failed = now();
        state.failures.push(failed);
        globalFailures.push(failed);
        if (state.failures.length >= 5) state.lock = failed + ipWindow;
        if (globalFailures.length >= 30) globalLock = failed + globalWindow;
        return loginPage(res, next, 401, '密码有误');
      }
      const expires = String(Math.floor(now() / 1000) + sessionAge);
      res.setHeader('set-cookie', cookie(`${expires}.${sign(expires)}`, sessionAge));
      redirect(res, next);
    } finally {
      state.pending--;
      pendingLogin--;
    }
  }

  return createServer({ headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 5000 }, async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'same-origin');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-security-policy',
      "default-src 'none'; script-src 'self' 'sha256-riSz8hCM5kDcqMh1n6gK6yaf8mNZ4MjTx+TU2RtLyhg='; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    try {
      const raw = req.url ?? '/';
      const path = raw.split('?', 1)[0];
      if (!/^\/[A-Za-z0-9._/-]*$/.test(path) || path.includes('//') ||
          path.split('/').some((segment) => segment === '.' || segment === '..')) {
        return end(res, 404, '页面不存在');
      }
      const get = req.method === 'GET' || req.method === 'HEAD';
      if (path === '/login') {
        if (get) return loginPage(res, nextPage(new URLSearchParams(raw.split('?')[1]).get('next')));
        if (req.method === 'POST') return await login(req, res);
      }
      const write = req.method === 'POST' && path === '/api/command';
      const asset = /^\/(?:skins|vendor)\/[\w.-]+$/.test(path) ||
        /^\/api\/attachments\/[a-f0-9]{64}\.[a-z0-9]+$/.test(path);
      if (!write && !(get && (reads.has(path) || asset || path === '/' || path === '/logout'))) {
        req.resume();
        return end(res, 404, '页面不存在');
      }
      if (!styles.has(path) && !hasSession(req)) {
        req.resume();
        if (path.startsWith('/api/')) return end(res, 401, '请先登录');
        return redirect(res, '/login?next=' + encodeURIComponent(nextPage(path)));
      }
      if (path === '/') return redirect(res, '/m.html');
      if (path === '/logout') {
        res.setHeader('set-cookie', cookie('', 0));
        return redirect(res, '/login');
      }
      let body;
      if (write) {
        if (req.headers.origin !== publicOrigin) {
          req.resume();
          return end(res, 403, '来源不允许');
        }
        body = await bodyBytes(req, 1024 * 1024);
        if (!body) return end(res, 413, '内容过长');
        let command;
        try {
          command = JSON.parse(body.toString('utf8'))?.command;
        } catch {
          return end(res, 400, '无效的请求');
        }
        if (!commandTypes.has(command?.type)) return end(res, 404, '手机端不支持此操作');
      }
      proxy(req, res, target, body);
    } catch {
      if (!res.headersSent && !res.destroyed) end(res, 500, '入口暂时无法处理请求');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const server = await createGateway({
    publicOrigin: process.env.LW_PUBLIC_ORIGIN,
    upstream: process.env.LW_UPSTREAM,
    configDir: process.env.LW_CONFIG_DIR,
  });
  const port = Number(process.env.LW_PORT ?? 17330);
  server.listen(port, '127.0.0.1', () => console.log(`手机入口监听 127.0.0.1:${port}`));
}
