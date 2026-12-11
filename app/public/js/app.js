// 应用外壳：状态、读取、命令、路由与事件代理。
// 画面部件分在 nav.js（工具条）、focus.js（灵动岛 / 管家）、dialogs.js（弹窗）、
// planner.js（日计划）、task-notes.js（任务正文）、views.js（各页 HTML）。
import { api, ApiError, newId } from './api.js';
import { $, learnZone, localToday, notify, modal, closeDialog, prefs, prefersReducedMotion } from './dom.js';
import { hydrateIcons } from './icons.js';
import {
  bindCategoryManager, categoryId, categoryTaskForm, createTaskMover, renderMatrix,
  setCategoryFold, UNCATEGORIZED,
} from './matrix.js';
import { bindPlanner, DEFAULT_PLAN_SECONDS } from './planner.js';
import { bindTaskNotes } from './task-notes.js';
import { bindToolbar } from './nav.js';
import { bindFocusChrome, remainingSeconds } from './focus.js';
import { createDialogs } from './dialogs.js';
import { bindSkins } from './skins.js';
import { showBoard, refreshBoard } from './board.js';
import { showAiSettings } from './ai-settings.js';
import { showStorage, STORAGE_PAGE_KEY } from './storage-page.js';
import { bindProjects } from './projects.js';
import { bindPipTimer } from './pip.js';
import { focusSecondsFor } from './plan-now.js';
import { bindUpdates } from './update.js';
import { showHarvest, openHarvestCapture, refreshHarvest } from './harvest.js';
import { startLive, openNoteHasDraft, refreshOpenNote, restoreLiveView } from './live.js';
import { registerContextMenu, isContextMenuOpen } from './context-menu.js';
import { bindTour, isTourActive } from './tour.js';
import {
  PAGES, LEGACY_PAGES, activityPage, calendarPage, focusPage, mmss, renderDone,
  renderPending, renderProgress, renderRail, taskTitle, todoTasks, weekdayOf, PLAN_COURSE, clockOf,
} from './views.js';

const FOLD_KEY = 'workbench.compact';
const FONT_KEY = 'workbench.font';
const MONTH_PAGES = new Set(['calendar', 'activity']);
const PAGE_KEYS = { 1: 'home', 2: 'calendar', 3: 'focus', 4: 'activity', 5: 'review', 6: 'harvest' };

const state = {
  page: new URLSearchParams(location.search).get('page') === 'review' ? 'review' : 'home',
  // 首次读取时 day 为空，服务按自己的时区（默认北京时间）返回「今天」，之后以它为准。
  day: '',
  month: '',
  timeZone: '',
  // 服务端认定的"今天"，用来判断页面是否停在今天（跨午夜时自动跟随）
  todayDay: '',
  // 用户手动切到别的日期后置 true，跨午夜不再自动跟随
  userPinnedDate: false,
  monthDays: [],
  view: null,
  stats: null,
  focusLog: [],
  recommended: null,
  selectedTaskId: null,
  editorTaskId: null,
  editorBlockId: null,
  // 手动选的番茄钟时长（秒）；null = 跟随当前计划时间块，没有对应计划时 25 分钟（见 plan-now.js）
  focusPlanned: null,
  freeFocus: false,
  scrolls: {},
  pendingScroll: null,
  busy: false,
};

// ---------------------------------------------------------------- 查询

function findTask(taskId) {
  if (!taskId) return null;
  const { view } = state;
  return view.pending.find((t) => t.id === taskId)
    ?? view.completedOnDay.find((t) => t.id === taskId)
    ?? view.scheduled.find((b) => b.taskId === taskId)?.task;
}

const taskName = (taskId) => taskTitle(state.view, taskId);
const errorText = (err) => (err instanceof ApiError ? err.message : String(err));

// ---------------------------------------------------------------- 读取

let refreshSeq = 0;

async function refresh(canApply) {
  const seq = ++refreshSeq;
  // 重绘会替换 innerHTML 并把滚动归零；用滚动事件里记下的值还原。
  if (state.pendingScroll == null) state.pendingScroll = state.scrolls[state.page] ?? 0;
  try {
    const payload = await api.view(state.day, state.selectedTaskId);
    if (canApply && !canApply()) return false;
    if (seq !== refreshSeq) return;
    learnZone(payload.view);
    Object.assign(state, {
      view: payload.view, stats: payload.stats, focusLog: payload.focusLog, recommended: payload.recommended,
    });
    if (!state.day) {
      state.day = payload.view.day;
      state.month = state.day.slice(0, 7);
      state.timeZone = payload.view.timeZone;
    // 记下"现在按工作台时区是哪一天"，用于跨午夜自动翻页
    state.todayDay = localToday(payload.view.timeZone);
    } else if (state.timeZone && payload.view.timeZone !== state.timeZone) {
      // 服务换了时区（例如重启后改成北京时间）：旧页面算出的钟点会错位，整页重载。
      location.reload();
      return;
    }
    if (!state.view.pending.some((t) => t.id === state.selectedTaskId)) {
      state.selectedTaskId = state.recommended?.id ?? state.view.pending[0]?.id ?? null;
    }
    draw();
  } catch (err) {
    notify(errorText(err), 'bad');
  }
}

