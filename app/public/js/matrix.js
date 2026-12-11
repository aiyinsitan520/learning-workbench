import { esc, icon } from './icons.js';

export const UNCATEGORIZED = { id: null, name: '未分类', color: 'c4', quadrant: null };
export const QUADRANTS = ['重要且紧急', '重要不紧急', '紧急不重要', '不重要不紧急'];
const COLORS = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
const FOLDS_KEY = 'workbench.category-folds';
let savedFolds;
try { savedFolds = JSON.parse(localStorage.getItem(FOLDS_KEY)); } catch { /* 存储不可用 */ }
const folded = new Set(Array.isArray(savedFolds) ? savedFolds : []);
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export const categoryColor = (color) => COLORS.includes(color) ? color : 'c4';
export const categoryId = (value) => value || null;

export function setCategoryFold(id, closed) {
  if (closed) folded.add(id);
  else folded.delete(id);
  try { localStorage.setItem(FOLDS_KEY, JSON.stringify([...folded])); } catch { /* 仍可在本页操作 */ }
}

export function renderTaskGroups(view, tasks, renderTask) {
  return [...(view.categories ?? []), UNCATEGORIZED].map(category => {
    const id = esc(category.id);
    const name = esc(category.name);
    const items = tasks.filter(task => task.categoryId === category.id);
    const closed = folded.has(category.id ?? '');
    return `<section class="category-group" data-category-drop="${id}" data-color="${categoryColor(category.color)}">
      <header class="category-head">
        <button type="button" data-category-fold="${id}" aria-expanded="${!closed}">
          <span class="category-dot"></span><span class="category-name">${name}</span>
          <span class="category-count">${items.length}</span><span class="category-caret" aria-hidden="true">⌄</span>
        </button>
        <button type="button" data-category-add="${id}" aria-label="在${name}新建待办">＋</button>
      </header>
      <div data-category-items${closed ? ' hidden' : ''}>${items.length
        ? items.map(renderTask).join('') : '<div class="category-empty">拖到这里</div>'}</div>
    </section>`;
  }).join('');
}

export function taskMatrixCard(task) {
  const id = esc(task.id);
  const title = esc(task.title);
  return `<div class="task matrix-card" data-category-task="${id}">
    <button class="check" type="button" data-complete="${id}" aria-label="完成 ${title}"></button>
    <button class="tasktitle" type="button" data-task-note="${id}" data-drag-task="${id}">${title}</button>
  </div>`;
}

export function categoryTaskForm(category, show = false) {
  return `<form class="category-task-form" data-category-create-task="${esc(category.id)}"${show ? '' : ' hidden'}>
    <input name="title" required maxlength="120" autocomplete="off" placeholder="＋ 添加" aria-label="在${esc(category.name)}添加待办">
    <button type="submit" aria-label="添加待办">＋</button></form>`;
}

