// 学习工作台本地服务：零依赖 HTTP + JSON API + 静态托管。
// 只监听回环地址；数据落在应用私有目录的 SQLite 文件里。

import { createServer } from 'node:http';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, WorkbenchError, SCHEMA_PATH, DEFAULT_TASK_CATEGORIES } from './lib/db.js';
import { isValidDate, localDateOf, nowSeconds } from './lib/time.js';
import { dayDigest, yesterdayOf, contextSnapshot, reviewMaterial, reviewHash } from './lib/digest.js';
import { contextMarkdown } from './lib/context-md.js';
import { planNow } from './public/js/plan-now.js';
import { handleAiRoute } from './lib/ai-routes.js';
import { createIslandController, defaultIslandLauncher } from './lib/island.js';
import { createUpdater, UpdateError } from './lib/updater.js';
import { UPDATE_CONFIG } from './lib/update-config.js';
import { readFileSync } from 'node:fs';
import { createStorage, prepareStorage, resolveStorage } from './lib/storage.js';
import { createLive } from './lib/live.js';
import { createObsidian, detectObsidianVaults } from './lib/obsidian.js';
import { readAttachment, storeAttachment, uploadAttachment } from './lib/attachments.js';
import { fetchRemoteImage, readImageUrl, RemoteImageError } from './lib/remote-image.js';
import { createSourceUpdate, prepareSourceRestart } from './lib/source-update.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(HERE, 'public');
const APP_RELEASE = JSON.parse(readFileSync(join(HERE, 'version.json'), 'utf8'));
export const APP_VERSION = APP_RELEASE.version;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const BODY_LIMIT = 512 * 1024;
const IMPORT_LIMIT = 64 * 1024 * 1024;
const RESTART_MESSAGE = '数据已搬到新位置，请重启工作台后再保存';
const STORAGE_POSTS = new Set(['/api/storage/backup', '/api/storage/reveal', '/api/storage/pick-folder',
  '/api/storage/relocate', '/api/restart', '/api/update', '/api/obsidian/config', '/api/obsidian/export']);
// 顺序即导入顺序：被引用的表在前。AI 密钥不在库里（app/data/ai-providers.json），不会被导出。
const BACKUP_TABLES = ['projects', 'task_categories', 'tasks', 'schedule_blocks', 'focus_sessions', 'day_notes', 'note_blocks',
  'task_notes', 'task_note_days', 'project_logs', 'daily_reviews', 'harvests'];