let monthRequest = 0;

async function refreshMonth(canApply) {
  const seq = ++monthRequest;
  const month = state.month;
  const current = () => seq === monthRequest && month === state.month && (!canApply || canApply());
  try {
    const { days } = await api.month(month);
    if (!current()) return false;
    state.monthDays = days;
    draw();
  } catch (err) {
    if (current()) notify(errorText(err), 'bad');
  }
}

/** 写操作后的统一刷新：当天视图，必要时连同月历。 */
async function reload(canApply) {
  if (await refresh(canApply) === false) return false;
  if (MONTH_PAGES.has(state.page)) return refreshMonth(canApply);
}

// ---------------------------------------------------------------- 绘制

let pendingMarkup = '';

function drawSidebar(editorTaskId) {
  const { view } = state;
  $('#count').textContent = todoTasks(view).length;
  const nextPending = renderPending(state, editorTaskId);
  if (nextPending !== pendingMarkup) {
    $('#pending').innerHTML = nextPending;
    pendingMarkup = nextPending;
  }
  planner.render(view);
  projects.render(view);
  $('#railList').innerHTML = renderRail(state);
}

function drawSummary() {
  $('#doneCount').textContent = state.view.completedOnDay.length;
  $('#done').innerHTML = renderDone(state);
  const p = renderProgress(state);
  $('#percent').textContent = `${p.pct}%`;
  $('#progress').style.width = `${p.pct}%`;
  $('#minutes').textContent = p.minutes;
  $('#sessions').textContent = p.sessions;
}

