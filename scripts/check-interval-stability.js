'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { fingerprint } = require('../main-modules/import-receipts');

async function scans() {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const source = main.slice(main.indexOf('// Queue the complete folder job'), main.indexOf('async function scanAndImportScheduleFolder'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-interval-'));
  const dir = path.join(root, 'share');
  const imports = [];
  const feeds = [];
  let release, mutate = false;
  const file = path.join(dir, 'input.csv');
  const ctx = {
    fs, path, fingerprint, patientWatchGeneration: 0,
    isClientTerminal: () => false, readDbShared: () => ({}),
    setTimeout(fn) {
      if (mutate) fs.appendFileSync(file, '2');
      fn();
    },
    async importCSV(name, { force }) {
      imports.push(force);
      if (imports.length === 1) await new Promise(resolve => { release = resolve; });
      return { success: true };
    },
    async scanAndImportScheduleFolder(folder, feed) {
      feeds.push(feed.id);
      return { success: true };
    },
  };
  vm.runInNewContext(source + '\nthis.queueSize = () => scanQueues.size;', ctx);
  try {
    await assert.rejects(ctx.scanAndImportFolder(dir), { code: 'ENOENT' });
    fs.mkdirSync(dir);
    fs.writeFileSync(file, '1');
    mutate = true;
    assert.equal((await ctx.scanAndImportFolder(dir))[0].success, false);
    assert.equal(imports.length, 0);
    mutate = false;
    const first = ctx.scanAndImportFolder(dir);
    const deadline = Date.now() + 5000;
    while (!release && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(release, 'patient import should start after folder recovery');
    const burst = Array.from({ length: 100 }, () => ctx.scanAndImportFolder(dir, { force: true }));
    const automatic = ctx.scanAndImportFolder(dir);
    release();
    await Promise.all([first, ...burst, automatic]);
    assert.deepEqual(imports, [false, true, false]);
    const stale = ctx.scanAndImportFolder(dir);
    ctx.patientWatchGeneration++;
    await assert.rejects(stale, /設定が変更/);
    await Promise.all(Array.from({ length: 100 }, (_, i) => ctx.queueScheduleScan(dir, { id: i % 2 })));
    assert.deepEqual(feeds, [0, 1]);
    const manual = main.slice(main.indexOf('async function triggerScheduleFeedImportOnParent('),
      main.indexOf('function reloadScheduleFeedTriggersOnParent('));
    ctx.readDB = () => ({ schedule_feeds: [{ id: 2, watch_dir: dir }] });
    ctx.readFeedSmbCredentials = () => null;
    ctx.authenticateSmb = async () => ({ success: true });
    ctx.pathExists = async () => true;
    vm.runInNewContext(manual, ctx);
    const pending = ctx.triggerScheduleFeedImportOnParent(2);
    vm.runInNewContext('scheduleWatchGeneration++', ctx);
    assert.equal((await pending).success, false);
    assert.deepEqual(feeds, [0, 1], 'ignore stale manual import after auth');
    assert.equal(ctx.queueSize(), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function sync() {
  const app = fs.readFileSync(path.join(__dirname, '../js/app.js'), 'utf8');
  const source = app.slice(app.indexOf('  startMasterSync() {'), app.indexOf('  async refreshData('));
  let now = 0, tick, loads = 0;
  const client = vm.runInNewContext('({' + source + '})', {
    isClientMode: () => true, Date: { now: () => now },
    setInterval(fn) { tick = fn; },
  });
  Object.assign(client, {
    _connectionGeneration: 1, _lastMasterComplete: true, _parentRevision: 'a',
    async loadMasters() { loads++; return true; },
    syncWardSelect() {}, renderCurrentPageData() {},
  });
  client.startMasterSync();
  for (let i = 0; i < 2880; i++) {
    now += 30000;
    client._revisionSeenAt = now;
    await tick();
  }
  assert.equal(loads, 288, '24h with unchanged heartbeat');
  client._parentRevision = 'b';
  client._lastMasterComplete = false;
  await tick();
  client._lastMasterComplete = true;
  await tick();
  assert.equal(loads, 290, 'retry incomplete sync');
  now += 30000;
  await tick();
  assert.equal(loads, 291, 'stale heartbeat');
  client._parentRevision = null;
  await tick();
  await tick();
  assert.equal(loads, 293, 'legacy parent');
  client._connectionGeneration++;
  await tick();
  assert.equal(loads, 293, 'ignore obsolete timer');
}

scans().then(sync).then(() => console.log('Interval stability checks passed.'))
  .catch(error => { console.error(error); process.exitCode = 1; });
