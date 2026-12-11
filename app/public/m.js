import { SKINS, SKIN_KEY, DEFAULT_SKIN, applySkin } from './js/skins.js';
import { esc } from './js/icons.js';
import {
  beginCategoryDrag, bindCategoryManager, categoryId, createTaskMover, renderMatrix,
  renderTaskGroups, setCategoryFold, UNCATEGORIZED,
} from './js/matrix.js';

const $ = (selector, root = document) => root.querySelector(selector);
const root = document.documentElement;
const app = $('#app');
const track = $('#track');
const pager = $('#pager');
const tabs = $('#tabs');
const detail = $('#detail');
const sheet = $('#sheet');
const names = { today: '今天', tomorrow: '明天', after: '后天', week: '一周', todo: '待办' };
const offsets = { today: 0, tomorrow: 1, after: 2 };
const fonts = { s: '小', m: '中', l: '大', xl: '特大' };
const defaultPages = ['today', 'tomorrow', 'week'];
const DAY = 86400;
const START = 6 * 3600;
const HOUR = 3600;
const STEP = 900;
const uid = (type) => `${type}-${crypto.randomUUID()}`;
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
const fmt = (seconds) => `${String(Math.floor(seconds / HOUR)).padStart(2, '0')}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}`;
const duration = (seconds) => {
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ''}` : `${minutes} 分钟`;
};
const dateAfter = (day, offset) => new Date(Date.parse(day + 'T00:00:00Z') + offset * DAY * 1000).toISOString().slice(0, 10);
const done = (task) => task.completedAt != null;
const now = () => Math.floor(Date.now() / 1000);

function readPref(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}

function writePref(key, value) {
  try { localStorage.setItem(key, value); } catch { /* 本次仍生效 */ }
}

function readPages() {
  try {
    const saved = JSON.parse(readPref('lw-m.pages', 'null'));
    const valid = Array.isArray(saved) ? [...new Set(saved.filter((key) => Object.hasOwn(names, key)))] : [];
    if (valid.length) return valid;
  } catch { /* 使用默认页签 */ }
  return [...defaultPages];
}

let pages = readPages();
let home = readPref('lw-m.home', 'tomorrow');
if (!pages.includes(home)) home = pages.includes('tomorrow') ? 'tomorrow' : pages[0];
let active = home;
let todoShortcut = false;
let todoMode = readPref('lw-m.todo-mode', 'list');
let expandedQuadrant = null;
const shownPages = () => todoShortcut && !pages.includes('todo') ? [...pages, 'todo'] : pages;
let today;
let views = new Map();
const scrolls = new Map();
const entries = new Map();
let openedSwipe;
let gesture;
let renderingPending = false;
let refreshTimer;
let refreshVersion = 0;
let liveConnected = false;
let viewSignature;
let toastTimer;
let undoAction;
let writing = false;

function dateFor(key) {
  return dateAfter(today, offsets[key]);
}

function category(course) {
  let hash = 0;
  for (const char of course) hash = (31 * hash + char.codePointAt(0)) >>> 0;
  return 'k' + (course === '日计划' ? 0 : hash % 5);
}

function toast(message, undo) {
  $('#toastMsg').textContent = message;
  $('#toastUndo').hidden = !undo;
  undoAction = undo;
  $('#toast').classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $('#toast').classList.remove('on');
    undoAction = null;
  }, undo ? 6500 : 3500);
}

function sync(text, bad = false) {
  $('#sync').textContent = text;
  $('#sync').classList.toggle('bad', bad);
}

async function request(path, init) {
  const response = await fetch(path, init);
  if (response.status === 401) location.replace('/login?next=/m.html');
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    const error = new Error(data?.message || `请求失败（${response.status}）`);
    error.reason = data?.reason;
    throw error;
  }
  return data;
}

const getView = async (day) => (await request(day ? '/api/view?day=' + day : '/api/view')).view;
const command = async (data) => (await request('/api/command', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ command: data }),
})).result;
const getNote = async (id) => (await request('/api/task-note?task=' + encodeURIComponent(id))).note;

async function refresh({ quiet = false } = {}) {
  const version = ++refreshVersion;
  sync('同步中…');
  try {
    const first = await getView();
    const days = pages.includes('week') ? [1, 2, 3, 4, 5, 6] :
      Object.entries(offsets).filter(([key, offset]) => offset && pages.includes(key)).map(([, offset]) => offset);
    const rest = await Promise.all(days.map((offset) => getView(dateAfter(first.day, offset))));
    if (version !== refreshVersion) return false;
    today = first.day;
    const snapshot = [first, ...rest];
    views = new Map(snapshot.map((view) => [view.day, view]));
    const signature = JSON.stringify([first.pending, first.categories, ...snapshot.map(({ day, scheduled }) => [day, scheduled])]);
    if (signature !== viewSignature) {
      viewSignature = signature;
      draw();
    }
    sync(liveConnected ? '已同步' : '同步中…');
    return true;
  } catch (error) {
    if (version !== refreshVersion) return false;
    sync('连不上服务器', true);
    if (!quiet) toast(error.message === 'Failed to fetch' ? '连不上服务器' : error.message);
    return false;
  }
}

function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => refresh({ quiet: true }), 250);
}

function todoTasks() {
  return views.get(today)?.pending.filter((task) => task.course !== '日计划') ?? [];
}

function blockBounds(block, view) {
  const start = clamp(block.startsAt - view.range.start, START, DAY - 300);
  return { start, end: Math.min(DAY, start + Math.max(300, block.plannedSeconds)) };
}

function blockStyle({ start, end }, unit) {
  return `top:calc(var(--${unit}) * ${(start - START) / HOUR});height:calc(var(--${unit}) * ${(end - start) / HOUR})`;
}

function dayBlocks(view) {
  const ordered = view.scheduled.map((block) => ({ block, ...blockBounds(block, view) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const groups = [];
  let group;
  for (const item of ordered) {
    if (!group || item.start >= group.end) {
      group = { items: [], ends: [], end: 0 };
      groups.push(group);
    }
    const free = group.ends.findIndex((end) => end <= item.start);
    const column = free === -1 ? group.ends.length : free;
    group.ends[column] = item.end;
    group.end = Math.max(group.end, item.end);
    group.items.push({ ...item, column });
  }
  return groups.flatMap(({ items, ends }) => items.map((item) => {
    const width = 100 / ends.length;
    const style = ends.length > 1 ? `;left:${item.column * width}%;right:${100 - (item.column + 1) * width}%` : '';
    return itemHtml(item.block, view, blockStyle(item, 'hp') + style, ends.length > 1);
  })).join('');
}

function axis(unit) {
  return '<div class="axis" aria-hidden="true">' + Array.from({ length: 37 }, (_, i) =>
    `<div class="hr ${i % 2 ? 'half' : ''}" style="top:calc(var(--${unit}) * ${i / 2})">${i % 2 ? '' : `<span>${fmt(START + i * HOUR / 2)}</span>`}</div>`).join('') + '</div>';
}

function nowLine(view, unit, className) {
  const seconds = now() - view.range.start;
  const visible = seconds >= START && seconds < DAY;
  return `<i class="${className}" data-now="${view.range.start}" ${visible ? '' : 'hidden'}
    data-t="${fmt(seconds)}" style="top:calc(var(--${unit}) * ${Math.max(0, seconds - START) / HOUR})"></i>`;
}

function hero(key, extra, html = '') {
  return `<header class="hero"><h1>${names[key]}${extra.date ? `<small>${extra.date}</small>` : ''}</h1><p>${extra.text}</p>${html}</header>`;
}

function itemHtml(item, view, style, compact = false) {
  const task = item.task ?? item;
  const planned = Boolean(view);
  const size = planned && item.plannedSeconds >= 5400 ? 'tall' : planned && item.plannedSeconds < 1800 ? 'mini' : '';
  const entry = { task, block: planned ? item : null, view };
  const index = entries.size;
  entries.set(String(index), entry);
  const time = planned ? fmt(item.startsAt - view.range.start) : '';
  const row = `${time ? `<span class="t">${time}</span>` : ''}<span class="n">${esc(task.title)}</span>${task.course ? `<span class="c">${esc(task.course)}</span>` : ''}`;
  // 拉伸把手：45 分钟以上上下都有，30–44 分钟只留下边，更短的块用长按菜单「延长/缩短」。
  const grips = !planned ? '' : (item.plannedSeconds >= 2700 ? '<i class="grip top" data-grip="top" aria-hidden="true"></i>' : '') +
    (item.plannedSeconds >= 1800 ? '<i class="grip bot" data-grip="bot" aria-hidden="true"></i>' : '');
  const todo = !planned && task.course !== '日计划';
  return `<div ${todo ? `data-category-task="${esc(task.id)}"` : ''} class="${planned ? 'blk' : 'row'} ${category(task.course)} ${size} ${compact ? 'compact' : ''} ${done(task) ? 'done' : ''}" data-entry="${index}" ${planned ? `style="${style}"` : ''}>
    <div class="acts-l">完成</div><div class="acts-r" inert>${planned
      ? '<button class="act later" data-action="later">推迟</button><button class="act out" data-action="remove">移出</button><button class="act del" data-action="delete">删除</button>'
      : '<button class="act go" data-action="today">今天</button><button class="act later" data-action="tomorrow">明天</button><button class="act del" data-action="delete">删除</button>'}</div>
    <button class="face" type="button">${size === 'tall' ? `<span class="row1">${row}</span>` : row}</button>${grips}${todo
      ? `<button type="button" class="mobile-category-grip" data-mobile-category-grip aria-label="拖动 ${esc(task.title)}">⋮⋮</button>
         <button type="button" class="mobile-category-complete" data-mobile-category-complete aria-label="完成 ${esc(task.title)}">✓</button>` : ''}</div>`;
}

function dayHtml(key, view) {
  if (!view) return hero(key, { text: '正在读取计划…' });
  const { scheduled } = view;
  const total = scheduled.reduce((sum, block) => sum + block.plannedSeconds, 0);
  const complete = scheduled.filter((block) => done(block.task)).length;
  return hero(key, { date: view.day, text: `${scheduled.length} 项 · ${duration(total)} · 已完成 ${complete} 项` },
    `<div class="bar"><i style="width:${scheduled.length ? complete / scheduled.length * 100 : 0}%"></i></div>`) +
    `<div class="scroller"><div class="tl">${axis('hp')}<div class="lane" data-date="${view.day}">
    ${dayBlocks(view) || '<p class="empty-day">长按空白处新建计划</p>'}
    ${key === 'today' ? nowLine(view, 'hp', 'now') : ''}</div></div></div>`;
}

function weekHtml() {
  const days = Array.from({ length: 7 }, (_, i) => views.get(dateAfter(today, i))).filter(Boolean);
  const totals = new Map();
  for (const view of days) {
    for (const block of view.scheduled) {
      const course = block.task.course || '未分类';
      totals.set(course, (totals.get(course) ?? 0) + block.plannedSeconds);
    }
  }
  const overall = [...totals.values()].reduce((sum, value) => sum + value, 0);
  const legend = totals.size ? `<div class="tagbar">${[...totals].map(([course, total]) =>
    `<i class="${category(course)}" style="flex:${total}"></i>`).join('')}</div>
    <div class="taglegend">${[...totals].map(([course, total]) =>
    `<span class="${category(course)}"><b></b>${esc(course)} ${duration(total)}</span>`).join('')}</div>` : '';
  return hero('week', { text: `${today.slice(5)} 至 ${dateAfter(today, 6).slice(5)} · ${duration(overall)}` }, legend) +
    `<div class="wk-head"><span></span>${days.map((view) => `<button class="wk-day ${view.day === today ? 'on' : ''}" data-open-day="${view.day}">
    ${'日一二三四五六'[new Date(view.day).getUTCDay()]}<b>${Number(view.day.slice(8))}</b></button>`).join('')}</div>
    <div class="scroller"><div class="wk-tl">${axis('hw')}<div class="wk-cols">${days.map((view) =>
      `<div class="wcol ${view.day === today ? 'on' : ''}" data-open-day="${view.day}">
      ${view.scheduled.map((block) => `<div class="wblk ${category(block.task.course)} ${done(block.task) ? 'done' : ''}" style="${blockStyle(blockBounds(block, view), 'hw')}"><em>${esc(block.task.title)}</em></div>`).join('')}
      ${view.day === today ? nowLine(view, 'hw', 'wnow') : ''}</div>`).join('')}</div></div></div>`;
}

function todoHtml() {
  const tasks = todoTasks();
  const view = views.get(today);
  const matrix = todoMode === 'matrix';
  const content = matrix
    ? renderMatrix(view, tasks, { mobile: true, expanded: expandedQuadrant, card: (task) => itemHtml(task) })
    : renderTaskGroups(view, tasks, (task) => itemHtml(task));
  return `<div class="mobile-todo-toolbar">
    ${expandedQuadrant === null ? `<div class="seg" aria-label="待办视图">
      <button type="button" data-todo-mode="list" aria-pressed="${!matrix}">列表</button>
      <button type="button" data-todo-mode="matrix" aria-pressed="${matrix}">四象限</button></div>`
      : '<button type="button" data-close-quadrant>‹ 返回四象限</button>'}
    <button type="button" data-mobile-manage>管理分类</button>
  </div><div class="scroller mobile-todo-content ${matrix ? 'mobile-matrix' : ''}">${content}</div>`;
}

function positionPages(dx = 0) {
  const index = shownPages().indexOf(active);
  track.style.transform = `translateX(calc(${-100 * index}% + ${dx}px))`;
  for (const page of track.children) {
    if (page.classList.contains('page')) page.inert = page.dataset.page !== active;
  }
}

function updateTabs() {
  const selected = $('.tab[data-page="' + active + '"]', tabs);
  if (!selected) return;
  for (const tab of tabs.querySelectorAll('.tab')) {
    tab.classList.toggle('on', tab === selected);
    tab.setAttribute('aria-current', tab === selected ? 'page' : 'false');
  }
  const indicator = $('.tab-ind', tabs);
  indicator.style.width = selected.offsetWidth + 'px';
  indicator.style.transform = `translateX(${selected.offsetLeft}px)`;
  if (selected.offsetLeft < tabs.scrollLeft) tabs.scrollLeft = selected.offsetLeft;
  if (selected.offsetLeft + selected.offsetWidth > tabs.scrollLeft + tabs.clientWidth) {
    tabs.scrollLeft = selected.offsetLeft + selected.offsetWidth - tabs.clientWidth;
  }
}

function selectPage(key) {
  if (!shownPages().includes(key)) return;
  active = key;
  if (key !== 'todo') expandedQuadrant = null;
  app.classList.toggle('mobile-todo-expanded', key === 'todo' && expandedQuadrant !== null);
  closeSwipe();
  updateTabs();
  positionPages();
}

function draw() {
  if (gesture) {
    renderingPending = true;
    return;
  }
  renderingPending = false;
  closeSwipe();
  for (const page of track.querySelectorAll('.page')) {
    const scroller = $('.scroller', page);
    if (scroller) scrolls.set(page.dataset.scroll, scroller.scrollTop);
  }
  const previousMatrix = $('.page.todo .mobile-matrix', track);
  const previousMatrixScroll = [...(previousMatrix?.querySelectorAll('[data-drag-scroll]') ?? [])]
    .map(el => [el.scrollTop, el.scrollLeft]);
  app.classList.toggle('mobile-todo-expanded', active === 'todo' && expandedQuadrant !== null);
  tabs.innerHTML = '<span class="tab-ind"></span>' + shownPages().map((key) =>
    `<button class="tab" data-page="${key}">${names[key]}</button>`).join('');
  if (today) {
    entries.clear();
    track.innerHTML = shownPages().map((key) => {
      const view = Object.hasOwn(offsets, key) ? views.get(dateFor(key)) : null;
      const body = key === 'week' ? weekHtml() : key === 'todo' ? todoHtml() : dayHtml(key, view);
      return `<section class="page ${key}" data-page="${key}" data-scroll="${key}:${view?.day ?? today}">${body}</section>`;
    }).join('');
    for (const page of track.querySelectorAll('.page')) {
      const scroller = $('.scroller', page);
      if (!scroller) continue;
      const key = page.dataset.page;
      const lane = $('.lane', page);
      let scroll = scrolls.get(page.dataset.scroll);
      if (scroll == null && lane) {
        const view = views.get(lane.dataset.date);
        const seconds = key === 'today' ? now() - view.range.start - HOUR :
          (view.scheduled[0]?.startsAt ?? view.range.start + START) - view.range.start - HOUR / 2;
        scroll = Math.max(0, (seconds - START) / HOUR * lane.clientHeight / 18);
      }
      scroller.scrollTop = scroll ?? 0;
    }
    track.querySelectorAll('.page.todo .mobile-matrix [data-drag-scroll]').forEach((el, index) => {
      if (previousMatrixScroll[index]) [el.scrollTop, el.scrollLeft] = previousMatrixScroll[index];
    });
    $('#todoCount').textContent = String(todoTasks().length);
  }
  $('#addBtn').disabled = !today;
  updateTabs();
  positionPages();
}

async function mutate(action, message, undo, after) {
  if (writing) return false;
  writing = true;
  $('#toastUndo').disabled = true;
  try {
    await action();
    await after?.();
  } catch (error) {
    toast(error.message);
    return false;
  } finally {
    writing = false;
    $('#toastUndo').disabled = false;
  }
  toast(message, undo);
  await refresh({ quiet: true });
  return true;
}

function schedule(block) {
  const { id, taskId, startsAt, plannedSeconds } = block;
  return command({ type: 'saveSchedule', block: { id, taskId, startsAt, plannedSeconds } });
}

const remove = (blockId) => command({ type: 'removeSchedule', blockId });

// 软删除：任务连同它的排期和正文一起隐藏，撤销时原样恢复（服务器命令 deleteTask / restoreTask）。
function deleteTask(task) {
  closeSwipe();
  return mutate(() => command({ type: 'deleteTask', taskId: task.id }), `已删除「${task.title.slice(0, 12)}」`,
    () => command({ type: 'restoreTask', taskId: task.id }));
}

function changeBlock(block, changes, message) {
  return mutate(() => schedule({ ...block, ...changes }), message, () => schedule(block));
}

function freeSlot(view, seconds) {
  const earliest = view.day === today ? now() - view.range.start : 8 * HOUR;
  let start = Math.max(START, Math.ceil(earliest / STEP) * STEP);
  for (const block of view.scheduled) {
    const from = block.startsAt - view.range.start;
    if (from >= start + seconds) break;
    start = Math.max(start, Math.ceil((from + block.plannedSeconds) / STEP) * STEP);
  }
  return start + seconds <= DAY ? start : null;
}

function confettiFor(rect, allDone) {
  const praise = ['漂亮！又搞定一件', '离目标又近一步', '给自己鼓个掌'];
  const cheer = $('#cheer');
  cheer.textContent = allDone ? '今天的计划全部完成！' : praise[Math.floor(Math.random() * praise.length)];
  cheer.classList.remove('on');
  void cheer.offsetWidth;
  cheer.classList.add('on');
  const style = getComputedStyle(root);
  const colors = ['--accent', '--info', '--warn', '--chart', '--danger']
    .map((name) => style.getPropertyValue(name).trim()).filter((color) => color.startsWith('#'));
  const options = { disableForReducedMotion: true, zIndex: 50, ...(colors.length ? { colors } : {}) };
  const x = rect ? (rect.x + rect.width / 2) / innerWidth : 0.5;
  const y = rect ? (rect.y + rect.height / 2) / innerHeight : 0.55;
  window.confetti?.({ ...options, particleCount: 55, spread: 76, origin: { x: clamp(x, 0, 1), y: clamp(y, 0, 1) } });
  if (!allDone) return;
  const end = performance.now() + 1200;
  const fire = () => {
    window.confetti?.({ ...options, particleCount: 5, angle: 60, spread: 55, origin: { x: 0, y: 0.68 } });
    window.confetti?.({ ...options, particleCount: 5, angle: 120, spread: 55, origin: { x: 1, y: 0.68 } });
    if (performance.now() < end) requestAnimationFrame(fire);
  };
  fire();
}

function complete(task, completed, rect) {
  const set = (value) => command({ type: 'setTaskCompleted', taskId: task.id, completed: value });
  const label = completed ? '已完成' : '已标为未完成';
  const undo = async () => {
    await set(!completed);
    updateDetailTask(task.id, !completed);
  };
  return mutate(() => set(completed), label, undo, async () => {
    updateDetailTask(task.id, completed);
    if (!completed) return;
    const daily = views.get(today)?.scheduled.filter((block) => block.task.course === '日计划') ?? [];
    let allDone = false;
    if (daily.some((block) => block.taskId === task.id) &&
        daily.every((block) => block.taskId === task.id || done(block.task))) {
      const current = (await getView(today).catch(() => null))?.scheduled.filter((block) => block.task.course === '日计划') ?? [];
      allDone = current.length > 0 && current.every((block) => done(block.task));
    }
    confettiFor(rect, allDone);
  });
}

function closeSwipe() {
  if (!openedSwipe) return;
  $('.face', openedSwipe).style.transform = '';
  $('.acts-r', openedSwipe).inert = true;
  openedSwipe = null;
}

function showSheet(html) {
  sheet.innerHTML = '<div class="grab"></div>' + html;
  sheet.inert = false;
  sheet.classList.add('on');
  $('#scrim').classList.add('on');
}

function closeSheet() {
  sheet.inert = true;
  sheet.classList.remove('on');
  $('#scrim').classList.remove('on');
  $('.ghost', track)?.remove();
}

function menu(entry) {
  const { task, block } = entry;
  if (!block) {
    showSheet(`<h4>${esc(task.title)}</h4><div class="menu">
      <button data-todo-choice="read">打开正文</button>
      <button data-todo-choice="move">移到分类 ▸</button>
      <button data-todo-choice="today">排进今天</button>
      <button data-todo-choice="tomorrow">排进明天</button>
      <button class="red" data-todo-choice="delete">删除任务</button>
      <button class="cancel" data-todo-choice="cancel">取消</button></div>`);
    sheet.onclick = (event) => {
      const choice = event.target.closest('[data-todo-choice]')?.dataset.todoChoice;
      if (!choice) return;
      if (choice === 'move') return categoryChoices(task);
      closeSheet();
      if (choice === 'read') openDetail(entry);
      if (['today', 'tomorrow', 'delete'].includes(choice)) scheduleAction(entry, choice);
    };
    return;
  }
  showSheet(`<h4>${esc(task.title)}</h4><div class="menu">
    <button data-choice="read">打开正文</button>
    <button data-choice="longer">延长 15 分钟</button><button data-choice="shorter">缩短 15 分钟</button>
    <button data-choice="later">推迟一天</button><button data-choice="copy">复制到明天</button>
    <button data-choice="remove">移出计划<small>（放回待办）</small></button>
    <button class="red" data-choice="delete">删除任务</button>
    <button class="cancel" data-choice="cancel">取消</button></div>`);
  sheet.onclick = (event) => {
    const choice = event.target.closest('[data-choice]')?.dataset.choice;
    if (!choice) return;
    closeSheet();
    if (choice === 'read') openDetail(entry);
    if (choice === 'longer') changeBlock(block, { plannedSeconds: block.plannedSeconds + STEP }, '已延长 15 分钟');
    if (choice === 'shorter') {
      if (block.plannedSeconds <= STEP) toast('当前时长不足以再缩短 15 分钟');
      else changeBlock(block, { plannedSeconds: block.plannedSeconds - STEP }, '已缩短 15 分钟');
    }
    if (choice === 'later' || choice === 'remove' || choice === 'delete') scheduleAction(entry, choice);
    if (choice === 'copy') {
      const id = uid('block');
      const startsAt = views.get(today).range.start + DAY + block.startsAt - entry.view.range.start;
      mutate(() => schedule({ ...block, id, startsAt }), '已复制到明天', () => remove(id));
    }
  };
}

function addSheet(day, proposedStart = null, taskCategoryId = null) {
  const scheduled = Boolean(day);
  const options = [15, 30, 45, 60, 90];
  const tasks = scheduled ? todoTasks() : [];
  let minutes = 30;
  let picked = null;
  let draft;
  showSheet(`<form>
    <h4>${scheduled ? '新建计划' : '新建待办'}${scheduled ? `<small>${day}${proposedStart == null ? '' : ' ' + fmt(proposedStart)}</small>` : ''}</h4>
    <input class="inp" name="title" aria-label="任务名称" placeholder="任务名称" maxlength="120">
    ${scheduled ? `<div class="seg" aria-label="时长">${options.map((value) =>
      `<button type="button" data-duration="${value}" class="${value === minutes ? 'on' : ''}">${value} 分</button>`).join('')}</div>` : ''}
    ${tasks.length ? '<h5>选一项已有待办</h5><div class="chips-pick">' + tasks.map((task, index) =>
      `<button type="button" data-pick="${index}">${esc(task.title)}</button>`).join('') + '</div>' : ''}
    <div class="seg"><button type="button" data-cancel>取消</button><button type="submit" class="on">保存</button></div></form>`);
  const form = $('form', sheet);
  const input = $('input', form);
  const submit = $('button[type="submit"]', form);
  const setPick = (index) => {
    picked = index == null ? null : tasks[index];
    for (const button of form.querySelectorAll('[data-pick]')) button.classList.toggle('on', picked && Number(button.dataset.pick) === index);
  };
  input.addEventListener('input', () => setPick(null));
  sheet.onclick = (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-cancel')) closeSheet();
    if (button.dataset.duration) {
      minutes = Number(button.dataset.duration);
      for (const option of form.querySelectorAll('[data-duration]')) option.classList.toggle('on', option === button);
    }
    if (button.dataset.pick != null) {
      const index = Number(button.dataset.pick);
      setPick(picked === tasks[index] ? null : index);
      input.value = '';
    }
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const title = input.value.trim();
    if (!picked && !title) return toast('请填写任务名称或选一项待办');
    if (writing) return;
    const plannedSeconds = minutes * 60;
    const blockId = draft?.blockId ?? (scheduled ? uid('block') : null);
    submit.disabled = true;
    const saved = await mutate(async () => {
      let startsAt;
      if (scheduled) {
        const view = await getView(day);
        const time = proposedStart == null ? freeSlot(view, plannedSeconds) : Math.min(proposedStart, DAY - plannedSeconds);
        if (time == null) throw new Error('这天没有足够的空档');
        startsAt = view.range.start + time;
      }
      const taskId = picked?.id ?? (draft?.title === title ? draft.taskId : uid('task'));
      draft = { taskId, title, blockId };
      if (!picked) await command({ type: 'createTask', id: taskId, title, course: scheduled ? '日计划' : '', categoryId: taskCategoryId });
      if (scheduled) await schedule({ id: blockId, taskId, startsAt, plannedSeconds });
    }, scheduled ? '已排进计划' : '已新建待办', scheduled ? () => remove(blockId) : null);
    submit.disabled = false;
    if (saved && form.isConnected) closeSheet();
  };
}

async function scheduleAction(entry, choice) {
  closeSwipe();
  const { task, block } = entry;
  if (choice === 'later') return changeBlock(block, { startsAt: block.startsAt + DAY }, '已推迟一天');
  if (choice === 'remove') return mutate(() => remove(block.id), '已移出计划，任务还在待办里', () => schedule(block));
  if (choice === 'delete') return deleteTask(task);

  const date = dateFor(choice);
  const plannedSeconds = task.estimatedSeconds ?? 30 * 60;
  const id = uid('block');
  return mutate(async () => {
    const view = await getView(date);
    const time = freeSlot(view, plannedSeconds);
    if (time == null) throw new Error('这天没有足够的空档');
    await schedule({ id, taskId: task.id, startsAt: view.range.start + time, plannedSeconds });
  }, `已排进${names[choice]}`, () => remove(id));
}

function daySheet(date) {
  const view = views.get(date);
  if (!view) return;
  const key = pages.find((page) => Object.hasOwn(offsets, page) && dateFor(page) === date);
  showSheet(`<h4>${date} <small>${view.scheduled.length} 项</small></h4>
    ${view.scheduled.map((block, index) => `<div class="lrow ${done(block.task) ? 'is-done' : ''}"><small>${fmt(block.startsAt - view.range.start)}</small>
      <span>${esc(block.task.title)}</span><button class="mini-btn" data-inspect="${index}">正文</button></div>`).join('')}
    <div class="seg">${key ? '<button data-jump>跳到当天</button>' : ''}<button class="on" data-new>在这天新建</button></div>`);
  sheet.onclick = (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    closeSheet();
    if (button.hasAttribute('data-new')) addSheet(date);
    if (button.hasAttribute('data-jump')) selectPage(key);
    if (button.dataset.inspect != null) {
      const block = view.scheduled[Number(button.dataset.inspect)];
      openDetail({ block, view, task: block.task });
    }
  };
}

const moveCategoryTask = createTaskMover({
  getView: () => views.get(today),
  available: () => !writing,
  renderPending: (pending) => {
    views.set(today, { ...views.get(today), pending });
    draw();
  },
  command: async (cmd) => {
    writing = true;
    try { await command(cmd); } finally { writing = false; }
  },
  refresh: () => refresh({ quiet: true }),
});

function foldMobileCategory(group, closed) {
  group.querySelector('[data-category-fold]').setAttribute('aria-expanded', String(!closed));
  group.querySelector('[data-category-items]').hidden = closed;
  setCategoryFold(group.dataset.categoryDrop, closed);
}

function manageMobileCategories() {
  showSheet('<div class="category-manager" data-mobile-category-manager></div>');
  sheet.onclick = null;
  bindCategoryManager($('[data-mobile-category-manager]', sheet), {
    getCategories: () => views.get(today).categories,
    newId: () => uid('category'),
    save: async (cmd) => { await command(cmd); await refresh({ quiet: true }); },
  });
}

function categoryChoices(task) {
  const choices = [...views.get(today).categories, UNCATEGORIZED];
  showSheet(`<h4>移到分类</h4><div class="menu">${choices.map((category, index) =>
    `<button data-category-choice="${index}" ${category.id === task.categoryId ? 'disabled' : ''}>${esc(category.name)}</button>`).join('')}
    <button class="cancel" data-close-category-choices>取消</button></div>`);
  sheet.onclick = (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-close-category-choices')) return closeSheet();
    if (!button.hasAttribute('data-category-choice')) return;
    const category = choices[Number(button.dataset.categoryChoice)];
    closeSheet();
    void moveCategoryTask(task.id, { categoryId: category.id, beforeTaskId: null });
  };
}

pager.addEventListener('submit', async (event) => {
  const form = event.target.closest('[data-category-create-task]');
  if (!form) return;
  event.preventDefault();
  const title = form.elements.title.value.trim();
  if (!title || writing) return;
  if (form.taskDraft?.title !== title) form.taskDraft = { id: uid('task'), title };
  const category = categoryId(form.dataset.categoryCreateTask);
  const ok = await mutate(() => command({ type: 'createTask', ...form.taskDraft, categoryId: category }), '已加入待办');
  if (ok) { form.elements.title.value = ''; form.taskDraft = null; }
});

function applyFont(size) {
  root.dataset.font = Object.hasOwn(fonts, size) ? size : 'm';
  updateTabs();
}

function settings() {
  const rest = Object.keys(names).filter((key) => !pages.includes(key));
  showSheet(`<h4>设置</h4><h5>字号</h5><div class="seg">${Object.entries(fonts).map(([key, label]) =>
    `<button data-font-size="${key}" class="${root.dataset.font === key ? 'on' : ''}">${label}</button>`).join('')}</div>
    <h5>页面和顺序</h5>
    ${[...pages, ...rest].map((key, index) => `<div class="lrow"><span>${names[key]}</span>
      <button class="mini-btn" data-up="${key}" ${!pages.includes(key) || !index ? 'disabled' : ''} aria-label="上移${names[key]}">上移</button>
      <button class="switch ${pages.includes(key) ? 'on' : ''}" data-toggle="${key}" role="switch" aria-label="${names[key]}" aria-checked="${pages.includes(key)}"></button></div>`).join('')}
    <h5>打开时显示</h5><div class="seg">${pages.map((key) =>
      `<button data-home="${key}" class="${key === home ? 'on' : ''}">${names[key]}</button>`).join('')}</div>
    <h5>皮肤</h5><div class="skin-grid">${SKINS.map((skin) =>
      `<button class="skin-card" data-skin-choice="${skin.id}" aria-pressed="${(root.dataset.skin || 'mint') === skin.id}">
      <span class="skin-prev" ${skin.id === 'mint' ? 'data-skin-mint' : `data-skin="${skin.id}"`}><u></u><u></u><u></u></span><b>${skin.name}</b></button>`).join('')}</div>
    <div class="seg"><button data-close>完成</button></div>`);
  sheet.onclick = (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const { fontSize, up, toggle, home: starting, skinChoice } = button.dataset;
    if (button.hasAttribute('data-close')) return closeSheet();
    if (fontSize) {
      writePref('lw-m.font', fontSize);
      applyFont(fontSize);
    }
    if (skinChoice) applySkin(skinChoice, { remember: true });
    if (starting) home = starting;
    if (toggle) {
      if (pages.length === 1 && pages.includes(toggle)) return toast('至少要保留一个页面');
      pages = pages.includes(toggle) ? pages.filter((key) => key !== toggle) : [...pages, toggle];
    }
    if (up) {
      const index = pages.indexOf(up);
      [pages[index - 1], pages[index]] = [pages[index], pages[index - 1]];
    }
    if (!pages.includes(home)) home = pages.includes('tomorrow') ? 'tomorrow' : pages[0];
    if (!shownPages().includes(active)) active = home;
    writePref('lw-m.home', home);
    writePref('lw-m.pages', JSON.stringify(pages));
    if (toggle || up) draw();
    if (toggle) refresh({ quiet: true });
    const scroll = sheet.scrollTop;
    settings();
    sheet.scrollTop = scroll;
  };
}

let noteState;

function inlineMarkdown(text) {
  return esc(text).replace(/!\[([^\]]*)\]\((\/api\/attachments\/[a-f0-9]{64}\.[a-z0-9]+)\)|`([^`]+)`|\*\*([^*]+)\*\*/g,
    (_, alt, src, code, strong) => src ? `<img alt="${alt}" src="${src}" loading="lazy">` :
      code != null ? `<code>${code}</code>` : `<strong>${strong}</strong>`);
}