export function renderMatrix(view, tasks, { card = taskMatrixCard, expanded = null, mobile = false } = {}) {
  const categories = view.categories ?? [];
  const outside = [UNCATEGORIZED, ...categories.filter(item => item.quadrant === null)];
  const strip = outside.map(category => {
    const items = tasks.filter(task => task.categoryId === category.id);
    return `<section class="matrix-tray-group" data-category-drop="${esc(category.id)}" data-color="${categoryColor(category.color)}">
      <h3><span class="category-dot"></span>${esc(category.name)}</h3>
      <div class="matrix-tray-cards" data-category-items data-horizontal-list>${items.length
        ? items.map(card).join('') : '<span class="category-empty">拖到这里</span>'}</div>
    </section>`;
  }).join('');
  const quadrants = QUADRANTS.map((name, offset) => {
    const quadrant = offset + 1;
    const category = categories.find(item => item.quadrant === quadrant);
    const items = category ? tasks.filter(task => task.categoryId === category.id) : [];
    const title = esc(category?.name ?? name);
    return `<section class="matrix-cell" data-quadrant="${quadrant}" data-color="${categoryColor(category?.color ?? `c${quadrant}`)}"
      ${category ? `data-category-drop="${esc(category.id)}"` : ''} ${expanded !== null && expanded !== quadrant ? 'hidden' : ''}>
      <header class="matrix-cell-head">${mobile
        ? `<button type="button" data-expand-quadrant="${quadrant}" aria-expanded="${expanded === quadrant}">${title}</button>`
        : `<h2>${title}</h2>`} <span class="category-count">${items.length}</span></header>
      <div class="matrix-cell-list" data-category-items data-drag-scroll>${items.length
        ? items.map(card).join('') : category ? '<div class="category-empty">拖到这里</div>'
          : '<button class="category-empty" type="button" data-manage-categories>指定分类</button>'}</div>
      ${category ? categoryTaskForm(category, true) : ''}
    </section>`;
  }).join('');
  return `<div class="matrix-tray" aria-label="未分类及其他分类" data-drag-scroll>${strip}</div>
    <div class="matrix-frame${expanded !== null ? ' matrix-expanded' : ''}">
      <div class="matrix-axis-x"><span>紧急</span><span>不紧急</span></div>
      <div class="matrix-axis-y"><span>重要</span><span>不重要</span></div>
      <div class="matrix-grid">${quadrants}</div>
    </div>`;
}

function scrollAt(x, y, frame) {
  const containers = document.elementsFromPoint(x, y)
    .flatMap(el => el.closest('[data-drag-scroll], .scrolly, .scroller') ?? []);
  for (const container of new Set(containers)) {
    if (container.scrollHeight <= container.clientHeight) continue;
    const { top, bottom } = container.getBoundingClientRect();
    const nearTop = y - top;
    const nearBottom = bottom - y;
    const distance = Math.min(nearTop, nearBottom);
    if (distance < 0 || distance >= 48) continue;
    const before = container.scrollTop;
    container.scrollTop += (nearTop <= nearBottom ? -1 : 1) * (1 + 17 * (1 - distance / 48) ** 2);
    if (container.scrollTop !== before) { frame(); break; }
  }
}