function drawMain(editorTask) {
  if (state.page === 'home') {
    taskNotes.render(editorTask, state.editorBlockId, state.view.openFocus);
    return;
  }
  taskNotes.leave();
  if (state.page === 'matrix') {
    const host = $('#mainContent');
    const body = renderMatrix(state.view, todoTasks(state.view));
    if (!host.querySelector('#matrixPage')) {
      host.innerHTML = `<section id="matrixPage"><div class="topline"><h1>四象限</h1>
        <button type="button" class="light" data-manage-categories>管理分类</button></div><div id="matrixBody"></div></section>`;
    }
    const content = $('#matrixBody');
    if (content.matrixMarkup !== body) {
      const old = [...content.querySelectorAll('[data-drag-scroll]')];
      const scroll = old.map(el => [el.scrollTop, el.scrollLeft]);
      const focused = document.activeElement;
      const focusedTask = content.contains(focused) && focused.closest('[data-category-task]')?.dataset.categoryTask;
      const focusAction = focused?.hasAttribute('data-complete') ? 'data-complete' : 'data-task-note';
      content.innerHTML = body;
      content.matrixMarkup = body;
      content.querySelectorAll('[data-drag-scroll]').forEach((el, index) => {
        if (scroll[index]) [el.scrollTop, el.scrollLeft] = scroll[index];
      });
      if (focusedTask) {
        content.querySelector(`[${focusAction}="${CSS.escape(focusedTask)}"]`)?.focus({ preventScroll: true });
      }
    }
    return;
  }
  // 每日维护看板与模型接入页自己管理内容和刷新，只在进入时调用一次
  if (state.page === 'review') {
    showBoard($('#mainContent'), moduleCtx);
    return;
  }
  if (state.page === 'ai') {
    showAiSettings($('#mainContent'), moduleCtx);
    return;
  }
  if (state.page === 'harvest') {
    showHarvest($('#mainContent'), moduleCtx);
    return;
  }
  if (state.page === STORAGE_PAGE_KEY) {
    showStorage($('#mainContent'), moduleCtx);
    return;
  }
  const body = { calendar: calendarPage, focus: focusPage, activity: activityPage }[state.page](state);
  const date = new Date(`${state.day}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  $('#mainContent').innerHTML = `<div class="topline"><h1>${PAGES[state.page]}</h1>
    <span class="datecode">${date}</span></div>${body}`;
}

function draw() {
  if (!state.view) return;
  const scroll = state.pendingScroll;
  state.pendingScroll = null;
  const [y, m, d] = state.day.split('-').map(Number);
  $('#todayText').textContent = `${y} 年 ${m} 月 ${d} 日`;
  $('#weekday').textContent = weekdayOf(state.day);
  document.body.dataset.page = state.page;
  $('#contextPage').textContent = PAGES[state.page];
  toolbar.select(state.page);
  // 「收获」上有待复习的卡片时亮小红点（T-W8b）
  const harvestDot = $('[data-harvest-dot]');
  if (harvestDot) harvestDot.hidden = !(Number(state.view.harvestDue) > 0);

  const editorTask = findTask(state.editorTaskId) ?? findTask(state.selectedTaskId);
  drawSidebar(editorTask?.id);
  drawSummary();
  drawMain(editorTask);
  if (state.page === 'focus') tick();
  focusChrome.draw();
  pipTimer.update();

  if (scroll != null) {
    // DOM 已换完，同步恢复一次，再等一帧兜住图片撑高。
    // 用户在这期间可能已经滚到目标卡片，不能把视口拉回旧位置。
    window.scrollTo(0, scroll);
    const appliedY = window.scrollY;
    const page = state.page;
    requestAnimationFrame(() => {
      if (state.page === page && window.scrollY === appliedY) window.scrollTo(0, scroll);
    });
  }
}

// ---------------------------------------------------------------- 路由

let pageFade;

function gotoPage(page, { animate = true } = {}) {
  page = PAGES[page] ? page : LEGACY_PAGES[page];
  if (!PAGES[page]) return;
  const previous = state.page;
  state.page = page;
  state.pendingScroll = state.scrolls[page] ?? 0;
  draw();
  if (previous !== page) {
    pageFade?.cancel();
    if (animate && !prefersReducedMotion()) {
      pageFade = $('#main').animate([{ opacity: 0.94 }, { opacity: 1 }], { duration: 120, easing: 'ease-out' });
    }
  }
  if (MONTH_PAGES.has(page)) void refreshMonth();
}

// ---------------------------------------------------------------- 计时

// 页面可能从昨天一直开着：跨过北京时间午夜后自动翻到新的一天。
// 只在「用户没手动切到别的日期」时翻页，避免打断正在翻旧账的人。
let midnightCheckedAt = 0;

function checkDayRollover() {
  if (!state.view?.timeZone) return;
  const now = Date.now();
  if (now - midnightCheckedAt < 5000) return; // 5 秒查一次就够
  midnightCheckedAt = now;

  const today = localToday(state.view.timeZone);
  if (!today) return;

  const previousToday = state.todayDay;
  if (!previousToday) { state.todayDay = today; return; }
  if (today === previousToday) return; // 还没跨日

  state.todayDay = today;
  // 用户手动翻到了别的日期，就不抢他的视图；等他点「今天」再恢复跟随。
  if (state.userPinnedDate) return;
  if (state.noteDirty) return; // 有未保存手记时不抢焦点

  state.day = today;
  state.month = today.slice(0, 7);
  void reload();
}

// 页面可能开着好几天：前端代码更新后，旧窗口还在跑旧代码（日期、时区都可能算错）。
// 每 30 秒问一次服务的 build，变了就在「没有对话框、没有拖动、手记已保存」时整页重载。
let pageBuild = null;
let buildCheckedAt = 0;
// 右键菜单开着时也先别重绘：菜单指向的卡片会被换掉（T-W7）；引导进行中也不重绘，免得高亮的元素被换掉（T-W9）
const refreshBlocked = () => $('#dialog')?.open || document.querySelector('.planner-dragging, .category-dragging') || state.busy
  || isContextMenuOpen() || isTourActive();

async function checkBuild(force = false) {
  const now = Date.now();
  if (!force && now - buildCheckedAt < 30000) return;
  buildCheckedAt = now;
  let build;
  try { ({ build } = await api.health()); } catch { return; }
  if (!build) return;
  if (pageBuild === null) { pageBuild = build; return; }
  if (build === pageBuild) return;
  if (refreshBlocked()) { buildCheckedAt = 0; return; } // 忙完下一次 tick 再试
  try { await taskNotes.saveNow(); } catch { /* 保存失败也不丢：beforeunload 会拦 */ }
  if (taskNotes.hasUnsavedWork()) return;
  location.reload();
}

let liveTimer;
const liveBlocked = () => refreshBlocked() || taskNotes.hasUnsavedWork() || openNoteHasDraft();
const noteReloadBlocked = () => liveBlocked() || $('#taskNameForm:not([hidden])') || $('#newTitle')?.value.trim();
function queueLiveRefresh() {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(async () => {
    if (liveBlocked()) { queueLiveRefresh(); return; }
    if (await reload(() => !liveBlocked()) === false || liveBlocked()) { queueLiveRefresh(); return; }
    // T-W8b（含 T-W1 遗留）：每日维护看板与收获页跟着 live change 重读；有编辑中的内容时跳过，等下一次。
    if (!liveBlocked()) {
      if (state.page === 'review') refreshBoard();
      else if (state.page === 'harvest') refreshHarvest();
    }
    try {
      if (await refreshOpenNote(api, state, noteReloadBlocked) === 'defer') queueLiveRefresh();
    } catch { /* 连接恢复时由下一次变化或重连补上 */ }
  }, 300);
}

function tick() {
  checkDayRollover();
  void checkBuild();
  pipTimer?.update();
  const open = state.view?.openFocus;
  const clock = $('#clock');
  if (!open) {
    if (clock) clock.textContent = mmss(focusSecondsFor(state, state.freeFocus ? null : state.selectedTaskId));
    return;
  }
  const left = remainingSeconds(open);
  if (clock) clock.textContent = mmss(Math.max(0, left));
  if (open.state === 'running' && left <= 0) {
    void run(
      () => api.command({ type: 'changeFocus', id: open.id, expectedRevision: open.revision, action: 'finish' }),
      { success: '时间到，本轮专注已记录' },
    );
  }
}

// ---------------------------------------------------------------- 命令

async function run(fn, { success } = {}) {
  if (state.busy) return undefined;
  state.busy = true;
  try {
    await fn();
    if (success) notify(success);
    await reload();
    return true;
  } catch (err) {
    notify(errorText(err), 'bad');
    if (err instanceof ApiError && err.reason === 'conflict') await refresh();
    return false;
  } finally {
    state.busy = false;
  }
}

function changeFocus(action, success) {
  const open = state.view.openFocus;
  return run(() => api.command({ type: 'changeFocus', id: open.id, expectedRevision: open.revision, action }), { success });
}

const commands = {
  complete: (id) => run(() => api.command({ type: 'setTaskCompleted', taskId: id, completed: true }),
    { success: '已完成，可在右侧撤销' }),
  undo: (id) => run(() => api.command({ type: 'setTaskCompleted', taskId: id, completed: false }),
    { success: '已撤销完成' }),
  start: async () => {
    if (state.view.openFocus) { gotoPage('focus'); return; }
    const taskId = state.freeFocus ? null : state.selectedTaskId;
    await run(() => api.command({ type: 'startFocus', id: newId('focus'), taskId, plannedSeconds: focusSecondsFor(state, taskId) }),
      { success: '专注开始' });
    gotoPage('focus');
  },
  pause: () => changeFocus('pause', '已暂停'),
  resume: () => changeFocus('resume', '继续计时'),
  finish: () => changeFocus('finish', '已记录本轮专注'),
};

const saveBlock = (block, success) => run(() => api.command({ type: 'saveSchedule', block }), { success });

/** 新建任务并立即排进时间块；同一组 ID 重试幂等。 */
const createTaskBlock = (title, block) => run(async () => {
  await api.command({ type: 'createTask', id: block.taskId, title, course: PLAN_COURSE, estimatedSeconds: null });
  await api.command({ type: 'saveSchedule', block });
}, { success: '已加入日计划' });

async function renameTask(taskId, title) {
  try {
    await api.command({ type: 'updateTask', taskId, title });
    await reload();
    notify('任务名称已更新');
    return true;
  } catch (err) {
    notify(`任务名称未保存：${err.message}`, 'bad');
    return false;
  }
}

function openTaskEditor(taskId, blockId) {
  const task = findTask(taskId);
  if (!task) return;
  state.editorTaskId = taskId;
  state.editorBlockId = blockId ?? null;
  if (!task.completedAt) state.selectedTaskId = taskId;
  state.freeFocus = false;
  gotoPage('home');
  taskNotes.focus();
}

async function switchDay(day) {
  state.day = day;
  // 手动切到非今天 = 用户想固定看那一天；切回今天就恢复自动跟随
  const today = localToday(state.view?.timeZone || state.timeZone || 'Asia/Shanghai');
  state.userPinnedDate = day !== today;
  await refresh();
  await refreshMonth();
}

async function switchMonth(delta) {
  if (delta === 0) {
    const today = localToday(state.view.timeZone);
    state.month = today.slice(0, 7);
    state.userPinnedDate = false; // 回到今天，恢复自动跟随
    if (state.day !== today) {
      state.day = today;
      await refresh();
    }
  } else {
    const [y, m] = state.month.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1 + delta, 1));
    state.month = `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  await refreshMonth();
}

// ---------------------------------------------------------------- 侧栏与字体

function setFold(on) {
  document.body.classList.toggle('compact', on);
  const btn = $('#collapse');
  const label = on ? '展开任务侧栏' : '折叠任务侧栏';
  btn.setAttribute('aria-expanded', String(!on));
  btn.title = label;
  btn.setAttribute('aria-label', label);
  prefs.set(FOLD_KEY, on ? '1' : '0');
  if (!on) planner.position();
}

/** 默认圆体（用户选定 04 样稿），可切到系统字体。 */
function setPlainFont(on) {
  document.body.classList.toggle('plain-font', on);
  const btn = $('#fontToggle');
  btn.setAttribute('aria-pressed', String(!on));
  btn.title = on ? '当前为系统字体，点按切回圆体' : '当前为圆体，点按切到系统字体';
  prefs.set(FONT_KEY, on ? 'plain' : 'round');
}

function focusNewTask() {
  setFold(false);
  planner.show('tasks');
  $('#newTitle').focus();
}

// ---------------------------------------------------------------- 事件：点击

/** data-* 属性 → 处理函数。按钮上出现哪个属性就执行哪个，顺序即优先级。 */
const clickHandlers = [
  ['page', (v) => gotoPage(v)],
  ['taskNote', (v, d) => openTaskEditor(v, d.block)],
  ['task', (v, d) => { state.freeFocus = false; dialogs.taskDialog(v, d.block); }],
  // data-keep-editor：在任务正文里点「完成任务」时，正文继续停在这一项，方便看到「撤销」
  ['complete', (v, d) => { if (d.keepEditor != null) state.editorTaskId = v; commands.complete(v); }],
  ['undo', (v) => commands.undo(v)],
  ['choose', (v) => { state.selectedTaskId = v; state.freeFocus = false; closeDialog(); gotoPage('focus'); void refresh(); }],
  ['select', (v) => { state.selectedTaskId = v; closeDialog(); void commands.start(); }],
  ['removeblock', (v) => { closeDialog(); void removeBlock(state.view.scheduled.find((b) => b.id === v), '已取消排期'); }],
  ['catPick', (v) => { state.selectedTaskId = v; void refresh(); }],
  ['day', (v) => switchDay(v)],
  ['month', (v) => switchMonth(Number(v))],
];

const actions = {
  start: (d) => {
    if (d.focusTask && !state.view.openFocus) {
      state.selectedTaskId = d.focusTask;
      state.freeFocus = false;
    }
    void commands.start();
  },
  pause: () => commands.pause(),
  resume: () => commands.resume(),
  finish: () => commands.finish(),
  choose: () => dialogs.chooseTaskDialog(),
  pip: () => { focusChrome.showIsland(false); void toggleDesktopIsland(); },
  newTask: () => { focusChrome.toggleCat(false); focusNewTask(); },
  freeFocus: () => { state.freeFocus = true; draw(); notify('已切到自由专注，不绑定任务'); },
};

document.addEventListener('click', (event) => {
  const btn = event.target instanceof Element ? event.target.closest('button') : null;
  if (!btn || !state.view) return;
  const d = btn.dataset;
  if (d.action && actions[d.action]) { actions[d.action](d); return; }
  for (const [key, handler] of clickHandlers) {
    if (d[key] != null && d[key] !== '') { handler(d[key], d); return; }
  }
});

$('#main').addEventListener('change', (event) => {
  if (event.target.id !== 'planned') return;
  state.focusPlanned = Number(event.target.value) || null;
  draw();
});

$('#exportData').addEventListener('click', () => {
  window.location.href = '/api/export';
  notify('正在导出备份');
});
$('#collapse').addEventListener('click', () => setFold(!document.body.classList.contains('compact')));
$('#quickAdd').addEventListener('click', focusNewTask);
$('#fontToggle').addEventListener('click', () => setPlainFont(!document.body.classList.contains('plain-font')));

// ---------------------------------------------------------------- 事件：新建任务

let newTaskDraft;
$('#newTask').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!state.view || state.busy) return;
  const input = $('#newTitle');
  const title = input.value.trim();
  if (!title) { input.focus(); return; }
  const inPlan = planner.inPlanMode();
  const day = state.view.day;
  // 同一标题重试时复用同一组 ID，服务端按 ID 幂等，不会重复建任务。
  if (newTaskDraft?.title !== title || newTaskDraft.day !== day || newTaskDraft.inPlan !== inPlan) {
    const slot = inPlan ? planner.appendSlot() : null;
    if (inPlan && !slot) {
      notify('06:00–24:00 已没有 15 分钟以上的空档，可切到待办后添加', 'bad');
      return;
    }
    const sameTitle = newTaskDraft?.title === title;
    const id = sameTitle ? newTaskDraft.id : newId('task');
    const block = inPlan ? {
      id: (sameTitle && newTaskDraft.block?.id) || newId('block'), taskId: id, startsAt: slot.startsAt,
      plannedSeconds: Math.min(DEFAULT_PLAN_SECONDS, slot.room),
    } : null;
    newTaskDraft = { id, title, day, inPlan, block };
  }
  const { id, block } = newTaskDraft;
  const saved = await run(async () => {
    // 计划视图里新建的事项只进日计划，不进待办清单
    await api.command({ type: 'createTask', id, title, course: block ? PLAN_COURSE : '', estimatedSeconds: null });
    if (block) await api.command({ type: 'saveSchedule', block });
  }, { success: block ? '已加入日计划' : '已加入待办' });
  if (!saved) return;
  newTaskDraft = null;
  if (input.value.trim() === title) input.value = '';
  if (block && day === state.view.day) planner.reveal(block.startsAt, block.plannedSeconds);
  input.focus({ preventScroll: true });
});

