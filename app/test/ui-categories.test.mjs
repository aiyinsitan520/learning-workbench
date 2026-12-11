import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../server.js';
import { launch } from './browser.mjs';
import { fixture as gatewayFixture } from '../../gateway/test-fixture.mjs';

const dir = mkdtempSync(join(tmpdir(), 'wb-category-browser-'));
let app;
let base;
let page;

before(async () => {
  app = await start({ port: 0, dbPath: join(dir, 'test.db'), timeZone: 'Asia/Shanghai' });
  base = app.url.replace(/\/$/, '');
});
after(async () => {
  if (app) await new Promise(resolve => app.server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const until = (selector) => page.waitFor(`document.querySelector(${JSON.stringify(selector)})`);
const taskSelector = (root, id) => `${root} [data-category-task="${id}"]`;
const groupSelector = (root, id) => `${root} [data-category-drop="${id}"]`;
const inGroup = (root, id, category) => `${groupSelector(root, category)} [data-category-task="${id}"]`;
const point = (selector, fraction = .5) => page.evaluate(`
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) throw Error(${JSON.stringify(selector)});
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const r = el.getBoundingClientRect();
  return [r.left + r.width / 2, r.top + r.height * ${fraction}];
`);
const mouse = (type, xy, button = 'left') => page.send('Input.dispatchMouseEvent', {
  type, x: xy[0], y: xy[1], button, buttons: type === 'mouseReleased' ? 0 : button === 'left' ? 1 : 2,
  clickCount: type === 'mouseMoved' ? 0 : 1,
});
const touch = (type, xy) => page.send('Input.dispatchTouchEvent', {
  type, touchPoints: xy ? [{ x: xy[0], y: xy[1], id: 1 }] : [],
});
async function drop(from, to, fraction) {
  const target = await point(to, fraction);
  const source = await point(from);
  await mouse('mousePressed', source);
  await mouse('mouseMoved', target);
  await mouse('mouseReleased', target);
}
async function key(k, modifiers = 0) {
  const codes = { Escape: 27, ArrowUp: 38, ArrowDown: 40 };
  const props = { key: k, code: k, windowsVirtualKeyCode: codes[k] ?? k.charCodeAt(0), modifiers };
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...props });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...props });
}
async function command(body) {
  const response = await fetch(base + '/api/command', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
}
async function task(id, categoryId) { await command({ type: 'createTask', id, title: id, categoryId }); }
const readView = async (root = base) => (await (await fetch(root + '/api/view')).json()).view;
async function persisted(id, categoryId, root = base) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    if ((await readView(root)).pending.find(item => item.id === id)?.categoryId === categoryId) return;
    await sleep(50);
  }
  assert.fail(`未持久化 ${id} → ${categoryId}`);
}
const order = async (category) => (await readView()).pending.filter(item => item.categoryId === category).map(item => item.id);

