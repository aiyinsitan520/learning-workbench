import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, SCHEMA_PATH, MIGRATIONS_DIR } from '../lib/db.js';
import { createWorkbenchServer } from '../server.js';

const DAY = '2026-12-10';
const view = (db) => db.readDay(DAY);
const category = (db, id) => view(db).categories.find(item => item.id === id);
const tasks = (db, id) => view(db).pending.filter(task => task.categoryId === id);
const reason = (key) => (error) => error.reason === key;
const add = (db, id, categoryId) => db.createTask({ id, title: id, categoryId });
const move = (db, taskId, categoryId, beforeTaskId = null) => db.moveTask({ taskId, categoryId, beforeTaskId });
const make = (db, id) => db.createCategory({ id, name: id, color: 'c5' });

function memory(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

test('fresh v7 seeds four quadrants in the documented order', (t) => {
  const db = memory(t);
  assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, 7);
  assert.deepEqual(view(db).categories.map(row => ({ ...row })), [
    { id: 'q1', name: '重要且紧急', color: 'c1', position: 0, quadrant: 1 },
    { id: 'q2', name: '重要不紧急', color: 'c2', position: 1, quadrant: 2 },
    { id: 'q3', name: '紧急不重要', color: 'c3', position: 2, quadrant: 3 },
    { id: 'q4', name: '不重要不紧急', color: 'c4', position: 3, quadrant: 4 },
  ]);
});

test('v6 survives migration with old tasks unclassified and an intact v6 backup', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-categories-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'old.db');
  const old = new DatabaseSync(file);
  try {
    old.exec(readFileSync(SCHEMA_PATH, 'utf8'));
    old.exec(readFileSync(join(dirname(SCHEMA_PATH), 'task_notes.sql'), 'utf8'));
    for (const migration of readdirSync(MIGRATIONS_DIR).filter(name => /^00[2-6]_/.test(name)).sort()) {
      old.exec(readFileSync(join(MIGRATIONS_DIR, migration), 'utf8'));
    }
    assert.equal(old.prepare('PRAGMA user_version').get().user_version, 6);
    old.exec("INSERT INTO tasks(id,title) VALUES ('old','Old task')");
  } finally { old.close(); }
  const db = openDatabase(file);
  try {
    assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, 7);
    assert.deepEqual(db.db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(view(db).pending.map(({ id, categoryId, sortOrder }) => [id, categoryId, sortOrder]), [['old', null, null]]);
    assert.equal(view(db).categories.length, 4);
  } finally { db.close(); }
  const backup = new DatabaseSync(join(dir, readdirSync(dir).find(name => name.startsWith('old.db.bak-v6-'))), { readOnly: true });
  try {
    assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 6);
    assert.equal(backup.prepare('SELECT title FROM tasks').get().title, 'Old task');
  } finally { backup.close(); }
});

test('category edits, valid permutations, maximum, slot replacement, deletion and restoration', (t) => {
  const db = memory(t);
  for (const id of ['a', 'b', 'c', 'd']) make(db, id);
  assert.throws(() => make(db, 'e'), reason('category_limit'));
  assert.throws(() => db.updateCategory({ categoryId: 'missing', name: '新名' }), reason('not_found'));
  assert.throws(() => db.updateCategory({ categoryId: 'a', color: 'red' }), reason('invalid'));
  db.updateCategory({ categoryId: 'a', name: ' 复习 ', color: 'c6' });
  assert.deepEqual({ ...category(db, 'a') }, { id: 'a', name: '复习', color: 'c6', position: 4, quadrant: null });
  const reversed = view(db).categories.map(item => item.id).reverse();
  db.reorderCategories({ ids: reversed });
  assert.deepEqual(view(db).categories.map(item => item.id), reversed);
  assert.throws(() => db.reorderCategories({ ids: reversed.with(0, reversed[1]) }), reason('invalid'));
  db.setCategoryQuadrant({ categoryId: 'a', quadrant: 1 });
  assert.equal(category(db, 'q1').quadrant, null);
  add(db, 'task', 'q1');
  db.deleteCategory({ categoryId: 'q1' });
  assert.equal(tasks(db, null)[0].id, 'task');
  make(db, 'e');
  const previous = view(db).categories;
  assert.throws(() => db.restoreQuadrants(), reason('category_limit'));
  assert.deepEqual(view(db).categories, previous);
  db.deleteCategory({ categoryId: 'e' });
  db.restoreQuadrants();
  assert.equal(category(db, 'a').quadrant, null);
  assert.equal(category(db, 'a').name, '复习');
  assert.equal(category(db, 'q1').quadrant, 1);
  assert.equal(category(db, 'q1').name, '重要且紧急');
});