function markdown(body) {
  if (!body.trim()) return '<p class="none">还没有正文</p>';
  const output = [];
  let list;
  for (const line of body.split(/\r?\n/)) {
    const item = line.match(/^\s*(?:([-*+])|(\d+)\.)\s+(.+)$/);
    const kind = item && (item[2] ? 'ol' : 'ul');
    if (list && list !== kind) output.push(`</${list}>`);
    if (kind && list !== kind) output.push(`<${kind}>`);
    list = kind;
    if (item) {
      const check = item[3].match(/^\[([ xX])\]\s+(.*)$/);
      output.push(check ? `<li class="task ${check[1] === ' ' ? '' : 'on'}"><i aria-hidden="true">${check[1] === ' ' ? '' : '✓'}</i><span>${inlineMarkdown(check[2])}</span></li>`
        : `<li>${inlineMarkdown(item[3])}</li>`);
    } else if (line.trim()) {
      const heading = line.match(/^(#{1,6})\s+(.+)$/);
      const tag = heading ? (heading[1].length <= 2 ? 'h3' : 'h4') : 'p';
      output.push(`<${tag}>${inlineMarkdown(heading?.[2] ?? line)}</${tag}>`);
    }
  }
  if (list) output.push(`</${list}>`);
  return output.join('');
}

function updateDetailTask(id, completed) {
  if (noteState?.task.id !== id) return;
  noteState.task = { ...noteState.task, completedAt: completed ? now() : null };
  $('#dDone').textContent = completed ? '标为未完成' : '完成';
}

async function openDetail({ task, block, view }) {
  closeSwipe();
  const state = { task, block, view, edit: false, loading: true };
  noteState = state;
  detail.inert = false;
  detail.classList.add('open');
  detail.setAttribute('aria-hidden', 'false');
  app.inert = true;
  app.classList.add('behind');
  $('#dBody').scrollTop = 0;
  updateDetailTask(task.id, done(task));
  drawDetail(state);
  await loadNote(state);
}

async function loadNote(state) {
  try {
    const note = await getNote(state.task.id);
    state.note = note;
    state.draft = note.body;
  } catch (error) {
    toast(error.message);
  } finally {
    state.loading = false;
    if (state === noteState) drawDetail(state);
  }
}

function drawDetail(state) {
  const { task, block, view } = state;
  const body = $('#dBody');
  $('#editBtn').disabled = !state.note;
  $('#editBtn').classList.toggle('on', state.edit);
  $('#editBtn').textContent = state.edit ? '预览' : '编辑';
  body.innerHTML = `<h2>${esc(task.title)}</h2><div class="chips">
    ${task.course ? `<span class="chip">${esc(task.course)}</span>` : ''}
    ${block ? `<span class="chip">${fmt(block.startsAt - view.range.start)} · ${duration(block.plannedSeconds)}</span>` : ''}</div>`;
  if (state.edit) {
    body.insertAdjacentHTML('beforeend', `<textarea class="editor" aria-label="编辑正文" maxlength="32000"></textarea>
      <button class="save-state" type="button"></button>
      <details class="note-conflict" hidden><summary>查看服务器上的版本</summary><div class="md"></div>
        <button class="btn-sec" data-use-latest type="button">使用服务器版本</button></details>`);
    $('[data-use-latest]', body).onclick = () => {
      state.draft = state.note.body;
      state.error = '';
      drawDetail(state);
    };
    const editor = $('.editor', body);
    editor.value = state.draft;
    editor.addEventListener('input', () => {
      state.draft = editor.value;
      clearTimeout(state.timer);
      state.timer = setTimeout(() => saveNote(state), 600);
      noteStatus(state);
    });
    $('.save-state', body).onclick = () => {
      if (state.error) saveNote(state, true);
    };
    noteStatus(state);
  } else if (state.note) {
    body.insertAdjacentHTML('beforeend', `<div class="md">${markdown(state.note.body)}</div>`);
  } else if (state.loading) {
    body.insertAdjacentHTML('beforeend', '<p class="hint">正在读取正文…</p>');
  } else {
    body.insertAdjacentHTML('beforeend', '<button class="btn-sec" type="button">重试读取</button>');
    $('.btn-sec', body).onclick = () => loadNote(state);
  }
}

function noteStatus(state) {
  const status = state === noteState && $('.save-state', detail);
  if (!status) return;
  status.disabled = !state.error;
  status.classList.toggle('bad', Boolean(state.error));
  const conflict = $('.note-conflict', detail);
  conflict.hidden = state.error !== 'conflict';
  if (!conflict.hidden) $('.md', conflict).innerHTML = markdown(state.note.body);
  status.textContent = state.error === 'conflict' ? '已读取新版本 · 点此用你的草稿覆盖' :
    state.error ? '保存失败，点此重试' : state.note.body === state.draft ? '已保存' : '等待保存…';
}

async function saveNote(state, retry = false) {
  clearTimeout(state.timer);
  while (state.saving) await state.saving;
  if (state.error && !retry) return false;
  if (state.note.body === state.draft) {
    state.error = '';
    noteStatus(state);
    return true;
  }
  const body = state.draft;
  state.error = '';
  const work = (async () => {
    try {
      const result = await command({ type: 'saveTaskNote', taskId: state.task.id, body, expectedRevision: state.note.revision });
      state.note = { body, revision: result.revision };
    } catch (error) {
      state.error = 'failed';
      if (error.reason === 'conflict') {
        const latest = await getNote(state.task.id).catch(() => null);
        if (latest) {
          state.note = latest;
          state.error = 'conflict';
          toast('正文在另一处更新了，草稿已保留');
        }
      }
    } finally {
      state.saving = null;
      noteStatus(state);
    }
    return !state.error;
  })();
  state.saving = work;
  return work;
}

async function finishEdit(state) {
  while (state.edit && state.draft !== state.note.body) {
    if (!await saveNote(state)) {
      toast('请先处理正文的保存提示');
      return false;
    }
  }
  return true;
}

async function closeDetail() {
  const state = noteState;
  if (state && !await finishEdit(state)) return;
  if (state !== noteState) return;
  detail.inert = true;
  detail.classList.remove('open');
  detail.setAttribute('aria-hidden', 'true');
  app.inert = false;
  app.classList.remove('behind');
  noteState = null;
}

// 手指靠近滚动区上下边缘时自动滚动，滚动后用 update 重新算位置。
function autoscroll(g, update) {
  function step() {
    if (gesture !== g) return;
    if (g.moved) {
      const rect = g.scroller.getBoundingClientRect();
      const edge = 48;
      // 手指朝那一边拖过去、并在边缘停留 0.25 秒后才开始滚，之后逐渐加速；
      // 第一块离顶部很近，不这样做的话轻轻一拉上边就会连带滚走。
      const top = g.y < g.y0 - 10 ? clamp((rect.top + edge - g.y) / edge, 0, 1) : 0;
      const bottom = g.y > g.y0 + 10 ? clamp((g.y - rect.bottom + edge) / edge, 0, 1) : 0;
      const pull = bottom - top;
      if (!pull) g.edgeSince = 0;
      else g.edgeSince ||= performance.now();
      const ramp = g.edgeSince ? clamp((performance.now() - g.edgeSince - 250) / 500, 0, 1) : 0;
      const before = g.scroller.scrollTop;
      g.scroller.scrollTop += pull * 13 * ramp;
      if (g.scroller.scrollTop !== before) update(g);
    }
    g.frame = requestAnimationFrame(step);
  }
  g.frame = requestAnimationFrame(step);
}

function dragTip(g, text) {
  g.lane = g.el.closest('.lane');
  g.scroller = g.el.closest('.scroller');
  g.initialScroll = g.scroller.scrollTop;
  g.tip = document.createElement('div');
  g.tip.className = 'drag-tip';
  g.tip.textContent = text;
  g.el.append(g.tip);
}

function lift(g) {
  closeSwipe();
  g.mode = 'lift';
  dragTip(g, '上下拖动改时间');
  g.el.classList.add('lifted');
  navigator.vibrate?.(12);
  autoscroll(g, updateLift);
}

// 拖上边：结束时间不变，改开始时间；拖下边：开始时间不变，改时长。以 15 分钟为一格，最短 15 分钟。
function startResize(g, edge) {
  closeSwipe();
  g.mode = 'resize';
  g.edge = edge;
  const { block, view } = g.entry;
  g.from = block.startsAt - view.range.start;
  g.to = g.from + block.plannedSeconds;
  g.newStart = g.from;
  g.newEnd = g.to;
  g.style0 = g.el.getAttribute('style');
  dragTip(g, `${fmt(g.from)}–${fmt(g.to)} · 拖动改时长`);
  g.el.classList.add('resizing');
  autoscroll(g, updateResize);
}

function updateResize(g) {
  const dy = g.y - g.y0 + g.scroller.scrollTop - g.initialScroll;
  const delta = Math.round(dy / (g.lane.clientHeight / 18) * HOUR / STEP) * STEP;
  if (g.edge === 'top') g.newStart = clamp(g.from + delta, Math.min(g.from, START), g.to - STEP);
  else g.newEnd = clamp(g.to + delta, g.from + STEP, DAY);
  const shown = { start: Math.max(START, g.newStart), end: g.newEnd };
  if (g.shown !== `${g.newStart}-${g.newEnd}`) {
    if (g.shown) navigator.vibrate?.(6);
    g.shown = `${g.newStart}-${g.newEnd}`;
  }
  g.el.style.top = `calc(var(--hp) * ${(shown.start - START) / HOUR})`;
  g.el.style.height = `calc(var(--hp) * ${(shown.end - shown.start) / HOUR})`;
  g.tip.textContent = `${fmt(g.newStart)}–${fmt(g.newEnd)} · ${duration(g.newEnd - g.newStart)}`;
  const time = $('.t', g.el);
  if (time) time.textContent = fmt(g.newStart);
}

function endResize(g, cancelled) {
  const { block, view } = g.entry;
  g.el.classList.remove('resizing');
  g.tip.remove();
  const restore = () => {
    g.el.setAttribute('style', g.style0);
    const time = $('.t', g.el);
    if (time) time.textContent = fmt(g.from);
  };
  if (cancelled || (g.newStart === g.from && g.newEnd === g.to)) return restore();
  changeBlock(block, { startsAt: view.range.start + g.newStart, plannedSeconds: g.newEnd - g.newStart },
    `已改为 ${fmt(g.newStart)}–${fmt(g.newEnd)}`)
    .then((saved) => { if (!saved && g.el.isConnected) restore(); });
}

function updateLift(g) {
  const { block, view } = g.entry;
  const dy = g.y - g.y0 + g.scroller.scrollTop - g.initialScroll;
  const hourPixels = g.lane.clientHeight / 18;
  const from = Math.max(START, block.startsAt - view.range.start);
  const upper = Math.max(START, Math.floor((DAY - block.plannedSeconds) / STEP) * STEP);
  g.newStart = clamp(Math.round((from + dy / hourPixels * HOUR) / STEP) * STEP, START, upper);
  g.el.style.top = `calc(var(--hp) * ${(g.newStart - START) / HOUR})`;
  g.tip.textContent = `${fmt(g.newStart)}–${fmt(g.newStart + block.plannedSeconds)}`;
  $('.t', g.el).textContent = fmt(g.newStart);
}

function holdBlank(g, lane) {
  g.mode = 'hold';
  const rect = lane.getBoundingClientRect();
  const seconds = START + (g.y0 - rect.top) / (lane.clientHeight / 18) * HOUR;
  const start = clamp(Math.round(seconds / STEP) * STEP, START, DAY - 1800);
  lane.insertAdjacentHTML('beforeend', `<div class="ghost" style="top:calc(var(--hp) * ${(start - START) / HOUR});height:calc(var(--hp) * .5)">${fmt(start)} 新建</div>`);
  navigator.vibrate?.(12);
  g.blank = { date: lane.dataset.date, start };
}

let suppressTrackClickUntil = 0;
function updateMobileCategory(g, x, y) {
  g.x = x;
  g.y = y;
  const element = document.elementFromPoint(x, y);
  const tab = element?.closest('#tabs [data-page]');
  const key = tab?.dataset.page;
  if (g.hoveredPage !== key) {
    clearTimeout(g.timer);
    g.hoveredPage = key;
    if (Object.hasOwn(offsets, key) && key !== active) {
      g.timer = setTimeout(() => {
        if (gesture !== g) return;
        track.classList.add('dragging');
        selectPage(key);
        updateMobileCategory(g, g.x, g.y);
      }, 500);
    }
  }
  const lane = element?.closest('.lane');
  const view = lane && views.get(lane.dataset.date);
  if (!view || active === 'week') {
    g.preview?.remove();
    g.preview = null;
    g.slot = null;
    g.feedback.update(x, y);
    return;
  }
  const bounds = lane.getBoundingClientRect();
  const wanted = g.entry.task.estimatedSeconds || 1800;
  const start = clamp(START + Math.round((y - bounds.top) / bounds.height * 18 * HOUR / STEP) * STEP, START, DAY - STEP);
  const plannedSeconds = Math.min(wanted, DAY - start);
  g.slot = { id: g.slot?.id ?? uid('block'), startsAt: view.range.start + start, plannedSeconds, taskId: g.entry.task.id };
  if (!g.preview) {
    g.preview = document.createElement('div');
    g.preview.className = 'ghost mobile-category-plan';
    lane.append(g.preview);
  }
  Object.assign(g.preview.style, {
    top: `${(start - START) / (18 * HOUR) * 100}%`,
    height: `${plannedSeconds / (18 * HOUR) * 100}%`,
  });
  g.preview.textContent = fmt(start) + ' · ' + g.entry.task.title;
  g.feedback.update(x, y, true);
  g.scroller = lane.closest('.scroller');
  if (!g.planFrame) {
    const scroll = () => {
      g.planFrame = 0;
      if (!g.slot || gesture !== g) return;
      const rect = g.scroller.getBoundingClientRect();
      const top = g.y - rect.top;
      const bottom = rect.bottom - g.y;
      const distance = Math.min(top, bottom);
      if (distance < 0 || distance >= 48) return;
      const old = g.scroller.scrollTop;
      g.scroller.scrollTop += (top < bottom ? -1 : 1) * (1 + 17 * (1 - distance / 48) ** 2);
      if (old !== g.scroller.scrollTop) updateMobileCategory(g, g.x, g.y);
    };
    g.planFrame = requestAnimationFrame(scroll);
  }
}

function finishMobileCategory(g, event, cancelled) {
  if (!cancelled) updateMobileCategory(g, event.clientX, event.clientY);
  clearTimeout(g.timer);
  cancelAnimationFrame(g.planFrame);
  const target = !cancelled && g.feedback.target();
  const slot = !cancelled && g.slot;
  g.preview?.remove();
  g.feedback.finish(Boolean(slot || target));
  if (g.grip.hasPointerCapture(g.pid)) g.grip.releasePointerCapture(g.pid);
  if (!slot && active !== g.sourcePage) selectPage(g.sourcePage);
  track.classList.remove('dragging');
  suppressTrackClickUntil = performance.now() + 320;
  if (target) void moveCategoryTask(g.entry.task.id, target);
  if (slot) void mutate(() => schedule(slot), '已排进日计划', () => remove(slot.id));
  if (renderingPending) draw();
}

document.addEventListener('pointerdown', (event) => {
  if (gesture || !event.isPrimary || event.button !== 0 || !sheet.inert) return;
  const target = event.target;
  const inDetail = target.closest('.detail') && noteState;
  if (inDetail && target.closest('textarea,button')) return;
  if (!inDetail && (!target.closest('.pager') || target.closest('.act'))) return;
  if (!inDetail) suppressTrackClickUntil = 0;
  const el = target.closest('[data-entry]');
  const entry = el ? entries.get(el.dataset.entry) : null;
  const pageButton = target.closest('button:not(.face, [data-mobile-category-grip])');
  const g = {
    kind: inDetail ? 'detail' : entry && !pageButton ? 'item' : 'blank',
    pid: event.pointerId, x0: event.clientX, y0: event.clientY, y: event.clientY,
    dx: 0, time: performance.now(), el, entry, mode: '',
  };
  gesture = g;
  const categoryGrip = target.closest('[data-mobile-category-grip]');
  if (categoryGrip && entry && !entry.block) {
    closeSwipe();
    g.mode = 'category';
    g.grip = categoryGrip;
    g.sourcePage = active;
    categoryGrip.setPointerCapture(g.pid);
    g.feedback = beginCategoryDrag(el, g.x0, g.y0, { onExpand: group => foldMobileCategory(group, false) });
    return;
  }
  // 按钮能单击，也可作为横滑翻页的起点，不开启长按菜单或时间轴长按。
  if (!pageButton) {
    const grip = entry?.block && target.closest('[data-grip]');
    if (grip) return startResize(g, grip.dataset.grip);
    if (entry?.block) g.timer = setTimeout(() => lift(g), 420);
    else if (entry) g.timer = setTimeout(() => {
      g.mode = 'todo-menu';
      menu(entry);
    }, 420);
    if (g.kind === 'blank') {
      const lane = $('.lane', target.closest('.tl') ?? target);
      if (lane) g.timer = setTimeout(() => holdBlank(g, lane), 470);
    }
  }
});

addEventListener('pointermove', (event) => {
  const g = gesture;
  if (!g || event.pointerId !== g.pid || g.mode === 'hold') return;
  if (g.mode === 'category') {
    updateMobileCategory(g, event.clientX, event.clientY);
    return;
  }
  const dx = event.clientX - g.x0;
  const dy = event.clientY - g.y0;
  g.dx = dx;
  g.y = event.clientY;
  if (!g.mode && Math.hypot(dx, dy) >= 9) {
    clearTimeout(g.timer);
    const horizontal = Math.abs(dx) > Math.abs(dy) * 1.2;
    g.mode = !horizontal ? 'scroll' : { detail: 'dswipe', item: 'swipe', blank: 'pager' }[g.kind];
    if (g.mode === 'swipe') {
      g.openAtStart = openedSwipe === g.el;
      if (!g.openAtStart) closeSwipe();
      g.el.classList.add('swiping');
    }
    if (g.mode === 'pager') {
      closeSwipe();
      track.classList.add('dragging');
    }
    if (g.mode === 'dswipe') {
      detail.classList.add('dragging');
      app.classList.add('dragging');
    }
  }
  if (g.mode === 'lift') {
    if (Math.abs(dy) > 6) g.moved = true;
    if (g.moved) updateLift(g);
  }
  if (g.mode === 'resize') {
    if (Math.abs(dy) > 3) g.moved = true;
    if (g.moved) updateResize(g);
  }
  if (g.mode === 'swipe') {
    const width = $('.acts-r', g.el).offsetWidth;
    const x = dx - (g.openAtStart ? width : 0);
    g.x = x < -width ? -width + (x + width) * .25 : x;
    if (done(g.entry.task) && g.x > 0) g.x *= .2;
    $('.face', g.el).style.transform = `translateX(${g.x}px)`;
    $('.acts-l', g.el).style.opacity = String(clamp(g.x / 80, 0, 1));
  }
  if (g.mode === 'pager') {
    const index = shownPages().indexOf(active);
    const edge = (index === 0 && dx > 0) || (index === shownPages().length - 1 && dx < 0);
    positionPages(edge ? dx * .25 : dx);
  }
  if (g.mode === 'dswipe') {
    const x = dx > 0 ? dx : dx * .08;
    const portion = clamp(x / detail.clientWidth, 0, 1);
    detail.style.transform = `translateX(${x}px)`;
    app.style.transform = `scale(${.94 + .06 * portion})`;
    app.style.filter = `brightness(${.82 + .18 * portion})`;
  }
});

function endGesture(event) {
  const g = gesture;
  if (!g || event.pointerId !== g.pid) return;
  gesture = null;
  clearTimeout(g.timer);
  cancelAnimationFrame(g.frame);
  const cancelled = event.type !== 'pointerup';
  if (g.mode === 'category') {
    finishMobileCategory(g, event, cancelled);
    return;
  }
  const velocity = g.dx / Math.max(performance.now() - g.time, 1);
  // 只点了一下把手、没有拖：当作普通点按，照常打开正文。
  const tapOnGrip = g.mode === 'resize' && !g.moved;
  if (g.mode && g.kind !== 'detail' && !tapOnGrip) suppressTrackClickUntil = performance.now() + 320;
  if (g.mode === 'resize') endResize(g, cancelled);

  if (g.mode === 'hold') {
    if (cancelled) $('.ghost', track)?.remove();
    else setTimeout(() => addSheet(g.blank.date, g.blank.start), 0);
  }
  if (g.mode === 'lift') {
    const { block, view } = g.entry;
    const startsAt = view.range.start + g.newStart;
    g.el.classList.remove('lifted');
    g.el.style.top = `calc(var(--hp) * ${(blockBounds(block, view).start - START) / HOUR})`;
    $('.t', g.el).textContent = fmt(block.startsAt - view.range.start);
    g.tip.remove();
    if (!cancelled && g.moved && startsAt !== block.startsAt) {
      changeBlock(block, { startsAt }, `已改到 ${fmt(g.newStart)}`);
    } else if (!cancelled && !g.moved) {
      menu(g.entry);
    }
  }
  if (g.mode === 'swipe') {
    g.el.classList.remove('swiping');
    const face = $('.face', g.el);
    const actions = $('.acts-r', g.el);
    $('.acts-l', g.el).style.opacity = '';
    if (!cancelled && g.x < -56) {
      face.style.transform = `translateX(-${actions.offsetWidth}px)`;
      actions.inert = false;
      openedSwipe = g.el;
    } else {
      if (!cancelled && g.x > 80 && !done(g.entry.task)) complete(g.entry.task, true, g.el.getBoundingClientRect());
      face.style.transform = '';
      actions.inert = true;
      openedSwipe = null;
    }
  }
  if (g.mode === 'pager') {
    track.classList.remove('dragging');
    const step = !cancelled && (Math.abs(g.dx) > pager.clientWidth * .22 || Math.abs(velocity) > .5) ? -Math.sign(g.dx) : 0;
    const sequence = shownPages();
    selectPage(sequence[clamp(sequence.indexOf(active) + step, 0, sequence.length - 1)]);
  }
  if (g.mode === 'dswipe') {
    detail.classList.remove('dragging');
    app.classList.remove('dragging');
    detail.style.transform = '';
    app.style.transform = '';
    app.style.filter = '';
    if (!cancelled && g.dx > 35 && (g.dx > detail.clientWidth * .23 || velocity > .45)) closeDetail();
  }
  if (renderingPending) draw();
}
addEventListener('pointerup', endGesture);
addEventListener('pointercancel', endGesture);
addEventListener('lostpointercapture', (event) => { if (gesture?.mode === 'category') endGesture(event); });
addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && gesture?.mode === 'category') {
    endGesture({ pointerId: gesture.pid, type: 'escape' });
  }
});
document.addEventListener('touchmove', (event) => {
  if (event.cancelable && ['lift', 'resize', 'swipe', 'pager', 'dswipe'].includes(gesture?.mode)) event.preventDefault();
}, { passive: false });
pager.addEventListener('contextmenu', (event) => event.preventDefault());
pager.addEventListener('click', (event) => {
  const action = event.target.closest('[data-action]');
  const item = event.target.closest('[data-entry]');
  if (action && item) {
    scheduleAction(entries.get(item.dataset.entry), action.dataset.action);
    return;
  }
  if (event.detail && performance.now() < suppressTrackClickUntil) return;
  if (openedSwipe) return closeSwipe();
  const target = event.target;
  const fold = target.closest('[data-category-fold]');
  if (fold) return foldMobileCategory(fold.closest('[data-category-drop]'), fold.getAttribute('aria-expanded') === 'true');
  const add = target.closest('[data-category-add]');
  if (add) return addSheet(null, null, categoryId(add.dataset.categoryAdd));
  if (target.closest('[data-mobile-manage], [data-manage-categories]')) return manageMobileCategories();
  const mode = target.closest('[data-todo-mode]')?.dataset.todoMode;
  if (mode) {
    todoMode = mode;
    expandedQuadrant = null;
    writePref('lw-m.todo-mode', mode);
    return draw();
  }
  const toggle = target.closest('[data-expand-quadrant]');
  if (toggle || target.closest('[data-close-quadrant]')) {
    expandedQuadrant = toggle && expandedQuadrant === null ? Number(toggle.dataset.expandQuadrant) : null;
    return draw();
  }
  if (target.closest('[data-mobile-category-grip]')) return;
  if (item) {
    const entry = entries.get(item.dataset.entry);
    if (target.closest('[data-mobile-category-complete]')) return complete(entry.task, true, item.getBoundingClientRect());
    return openDetail(entry);
  }
  const day = event.target.closest('[data-open-day]');
  if (day) daySheet(day.dataset.openDay);
});