// ---------------------------------------------------------------- 事件：键盘

document.addEventListener('keydown', (event) => {
  const el = event.target instanceof Element ? event.target : null;
  const inField = Boolean(el?.closest('input, textarea, select, [contenteditable]'));

  // ⌘/Ctrl+S：立即保存当前任务正文（输入框里也生效）
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    void taskNotes.saveNow();
    return;
  }
  // Ctrl/⌘+Shift+V（不在输入框里时）：收获速记，粘贴对话精华。输入框里保留浏览器的「粘贴为纯文本」。
  if (!inField && (event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'v') {
    event.preventDefault();
    openHarvestCapture(moduleCtx);
    return;
  }
  // 时间块 Ctrl+C / Ctrl+V（T-W7）：焦点在时间块上复制；焦点在时间轴某一小时或某个块上时粘贴到那里。
  // 页面上有选中文字时让浏览器照常复制文字。
  if (!inField && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
    const key = event.key.toLowerCase();
    const block = blockOf(el);
    if (key === 'c' && block && !String(window.getSelection()).trim()) {
      event.preventDefault();
      copyBlock(block);
      return;
    }
    if (key === 'v' && blockClip && el?.closest('#plannerGrid')) {
      const hour = el.closest('[data-plan-hour]');
      const at = hour ? Number(hour.dataset.planHour) : block ? block.startsAt + block.plannedSeconds : null;
      if (at != null) { event.preventDefault(); pasteBlock(at); return; }
    }
  }
  if (inField || event.metaKey || event.ctrlKey || event.defaultPrevented) return;
  if (document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])')) return;
  if (handleMatrixKey(event) || event.altKey) return;

  if (PAGE_KEYS[event.key]) {
    event.preventDefault();
    gotoPage(PAGE_KEYS[event.key], { animate: false });
  } else if (event.key.toLowerCase() === 'n') {
    event.preventDefault();
    focusNewTask();
  } else if (event.key === ' ' && state.page === 'focus') {
    if (el?.closest('button, a[href], summary, [tabindex], [role="button"], [role="link"], [role="checkbox"], [role="slider"]')) return;
    event.preventDefault();
    const open = state.view?.openFocus;
    if (!open) void commands.start();
    else if (open.state === 'running') void commands.pause();
    else void commands.resume();
  }
});