test('desktop sidebar and matrix drag, undo, keyboard, context menu and planner use a shared pointer flow', async (t) => {
  await task('desk-a', 'q1');
  await task('desk-b', 'q1');
  await task('desk-c', 'q2');
  await task('desk-tray');
  page = await launch({ url: base + '/', timeZone: 'Asia/Shanghai', width: 1440, height: 960 });
  t.after(page.close);
  await until('#plannerGrid [data-plan-hour]');
  await page.click('[data-sidebar-view="tasks"]');
  const sidebar = '#pending';

  const source = await point(taskSelector(sidebar, 'desk-a'));
  await mouse('mousePressed', source);
  await mouse('mouseMoved', [source[0] + 3, source[1]]);
  assert.equal(await page.count('.category-float'), 0);
  await mouse('mouseReleased', [source[0] + 3, source[1]]);

  await drop(taskSelector(sidebar, 'desk-a'), groupSelector(sidebar, 'q2') + ' .category-head');
  await persisted('desk-a', 'q2');
  await page.goto(base + '/');
  await until(inGroup(sidebar, 'desk-a', 'q2'));

  await drop(taskSelector(sidebar, 'desk-c'), taskSelector(sidebar, 'desk-a'), .15);
  await page.waitFor(`document.querySelector('${groupSelector(sidebar, 'q2')} [data-category-task]').dataset.categoryTask === 'desk-c'`);
  await until('#categoryToast:not([hidden]) button');
  assert.deepEqual(await order('q2'), ['desk-c', 'desk-a']);

  const empty = groupSelector(sidebar, 'q3') + ' .category-empty';
  assert.ok(await page.evaluate(`return document.querySelector('${empty}').offsetHeight >= 44;`));
  const to = await point(empty);
  const from = await point(taskSelector(sidebar, 'desk-a'));
  await mouse('mousePressed', from);
  await mouse('mouseMoved', to);
  await until('.category-float');
  await until('.category-insert:not([hidden])');
  await key('Escape');
  await mouse('mouseReleased', to);
  await page.waitFor('!document.querySelector(".category-float")');
  assert.deepEqual(await order('q2'), ['desk-c', 'desk-a']);

  const invalid = [1000, 70];
  await drop(taskSelector(sidebar, 'desk-a'), empty);
  await persisted('desk-a', 'q3');
  await page.waitFor(`document.querySelector('#categoryToast:not([hidden])')?.textContent.includes('紧急不重要')`);
  await page.click('#categoryToast button');
  await persisted('desk-a', 'q2');
  assert.deepEqual(await order('q2'), ['desk-c', 'desk-a']);
  const cancelFrom = await point(taskSelector(sidebar, 'desk-a'));
  await mouse('mousePressed', cancelFrom);
  await mouse('mouseMoved', invalid);
  await mouse('mouseReleased', invalid);
  await page.waitFor('!document.querySelector(".category-float")');
  await persisted('desk-a', 'q2');

  await page.click(groupSelector(sidebar, 'q3') + ' [data-category-fold]');
  const folded = groupSelector(sidebar, 'q3') + ' [aria-expanded="false"]';
  await until(folded);
  const foldPoint = await point(folded);
  const foldSource = await point(taskSelector(sidebar, 'desk-a'));
  await mouse('mousePressed', foldSource);
  await mouse('mouseMoved', foldPoint);
  await page.waitFor(`!document.querySelector('${folded}')`);
  await key('Escape');
  await mouse('mouseReleased', foldPoint);

  await page.click('[data-page="matrix"]');
  await until('#matrixPage .matrix-cell[data-quadrant="1"]');
  await drop(taskSelector('#matrixPage', 'desk-tray'), '#matrixPage [data-quadrant="4"] .category-empty');
  await persisted('desk-tray', 'q4');
  await page.waitFor(`document.querySelector('#categoryToast:not([hidden])')?.textContent.includes('不重要不紧急')`);
  const matrixTask = taskSelector('#matrixPage', 'desk-tray') + ' [data-task-note]';
  await page.evaluate(`document.querySelector('${matrixTask}').focus()`);
  await key('1');
  await persisted('desk-tray', 'q1');
  await page.waitFor(`document.querySelector('#categoryToast:not([hidden])')?.textContent.includes('重要且紧急')`);
  await page.waitFor(`document.activeElement?.dataset.taskNote === 'desk-tray'`);
  await key('ArrowUp', 1);
  await page.waitFor(`document.querySelector('#matrixPage [data-quadrant="1"] [data-category-task]').dataset.categoryTask === 'desk-tray'`);
  await until('#categoryToast:not([hidden]) button');
  assert.deepEqual(await order('q1'), ['desk-tray', 'desk-b']);

  const context = await point(matrixTask);
  await mouse('mousePressed', context, 'right');
  await mouse('mouseReleased', context, 'right');
  await until('[role="menuitem"][aria-haspopup="menu"]');
  await page.click('[role="menuitem"][aria-haspopup="menu"]');
  await page.evaluate(`[...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent.includes('紧急不重要')).click()`);
  await persisted('desk-tray', 'q3');
  await page.waitFor(`document.querySelector('#categoryToast:not([hidden])')?.textContent.includes('紧急不重要')`);
  const shortcuts = [['2', 'q2', '重要不紧急'], ['3', 'q3', '紧急不重要'],
    ['4', 'q4', '不重要不紧急'], ['0', null, '未分类']];
  for (const [shortcut, category, categoryName] of shortcuts) {
    await page.evaluate(`document.querySelector('${matrixTask}').focus()`);
    await key(shortcut);
    await persisted('desk-tray', category);
    await page.waitFor(`document.querySelector('#categoryToast:not([hidden])')?.textContent.includes('已移到 ${categoryName}')`);
    await page.waitFor(`document.activeElement?.dataset.taskNote === 'desk-tray'`);
  }

  await page.click('[data-page="home"]');
  await drop(taskSelector(sidebar, 'desk-b'), '#plannerGrid [data-plan-hour]');
  await page.waitFor(`__wbState.view.scheduled.some(block => block.taskId === 'desk-b')`);
  assert.equal((await readView()).pending.find(item => item.id === 'desk-b').categoryId, 'q1');
  assert.deepEqual(page.pageErrors, []);
});