tabs.addEventListener('click', (event) => {
  const key = event.target.closest('.tab')?.dataset.page;
  if (key) selectPage(key);
});
const scrim = $('#scrim');
let scrimPressed = false;
scrim.onpointerdown = () => { scrimPressed = true; };
scrim.onpointercancel = () => { scrimPressed = false; };
scrim.onclick = () => {
  if (scrimPressed) closeSheet();
  scrimPressed = false;
};
$('#setBtn').onclick = settings;
$('#todoBtn').onclick = () => {
  if (!today) return;
  if (!shownPages().includes('todo')) {
    todoShortcut = true;
    draw();
  }
  selectPage('todo');
};
$('#addBtn').onclick = () => {
  if (!today) return;
  if (active === 'week') daySheet(today);
  else addSheet(active === 'todo' ? null : dateFor(active));
};
$('#editBtn').onclick = async () => {
  const state = noteState;
  if (!state?.note || (state.edit && !await finishEdit(state)) || state !== noteState) return;
  state.edit = !state.edit;
  drawDetail(state);
  $('.editor', detail)?.focus();
};
$('#dDone').onclick = (event) => {
  if (noteState) complete(noteState.task, !done(noteState.task), event.target.getBoundingClientRect());
};
$('#toastUndo').onclick = async () => {
  if (!undoAction || writing) return;
  const undo = undoAction;
  undoAction = null;
  $('#toast').classList.remove('on');
  await mutate(undo, '已撤销');
};
addEventListener('resize', updateTabs);

