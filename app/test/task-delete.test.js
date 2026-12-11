import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS_DIR, openDatabase, SCHEMA_PATH } from '../lib/db.js';
import { contextSnapshot, dayDigest, reviewMaterial } from '../lib/digest.js';
import { dayRange } from '../lib/time.js';
import { start } from '../server.js';

const DAY = '2026-12-06';
const AT = dayRange(DAY, 'Asia/Shanghai').start + 9 * 3600;
const BLOCK = { id: 'plan', taskId: 'pending', startsAt: AT, plannedSeconds: 600 };
const missing = { reason: 'missing' };

test('delete hides pending, scheduled and completed tasks, and restore recovers their data', t => {
  const wb = openDatabase(':memory:', { now: () => AT });
  t.after(() => wb.close());
  wb.createTask({ id: 'pending', title: 'Pending task' });
  wb.createTask({ id: 'finished', title: 'Finished task' });
  wb.saveSchedule({ block: BLOCK });
  wb.saveSchedule({ block: { ...BLOCK, id: 'finished-plan', taskId: 'finished' } });
  wb.saveTaskNote('pending', 'Original task note', 0);
  wb.setTaskCompleted({ taskId: 'finished', completed: true });
  wb.startFocus({ id: 'focus', taskId: 'pending', plannedSeconds: 600 });
  const before = wb.readDay(DAY);
  const note = wb.readTaskNote('pending');
  const rows = table => wb.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
  const relatedTables = ['schedule_blocks', 'task_notes', 'task_note_days', 'focus_sessions'];
  const related = relatedTables.map(rows);

  assert.deepEqual(wb.deleteTask({ taskId: 'pending' }), { ok: true });
  assert.deepEqual(wb.deleteTask({ taskId: 'finished' }), { ok: true });
  const hidden = wb.readDay(DAY);
  assert.deepEqual(hidden.pending, []);
  assert.deepEqual(hidden.scheduled, []);
  assert.deepEqual(hidden.completedOnDay, []);
  assert.equal(hidden.openFocus.id, before.openFocus.id);
  assert.equal(hidden.openFocus.taskId, null);
  assert.throws(() => wb.readTaskNote('pending'), missing);
  assert.deepEqual(relatedTables.map(rows), related);

  assert.deepEqual(wb.restoreTask({ taskId: 'pending' }), { ok: true });
  assert.deepEqual(wb.restoreTask({ taskId: 'finished' }), { ok: true });
  assert.deepEqual(wb.readDay(DAY), before);
  assert.deepEqual(wb.readTaskNote('pending'), note);
  assert.deepEqual(relatedTables.map(rows), related);
});

test('delete and restore are idempotent; an unknown task returns missing', t => {
  let now = AT;
  const wb = openDatabase(':memory:', { now: () => now });
  t.after(() => wb.close());
  wb.createTask({ id: 't', title: 'Task' });
  const deletedAt = () => wb.db.prepare("SELECT deleted_at FROM tasks WHERE id = 't'").get().deleted_at;
  assert.deepEqual(wb.restoreTask({ taskId: 't' }), { ok: true });
  assert.equal(deletedAt(), null);
  assert.deepEqual(wb.deleteTask({ taskId: 't' }), { ok: true });
  assert.equal(deletedAt(), AT);
  now += 60;
  assert.deepEqual(wb.deleteTask({ taskId: 't' }), { ok: true });
  assert.equal(deletedAt(), AT);
  assert.deepEqual(wb.restoreTask({ taskId: 't' }), { ok: true });
  assert.deepEqual(wb.restoreTask({ taskId: 't' }), { ok: true });
  assert.equal(deletedAt(), null);
  assert.throws(() => wb.deleteTask({ taskId: 'unknown' }), missing);
  assert.throws(() => wb.restoreTask({ taskId: 'unknown' }), missing);
});

