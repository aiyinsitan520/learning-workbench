import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, password } from './test-fixture.mjs';

const playwright = process.env.LW_PLAYWRIGHT_MODULE;

test('390×844 手机端经网关使用临时库', { skip: !playwright, timeout: 90_000 }, async (t) => {
  const { chromium } = await import(playwright);
  const app = await fixture({ browser: true });
  t.after(app.close);
  const browser = await chromium.launch({ executablePath: process.env.LW_CHROMIUM_PATH || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const client = await context.newCDPSession(page);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let expectRevisionConflict = false;
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (expectRevisionConflict && message.text().includes('409') && message.location().url === app.origin + '/api/command') return;
    errors.push(message.text());
  });

  const taskId = 'test-mobile-plan';
  const blockId = 'test-mobile-block';
  const first = (await (await fetch(app.upstream.url + 'api/view')).json()).view;
  const start = first.range.start + 86400 + 9 * 3600;
  const tomorrow = new Date((start + 8 * 3600) * 1000).toISOString().slice(0, 10);
  const readBlock = async () => {
    const data = await (await fetch(app.upstream.url + 'api/view?day=' + tomorrow)).json();
    return data.view.scheduled.find((block) => block.id === blockId);
  };
  app.upstream.workbench.createTask({ id: taskId, title: '手机验收计划', course: '日计划' });
  app.upstream.workbench.saveSchedule({ block: { id: blockId, taskId, startsAt: start, plannedSeconds: 3600 } });

  const wait = (predicate, arg) => page.waitForFunction(predicate, arg, { timeout: 7000 });
  const openToday = () => page.locator('.tab[data-page="today"]').tap();
  const openTomorrow = () => page.locator('.tab[data-page="tomorrow"]').tap();
  const block = () => page.locator('.page.tomorrow .blk').filter({ hasText: '手机验收计划' });
  const sendTouch = (type, x, y) => client.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
  });
  async function swipe(x, y, dx, dy, hold = false) {
    if (await page.locator('.detail.open').count()) {
      await wait(() => Math.abs(document.querySelector('.detail.open').getBoundingClientRect().left) < 1);
    }
    await sendTouch('touchStart', x, y);
    if (hold) {
      await page.locator('.blk.lifted').waitFor({ timeout: 5000 });
    }
    for (let i = 1; i <= 12; i++) {
      await sendTouch('touchMove', x + dx * i / 12, y + dy * i / 12);
    }
    await sendTouch('touchEnd');
  }

  await t.test('登录并默认打开明天，横滑切到一周', async () => {
    await page.goto(app.origin);
    await page.getByLabel('访问密码').fill(password);
    await page.getByRole('button', { name: '登录' }).tap();
    await page.locator('.tab.on[data-page="tomorrow"]').waitFor();
    await block().waitFor();
    await swipe(320, 160, -210, 0);
    assert.equal(await page.locator('.tab.on').textContent(), '一周');
    await openToday();
    assert.equal(await page.locator('.tab.on').textContent(), '今天');
    await openTomorrow();
  });

  await t.test('正文左滑留在原页，右滑返回', async () => {
    await block().locator('.face').tap();
    await page.locator('.detail.open').waitFor();
    await swipe(320, 330, -215, 0);
    assert.equal(await page.locator('.detail.open').count(), 1);
    await swipe(50, 330, 215, 0);
    await page.locator('.detail.open').waitFor({ state: 'detached' });
  });

  await t.test('触屏长按拖动改期，刷新后时间保留', async () => {
    const bbox = await page.waitForFunction(() => {
      const el = [...document.querySelectorAll('.page.tomorrow .blk')].find((item) => item.textContent.includes('手机验收计划'));
      const rect = el?.getBoundingClientRect();
      return rect?.width && { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    });
    const rect = await bbox.jsonValue();
    const hour = await page.locator('.page.tomorrow .lane').evaluate((lane) => lane.clientHeight / 18);
    await swipe(rect.x + rect.width / 2, rect.y + rect.height / 2, 0, hour, true);
    await wait(() => document.querySelector('.page.tomorrow .blk .t')?.textContent === '10:00');
    assert.equal((await readBlock()).startsAt, start + 3600);
    await page.reload();
    await block().waitFor();
    assert.equal(await block().locator('.t').textContent(), '10:00');
  });

  await t.test('拖上下边改时长，可撤销', async () => {
    const hour = await page.locator('.page.tomorrow .lane').evaluate((lane) => lane.clientHeight / 18);
    const drag = async (edge, dy) => {
      const grip = await block().locator(`.grip.${edge}`).boundingBox();
      await swipe(grip.x + grip.width / 2, grip.y + grip.height / 2, 0, dy);
    };
    await drag('bot', hour / 2);
    await page.getByText('已改为 10:00–11:30', { exact: true }).waitFor();
    assert.deepEqual(await readBlock().then(({ startsAt, plannedSeconds }) => [startsAt, plannedSeconds]), [start + 3600, 5400]);
    await page.getByRole('button', { name: '撤销' }).tap();
    await wait(() => document.querySelector('#toastMsg')?.textContent === '已撤销');
    assert.equal((await readBlock()).plannedSeconds, 3600);

    await drag('top', -hour / 4);
    await page.getByText('已改为 09:45–11:00', { exact: true }).waitFor();
    assert.deepEqual(await readBlock().then(({ startsAt, plannedSeconds }) => [startsAt, plannedSeconds]), [start + 2700, 4500]);
    await wait(() => document.querySelector('.page.tomorrow .blk .t')?.textContent === '09:45');
    await page.getByRole('button', { name: '撤销' }).tap();
    await wait(() => document.querySelector('.page.tomorrow .blk .t')?.textContent === '10:00');
    assert.deepEqual(await readBlock().then(({ startsAt, plannedSeconds }) => [startsAt, plannedSeconds]), [start + 3600, 3600]);

    await block().locator('.grip.bot').tap();
    await page.locator('.detail.open h2').filter({ hasText: '手机验收计划' }).waitFor();
    await swipe(50, 345, 215, 0);
    await page.locator('.detail.open').waitFor({ state: 'detached' });
  });

  await t.test('右滑完成后出现彩花，撤销会恢复任务状态', async () => {
    const bbox = await page.waitForFunction(() => {
      const el = [...document.querySelectorAll('.page.tomorrow .blk')].find((item) => item.textContent.includes('手机验收计划'));
      const rect = el?.getBoundingClientRect();
      return rect?.width && { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    });
    const rect = await bbox.jsonValue();
    await swipe(rect.x + 43, rect.y + rect.height / 2, 180, 0);
    await page.locator('body > canvas').waitFor();
    await page.locator('#cheer.on').waitFor();
    await page.locator('.page.tomorrow .blk.done').waitFor();
    assert.ok((await readBlock()).task.completedAt);
    await page.getByRole('button', { name: '撤销' }).tap();
    await page.locator('.page.tomorrow .blk.done').waitFor({ state: 'detached' });
    assert.equal((await readBlock()).task.completedAt, null);
  });

  await t.test('正文安全渲染、自动保存及冲突处理', async () => {
    const initial = '# 测试标题\n- [x] 完成\n<script>window.untrusted = true</script>\n**粗体**';
    app.upstream.workbench.saveTaskNote(taskId, initial, 0);
    await block().locator('.face').tap();
    await page.getByRole('heading', { name: '测试标题' }).waitFor();
    assert.equal(await page.locator('.md strong').textContent(), '粗体');
    assert.match(await page.locator('.md').textContent(), /<script>/);
    assert.equal(await page.evaluate(() => window.untrusted), undefined);
    await page.getByText('编辑', { exact: true }).tap();
    const editor = page.getByRole('textbox', { name: '编辑正文' });
    await editor.fill('本机正文');
    await page.getByText('已保存', { exact: true }).waitFor();
    assert.equal(app.upstream.workbench.readTaskNote(taskId).body, '本机正文');

    const revision = app.upstream.workbench.readTaskNote(taskId).revision;
    app.upstream.workbench.saveTaskNote(taskId, '来自另一窗口', revision);
    expectRevisionConflict = true;
    await editor.fill('冲突时保留这份草稿');
    const overwrite = page.getByText('已读取新版本 · 点此用你的草稿覆盖');
    await overwrite.waitFor();
    assert.equal(await editor.inputValue(), '冲突时保留这份草稿');
    assert.equal(app.upstream.workbench.readTaskNote(taskId).body, '来自另一窗口');
    await page.getByText('查看服务器上的版本').tap();
    await page.getByText('来自另一窗口', { exact: true }).waitFor();
    await overwrite.tap();
    await page.getByText('已保存', { exact: true }).waitFor();
    expectRevisionConflict = false;
    assert.equal(app.upstream.workbench.readTaskNote(taskId).body, '冲突时保留这份草稿');
    await page.getByText('预览', { exact: true }).tap();
    await swipe(50, 345, 215, 0);
    await page.locator('.detail.open').waitFor({ state: 'detached' });
  });

  await t.test('远端变更后，重叠的两个时间块都能打开正文', async () => {
    const id = 'test-mobile-overlap';
    app.upstream.workbench.createTask({ id, title: '重叠验收', course: '日计划' });
    app.upstream.workbench.saveSchedule({ block: {
      id: 'test-overlap-block', taskId: id, startsAt: start + 3600, plannedSeconds: 1800,
    } });
    const other = page.locator('.page.tomorrow .blk').filter({ hasText: '重叠验收' });
    await other.waitFor();
    const firstRect = await block().boundingBox();
    const secondRect = await other.boundingBox();
    assert.ok(firstRect.x + firstRect.width <= secondRect.x || secondRect.x + secondRect.width <= firstRect.x);
    for (const [target, title] of [[other, '重叠验收'], [block(), '手机验收计划']]) {
      await target.locator('.face').tap();
      await page.locator('.detail.open h2').filter({ hasText: title }).waitFor();
      await swipe(50, 345, 215, 0);
      await page.locator('.detail.open').waitFor({ state: 'detached' });
    }
  });

  await t.test('空白长按排进已有待办，推迟后可撤销', async () => {
    await wait(() => {
      const app = document.querySelector('#app');
      return !app.inert && !app.getAnimations().some((animation) => animation.playState === 'running');
    });
    const scroller = page.locator('.page.tomorrow .scroller');
    await scroller.evaluate((el) => { el.scrollTop = 0; });
    const point = await page.waitForFunction(() => {
      const lane = document.querySelector('.page.tomorrow .lane');
      const rect = lane.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      for (const hour of [2, 2.5, 1.5, 3]) {
        const y = rect.top + lane.clientHeight * hour / 18;
        const target = document.elementFromPoint(x, y);
        if (target === lane) return { x, y };
      }
      return false;
    });
    const { x, y } = await point.jsonValue();
    await sendTouch('touchStart', x, y);
    await page.locator('.ghost').waitFor();
    await sendTouch('touchEnd');
    await page.locator('.sheet.on').getByRole('heading', { name: /新建计划/ }).waitFor();
    await page.locator('.sheet.on').getByRole('button', { name: '整理电路实验数据' }).tap();
    await page.locator('.sheet.on').getByRole('button', { name: '保存' }).tap();
    const scheduled = page.locator('.page.tomorrow .blk').filter({ hasText: '整理电路实验数据' });
    await scheduled.waitFor();
    const rect = await scheduled.boundingBox();
    await swipe(rect.x + rect.width * .72, rect.y + rect.height / 2, -165, 0);
    await scheduled.getByRole('button', { name: '推迟', exact: true }).tap();
    await scheduled.waitFor({ state: 'detached' });
    await page.getByText('已推迟一天', { exact: true }).waitFor();
    await page.getByRole('button', { name: '撤销' }).tap();
    await scheduled.waitFor();
  });

  await t.test('左滑删除任务，排期和待办都消失，撤销后原样恢复', async () => {
    const id = 'test-mobile-delete';
    app.upstream.workbench.createTask({ id, title: '删除验收', course: '日计划' });
    app.upstream.workbench.saveSchedule({ block: { id: 'test-delete-block', taskId: id, startsAt: start + 5 * 3600, plannedSeconds: 1800 } });
    const target = page.locator('.page.tomorrow .blk').filter({ hasText: '删除验收' });
    await target.waitFor();
    await target.scrollIntoViewIfNeeded();
    const rect = await target.boundingBox();
    await swipe(rect.x + rect.width * .72, rect.y + rect.height / 2, -190, 0);
    await target.getByRole('button', { name: '删除', exact: true }).tap();
    await target.waitFor({ state: 'detached' });
    await page.getByText('已删除「删除验收」', { exact: true }).waitFor();
    const view = (await (await fetch(app.upstream.url + 'api/view?day=' + tomorrow)).json()).view;
    assert.equal(view.scheduled.some((block) => block.taskId === id), false);
    assert.equal(view.pending.some((task) => task.id === id), false);
    await page.getByRole('button', { name: '撤销' }).tap();
    await target.waitFor();
    assert.equal((await (await fetch(app.upstream.url + 'api/view?day=' + tomorrow)).json()).view.scheduled
      .find((block) => block.taskId === id)?.plannedSeconds, 1800);
  });

  await t.test('字号提高时间线，页签和皮肤选择保留', async () => {
    const height = () => page.locator('.page.tomorrow .lane').evaluate((lane) => lane.clientHeight);
    const before = await height();
    await page.getByRole('button', { name: '设置' }).tap();
    await page.locator('[data-font-size="xl"]').tap();
    assert.ok(await height() > before);
    await page.locator('[data-toggle="after"]').tap();
    await page.locator('[data-up="after"]').tap();
    await page.locator('[data-home="after"]').tap();
    await page.locator('[data-skin-choice="mocha"]').tap();
    await page.locator('[data-close]').tap();
    await page.reload();
    await page.locator('.tab.on[data-page="after"]').waitFor();
    assert.equal(await page.locator('html').getAttribute('data-font'), 'xl');
    assert.equal(await page.locator('html').getAttribute('data-skin'), 'mocha');
    assert.deepEqual(await page.locator('.tab').allTextContents(), ['今天', '明天', '后天', '一周']);
  });

  await t.test('无控制台错误和页面横向溢出', async () => {
    const fits = await page.evaluate(() => document.documentElement.scrollWidth === innerWidth && document.body.scrollWidth === innerWidth);
    assert.equal(fits, true);
    assert.deepEqual(errors, []);
  });
});