test('deleting a category returns its tasks to the unclassified creation order', (t) => {
  const db = memory(t);
  add(db, 'older-uncategorized');
  add(db, 'first-classified', 'q1');
  add(db, 'newer-uncategorized');
  add(db, 'second-classified', 'q1');
  const setCreatedAt = db.db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?');
  for (const [index, id] of ['older-uncategorized', 'first-classified', 'newer-uncategorized', 'second-classified'].entries()) {
    setCreatedAt.run(1_700_000_000 + index, id);
  }
  move(db, 'second-classified', 'q1', 'first-classified');
  move(db, 'first-classified', 'q1');
  assert.deepEqual(tasks(db, 'q1').map(task => task.id), ['second-classified', 'first-classified']);

  db.deleteCategory({ categoryId: 'q1' });
  assert.deepEqual(tasks(db, null).map(task => [task.id, task.sortOrder]), [
    ['older-uncategorized', null], ['first-classified', null],
    ['newer-uncategorized', null], ['second-classified', null],
  ]);
});

test('moveTask appends, bisects, renumbers narrow gaps and preserves order of unnumbered siblings', (t) => {
  const db = memory(t);
  add(db, 'a', 'q1');
  add(db, 'b', 'q1');
  add(db, 'c', 'q2');
  move(db, 'a', 'q1', 'b');
  move(db, 'b', 'q1');
  move(db, 'c', 'q1', 'b');
  assert.deepEqual(tasks(db, 'q1').map(task => [task.id, task.sortOrder]), [['a', 1024], ['c', 1536], ['b', 2048]]);
  db.db.prepare('UPDATE tasks SET sort_order = ? WHERE id = ?').run(1024.0000001, 'c');
  add(db, 'd');
  move(db, 'd', 'q1', 'c');
  assert.deepEqual(tasks(db, 'q1').map(task => [task.id, task.sortOrder]), [['a', 1024], ['d', 1536], ['c', 2048], ['b', 3072]]);
  add(db, 'e', 'q2');
  add(db, 'f', 'q2');
  move(db, 'b', 'q2');
  assert.deepEqual(tasks(db, 'q2').map(task => task.id), ['e', 'f', 'b']);
  assert.throws(() => move(db, 'd', 'q2', 'c'), reason('invalid'));
  assert.throws(() => move(db, 'd', 'q8'), reason('not_found'));
});

test('command and JSON backup round-trip customized, old and empty category tables', async (t) => {
  async function start() {
    const app = createWorkbenchServer({ dbPath: ':memory:' });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => app.server.close(resolve)));
    const base = 'http://127.0.0.1:' + app.server.address().port;
    return (path, body) => fetch(base + '/api/' + path, body === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  }
  const source = await start();
  for (const command of [
    { type: 'createCategory', id: 'school', name: '课程', color: 'c6' },
    { type: 'createTask', id: 'read', title: '阅读', categoryId: 'school' },
    { type: 'moveTask', taskId: 'read', categoryId: 'school', beforeTaskId: null },
  ]) assert.equal((await source('command', command)).status, 200);
  const exported = await (await source('export')).json();
  assert.equal(exported.tables.tasks[0].category_id, 'school');
  const target = await start();
  assert.equal((await target('import', exported)).status, 200);
  assert.deepEqual((await (await target('export')).json()).tables, exported.tables);

  const legacy = await start();
  const { task_categories: ignored, ...oldTables } = exported.tables;
  oldTables.tasks = [{ id: 'old', title: 'Old' }];
  assert.equal((await legacy('import', { ...exported, tables: oldTables })).status, 200);
  assert.deepEqual((await (await legacy('export')).json()).tables.task_categories.map(item => item.id), ['q1','q2','q3','q4']);

  const customized = await start();
  assert.equal((await customized('command', { type: 'createCategory', id: 'keep', name: '保留', color: 'c6' })).status, 200);
  assert.equal((await customized('import', exported)).status, 409);
  assert.ok((await (await customized('export')).json()).tables.task_categories.some(item => item.id === 'keep'));

  const empty = await start();
  assert.equal((await empty('import', { ...exported, tables: { ...oldTables, task_categories: [] } })).status, 200);
  assert.deepEqual((await (await empty('export')).json()).tables.task_categories, []);
});