test('desktop category manager creates, edits, drags a category and assigns a quadrant', async (t) => {
  page = await launch({ url: base + '/', timeZone: 'Asia/Shanghai', width: 1440, height: 960 });
  t.after(page.close);
  await until('#plannerGrid [data-plan-hour]');
  await page.click('#categoryGear');
  await page.type('[data-category-new] input', '阅读');
  await page.click('[data-category-new] [data-category-color="c6"]');
  await page.click('[data-category-new] [type="submit"]');
  await page.waitFor(`[...document.querySelectorAll('[data-managed-category] input')].some(input => input.value === '阅读')`);
  const id = (await readView()).categories.find(item => item.name === '阅读').id;
  const row = `[data-managed-category="${id}"]`;
  assert.equal((await readView()).categories.find(item => item.id === id).color, 'c6');
  await page.type(row + ' input', '长文');
  await page.click(row + ' [type="submit"]');
  await page.evaluate(`const select = document.querySelector('${row} select'); select.value = '2';
    select.dispatchEvent(new Event('change', { bubbles: true }));`);
  await page.waitFor(`document.querySelector('${row} select option:checked').value === '2'`);
  const from = await point(row + ' [data-category-sort]');
  const to = await point('[data-managed-category="q3"]', .12);
  await mouse('mousePressed', from);
  await mouse('mouseMoved', to);
  await mouse('mouseReleased', to);
  await page.waitFor(`document.querySelector('[data-managed-category="q3"]').previousElementSibling?.dataset.managedCategory === '${id}'`);
  const view = await readView();
  assert.equal(view.categories.find(item => item.id === id).name, '长文');
  assert.equal(view.categories.find(item => item.id === id).quadrant, 2);
  assert.equal(view.categories.find(item => item.id === 'q2').quadrant, null);
});

test('matrix auto-scroll, optimistic rollback and six skin contrasts', async (t) => {
  for (let i = 0; i < 15; i++) await task(`scroll-${String(i).padStart(2, '0')}`, 'q4');
  page = await launch({ url: base + '/', timeZone: 'Asia/Shanghai', width: 1440, height: 960 });
  t.after(page.close);
  await until('#plannerGrid [data-plan-hour]');
  const scroll = await page.evaluate(`
    const panel = document.querySelector('#main');
    panel.style.minHeight = '180vh';
    const realFrame = window.requestAnimationFrame;
    const delayed = [];
    try {
      window.requestAnimationFrame = callback => delayed.push(callback);
      document.querySelector('#tools [data-page="matrix"]').click();
      window.scrollTo(0, 160);
      const before = scrollY;
      for (const callback of delayed) callback(performance.now());
      return { before, after: scrollY };
    } finally {
      window.requestAnimationFrame = realFrame;
      panel.style.minHeight = '';
      window.scrollTo(0, 0);
    }
  `);
  assert.deepEqual(scroll, { before: 160, after: 160 }, '下一帧恢复不能把用户滚动拉回顶端');
  const list = '#matrixPage [data-quadrant="4"] .matrix-cell-list';
  const edge = await point(list, .98);
  const from = await point(taskSelector('#matrixPage', 'desk-b'));
  await mouse('mousePressed', from);
  await mouse('mouseMoved', edge);
  await page.waitFor(`document.querySelector('${list}').scrollTop > 20`);
  await key('Escape');
  await mouse('mouseReleased', edge);
  await persisted('desk-b', 'q1');

  await page.evaluate(`
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (String(url).includes('/api/command') && String(options?.body).includes('moveTask')) {
        return new Promise(resolve => { window.failCategoryMove = () => resolve(new Response(
          JSON.stringify({ ok: false, reason: 'invalid', message: '模拟拒绝移动' }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )); });
      }
      return original(url, options);
    };
  `);
  await drop(taskSelector('#matrixPage', 'desk-b'), '#matrixPage [data-quadrant="3"] .matrix-cell-head');
  await until(inGroup('#matrixPage', 'desk-b', 'q3'));
  await page.evaluate('window.failCategoryMove()');
  await until(inGroup('#matrixPage', 'desk-b', 'q1'));
  assert.match(await page.text('#categoryToast'), /模拟拒绝移动/);
  await persisted('desk-b', 'q1');

  const ratios = await page.evaluate(`
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    function light(css) {
      ctx.clearRect(0,0,1,1);
      ctx.fillStyle = css;
      ctx.fillRect(0,0,1,1);
      const [r,g,b] = [...ctx.getImageData(0,0,1,1).data].map(value => {
        const channel = value / 255;
        return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
      });
      return .2126 * r + .7152 * g + .0722 * b;
    }
    return ['candy','mint','latte','mocha','nord','rose'].map(skin => {
      if (skin === 'mint') delete document.documentElement.dataset.skin;
      else document.documentElement.dataset.skin = skin;
      const ratios = [...document.querySelectorAll('.matrix-cell-head, .matrix-card')].map(item => {
        const a = light(getComputedStyle(item.querySelector('.tasktitle') ?? item).color);
        const b = light(getComputedStyle(item).backgroundColor);
        return (Math.max(a,b) + .05) / (Math.min(a,b) + .05);
      });
      return [skin, Math.min(...ratios)];
    });
  `);
  for (const [skin, ratio] of ratios) assert.ok(ratio >= 4.5, `${skin}: 象限与任务文字对比度 ${ratio}`);
});