test('commands reject deleted tasks, including linked harvest todos and stale focus retries', t => {
  const wb = openDatabase(':memory:', { now: () => AT });
  t.after(() => wb.close());
  wb.createHarvest({ id: 'h', day: DAY, title: 'Harvest', todos: ['First todo', 'Second todo'] });
  wb.promoteHarvestTodo({ harvestId: 'h', index: 0, taskId: 'pending' });
  wb.createTask({ id: 'other', title: 'Other task' });
  wb.saveSchedule({ block: BLOCK });
  const focus = { id: 'focus', taskId: 'pending', plannedSeconds: 60 };
  wb.startFocus(focus);
  wb.deleteTask({ taskId: 'pending' });

  assert.throws(() => wb.updateTask({ taskId: 'pending', title: 'New title' }), missing);
  assert.throws(() => wb.setTaskCompleted({ taskId: 'pending', completed: true }), missing);
  assert.throws(() => wb.saveSchedule({ block: BLOCK }), missing);
  assert.throws(() => wb.saveSchedule({ block: { ...BLOCK, taskId: 'other' } }), missing);
  assert.throws(() => wb.saveTaskNote('pending', 'New note', 0), missing);
  assert.throws(() => wb.startFocus(focus), missing);
  assert.throws(() => wb.startFocus({ ...focus, id: 'new-focus' }), missing);
  assert.throws(() => wb.promoteHarvestTodo({ harvestId: 'h', index: 0, taskId: 'pending' }), missing);
  assert.throws(() => wb.promoteHarvestTodo({ harvestId: 'h', index: 0, taskId: 'replacement' }), missing);
  assert.throws(() => wb.promoteHarvestTodo({ harvestId: 'h', index: 1, taskId: 'pending' }), missing);
  wb.restoreTask({ taskId: 'pending' });
  assert.deepEqual(wb.promoteHarvestTodo({ harvestId: 'h', index: 0, taskId: 'pending' }),
    { ok: true, created: false, taskId: 'pending' });
  assert.equal(wb.readDay(DAY).scheduled[0].taskId, 'pending');
  assert.equal(wb.readDay(DAY).openFocus.taskId, 'pending');
});