window.addEventListener('beforeunload', (event) => {
  if (taskNotes.hasUnsavedWork()) {
    event.preventDefault();
    event.returnValue = '';
  }
});

// 窗口重新回到前台时读一次最新数据：服务重启、时区变化或另一窗口的修改都能及时跟上。
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  void checkBuild(true);
  if (state.view && !state.busy) void refresh();
});

// 持续记录当前页的滚动位置：重绘会把 scrollY 归零，所以不能等要用的时候才读。
window.addEventListener('scroll', () => { state.scrolls[state.page] = window.scrollY; }, { passive: true });

// ---------------------------------------------------------------- 启动

window.__wbState = state; // 调试与测试可读
const toolbar = bindToolbar();
const taskNotes = bindTaskNotes($('#mainContent'), renameTask);
const planner = bindPlanner({
  onCreate: (startsAt) => dialogs.plannerBlockDialog(startsAt),
  onCategoryDrop: (id, target) => moveCategoryTask(id, target),
  onCategoryExpand: (group) => foldCategory(group, false),
  onChange: (block, startsAt, plannedSeconds) => saveBlock(
    { id: block.id, taskId: block.taskId, startsAt, plannedSeconds },
    startsAt === block.startsAt ? '已更新时长' : '已改期',
  ),
  onDrop: (taskId, startsAt, plannedSeconds) => saveBlock(
    { id: newId('block'), taskId, startsAt, plannedSeconds }, '已排入日计划',
  ),
  onFull: () => notify('06:00–24:00 已没有 15 分钟以上的空档', 'bad'),
});
const moveCategoryTask = createTaskMover({
  getView: () => state.view,
  available: () => !state.busy,
  renderPending: (pending) => { state.view = { ...state.view, pending }; draw(); },
  command: async (cmd) => {
    state.busy = true;
    try { await api.command(cmd); } finally { state.busy = false; }
  },
  refresh: reload,
});
const dialogs = createDialogs({ state, findTask, renameTask, saveBlock, createTaskBlock, planner });
const focusChrome = bindFocusChrome({ state, commands, taskName });
/**
 * 新功能模块（board / ai-settings / projects）拿到的上下文。它们只通过这里访问外壳，
 * 不直接 import app.js。约定见 architecture/workbench.d.ts 的 ModuleContext。
 */