export function createWorkbenchServer({ dbPath, timeZone = 'Asia/Shanghai', root = HERE, aiConfigPath, fetchImpl,
  islandLauncher = defaultIslandLauncher(root), updater, storageOptions = {}, sourceLifecycle = false } = {}) {
  // 桌面灵动岛（app/island/island.ps1）：测试传 islandLauncher: null 或假启动器，不会真的弹窗
  const island = createIslandController(islandLauncher);
  const { pickFolder, restart, openFolder, installDir, ...locationOptions } = storageOptions;
  const location = resolveStorage({ ...locationOptions, webDir: join(root, 'data'), dbPath });
  prepareStorage(location);
  const workbench = openDatabase(location.dbPath, { timeZone });
  const storage = createStorage(location, workbench.db, { openFolder,
    protectedDirs: installDir ? [HERE, root, installDir] : [HERE, root] });
  const live = createLive(workbench);
  workbench.onCommit = live.committed;
  const obsidian = createObsidian({ wb: workbench, dataDir: location.dataDir, revision: live.revision });
  // AI 模型配置文件默认放在数据库旁边；测试可传 fetchImpl 换掉真实网络请求。
  const ai = { configPath: aiConfigPath ?? (location.dataDir ? join(location.dataDir, 'ai-providers.json') : null), fetch: fetchImpl ?? fetch };
  const publicDir = join(root, 'public');
  const projectDir = join(root, '..');
  let restartPending = false;
  async function restartSource() {
    if (restartPending) throw new UpdateError('busy', '工作台正在重启。');
    restartPending = true;
    try {
      return await prepareSourceRestart({ root: projectDir, port: server.address().port, stop() {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
      } });
    } catch (error) {
      restartPending = false;
      throw error;
    }
  }
  const sourceUpdate = sourceLifecycle && location.dataDir ? createSourceUpdate({
    root: projectDir, repo: UPDATE_CONFIG.repo, dataDir: location.dataDir,
    backup: storage.backup, restart: restartSource, fetch: fetchImpl ?? fetch,
  }) : null;
  updater ??= createUpdater({ version: APP_VERSION, config: UPDATE_CONFIG, edition: 'source',
    dataDir: location.dataDir, sourceUpdate,
    install: { mode: null, reason: sourceUpdate ? '' : '请用启动脚本打开工作台，或通过 git pull 手动更新。' } });
  if (sourceLifecycle || locationOptions.edition === 'desktop') updater.setPreferenceDirectory(location.dataDir);
  const updateClients = new Set();
  updater.onUpdate((version) => {
    const event = `event: update\ndata: ${JSON.stringify({ version })}\n\n`;
    for (const client of updateClients) {
      if (!client.writableEnded && !client.destroyed && !client.write(event)) client.destroy();
    }
  });
  const serviceRestart = restart ? async () => ({ restarting: true, afterResponse: restart })
    : sourceLifecycle ? async () => {
      if (updater.status().status === 'installing') throw new UpdateError('busy', '正在安装更新，请稍候。');
      return restartSource();
    } : null;

  let writesBlocked = false;
  let writers = 0;
  let drained;
  // 附件上传与 AI 回顾可能跨 await 写入；等已接收的请求结束再复制。
  async function relocate(dataDir, mode) {
    if (writesBlocked) throw new WorkbenchError('restart-required', RESTART_MESSAGE);
    if (mode !== 'copy') return storage.relocate(dataDir, mode);
    writesBlocked = true;
    try {
      if (writers) await new Promise(resolve => { drained = resolve; });
      return storage.relocate(dataDir, mode);
    } catch (error) {
      writesBlocked = false;
      throw error;
    } finally {
      drained = undefined;
    }
  }

  const server = createServer(async (req, res) => {
    let admitted = false;
    try {
      const host = req.headers.host;
      const port = req.socket.localPort;
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
        sendJson(res, 403, { code: 'forbidden' });
        return;
      }
      if (['POST', 'PUT', 'DELETE'].includes(req.method) && req.headers.origin !== undefined
        && req.headers.origin !== `http://${host}`) {
        sendJson(res, 403, { code: 'forbidden' });
        return;
      }
      const rawPath = (req.url ?? '/').split('?', 1)[0];
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname.startsWith('/api/') && url.pathname !== '/api/restart'
        && url.pathname !== '/api/storage/relocate') {
        if (writesBlocked) {
          req.resume();
          sendJson(res, 409, { ok: false, reason: 'restart-required', message: RESTART_MESSAGE });
          return;
        }
        writers += 1;
        admitted = true;
      }
      if (req.method === 'POST' && rawPath === '/api/attachments/fetch') {
        try {
          const url = await readImageUrl(req);
          if (!location.dataDir) throw new RemoteImageError(409, 'no-data-folder');
          const { bytes, type } = await fetchRemoteImage(url);
          const { status, body } = await storeAttachment(bytes, type, location.dataDir);
          sendJson(res, status, body);
        } catch (error) {
          if (!(error instanceof RemoteImageError)) throw error;
          sendJson(res, error.status, { code: error.code });
        } finally {
          if (!req.complete) req.resume();
        }
        return;
      }
      if (req.method === 'POST' && rawPath === '/api/attachments') {
        const { status, body } = await uploadAttachment(req, location.dataDir);
        if (!req.complete) req.resume();
        sendJson(res, status, body);
        return;
      }
      if (req.method === 'GET' && rawPath.startsWith('/api/attachments/')) {
        const image = await readAttachment(location.dataDir, rawPath.slice('/api/attachments/'.length));
        if (!image.bytes) {
          sendJson(res, image.status, image.body);
          return;
        }
        res.writeHead(200, {
          'Content-Type': image.type,
          'Content-Length': image.bytes.length,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=31536000, immutable',
          'Content-Security-Policy': 'sandbox',
        });
        res.end(image.bytes);
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        await handleApi(workbench, req, res, url, publicDir, ai, island, updater,
          { storage, live, pickFolder, restart: serviceRestart, updateClients, obsidian, relocate,
            canSettle: () => !writesBlocked });
        return;
      }
      // 桌面连服务器时会把静态路径交给内置服务，版本和说明必须跟着本机页面走。
      if (req.method === 'GET' && url.pathname === '/release-info.json') {
        const outcome = updater.status().justUpdated;
        sendJson(res, 200, {
          ok: true, version: APP_VERSION, notes: APP_RELEASE.notes?.join('\n') ?? '',
          installedFrom: outcome?.ok && outcome.to === APP_VERSION ? outcome.from : null,
        });
        return;
      }
      await serveStatic(req, res, url.pathname, publicDir, projectDir);
    } catch (err) {
      sendJson(res, 500, { ok: false, reason: 'storage', message: String(err?.message ?? err) });
    } finally {
      if (admitted) {
        writers -= 1;
        if (writers === 0) drained?.();
      }
    }
  });

  // SSE 响应会一直占用活动连接，须在原生 close 开始等待前主动结束。
  const close = server.close.bind(server);
  server.close = (...args) => {
    obsidian.close();
    live.close();
    return close(...args);
  };

  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    obsidian.close();
    live.close();
    updater.stopSchedule();
    workbench.close();
  }
  server.once('close', dispose);

  return { server, workbench, updater, location, dispose };
}

