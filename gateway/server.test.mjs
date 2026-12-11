import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import { fixture } from './test-fixture.mjs';

describe('手机网关（临时库）', () => {
  let app;
  let ms = Date.now();
  before(async () => { app = await fixture({ now: () => ms }); });

  after(() => app?.close());

  const get = (path, cookie) => fetch(app.origin + path, {
    redirect: 'manual',
    headers: cookie ? { cookie } : {},
  });
  async function cookie() {
    const response = await app.login();
    assert.equal(response.status, 303);
    const header = response.headers.get('set-cookie');
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=2592000']) {
      assert.ok(header.includes(attribute));
    }
    return header.split(';', 1)[0];
  }

  it('未登录时拦页面和 API，登录样式可访问', async () => {
    const root = await get('/');
    assert.equal(root.status, 303);
    assert.equal(root.headers.get('location'), '/login?next=%2F');
    assert.equal((await get('/login')).status, 200);
    assert.equal((await get('/m.html')).status, 303);
    assert.equal((await get('/api/view')).status, 401);
    assert.equal((await get('/api/events')).status, 401);
    assert.equal((await get('/tokens.css')).status, 200);
    assert.equal((await get('/api/attachments/fetch')).status, 404);
  });

  it('来源连续输错五次后锁定 15 分钟', async () => {
    const ip = '192.0.2.10';
    for (let i = 0; i < 5; i++) assert.equal((await app.login('wrong', { ip })).status, 401);
    assert.equal((await app.login(undefined, { ip })).status, 429);
    assert.equal((await app.login(undefined, { ip: '192.0.2.11' })).status, 303);
    ms += 15 * 60_000 + 1;
    assert.equal((await app.login(undefined, { ip })).status, 303);
  });

  it('正确登录，可访问页面和临时库，伪造会话被拒', async () => {
    const session = await cookie();
    const response = await get('/m.html', session);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'same-origin');
    assert.match(response.headers.get('content-security-policy'), /worker-src 'self' blob:/);
    assert.equal((await get('/api/view', session)).status, 200);
    assert.equal((await get('/api/view', session + 'x')).status, 401);
    assert.equal((await get('/logout', session)).headers.get('set-cookie').includes('Max-Age=0'), true);
  });

  it('签名会话到期后失效，登录回跳只接受站内入口', async () => {
    const session = await cookie();
    ms += 30 * 86400_000;
    assert.equal((await get('/api/view', session)).status, 401);
    const result = await app.login(undefined, { next: '//other.example/path' });
    assert.equal(result.headers.get('location'), '/m.html');
  });

  it('白名单以外的接口和资源返回 404', async () => {
    const session = await cookie();
    for (const path of ['/index.html', '/api/storage', '/api/ai/providers', '/api/export', '/api/attachments/fetch']) {
      assert.equal((await get(path, session)).status, 404);
    }
    for (const path of ['/api/restart', '/api/import', '/api/update/check', '/api/storage/relocate']) {
      assert.equal((await fetch(app.origin + path, { method: 'POST', headers: { cookie: session } })).status, 404);
    }
  });

  const post = (session, origin, command) => fetch(app.origin + '/api/command', {
    method: 'POST',
    headers: { cookie: session, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ command }),
  });

  it('命令拒绝错误来源和超出手机范围的操作', async () => {
    const session = await cookie();
    const command = { type: 'createTask', id: 'test-gateway-origin', title: '来源测试' };
    assert.equal((await post(session, 'https://other.example', command)).status, 403);
    assert.equal((await app.login(undefined, { origin: 'https://other.example' })).status, 403);
    assert.equal((await post(session, app.publicOrigin, { type: 'startFocus' })).status, 404);
    assert.equal((await post(session, app.publicOrigin, command)).status, 200);
  });

  it('分类资源及命令只供登录手机使用，递归检查 m.js 的静态导入', async () => {
    const session = await cookie();
    for (const path of ['/matrix.css', '/js/matrix.js']) {
      assert.equal((await get(path)).status, 303, path);
      assert.equal((await get(path, session)).status, 200, path);
    }
    const modulePaths = new Set();
    async function verifyModule(path) {
      if (modulePaths.has(path)) return;
      modulePaths.add(path);
      const response = await get(path, session);
      assert.equal(response.status, 200, path);
      const source = await response.text();
      const imports = source.matchAll(/^\s*import(?:\s+['"]([^'"]+)['"]|\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"])/gm);
      for (const match of imports) await verifyModule(new URL(match[1] ?? match[2], app.origin + path).pathname);
    }
    await verifyModule('/m.js');
    assert.ok(modulePaths.has('/js/matrix.js'));

    const commands = [
      { type: 'createCategory', id: 'gateway-cat', name: '手机分类', color: 'c5' },
      { type: 'updateCategory', categoryId: 'gateway-cat', name: '改名', color: 'c6' },
      { type: 'reorderCategories', ids: ['gateway-cat', 'q1', 'q2', 'q3', 'q4'] },
      { type: 'setCategoryQuadrant', categoryId: 'gateway-cat', quadrant: 1 },
      { type: 'moveTask', taskId: 'gateway-cat-task', categoryId: 'gateway-cat', beforeTaskId: null },
      { type: 'deleteCategory', categoryId: 'gateway-cat' },
      { type: 'restoreQuadrants' },
    ];
    assert.equal((await post(session, app.publicOrigin, {
      type: 'createTask', id: 'gateway-cat-task', title: '分类测试',
    })).status, 200);
    for (const command of commands) {
      assert.equal((await post('', app.publicOrigin, command)).status, 401, command.type);
      assert.equal((await post(session, app.publicOrigin, command)).status, 200, command.type);
    }
    assert.equal((await post(session, app.publicOrigin, { type: 'createProject' })).status, 404);
    const { view } = await (await get('/api/view', session)).json();
    assert.equal(view.pending.find(task => task.id === 'gateway-cat-task').categoryId, null);
    assert.equal(view.categories.find(category => category.id === 'q1').quadrant, 1);
  });

  it('SSE 流式送达 hello 和变更事件', async () => {
    const session = await cookie();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(app.origin + '/api/events', { headers: { cookie: session }, signal: controller.signal });
      assert.match(response.headers.get('content-type'), /^text\/event-stream/);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let lines = '';
      while (!lines.includes('event: hello')) {
        const result = await reader.read();
        assert.equal(result.done, false);
        lines += decoder.decode(result.value, { stream: true });
      }
      assert.equal((await post(session, app.publicOrigin, { type: 'createTask', id: 'test-gateway-sse', title: '同步测试' })).status, 200);
      while (!lines.includes('event: change')) {
        const result = await reader.read();
        assert.equal(result.done, false);
        lines += decoder.decode(result.value, { stream: true });
      }
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  });

  it('持续来自不同来源的失败触发全局锁，1 小时后恢复', async () => {
    ms += 60 * 60_000 + 1;
    for (let i = 1; i <= 30; i++) assert.equal((await app.login('wrong', { ip: `198.51.100.${i}` })).status, 401);
    assert.equal((await app.login()).status, 429);
    ms += 60 * 60_000 + 1;
    assert.equal((await app.login()).status, 303);
  });
});