test('opening a v5 file migrates it to v7 and writes a readable, intact v5 backup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-task-delete-'));
  const file = join(dir, 'old.db');
  const version = db => db.prepare('PRAGMA user_version').get().user_version;
  const dump = db => ['tasks', 'schedule_blocks', 'task_notes', 'task_note_days', 'focus_sessions']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all());
  try {
    const old = new DatabaseSync(file);
    let previous;
    try {
      old.exec(readFileSync(SCHEMA_PATH, 'utf8'));
      old.exec(readFileSync(join(dirname(SCHEMA_PATH), 'task_notes.sql'), 'utf8'));
      for (const name of readdirSync(MIGRATIONS_DIR).sort().filter(name => /^00[2-5]_.*\.sql$/.test(name))) {
        old.exec(readFileSync(join(MIGRATIONS_DIR, name), 'utf8'));
      }
      assert.equal(version(old), 5);
      old.prepare('INSERT INTO tasks (id, title, created_at, completed_at) VALUES (?, ?, ?, ?)')
        .run('pending', 'Existing task', AT, AT);
      old.prepare('INSERT INTO schedule_blocks VALUES (?, ?, ?, ?)').run(BLOCK.id, BLOCK.taskId, AT, 600);
      old.prepare('INSERT INTO task_notes VALUES (?, ?, ?)').run('pending', 'Existing note', 2);
      old.prepare('INSERT INTO task_note_days (task_id, day, body, updated_at) VALUES (?, ?, ?, ?)')
        .run('pending', DAY, 'Existing note', AT);
      old.prepare('INSERT INTO focus_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('focus', 'pending', 'finished', 600, 60, AT, AT + 60, 1);
      previous = dump(old);
    } finally { old.close(); }

    const wb = openDatabase(file, { now: () => AT });
    try {
      assert.equal(version(wb.db), 7);
      const expected = [[{ ...previous[0][0], deleted_at: null, category_id: null, sort_order: null }], ...previous.slice(1)];
      assert.deepEqual(dump(wb.db).map(rows => rows.map(row => ({ ...row }))),
        expected.map(rows => rows.map(row => ({ ...row }))));
      assert.equal(wb.readDay(DAY).completedOnDay[0].id, 'pending');
      assert.deepEqual(wb.db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { wb.close(); }

    const backups = readdirSync(dir).filter(name => name.startsWith('old.db.bak-v5-'));
    assert.equal(backups.length, 1);
    const backup = new DatabaseSync(join(dir, backups[0]), { readOnly: true });
    try {
      assert.equal(version(backup), 5);
      assert.deepEqual(dump(backup), previous);
      assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { backup.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function startMemory(t) {
  const app = await start({ dbPath: ':memory:', islandLauncher: null });
  t.after(() => new Promise((resolve, reject) => app.server.close(error => error ? reject(error) : resolve())));
  app.workbench.now = () => AT;
  return app;
}

function post(url, path, body) {
  return fetch(new URL(path, url), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

test('HTTP delete and restore commit a change event on the live SSE connection', async t => {
  const { workbench, url } = await startMemory(t);
  workbench.createTask({ id: 't', title: 'Task' });
  const response = await fetch(new URL('api/events', url), { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const stream = response.body.pipeThrough(new TextDecoderStream())[Symbol.asyncIterator]();
  let buffered = '';
  async function nextEvent() {
    while (!buffered.includes('\n\n')) {
      const { value, done } = await stream.next();
      assert.equal(done, false);
      buffered += value;
    }
    const end = buffered.indexOf('\n\n');
    const [event, data] = buffered.slice(0, end).split('\n');
    buffered = buffered.slice(end + 2);
    return { event, ...JSON.parse(data.slice('data: '.length)) };
  }
  try {
    const initial = await nextEvent();
    assert.equal(initial.event, 'event: hello');
    for (const [i, type] of ['deleteTask', 'restoreTask'].entries()) {
      const res = await post(url, 'api/command', { command: { type, taskId: 't' } });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, result: { ok: true } });
      assert.deepEqual(await nextEvent(), { event: 'event: change', rev: initial.rev + i + 1, origin: 'self' });
    }
    const absent = await post(url, 'api/command', { type: 'deleteTask', taskId: 'unknown' });
    assert.equal(absent.status, 404);
    assert.equal((await absent.json()).reason, 'missing');
  } finally { await stream.return(); }
});

test('project counts, calendar, focus statistics, review and AI context exclude deleted tasks', t => {
  const previousDay = '2026-12-05';
  const yesterday = AT - 86400;
  let now = yesterday;
  const wb = openDatabase(':memory:', { now: () => now });
  t.after(() => wb.close());
  wb.createProject({ id: 'p', title: 'Project', startDay: previousDay, mainTaskId: 'main' });
  wb.createTask({ id: 'removed', title: 'Deleted task', course: 'Deleted course', projectId: 'p' });
  wb.createTask({ id: 'keep', title: 'Kept task', projectId: 'p' });
  wb.createTask({ id: 'removed-todo', title: 'Deleted todo' });
  wb.db.prepare('UPDATE tasks SET created_at = ?').run(yesterday);
  wb.saveTaskNote('removed', 'Deleted body', 0);
  wb.saveTaskNote('keep', 'Kept body', 0);
  wb.setTaskCompleted({ taskId: 'removed', completed: true });
  wb.saveSchedule({ block: { ...BLOCK, taskId: 'removed', startsAt: yesterday } });
  wb.startFocus({ id: 'linked-focus', taskId: 'removed', plannedSeconds: 60 });
  now += 60;
  wb.settleExpired();
  wb.startFocus({ id: 'free-focus', plannedSeconds: 60 });
  now += 60;
  wb.settleExpired();
  now = AT;
  wb.saveSchedule({ block: { ...BLOCK, id: 'today-plan', taskId: 'removed' } });
  wb.saveSchedule({ block: { ...BLOCK, id: 'today-keep', taskId: 'keep', startsAt: AT + 60 } });
  wb.createHarvest({ id: 'card', title: 'Independent harvest', todos: [{ text: 'Linked todo', taskId: 'removed' }] });
  wb.updateHarvest({ harvestId: 'card', taskId: 'removed' });
  assert.equal(wb.readProjects(DAY)[0].focusSecondsTotal, 60);
  assert.equal(wb.readNoteChanges(DAY).find(n => n.taskId === 'removed').body, 'Deleted body');
  assert.equal(wb.readHarvest('card').todos[0].taskDone, true);
  wb.deleteTask({ taskId: 'removed' });
  wb.deleteTask({ taskId: 'removed-todo' });

  assert.equal(wb.recommend(DAY, 'removed-todo').id, 'keep');
  assert.equal(wb.readDay(previousDay).focusSummary.finishedSessions, 1);
  assert.deepEqual(wb.readFocusLog(previousDay).map(f => f.id), ['free-focus']);
  assert.deepEqual(wb.readStats(previousDay).byTask.map(x => x.seconds), [60]);
  assert.equal(wb.readStats(previousDay).completedTasks, 0);
  const insights = wb.readInsights(2, wb.timeZone, DAY);
  assert.equal(insights.totalSeconds, 60);
  assert.equal(insights.timeline[0].seconds, 60);
  assert.equal(insights.byTask[0].title, '自由专注');
  assert.equal(insights.byCourse[0].course, '未分类');
  const monthRow = wb.readMonth(DAY.slice(0, 7)).find(row => row.day === previousDay);
  assert.deepEqual([monthRow.completedTasks, monthRow.scheduledBlocks, monthRow.focusSessions], [0, 0, 1]);
  const project = wb.readProjects(previousDay)[0];
  assert.deepEqual([project.taskCount, project.doneTaskCount, project.focusSecondsOnDay], [1, 0, 0]);
  assert.equal(wb.readProjects(DAY)[0].focusSecondsTotal, 0);
  assert.equal(wb.readHarvest('card').taskId, null);
  assert.deepEqual(wb.readHarvest('card').todos, [{ text: 'Linked todo', taskId: null, taskDone: false }]);
  assert.equal(wb.readHarvests({ task: 'removed' }).total, 0);

  assert.deepEqual(wb.readNoteChanges(DAY).map(n => n.taskId), ['keep']);
  assert.deepEqual(wb.readEditedNotes(previousDay, DAY).map(n => n.task_id), ['keep']);
  const digest = dayDigest(wb, previousDay);
  assert.deepEqual([digest.completed.length, digest.plan.blocks.length, digest.focus.sessions, digest.pendingCount], [0, 0, 1, 2]);
  assert.ok(digest.created.every(task => !task.id.startsWith('removed')));
  const material = reviewMaterial(wb, DAY);
  assert.deepEqual(material.recent.at(-1).completed, []);
  assert.equal(material.recent.at(-1).focusMinutes, 1);
  assert.ok(!material.pending.includes('Deleted todo'));
  const context = contextSnapshot(wb, { endDay: DAY, days: 2, includeNotes: true });
  assert.doesNotMatch(JSON.stringify(context), /Deleted (task|todo|body|course)|"removed(?:-todo)?"/);
  assert.deepEqual(context.taskNotes.map(n => n.taskId), ['keep']);

  wb.restoreTask({ taskId: 'removed' });
  assert.equal(wb.readProjects(DAY)[0].focusSecondsTotal, 60);
  assert.equal(wb.readHarvest('card').taskId, 'removed');
  assert.equal(wb.readHarvest('card').todos[0].taskDone, true);
  assert.equal(wb.readHarvests({ task: 'removed' }).total, 1);
});

test('HTTP view and plan-now skip the deleted current block and a deleted preferred task', async t => {
  const { workbench: wb, url } = await startMemory(t);
  wb.createTask({ id: 'pending', title: 'Deleted current task' });
  wb.createTask({ id: 'next', title: 'Next task' });
  wb.saveSchedule({ block: BLOCK });
  wb.saveSchedule({ block: { ...BLOCK, id: 'upcoming', taskId: 'next', startsAt: AT + 1800 } });
  const read = async (query = '') => {
    const res = await fetch(new URL(`api/view?day=${DAY}${query}`, url));
    assert.equal(res.status, 200);
    return res.json();
  };
  assert.equal((await read()).plan.taskId, 'pending');
  wb.deleteTask({ taskId: 'pending' });
  const { plan, recommended, view } = await read('&prefer=pending');
  assert.equal(plan.taskId, 'next');
  assert.equal(recommended.id, 'next');
  assert.deepEqual(view.scheduled.map(b => b.id), ['upcoming']);
  wb.restoreTask({ taskId: 'pending' });
  assert.equal((await read()).plan.taskId, 'pending');
});

test('full export/import preserves deleted tasks, and a v5 payload without deleted_at imports them as active', async t => {
  const source = await startMemory(t);
  const dest = await startMemory(t);
  const legacy = await startMemory(t);
  const { workbench: wb } = source;
  wb.createTask({ id: 'pending', title: 'Task with a backup' });
  wb.saveSchedule({ block: BLOCK });
  wb.saveTaskNote('pending', 'Backup note', 0);
  wb.deleteTask({ taskId: 'pending' });
  const dump = async app => {
    const res = await fetch(new URL('api/export', app.url));
    assert.equal(res.status, 200);
    return res.json();
  };
  const payload = await dump(source);
  assert.equal(payload.tables.tasks[0].deleted_at, AT);
  assert.equal((await post(dest.url, 'api/import', payload)).status, 200);
  assert.deepEqual((await dump(dest)).tables, payload.tables);
  assert.deepEqual(dest.workbench.readDay(DAY).pending, []);
  assert.deepEqual(dest.workbench.readDay(DAY).scheduled, []);
  dest.workbench.restoreTask({ taskId: 'pending' });
  assert.equal(dest.workbench.readDay(DAY).scheduled[0].id, BLOCK.id);
  assert.equal(dest.workbench.readTaskNote('pending').body, 'Backup note');

  delete payload.tables.tasks[0].deleted_at;
  assert.equal((await post(legacy.url, 'api/import', payload)).status, 200);
  assert.equal((await dump(legacy)).tables.tasks[0].deleted_at, null);
  assert.equal(legacy.workbench.readDay(DAY).pending[0].id, 'pending');
});

test('Obsidian stops exporting deleted task notes, schedule and focus, and restores them on re-export', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-task-vault-'));
  let app;
  try {
    const vault = join(dir, 'vault');
    mkdirSync(join(vault, '.obsidian'), { recursive: true });
    app = await start({ dbPath: join(dir, 'data', 'workbench.db'), islandLauncher: null });
    const { workbench: wb, url } = app;
    let now = AT;
    wb.now = () => now;
    wb.createTask({ id: 'pending', title: 'Obsidian task' });
    wb.saveTaskNote('pending', 'Obsidian body', 0);
    wb.saveSchedule({ block: BLOCK });
    wb.startFocus({ id: 'focus', taskId: 'pending', plannedSeconds: 60 });
    now += 60;
    wb.settleExpired();
    wb.saveDayNote({ note: { id: 'day-note', studyDate: DAY, title: 'Day', blocks: [
      { id: 'text', kind: 'text', body: 'Kept entry' },
    ] }, expectedRevision: null });
    const config = { vaultPath: vault, folder: 'Export', enabled: true, auto: false,
      include: { days: true, notes: true, harvests: true, projects: true } };
    assert.equal((await post(url, 'api/obsidian/config', config)).status, 200);
    const run = async () => {
      const res = await post(url, 'api/obsidian/export', {});
      assert.equal(res.status, 200);
      const output = join(vault, config.folder);
      const manifest = JSON.parse(readFileSync(join(output, '.workbench-export.json'), 'utf8'));
      const documents = manifest.entries.map(entry => readFileSync(join(output, entry.path), 'utf8'));
      return documents.join('\n');
    };
    const before = await run();
    assert.match(before, /Obsidian body/);
    assert.match(before, /## 时间块[\s\S]*Obsidian task/);
    assert.match(before, /## 专注时间线[\s\S]*Obsidian task/);
    wb.deleteTask({ taskId: 'pending' });
    const after = await run();
    assert.match(after, /Kept entry/);
    assert.doesNotMatch(after, /Obsidian (task|body)|## (时间块|专注时间线)/);
    wb.restoreTask({ taskId: 'pending' });
    assert.match(await run(), /Obsidian body/);
  } finally {
    if (app) await new Promise(resolve => app.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