// ------------------------------------------------------------------ API

let buildCache = { dir: '', at: 0, value: '' };

/** public/ 下所有文件最新的修改时间（毫秒，字符串）；2 秒内复用结果。 */
async function publicBuild(dir) {
  const now = Date.now();
  if (buildCache.dir === dir && now - buildCache.at < 2000) return buildCache.value;
  let latest = 0;
  for (const name of await readdir(dir, { recursive: true })) {
    try {
      const info = await stat(join(dir, name));
      if (info.isFile() && info.mtimeMs > latest) latest = info.mtimeMs;
    } catch { /* 读取途中被删的文件忽略 */ }
  }
  buildCache = { dir, at: now, value: String(Math.floor(latest)) };
  return buildCache.value;
}

function requestedZone(url, fallback) {
  const zone = url.searchParams.get('tz');
  if (zone === null) return fallback;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new WorkbenchError('invalid', 'tz 必须是有效的时区');
  }
  return zone;
}

async function handleApi(wb, req, res, url, publicDir, ai, island, updater,
  { storage, live, pickFolder, restart, updateClients, obsidian, relocate, canSettle }) {
  const route = `${req.method} ${url.pathname}`;
  try {
    if (req.method === 'POST' && STORAGE_POSTS.has(url.pathname)
      && req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      sendJson(res, 415, { code: 'unsupported-media-type' });
      return;
    }
    const body = req.method === 'POST' ? await readJson(req, url.pathname === '/api/import' ? IMPORT_LIMIT : BODY_LIMIT) : null;
    // 模型接入（CC Switch 式的供应商管理）与 AI 回顾：见 app/lib/ai-routes.js
    if (url.pathname.startsWith('/api/ai/')) {
      const payload = await handleAiRoute(route, { wb, body, url, ai });
      sendJson(res, 200, { ok: true, ...payload });
      return;
    }
    switch (route) {
      case 'GET /api/obsidian':
        sendJson(res, 200, obsidian.get());
        return;
      case 'GET /api/obsidian/detect':
        sendJson(res, 200, { vaults: detectObsidianVaults() });
        return;
      case 'POST /api/obsidian/config':
        sendJson(res, 200, obsidian.configure(body));
        return;
      case 'POST /api/obsidian/export':
        sendJson(res, 200, obsidian.run());
        return;
      case 'GET /api/storage':
        sendJson(res, 200, storage.info());
        return;
      case 'POST /api/storage/backup':
        sendJson(res, 200, storage.backup());
        return;
      case 'POST /api/storage/reveal':
        await storage.reveal(body?.target);
        sendJson(res, 200, { ok: true });
        return;
      case 'POST /api/storage/pick-folder':
        if (!pickFolder) sendJson(res, 501, { code: 'not-supported' });
        else sendJson(res, 200, await pickFolder());
        return;
      case 'POST /api/storage/relocate':
        sendJson(res, 200, await relocate(body?.dataDir, body?.mode));
        return;
      case 'POST /api/restart': {
        if (!restart) {
          sendJson(res, 200, { restartRequired: true, how: 'script' });
          return;
        }
        const result = await restart();
        sendJson(res, 200, { restarting: true });
        setTimeout(result.afterResponse, 150);
        return;
      }
      case 'GET /api/events':
        live.subscribe(res);
        if (!res.writableEnded) {
          updateClients.add(res);
          res.once('close', () => updateClients.delete(res));
        }
        return;
      case 'GET /api/review': {
        // 每日维护看板：某天（默认昨天）的摘要 + 已存的 AI 回顾（stale 表示记录在回顾之后又改过）
        const day = url.searchParams.get('day') || yesterdayOf(wb);
        if (!isValidDate(day)) throw new WorkbenchError('invalid', '日期格式应为 YYYY-MM-DD');
        // stale 的口径和生成回顾时一致：当天统计或当天任务正文变了都算
        const material = reviewMaterial(wb, day);
        const digest = material.digest;
        const hash = reviewHash(material);
        const saved = wb.readDailyReview(day);
        const review = saved ? { ...saved, stale: saved.factsHash !== hash } : null;
        // 看板「当天明细」也展示当天写了正文的任务与收获（只给标题和摘要，不给整篇正文）
        const notes = material.notes.map(({ taskId, title, edited, firstTime }) => ({ taskId, title, edited, firstTime }));
        const harvests = material.harvests.map(({ id, title, conclusion, tags }) => ({ id, title, conclusion, tags }));
        sendJson(res, 200, { ok: true, digest, factsHash: hash, review, notes, harvests, today: localDateOf(nowSeconds(), wb.timeZone) });
        return;
      }
      case 'GET /api/context': {
        // 给外部 AI 读的数据快照：?days=14&end=YYYY-MM-DD&notes=1&format=json|md
        const end = url.searchParams.get('end') || undefined;
        if (end && !isValidDate(end)) throw new WorkbenchError('invalid', 'end 日期格式应为 YYYY-MM-DD');
        const snapshot = contextSnapshot(wb, {
          endDay: end, days: Number(url.searchParams.get('days') || 14), includeNotes: url.searchParams.get('notes') === '1',
        });
        if (url.searchParams.get('format') === 'md') {
          const text = contextMarkdown(snapshot);
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' });
          res.end(text);
          return;
        }
        sendJson(res, 200, { ok: true, ...snapshot });
        return;
      }
      case 'GET /api/view': {
        const day = url.searchParams.get('day') || localDateOf(nowSeconds(), wb.timeZone);
        const tz = requestedZone(url, wb.timeZone);
        if (canSettle()) wb.settleExpired();
        const view = wb.readDay(day, tz);
        // 当前计划（只在看今天时有）：桌面灵动岛据此显示任务、开始时长；没有指定 prefer 时推荐也跟它走
        const now = wb.now();
        const found = day === localDateOf(now, tz) ? planNow(view.scheduled, now) : null;
        const clock = (t) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
          .format(new Date(t * 1000));
        const plan = found ? { ...found, start: clock(found.startsAt), end: clock(found.endsAt) } : null;
        const prefer = url.searchParams.get('prefer') || null;
        const planTask = !prefer && plan ? view.scheduled.find((b) => b.id === plan.blockId)?.task : null;
        const recommended = planTask ?? wb.recommend(day, prefer, tz);
        const focusLog = wb.readFocusLog(day, tz);
        const stats = wb.readStats(day, tz);
        sendJson(res, 200, { ok: true, view, recommended, plan, focusLog, stats });
        return;
      }
      case 'GET /api/month': {
        const month = url.searchParams.get('month') || localDateOf(nowSeconds(), wb.timeZone).slice(0, 7);
        const tz = requestedZone(url, wb.timeZone);
        sendJson(res, 200, { ok: true, days: wb.readMonth(month, tz) });
        return;
      }
      case 'GET /api/harvests': {
        // 收获库：?q=关键词&tag=标签&limit=50&offset=0 → { harvests, total, tags }
        const p = url.searchParams;
        sendJson(res, 200, { ok: true, ...wb.readHarvests({
          q: p.get('q') ?? '', tag: p.get('tag') ?? '', limit: p.get('limit') ?? 50, offset: p.get('offset') ?? 0,
          project: p.get('project'), task: p.get('task'), starred: p.get('starred') === '1', due: p.get('due') === '1',
        }) });
        return;
      }
      case 'GET /api/harvests/random': {
        sendJson(res, 200, wb.readRandomHarvest());
        return;
      }
      case 'GET /api/task-note': {
        const note = wb.readTaskNote(url.searchParams.get('task'));
        sendJson(res, 200, { ok: true, note });
        return;
      }
      case 'POST /api/command': {
        const command = body?.command ?? body;
        const result = execute(wb, command);
        sendJson(res, 200, { ok: true, result });
        return;
      }
      case 'POST /api/import': {
        // 只允许导入到空库，避免覆盖已有数据。
        const payload = body;
        if (!payload || payload.format !== 'learning-space-workbench' || payload.version !== 1) {
          throw new WorkbenchError('invalid', '不是本工作台的导出文件');
        }
        if (!payload.tables || typeof payload.tables !== 'object' || Array.isArray(payload.tables)
          || !Object.values(payload.tables).every(Array.isArray)) {
          throw new WorkbenchError('invalid', '备份 tables 必须是对象，每张表必须是数组');
        }
        let inserted = 0;
        wb.db.exec('BEGIN IMMEDIATE');
        try {
          const categories = wb.db.prepare('SELECT id, name, color, position, quadrant FROM task_categories ORDER BY position, id').all();
          const seedOnly = categories.length === DEFAULT_TASK_CATEGORIES.length && categories.every((row, index) => {
            const seed = DEFAULT_TASK_CATEGORIES[index];
            return Object.keys(seed).every(key => row[key] === seed[key]);
          });
          if ((categories.length && !seedOnly)
            || BACKUP_TABLES.some(t => t !== 'task_categories' && wb.db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get())) {
            throw new WorkbenchError('conflict', '当前库里已有数据，导入只支持空库');
          }
          if (Object.hasOwn(payload.tables, 'task_categories')) {
            if (payload.tables.task_categories.length > 8) throw new WorkbenchError('category_limit', '备份包含超过 8 个分类');
            wb.db.exec('DELETE FROM task_categories');
          }
          for (const table of BACKUP_TABLES) {
            const rows = payload.tables[table];
            if (!rows?.length) continue;
            const fields = new Set(wb.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
            for (const row of rows) {
              if (!row || typeof row !== 'object' || Array.isArray(row)) throw new WorkbenchError('invalid', `${table} 行格式错误`);
              const cols = Object.keys(row);
              if (!cols.length || cols.some(c => !fields.has(c))) throw new WorkbenchError('invalid', `${table} 字段错误`);
              const sql = `INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
              wb.db.prepare(sql).run(...cols.map((c) => row[c]));
              inserted += 1;
            }
          }
          wb.db.exec('COMMIT');
        } catch (err) {
          wb.db.exec('ROLLBACK');
          throw err;
        }
        if (inserted || Object.hasOwn(payload.tables, 'task_categories')) live.committed();
        sendJson(res, 200, { ok: true, inserted });
        return;
      }
      case 'GET /api/export': {
        // 整库导出为 JSON，便于备份与迁移。
        const data = {};
        for (const table of BACKUP_TABLES) {
          data[table] = wb.db.prepare(`SELECT * FROM ${table}`).all();
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="workbench-${stamp}.json"`,
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify({
          format: 'learning-space-workbench',
          version: 1,
          exportedAt: Math.floor(Date.now() / 1000),
          timeZone: wb.timeZone,
          tables: data,
        }, null, 2));
        return;
      }
      case 'GET /api/insights': {
        const days = Number(url.searchParams.get('days') || 14);
        const tz = requestedZone(url, wb.timeZone);
        const endDay = url.searchParams.get('day') || null;
        const insights = wb.readInsights(days, tz, endDay);
        sendJson(res, 200, { ok: true, insights });
        return;
      }
      case 'GET /api/island':
        sendJson(res, 200, { ok: true, supported: island.supported, running: island.running() });
        return;
      case 'POST /api/island':
        // 打开 / 关闭桌面灵动岛：{ action: 'open' | 'close' | 'toggle' } → { supported, running }
        sendJson(res, 200, { ok: true, ...(await island.handle(body?.action, req.socket.localPort)) });
        return;
      case 'GET /api/update':
        // 自动更新状态：当前版本、检查结果、下载进度、本机能否安装
        await updater.refreshPreference();
        sendJson(res, 200, { ok: true, update: updater.status() });
        return;
      case 'POST /api/update': {
        // { action: 'check' | 'download' | 'install' | 'settings', autoCheck? } → { update, result? }
        const action = body?.action;
        let result = null;
        try {
          if (action === 'check') await updater.check();
          else if (action === 'download') updater.download();
          else if (action === 'install') result = await updater.install(body.version);
          else if (action === 'settings') await updater.setAutoCheck(body.autoCheck);
          else if (action === 'later' || action === 'skip') await updater.setReminder(action, body.version);
          else throw new WorkbenchError('invalid', `未知更新操作：${action}`);
        } catch (err) {
          if (err instanceof UpdateError) throw new WorkbenchError(err.code === 'invalid' ? 'invalid' : 'conflict', err.message);
          throw err;
        }
        sendJson(res, 200, { ok: true, update: updater.status(), result });
        if (result?.afterResponse) setTimeout(result.afterResponse, 300);
        return;
      }
      case 'GET /api/health':
        // build：前端文件的最新修改时间。长期开着的窗口据此发现代码已更新并自动重载。
        sendJson(res, 200, { ok: true, timeZone: wb.timeZone, now: nowSeconds(), build: await publicBuild(publicDir),
          dataRev: live.revision(), version: updater.status().current });
        return;
      default:
        sendJson(res, 404, { ok: false, reason: 'invalid', message: `未知接口 ${route}` });
    }
  } catch (err) {
    if (err instanceof UpdateError) {
      sendJson(res, 409, { ok: false, reason: 'conflict', message: err.message });
      return;
    }
    if (err instanceof WorkbenchError) {
      const status = { missing: 404, not_found: 404, category_limit: 409, conflict: 409, 'restart-required': 409, invalid: 400, 'import-too-large': 413 }[err.reason] ?? 500;
      sendJson(res, status, { ok: false, reason: err.reason, message: err.message });
      return;
    }
    sendJson(res, 500, { ok: false, reason: 'storage', message: String(err?.message ?? err) });
  }
}

/** 把 workbench.d.ts 的 Command 映射到仓储方法。 */
export function execute(wb, command) {
  const type = command?.type;
  switch (type) {
    case 'createTask':
      return wb.createTask({
        id: command.id,
        title: command.title,
        course: command.course ?? '',
        estimatedSeconds: command.estimatedSeconds ?? null,
        projectId: command.projectId ?? null,
        categoryId: command.categoryId,
      });
    case 'createCategory':
    case 'updateCategory':
    case 'deleteCategory':
    case 'reorderCategories':
    case 'moveTask':
    case 'setCategoryQuadrant':
    case 'restoreQuadrants':
      return wb[type](command);
    case 'updateTask':
      return wb.updateTask({
        taskId: command.taskId,
        title: command.title,
        course: command.course,
        estimatedSeconds: command.estimatedSeconds,
        projectId: command.projectId ?? null,
      });
    case 'setTaskCompleted':
      return wb.setTaskCompleted({ taskId: command.taskId, completed: command.completed });
    case 'deleteTask':
      return wb.deleteTask({ taskId: command.taskId });
    case 'restoreTask':
      return wb.restoreTask({ taskId: command.taskId });
    case 'saveSchedule':
      return wb.saveSchedule({ block: command.block });
    case 'removeSchedule':
      return wb.removeSchedule({ blockId: command.blockId });
    case 'startFocus':
      return wb.startFocus({
        id: command.id,
        taskId: command.taskId ?? null,
        plannedSeconds: command.plannedSeconds,
      });
    case 'changeFocus':
      return wb.changeFocus({
        id: command.id,
        expectedRevision: command.expectedRevision,
        action: command.action,
      });
    case 'saveDayNote':
      return wb.saveDayNote({ note: command.note, expectedRevision: command.expectedRevision ?? null });
    case 'saveTaskNote':
      return wb.saveTaskNote(command.taskId, command.body, command.expectedRevision);
    case 'createProject':
      return wb.createProject({
        id: command.id, title: command.title, goal: command.goal, startDay: command.startDay,
        dueDay: command.dueDay ?? null, dailyMinutes: command.dailyMinutes ?? null, mainTaskId: command.mainTaskId,
      });
    case 'updateProject':
      return wb.updateProject({
        projectId: command.projectId, title: command.title, goal: command.goal,
        startDay: command.startDay, dueDay: command.dueDay, dailyMinutes: command.dailyMinutes,
      });
    case 'setProjectState':
      return wb.setProjectState({ projectId: command.projectId, action: command.action });
    case 'saveProjectLog':
      return wb.saveProjectLog({
        projectId: command.projectId, day: command.day, note: command.note, progress: command.progress ?? null,
      });
    // v4：收获库
    case 'createHarvest':
      return wb.createHarvest({
        id: command.id, day: command.day, title: command.title, conclusion: command.conclusion,
        points: command.points ?? [], todos: command.todos ?? [], tags: command.tags ?? [],
        source: command.source ?? '', sourceUrl: command.sourceUrl ?? '', projectId: command.projectId ?? null,
      });
    case 'updateHarvest':
      return wb.updateHarvest({
        harvestId: command.harvestId, day: command.day, title: command.title, conclusion: command.conclusion,
        points: command.points, todos: command.todos, tags: command.tags, sourceUrl: command.sourceUrl,
        projectId: command.projectId, taskId: command.taskId, images: command.images,
      });
    case 'setHarvestStar':
      return wb.setHarvestStar({ id: command.id, starred: command.starred });
    case 'setHarvestReview':
      return wb.setHarvestReview({ id: command.id, enabled: command.enabled });
    case 'reviewHarvest':
      return wb.reviewHarvest({ id: command.id, result: command.result });
    case 'deleteHarvest':
      return wb.deleteHarvest({ harvestId: command.harvestId });
    case 'promoteHarvestTodo':
      return wb.promoteHarvestTodo({
        harvestId: command.harvestId, index: command.index, taskId: command.taskId, course: command.course ?? '',
      });
    default:
      throw new WorkbenchError('invalid', `未知命令：${type}`);
  }
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    function onData(chunk) {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        req.off('data', onData);
        req.off('end', onEnd);
        req.resume();
        reject(limit === IMPORT_LIMIT ? new WorkbenchError('import-too-large', '备份文件超过 64 MiB 导入上限')
          : new WorkbenchError('invalid', '请求体过大'));
        return;
      }
      chunks.push(chunk);
    }
    function onEnd() {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new WorkbenchError('invalid', '请求体不是合法 JSON'));
      }
    }
    req.on('data', onData);
    req.once('end', onEnd);
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

// ------------------------------------------------------------------ 静态

async function serveStatic(req, res, pathname, publicDir, projectDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    res.end('Method Not Allowed');
    return;
  }
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  // 只允许访问 public/ 下的文件，以及根目录的图片素材。
  const isAsset = /^\/(desk|kitten)\.png$/.test(rel);
  const base = isAsset ? projectDir : publicDir;
  const target = normalize(join(base, rel.replace(/^\/+/, '')));
  if (!target.startsWith(base + sep) && target !== base) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const info = await stat(target);
    if (!info.isFile()) throw new Error('not a file');
    const data = await readFile(target);
    res.writeHead(200, {
      'content-type': MIME[extname(target).toLowerCase()] ?? 'application/octet-stream',
      'content-length': data.length,
      'cache-control': isAsset ? 'public, max-age=3600' : 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

// ------------------------------------------------------------------ 入口

export async function start({ port = 0, host = '127.0.0.1', ...options } = {}) {
  const app = createWorkbenchServer(options);
  const { server } = app;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    app.dispose();
    throw error;
  }
  const address = server.address();
  const url = `http://${host}:${address.port}/`;
  return { ...app, url, port: address.port };
}

// 直接 `node app/server.js` 运行时才启动。桌面版（Electron）里 argv[1] 可能是 --user-data-dir=… 之类的参数，
// 不能拿来拼 URL（以前这里会抛 Invalid URL，带参数启动桌面版就崩溃）。
const isEntry = (() => {
  try { return Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntry) {
  const port = Number(process.env.PORT ?? 7321);
  // 工作台固定按北京时间分日（用户 2026-11-21 决定），不跟随本机时区；需要时用 WORKBENCH_TZ 覆盖。
  const timeZone = process.env.WORKBENCH_TZ || 'Asia/Shanghai';
  const { url, location, updater } = await start({ port, timeZone, sourceLifecycle: true });
  await updater.loadSettings();
  if (location.dataDir) {
    try {
      const outcome = JSON.parse(await readFile(join(location.dataDir, 'source-update-result.json'), 'utf8'));
      if (outcome.ok ? outcome.to === APP_VERSION : [outcome.from, outcome.to].includes(APP_VERSION)) {
        updater.markUpdated(outcome);
      }
    } catch { /* 首次运行可能没有更新结果 */ }
  }
  updater.startSchedule();
  console.log(`学习工作台已启动：${url}`);
  console.log(`数据库：${location.dbPath}`);
  console.log(`时区：${timeZone}`);
  console.log(`schema：${SCHEMA_PATH}`);
}