async function openMobile(t, tasks = []) {
  const gateway = await gatewayFixture({ browser: true });
  t.after(gateway.close);
  const upstream = gateway.upstream.url.replace(/\/$/, '');
  for (const task of tasks) gateway.upstream.workbench.createTask(task);
  page = await launch({ width: 390, height: 844, timeZone: 'Asia/Shanghai' });
  t.after(page.close);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  const login = await gateway.login();
  assert.equal(login.status, 303);
  const [name, value] = login.headers.get('set-cookie').split(';', 1)[0].split('=');
  const cookie = await page.send('Network.setCookie', { name, value, url: gateway.origin, secure: true, httpOnly: true, path: '/' });
  assert.equal(cookie.success, true);
  await page.goto(gateway.origin + '/m.html');
  await until('.page[data-page="today"] .lane');
  return upstream;
}

async function atMobilePage(key) {
  await page.waitFor(`(() => {
    const panel = document.querySelector('.page[data-page="${key}"]');
    return panel && !panel.inert && Math.abs(panel.getBoundingClientRect().left) < 1;
  })()`);
}

async function tap(selector, fraction) {
  await touch('touchStart', await point(selector, fraction));
  await touch('touchEnd');
}

async function swipeRight(selector) {
  const [x, y] = await point(selector);
  assert.ok(x + 140 < 390, '起点右侧必须有足够滑动空间');
  await touch('touchStart', [x, y]);
  for (let distance = 20; distance <= 140; distance += 20) {
    await touch('touchMove', [x + distance, y]);
  }
  await touch('touchEnd');
}

test('mobile touches on a week date and category header tap their buttons or swipe to the preceding page', async (t) => {
  await openMobile(t);
  await page.click('#tabs [data-page="week"]');
  await atMobilePage('week');
  const weekDay = '.page.week .wk-day:nth-child(3)';
  const date = await page.evaluate(`return document.querySelector('${weekDay}').dataset.openDay;`);
  await tap(weekDay);
  await page.waitFor(`document.querySelector('#sheet.on h4')?.textContent.includes('${date}')`);
  await tap('#scrim', .15);
  await page.waitFor('!document.querySelector("#sheet").classList.contains("on")');
  await swipeRight(weekDay);
  await atMobilePage('tomorrow');
  assert.equal(await page.count('#sheet.on'), 0);

  await tap('#todoBtn');
  await atMobilePage('todo');
  const fold = '.page.todo [data-category-fold="q1"]';
  await tap(fold);
  await until(fold + '[aria-expanded="false"]');
  await swipeRight(fold);
  await atMobilePage('week');
  await tap('#todoBtn');
  await atMobilePage('todo');
  await until(fold + '[aria-expanded="false"]');
  await tap(fold);
  await until(fold + '[aria-expanded="true"]');
  assert.deepEqual(page.pageErrors, []);
});