sheet.inert = true;
detail.inert = true;
applySkin(readPref(SKIN_KEY, DEFAULT_SKIN));
applyFont(readPref('lw-m.font', 'm'));
draw();
refresh();

function connectEvents() {
  const events = new EventSource('/api/events');
  events.addEventListener('change', refreshSoon);
  events.addEventListener('open', () => {
    liveConnected = true;
    refreshSoon();
  });
  events.addEventListener('error', () => {
    liveConnected = false;
    sync('连不上服务器', true);
    refreshSoon();
    if (events.readyState === EventSource.CLOSED) {
      events.close();
      setTimeout(connectEvents, 5000);
    }
  });
}
connectEvents();

setInterval(() => {
  const beijingDay = new Date((now() + 8 * HOUR) * 1000).toISOString().slice(0, 10);
  if (!liveConnected || today !== beijingDay) refreshSoon();
  for (const line of track.querySelectorAll('[data-now]')) {
    const seconds = now() - Number(line.dataset.now);
    line.hidden = seconds < START || seconds >= DAY;
    if (line.hidden) continue;
    const unit = line.classList.contains('now') ? 'hp' : 'hw';
    line.style.top = `calc(var(--${unit}) * ${(seconds - START) / HOUR})`;
    line.dataset.t = fmt(seconds);
  }
}, 30_000);