const moduleCtx = {
  api, state, notify, modal, closeDialog,
  reload, gotoPage,
  run: (fn, success) => run(fn, { success }),
  openTask: (taskId) => openTaskEditor(taskId),
  prefs,
  /** 立即保存所有正文草稿；返回 true 表示没有未保存的内容（安装更新前用）。 */
  flushNotes: async () => {
    try { await taskNotes.saveNow(); } catch { /* 下面按是否还有未保存内容判断 */ }
    return !taskNotes.hasUnsavedWork();
  },
};
// 右栏长期项目：把 planner 传进去，右键菜单的「排进今天」要用它找空档（T-W4）
const projects = bindProjects($('#projects'), moduleCtx, { planner });
// 软件更新：左下角版本号 + 更新对话框（js/update.js，状态来自 /api/update）
bindUpdates($('#updateBtn'), moduleCtx);
// 新手引导（首次打开的欢迎卡、聚光圈引导）与顶栏「?」帮助面板（T-W9）
bindTour(moduleCtx);
// 番茄钟悬浮小窗（Document Picture-in-Picture，退路为视频画中画），随 tick 与重绘刷新
const pipTimer = bindPipTimer({ state, commands, taskName, remainingSeconds, notify });

/** 桌面灵动岛（Windows 原生无边框置顶窗口，由本机服务启停）；系统不支持时退回浏览器画中画小窗。 */
async function toggleDesktopIsland() {
  try {
    const r = await api.post('/api/island', { action: 'toggle' });
    notify(r.running ? '桌面灵动岛已打开，在屏幕顶部' : '桌面灵动岛已关闭');
  } catch (err) {
    if (err instanceof ApiError && /不支持/.test(err.message)) { void pipTimer.toggle(); return; }
    notify(errorText(err), 'bad');
  }
}

// ---------------------------------------------------------------- 右键菜单（T-W7）
// 通用菜单在 context-menu.js；长期项目卡与收获卡的菜单由 projects.js / harvest.js 各自注册。
// 这里注册日计划时间块、时间轴空白处和左栏待办，动作全部复用已有命令。

