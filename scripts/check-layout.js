// npm run check:layout — Electronで模擬病棟を描画。実DB、preload、親機接続は使わない。
'use strict';
const electron = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const root = path.resolve(__dirname, '..');
// Electron終了時までWindowsがプロファイルをロックするので親Nodeで後片付けする。
if (!process.versions.electron) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transboard-layout-'));
  try {
    const result = require('node:child_process').spawnSync(electron, [__filename, dir], {
      stdio: 'inherit', timeout: 120000,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return;
}
const { app, BrowserWindow } = electron;
const tmp = process.argv[2];
assert.ok(tmp && path.basename(tmp).startsWith('transboard-layout-'));
app.setPath('userData', tmp);
app.disableHardwareAcceleration();

async function measure(zoom) {
  const el = id => document.getElementById(id);
  const box = id => el(id).getBoundingClientRect();
  const errors = [];
  const check = (pass, label) => { if (!pass) errors.push(label); };
  const fits = id => el(id).scrollWidth <= el(id).clientWidth + 2;
  document.body.style.zoom = String(zoom);
  el('clock').textContent = '12:34:56';
  el('ward-select').replaceChildren(new Option('東棟５階 循環器内科病棟', 'w'));
  const beds = Array.from({ length: 40 }, (_, i) => ({
    id: String(i), ward_id: 'w', bed_number: '501-' + (i + 1), patient_name: '模擬患者',
    is_present: i > 2, map_row: Math.floor(i / 8), map_col: i % 8,
  }));
  Object.assign(AppState, {
    beds, currentWardId: 'w', wards: [{ id: 'w', name: '東棟５階 循環器内科病棟' }],
    systemSettings: [], activeEvents: [{
      id: 'test', bed_id: '0', ward_id: 'w', current_status: 'PICKUP_REQUIRED',
      estimated_pickup_at: Date.now() - 60000,
    }],
  });
  BedMap.render();
  Priority.renderSummary();
  Priority.renderPriorityList();
  await document.fonts.ready;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  check(document.querySelectorAll('.bed-card').length === 40, '病床数');
  check(fits('app-header') && fits('dashboard-content') && fits('bed-map-filter-bar'), '病棟画面の横あふれ');
  const priority = box('priority-panel');
  const map = box('bed-map-area');
  check(priority.bottom <= map.top + 1 || priority.left >= map.right - 1,
    '優先対応一覧の位置 ' + JSON.stringify({ priority, map, width: innerWidth }));
  check(box('bed-map-viewport').right <= map.right + 1, '病床の横スクロール');
  check(!!document.querySelector('#priority-list .priority-pickup'), '迎え要の表示');

  el('bed-modal-overlay').classList.remove('hidden');
  el('bed-modal').classList.add('has-imported-schedule');
  el('bed-modal-schedule-panel').hidden = false;
  el('bed-modal-schedule-panel').textContent = '14:00 模擬検査';
  el('modal-body').textContent = '病床詳細';
  el('modal-footer').textContent = '閉じる';
  await Promise.all(el('bed-modal-overlay').getAnimations({ subtree: true }).map(a => a.finished));
  const detail = box('modal-body');
  const schedule = box('bed-modal-schedule-panel');
  check(detail.right <= schedule.left + 1 || detail.bottom <= schedule.top + 1, '予定と詳細の重なり');
  check(fits('bed-modal') && box('bed-modal').right <= innerWidth + 2, 'ダイアログの横あふれ');
  el('bed-modal-overlay').classList.add('hidden');
  UI.switchPage('settings');
  check(document.querySelectorAll('.settings-group-btn').length === 5, '分類数');
  check(fits('settings-content') && fits('settings-topics'), '設定画面の横あふれ');
  check(document.querySelector('.settings-group-btn[aria-pressed="true"]')?.textContent === '病院マスター', '選択中の分類');
  return errors;
}

async function run() {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const script = '<script src="js/app.js"></script>';
  assert.ok(html.includes(script));
  for (const dir of ['css', 'js']) fs.cpSync(path.join(root, dir), path.join(tmp, dir), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'index.html'), html.replace(script, ''));
  const failures = [];
  for (const [width, height] of [[1024, 700], [1366, 768], [1920, 1080]]) {
    const win = new BrowserWindow({
      width, height, useContentSize: true, show: false, frame: false,
      webPreferences: { sandbox: true, contextIsolation: true, partition: 'layout', backgroundThrottling: false },
    });
    try {
      for (const [scale, zoom] of [[1, 1], [1.25, 1], [1, 1.2], [1, 1.5], [1, 2]]) {
        await win.loadFile(path.join(tmp, 'index.html'));
        win.webContents.setZoomFactor(scale);
        const errors = await win.webContents.executeJavaScript('(' + measure.toString() + ')(' + zoom + ')');
        const label = width + 'x' + height + ' scale=' + scale + ' zoom=' + zoom;
        console.log(label, errors.length ? errors : 'OK');
        if (errors.length) failures.push({ label, errors });
      }
    } finally { win.destroy(); }
  }
  assert.deepEqual(failures, []);
}

app.on('window-all-closed', () => {});
app.whenReady().then(run).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