/** Pointer lifecycle is owned by planner.js on desktop and the existing gesture state machine on mobile. */
export function beginCategoryDrag(source, initialX, initialY, { onExpand } = {}) {
  const sourceRect = source.getBoundingClientRect();
  const label = source.querySelector('.tasktitle, .n')?.textContent ?? source.textContent.trim();
  const ghost = document.createElement('div');
  ghost.className = 'category-float';
  ghost.textContent = label;
  ghost.style.width = `${sourceRect.width}px`;
  ghost.style.height = `${sourceRect.height}px`;
  ghost.style.transformOrigin = `${initialX - sourceRect.left}px ${initialY - sourceRect.top}px`;
  document.body.append(ghost);
  source.classList.add('category-placeholder');
  document.body.classList.add('category-dragging');
  const line = document.createElement('i');
  line.className = 'category-insert';
  document.body.append(line);
  let group;
  let timer;
  let animation;
  let x = initialX;
  let y = initialY;
  let planning = false;
  let target;

  function hit() {
    const nextGroup = planning ? null : document.elementFromPoint(x, y)?.closest('[data-category-drop]');
    if (nextGroup !== group) {
      group?.classList.remove('category-target');
      clearTimeout(timer);
      group = nextGroup;
      group?.classList.add('category-target');
      if (group?.querySelector('[data-category-fold][aria-expanded="false"]')) {
        timer = setTimeout(() => { onExpand?.(group); hit(); }, 500);
      }
    }
    line.hidden = !group;
    target = null;
    if (!group) return;
    const list = group.querySelector('[data-category-items]');
    const tray = list.hasAttribute('data-horizontal-list');
    const whollyVisible = !list.hidden;
    const cards = whollyVisible ? [...list.querySelectorAll('[data-category-task]')]
      .filter(card => card !== source && card.dataset.categoryTask !== source.dataset.categoryTask) : [];
    const before = cards.find(card => {
      const bounds = card.getBoundingClientRect();
      return tray ? x < (bounds.left + bounds.right) / 2 : y < (bounds.top + bounds.bottom) / 2;
    });
    target = { categoryId: categoryId(group.dataset.categoryDrop), beforeTaskId: before?.dataset.categoryTask ?? null };
    const box = (before ?? cards.at(-1) ?? (whollyVisible ? list : group)).getBoundingClientRect();
    const visible = (whollyVisible ? list : group).getBoundingClientRect();
    const rect = tray
      ? { left: before ? box.left : cards.length ? box.right : box.left,
          top: box.top, width: 3, height: Math.max(20, box.height) }
      : { left: box.left + 3, top: before ? box.top : cards.length ? box.bottom : box.top + 2,
          width: Math.max(4, box.width - 6), height: 3 };
    line.hidden = rect.top < visible.top - 2 || rect.top > visible.bottom + 2;
    Object.assign(line.style, Object.fromEntries(Object.entries(rect).map(([key, value]) => [key, value + 'px'])));
  }

  function update(nextX, nextY, overPlanner = false) {
    x = nextX;
    y = nextY;
    planning = overPlanner;
    ghost.hidden = overPlanner;
    ghost.style.left = `${sourceRect.left + x - initialX}px`;
    ghost.style.top = `${sourceRect.top + y - initialY}px`;
    hit();
  }

  function frame() {
    if (!planning) scrollAt(x, y, hit);
    animation = requestAnimationFrame(frame);
  }

  function finish(accepted) {
    clearTimeout(timer);
    cancelAnimationFrame(animation);
    group?.classList.remove('category-target');
    line.remove();
    document.body.classList.remove('category-dragging');
    if (!accepted && !reducedMotion() && !ghost.hidden && source.isConnected) {
      const rect = source.getBoundingClientRect();
      const flight = ghost.animate([
        { left: ghost.style.left, top: ghost.style.top, transform: 'scale(1.03)' },
        { left: rect.left + 'px', top: rect.top + 'px', transform: 'scale(1)' },
      ], { duration: 160, easing: 'ease-out', fill: 'forwards' });
      flight.finished.catch(() => {}).finally(() => {
        source.classList.remove('category-placeholder');
        ghost.remove();
      });
    } else {
      source.classList.remove('category-placeholder');
      ghost.remove();
    }
  }

  update(x, y);
  animation = requestAnimationFrame(frame);
  return { update, finish, target: () => target };
}

function showMoveToast(message, undo) {
  let toast = document.querySelector('#categoryToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'categoryToast';
    toast.setAttribute('role', 'status');
    document.body.append(toast);
  }
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toast.hideTimer);
  if (undo) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '撤销';
    btn.onclick = () => { toast.hidden = true; undo(); };
    toast.append(btn);
  }
  toast.hideTimer = setTimeout(() => { toast.hidden = true; }, undo ? 5000 : 3000);
}