const DURATIONS = [15, 30, 45, 60, 90];
const DAY = 86400;
/** 页内的时间块剪贴板：只记任务和时长，粘贴时新建一个块（同一任务可排多次）。 */
let blockClip = null;

function blockOf(el) {
  const id = el?.closest?.('.planner-block')?.querySelector('[data-block]')?.dataset.block;
  return id ? state.view?.scheduled.find((b) => b.id === id) : undefined;
}

async function removeBlock(block, message) {
  if (!block) return;
  const { id, taskId, startsAt, plannedSeconds } = block;
  if (await run(() => api.command({ type: 'removeSchedule', blockId: id }))) {
    notify(message, '', () => saveBlock({ id, taskId, startsAt, plannedSeconds }, '已恢复时间块'));
  }
}

function copyBlock(block) {
  blockClip = { taskId: block.taskId, title: block.task.title, plannedSeconds: block.plannedSeconds };
  notify(`已复制「${block.task.title}」，在时间轴空白处右键或按 Ctrl+V 粘贴`);
}

function pasteBlock(startsAt) {
  if (!blockClip || !state.view) return;
  const room = state.view.range.end - startsAt;
  if (room < 60) { notify('这里离午夜太近，放不下', 'bad'); return; }
  const plannedSeconds = Math.min(blockClip.plannedSeconds, room);
  void saveBlock({ id: newId('block'), taskId: blockClip.taskId, startsAt, plannedSeconds }, '已粘贴时间块')
    .then((ok) => { if (ok) planner.reveal(startsAt, plannedSeconds); });
}

/** 排进 / 移到下一个放得下的空档（今天从此刻起；看别的日期从 06:00 起）。 */
function placeNext(block, seconds, options, success) {
  const at = planner.nextFreeStart(seconds, options);
  if (at == null) { notify(options?.after ? '后面没有放得下的空档了' : '今天排满了，先腾一个空档', 'bad'); return; }
  void saveBlock({ ...block, startsAt: at, plannedSeconds: seconds }, `${success} ${clockOf(at, state.view.timeZone)}`)
    .then((ok) => { if (ok) planner.reveal(at, seconds); });
}

registerContextMenu('#plannerGrid [data-plan-hour]', (target, event) => {
  if (!state.view) return null;
  const hour = Number(target.dataset.planHour);
  // 键盘打开（没有指针位置）时取整点
  const y = event?.clientY;
  const fraction = y ? (y - target.getBoundingClientRect().top) / planner.hourHeight() : 0;
  const startsAt = hour + Math.max(0, Math.min(3, Math.floor(fraction * 4))) * 900;
  const label = clockOf(startsAt, state.view.timeZone);
  return [
    { label: `在 ${label} 添加时间块`, icon: '＋', run: () => dialogs.plannerBlockDialog(startsAt) },
    blockClip ? { label: `粘贴「${blockClip.title}」`, icon: '⧉', shortcut: 'Ctrl+V', run: () => pasteBlock(startsAt) } : null,
  ];
});

registerContextMenu('#plannerGrid .planner-block', (target) => {
  const block = blockOf(target);
  if (!block) return null;
  const done = Boolean(block.task.completedAt);
  const current = Math.round(block.plannedSeconds / 60);
  const maxMinutes = Math.floor((state.view.range.end - block.startsAt) / 60);
  const same = { id: block.id, taskId: block.taskId };
  return [
    { label: '打开正文', icon: '¶', run: () => openTaskEditor(block.taskId, block.id) },
    { label: '开始专注', icon: '▶', disabled: done, run: () => actions.start({ focusTask: block.taskId }) },
    done
      ? { label: '取消完成', icon: '↺', run: () => commands.undo(block.taskId) }
      : { label: '标记完成', icon: '✓', run: () => commands.complete(block.taskId) },
    { label: '改时长', icon: '⏱', children: DURATIONS.map((m) => ({
      label: `${m} 分钟`, icon: m === current ? '✓' : '', disabled: m > maxMinutes || m === current,
      run: () => saveBlock({ ...same, startsAt: block.startsAt, plannedSeconds: m * 60 }, `已改为 ${m} 分钟`),
    })) },
    '-',
    { label: '复制', icon: '⧉', shortcut: 'Ctrl+C', run: () => copyBlock(block) },
    { label: '复制到明天同一时间', icon: '→', run: () => saveBlock(
      { id: newId('block'), taskId: block.taskId, startsAt: block.startsAt + DAY, plannedSeconds: block.plannedSeconds },
      '已复制到明天同一时间',
    ) },
    { label: '移到下一个空档', icon: '⇣', run: () => placeNext(same, block.plannedSeconds,
      { exclude: block.id, after: block.startsAt + block.plannedSeconds }, '已移到') },
    '-',
    { label: '删除时间块', icon: '×', danger: true,
      run: () => removeBlock(block, '已删除时间块') },
  ];
});