test('mobile touch handle and long press move tasks, matrix expands, category management is a bottom sheet', async (t) => {
  const upstream = await openMobile(t, [{ id: 'phone-a', title: 'phone-a', categoryId: 'q1' }]);
  await page.click('#todoBtn');
  await atMobilePage('todo');
  const root = '.page.todo';
  const row = taskSelector(root, 'phone-a');
  const handle = row + ' [data-mobile-category-grip]';
  await until(handle);
  assert.ok(await page.evaluate(`const r=document.querySelector('${handle}').getBoundingClientRect(); return r.width>=44&&r.height>=44;`));
  const destination = await point(groupSelector(root, 'q2') + ' .category-head');
  const grip = await point(handle);
  await touch('touchStart', grip);
  await until('.category-float');
  await touch('touchMove', destination);
  await touch('touchEnd');
  await persisted('phone-a', 'q2', upstream);
  await until('#categoryToast:not([hidden]) button');
  await page.click('#categoryToast button');
  await persisted('phone-a', 'q1', upstream);

  await touch('touchStart', await point(row + ' .face'));
  await until('#sheet.on [data-todo-choice="move"]');
  await touch('touchEnd');
  await page.click('#sheet [data-todo-choice="move"]');
  await page.evaluate(`[...document.querySelectorAll('#sheet [data-category-choice]')].find(el => el.textContent.includes('紧急不重要')).click()`);
  await persisted('phone-a', 'q3', upstream);
  await page.waitFor(`document.querySelector('#categoryToast:not([hidden])')?.textContent.includes('紧急不重要')`);

  // Existing left swipe still exposes task deletion; closing it leaves the card assigned.
  const face = await point(row + ' .face');
  await touch('touchStart', face);
  for (let distance = 20; distance <= 140; distance += 20) {
    await touch('touchMove', [Math.max(14, face[0] - distance), face[1]]);
  }
  await touch('touchEnd');
  await until(row + ' .acts-r:not([inert]) [data-action="delete"]');
  await page.click('[data-todo-mode="matrix"]');
  if (!await page.count('.page.todo .matrix-cell')) await page.click('[data-todo-mode="matrix"]');
  await until('.page.todo .matrix-cell[data-quadrant="3"]');
  assert.equal(await page.count('.page.todo .matrix-cell:not([hidden])'), 4);
  await page.click('[data-expand-quadrant="3"]');
  assert.equal(await page.count('.page.todo .matrix-cell:not([hidden])'), 1);
  await page.click('[data-close-quadrant]');
  assert.equal(await page.count('.page.todo .matrix-cell:not([hidden])'), 4);
  await page.click('[data-mobile-manage]');
  await until('#sheet.on [data-mobile-category-manager]');
  await page.type('#sheet [data-category-new] input', '移动端');
  await page.click('#sheet [data-category-new] [type="submit"]');
  await page.waitFor(`[...document.querySelectorAll('#sheet [data-managed-category] input')].some(input => input.value === '移动端')`);
  assert.ok((await readView(upstream)).categories.some(item => item.name === '移动端'));
  assert.deepEqual(page.pageErrors, []);
});

test('mobile category drag retains capture across the inert source page and writes a schedule after hovering the date tab', async (t) => {
  const upstream = await openMobile(t, [{ id: 'phone-schedule', title: 'phone-schedule', categoryId: 'q3' }]);
  await page.click('#todoBtn');
  await atMobilePage('todo');
  const handle = taskSelector('.page.todo', 'phone-schedule') + ' [data-mobile-category-grip]';
  await until(handle);
  await page.evaluate(`const handle = document.querySelector('${handle}');
    window.categoryCapture = { id: null, lost: 0, handle };
    handle.addEventListener('gotpointercapture', event => { window.categoryCapture.id = event.pointerId; });
    handle.addEventListener('lostpointercapture', () => { window.categoryCapture.lost++; });`);
  const todayTab = await point('#tabs [data-page="today"]');
  await touch('touchStart', await point(handle));
  await touch('touchMove', todayTab);
  assert.equal(await page.count('.tab.on[data-page="todo"]'), 1, '掠过日期页签不会立即切页');
  await atMobilePage('today');
  assert.deepEqual(await page.evaluate(`
    const { id, lost, handle } = window.categoryCapture;
    return { inert: handle.closest('.page').inert, captured: id !== null && handle.hasPointerCapture(id), lost };
  `), { inert: true, captured: true, lost: 0 });
  const axis = await page.evaluate(`const r = document.querySelector('.page.today .lane').getBoundingClientRect();
    const scroller = document.querySelector('.page.today .scroller').getBoundingClientRect();
    return [r.left + r.width * .6, scroller.top + scroller.height * .5];`);
  await touch('touchMove', axis);
  await until('.mobile-category-plan');
  await touch('touchEnd');
  await page.waitFor(`[...document.querySelectorAll('.page.today .blk .n')].some(item => item.textContent === 'phone-schedule')`);
  const view = await readView(upstream);
  const blocks = view.scheduled.filter(block => block.taskId === 'phone-schedule');
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].plannedSeconds, 1800);
  assert.equal(view.pending.find(item => item.id === 'phone-schedule').categoryId, 'q3');
  assert.deepEqual(page.pageErrors, []);
});