export function createTaskMover({ getView, renderPending, command, refresh, available = () => true }) {
  let saving = false;
  return async function move(taskId, next, { undo = false } = {}) {
    if (saving || !available()) return false;
    const { pending, categories = [] } = getView();
    const task = pending.find(item => item.id === taskId);
    if (!task) return false;
    const current = pending.filter(item => item.categoryId === task.categoryId);
    const currentIndex = current.findIndex(item => item.id === taskId);
    const original = { categoryId: task.categoryId, beforeTaskId: current[currentIndex + 1]?.id ?? null };
    if (original.categoryId === next.categoryId && original.beforeTaskId === next.beforeTaskId) return false;
    const remaining = pending.filter(item => item.id !== taskId);
    const group = remaining.filter(item => item.categoryId === next.categoryId);
    const before = next.beforeTaskId ? remaining.findIndex(item => item.id === next.beforeTaskId) : -1;
    if (next.beforeTaskId && before < 0) return false;
    const position = before >= 0 ? before : group.length ? remaining.indexOf(group.at(-1)) + 1 : remaining.length;
    remaining.splice(position, 0, { ...task, categoryId: next.categoryId });
    saving = true;
    const previousToast = document.querySelector('#categoryToast');
    if (previousToast) previousToast.hidden = true;
    renderPending(remaining);
    try {
      await command({ type: 'moveTask', taskId, ...next });
    } catch (error) {
      renderPending(pending);
      showMoveToast(error.message || '移动失败');
      saving = false;
      return false;
    }
    try {
      await refresh();
      const name = categories.find(item => item.id === next.categoryId)?.name ?? '未分类';
      showMoveToast(undo ? '已撤销移动' : `已移到 ${name} · `, undo ? null : () => {
        const previous = getView().pending.find(item => item.id === original.beforeTaskId);
        const beforeTaskId = previous?.categoryId === original.categoryId ? previous.id : null;
        void move(taskId, { ...original, beforeTaskId }, { undo: true });
      });
    } finally {
      saving = false;
    }
    return true;
  };
}

const colorText = ['红', '绿', '黄', '灰', '蓝', '紫'];
const options = (category) => ['不指定象限', ...QUADRANTS].map((name, value) =>
  `<option value="${value}" ${(category.quadrant ?? 0) === value ? 'selected' : ''}>${name}</option>`).join('');
const palette = (selected) => COLORS.map((color, i) => `<button type="button" data-category-color="${color}"
  data-color="${color}" aria-pressed="${selected === color}" aria-label="${colorText[i]}色"><span class="category-dot"></span></button>`).join('');

export function categoryManagerMarkup(categories) {
  return `<h2>管理分类</h2><div class="category-manager-list" data-drag-scroll>${categories.map(category => `
    <div class="category-manage-row" data-managed-category="${esc(category.id)}">
      <button type="button" class="category-sort-grip" data-category-sort aria-label="拖动排序 ${esc(category.name)}">⋮⋮</button>
      <form data-category-edit>
        <div class="category-edit-name"><input name="name" required maxlength="24" value="${esc(category.name)}" aria-label="分类名称">
        <button type="submit">保存</button><button type="button" data-category-delete aria-label="删除 ${esc(category.name)}">${icon('trash')}</button></div>
        <div class="category-edit-options"><div class="category-palette">${palette(category.color)}</div>
        <select data-category-quadrant aria-label="四象限位置">${options(category)}</select></div>
      </form>
    </div>`).join('')}</div>
    <form class="category-manager-add" data-category-new>
      <label>新分类<input name="name" maxlength="24" required autocomplete="off"></label>
      <div class="category-palette">${palette('c5')}</div>
      <button type="submit">添加</button>
    </form>
    <div class="category-manager-footer"><p role="status" data-category-manager-status></p>
      <button type="button" data-category-restore>恢复默认四象限</button></div>`;
}