registerContextMenu('[data-category-task]', (target) => {
  const task = findTask(target.querySelector('[data-task-note]')?.dataset.taskNote);
  if (!task) return null;
  return [
    { label: '排进下一个空档', icon: '⇣',
      run: () => placeNext({ id: newId('block'), taskId: task.id }, DEFAULT_PLAN_SECONDS, undefined, '已排进') },
    { label: '移到分类', icon: '→', children: [...(state.view.categories ?? []), UNCATEGORIZED].map(category => ({
      label: category.name, icon: category.id === task.categoryId ? '✓' : '',
      disabled: category.id === task.categoryId,
      run: () => moveCategoryTask(task.id, { categoryId: category.id, beforeTaskId: null }),
    })) },
    { label: '打开正文', icon: '¶', run: () => openTaskEditor(task.id) },
    { label: '标记完成', icon: '✓', run: () => commands.complete(task.id) },
    { label: '编辑…', icon: '✎', run: () => dialogs.taskDialog(task.id) },
  ];
});

function foldCategory(group, closed) {
  const control = group.querySelector('[data-category-fold]');
  if (!control) return;
  control.setAttribute('aria-expanded', String(!closed));
  group.querySelector('[data-category-items]').hidden = closed;
  setCategoryFold(group.dataset.categoryDrop, closed);
}

document.addEventListener('click', (event) => {
  if (!state.view) return;
  const manage = event.target.closest('[data-manage-categories]');
  if (manage) {
    modal('<div id="categoryManager" class="category-manager"></div>', { dismissBackdrop: () => true });
    bindCategoryManager($('#categoryManager'), {
      getCategories: () => state.view.categories ?? [],
      newId: () => newId('category'),
      save: async (cmd) => { await api.command(cmd); await reload(); },
    });
    return;
  }
  const fold = event.target.closest('[data-category-fold]');
  if (fold) {
    foldCategory(fold.closest('[data-category-drop]'), fold.getAttribute('aria-expanded') === 'true');
    return;
  }
  const add = event.target.closest('[data-category-add]');
  if (add) {
    const group = add.closest('[data-category-drop]');
    const id = categoryId(add.dataset.categoryAdd);
    const category = (state.view.categories ?? []).find(item => item.id === id) ?? UNCATEGORIZED;
    if (!group.querySelector('form')) group.querySelector('.category-head').insertAdjacentHTML('afterend', categoryTaskForm(category, true));
    group.querySelector('input').focus();
    return;
  }
  const row = event.target.closest('[data-category-task]');
  if (row && !event.target.closest('button, a, input')) openTaskEditor(row.dataset.categoryTask);
});

document.addEventListener('submit', async (event) => {
  const form = event.target.closest('[data-category-create-task]');
  if (!form) return;
  event.preventDefault();
  const input = form.elements.title;
  const title = input.value.trim();
  if (!title || state.busy) return;
  const id = categoryId(form.dataset.categoryCreateTask);
  if (form.taskDraft?.title !== title) form.taskDraft = { id: newId('task'), title };
  const saved = await run(() => api.command({ type: 'createTask', ...form.taskDraft, categoryId: id }), { success: '已加入待办' });
  if (!saved) return;
  form.taskDraft = null;
  input.value = '';
  if (state.page === 'matrix') {
    [...document.querySelectorAll('#matrixBody [data-category-create-task]')]
      .find(item => item.dataset.categoryCreateTask === (id ?? ''))?.elements.title.focus({ preventScroll: true });
  }
});

function handleMatrixKey(event) {
  const row = event.target.closest?.('#matrixPage [data-category-task]');
  if (!row || event.ctrlKey || event.metaKey || event.shiftKey || isContextMenuOpen()) return;
  const task = findTask(row.dataset.categoryTask);
  if (!task) return;
  let target;
  if (!event.altKey && /^[0-4]$/.test(event.key)) {
    const category = (state.view.categories ?? []).find(item => item.quadrant === Number(event.key));
    if (event.key !== '0' && !category) { event.preventDefault(); return true; }
    target = { categoryId: category?.id ?? null, beforeTaskId: null };
  } else if (event.altKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
    const siblings = todoTasks(state.view).filter(item => item.categoryId === task.categoryId);
    const index = siblings.findIndex(item => item.id === task.id);
    if (event.key === 'ArrowUp' ? index < 1 : index >= siblings.length - 1) return;
    target = { categoryId: task.categoryId, beforeTaskId: siblings[index + (event.key === 'ArrowUp' ? -1 : 2)]?.id ?? null };
  }
  if (!target) return;
  event.preventDefault();
  void moveCategoryTask(task.id, target).then((changed) => {
    if (changed && state.page === 'matrix') {
      $('#matrixPage').querySelector(`[data-task-note="${CSS.escape(task.id)}"]`)?.focus({ preventScroll: true });
    }
  });
  return true;
}

hydrateIcons();
if (prefs.get(FOLD_KEY) === '1') setFold(true);
setPlainFont(prefs.get(FONT_KEY) === 'plain');
bindSkins();
// 桌面菜单「数据位置…」派发 workbench:open（detail = 页面 key），在这里接住
window.addEventListener('workbench:open', (event) => {
  if (PAGES[event.detail]) gotoPage(event.detail);
});
restoreLiveView(state);
startLive({ onChange: queueLiveRefresh });
setInterval(() => { tick(); focusChrome.tickCat(); }, 500);
void refresh();
