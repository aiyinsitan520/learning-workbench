import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { start } from '../server.js';
import { createUpdater } from '../lib/updater.js';
import { launch } from './browser.mjs';

const appRelease = JSON.parse(readFileSync(new URL('../version.json', import.meta.url), 'utf8'));
const seenKey = 'workbench.release-seen';
const notice = '#dialog[open] [data-installed-release]';
const expectedNotes = readFileSync(new URL(`../../desktop/release-notes/v${appRelease.version}.md`, import.meta.url), 'utf8').replace(/\r\n/g, '\n').trim();
const oldVersion = '1.3.3';

async function fixture(t, { desktop = false, previous, outcome = false } = {}) {
  const updater = desktop ? createUpdater({ version: appRelease.version, edition: 'desktop', config: {} }) : undefined;
  if (outcome) updater.markUpdated({ ok: true, from: oldVersion, to: appRelease.version, backup: 'test-backup.db' });
  const app = await start({ port: 0, dbPath: ':memory:', islandLauncher: null, updater });
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  const page = await launch();
  t.after(page.close);
  await page.goto(app.url + 'release-info.json');
  if (previous) await page.evaluate(`localStorage.setItem(${JSON.stringify(seenKey)}, ${JSON.stringify(previous)});`);
  await page.goto(app.url);
  await page.waitFor(`document.querySelector('#updateBtn b').textContent === 'v${appRelease.version}'`);
  return { app, page };
}

test('web keeps the first visit quiet and its bundled notes match the release Markdown', async (t) => {
  const { app, page } = await fixture(t);
  await page.waitFor(`localStorage.getItem(${JSON.stringify(seenKey)}) === '${appRelease.version}'`);
  assert.equal(await page.count(notice), 0);
  const release = await (await fetch(app.url + 'release-info.json')).json();
  assert.deepEqual(release, { ok: true, version: appRelease.version, notes: expectedNotes, installedFrom: null });
});

async function verifyNotice(page, app) {
  await page.waitFor(`document.querySelector(${JSON.stringify(notice)})`);
  assert.equal(await page.text(notice + ' h2'), `已更新到 v${appRelease.version}`);
  const rendered = await page.evaluate(`return [...document.querySelectorAll('[data-installed-release] .update-notes p')]
    .map(row => row.textContent.replace(/^• /, ''));`);
  assert.deepEqual(rendered, expectedNotes.split(/\r?\n/).filter(Boolean).map(line => line.replace(/^- /, '').replaceAll('**', '')));
  assert.notEqual(await page.evaluate(`return localStorage.getItem(${JSON.stringify(seenKey)});`), appRelease.version);
  await page.click('[data-release-dismiss]');
  await page.waitFor(`localStorage.getItem(${JSON.stringify(seenKey)}) === '${appRelease.version}'`);
  await page.goto(app.url);
  await page.waitFor(`document.querySelector('#updateBtn b').textContent === 'v${appRelease.version}'`);
  // Wait for the release-info request as well as the separate version badge request.
  await page.waitFor(`performance.getEntriesByName(location.origin + '/release-info.json').length > 0`);
  assert.equal(await page.count(notice), 0);
}

test('web shows an upgraded version once and dismissal survives reload', async (t) => {
  const { app, page } = await fixture(t, { previous: oldVersion });
  await verifyNotice(page, app);
});

test('desktop updater outcome shows release notes once even without a prior browser version', async (t) => {
  const { app, page } = await fixture(t, { desktop: true, outcome: true });
  await verifyNotice(page, app);
});