export function bindCategoryManager(container, { getCategories, save, newId }) {
  let busy = false;
  let drag;
  const render = () => {
    container.innerHTML = categoryManagerMarkup(getCategories());
  };
  async function apply(cmd) {
    if (busy) return;
    busy = true;
    try {
      await save(cmd);
      if (container.isConnected && !container.closest('[inert], dialog:not([open])')) render();
    } catch (error) {
      const status = container.querySelector('[data-category-manager-status]');
      if (status) status.textContent = error.reason === 'category_limit' && cmd.type === 'restoreQuadrants'
        ? '分类已满 8 个，请先删除一个再恢复' : error.message;
    } finally { busy = false; }
  }
  container.onclick = (event) => {
    const button = event.target.closest('button');
    if (!button || busy) return;
    const row = button.closest('[data-managed-category]');
    const id = row?.dataset.managedCategory;
    if (button.hasAttribute('data-category-color')) {
      if (id) void apply({ type: 'updateCategory', categoryId: id, color: button.dataset.categoryColor });
      else for (const item of button.parentElement.querySelectorAll('button')) item.setAttribute('aria-pressed', item === button);
    }
    if (button.hasAttribute('data-category-delete')) {
      const name = row.querySelector('[name="name"]').value;
      if (confirm(`删除「${name}」？该分类中的任务会回到未分类。`)) void apply({ type: 'deleteCategory', categoryId: id });
    }
    if (button.hasAttribute('data-category-restore')) void apply({ type: 'restoreQuadrants' });
  };
  container.onchange = ({ target }) => {
    if (!target.hasAttribute('data-category-quadrant')) return;
    const id = target.closest('[data-managed-category]').dataset.managedCategory;
    void apply({ type: 'setCategoryQuadrant', categoryId: id, quadrant: Number(target.value) || null });
  };
  container.onsubmit = (event) => {
    event.preventDefault();
    const form = event.target;
    const name = form.elements.name.value.trim();
    const id = form.closest('[data-managed-category]')?.dataset.managedCategory;
    if (id) void apply({ type: 'updateCategory', categoryId: id, name });
    else if (form.hasAttribute('data-category-new')) void apply({
      type: 'createCategory', id: newId(), name, color: form.querySelector('[aria-pressed="true"]').dataset.categoryColor,
    });
  };
  container.onpointerdown = (event) => {
    const handle = event.target.closest('[data-category-sort]');
    if (!handle || event.button !== 0 || busy || drag) return;
    const row = handle.closest('[data-managed-category]');
    drag = { row, handle, pointerId: event.pointerId };
    handle.setPointerCapture(event.pointerId);
    row.classList.add('category-placeholder');
    drag.x = event.clientX;
    drag.y = event.clientY;
    const frame = () => {
      scrollAt(drag.x, drag.y, markSortPosition);
      drag.frame = requestAnimationFrame(frame);
    };
    drag.frame = requestAnimationFrame(frame);
  };
  function markSortPosition() {
    const other = document.elementFromPoint(drag.x, drag.y)?.closest('[data-managed-category]');
    for (const item of drag.row.parentElement.children) item.classList.remove('category-sort-before', 'category-sort-after');
    drag.before = undefined;
    if (!other || other === drag.row || other.parentElement !== drag.row.parentElement) return;
    const rect = other.getBoundingClientRect();
    const after = drag.y > (rect.top + rect.bottom) / 2;
    const next = after ? other.nextElementSibling : other;
    if (next !== drag.row && next !== drag.row.nextElementSibling) {
      // Keep capture on the stationary handle: moving it would implicitly release capture.
      other.classList.add(after ? 'category-sort-after' : 'category-sort-before');
      drag.before = next;
    }
  }
  container.onpointermove = (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    markSortPosition();
  };
  function finishSort(event, commit) {
    if (!drag || (event.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
    const { row, handle, pointerId, before, frame } = drag;
    cancelAnimationFrame(frame);
    drag = null;
    row.classList.remove('category-placeholder');
    for (const item of row.parentElement.children) item.classList.remove('category-sort-before', 'category-sort-after');
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    if (!commit || before === undefined) return;
    const ids = getCategories().map(item => item.id).filter(id => id !== row.dataset.managedCategory);
    const position = before ? ids.indexOf(before.dataset.managedCategory) : ids.length;
    if (position >= 0) {
      ids.splice(position, 0, row.dataset.managedCategory);
      void apply({ type: 'reorderCategories', ids });
    }
  }
  container.onpointerup = (event) => finishSort(event, true);
  container.onpointercancel = container.onlostpointercapture = (event) => finishSort(event, false);
  container.onkeydown = (event) => { if (event.key === 'Escape') finishSort(event, false); };
  render();
}
