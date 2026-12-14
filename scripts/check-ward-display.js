'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readRoot, extractMethodBody } = require('./lib/extract-source');

async function syncDisplay() {
  const body = extractMethodBody(readRoot('js/app.js'), 'async _applySyncTimeDisplay() {');
  assert.ok(body);
  const elements = {
    'sync-time-display': { style: {} },
    'import-time-display': { style: {} },
    'ward-sync-warning': { textContent: '' },
  };
  const settings = { show_sync_time: true, show_import_time: true };
  const state = { lastUpdated: null, getSettingBool: key => settings[key] };
  let response = { success: false };
  const render = vm.runInNewContext('(async function() {' + body + '})', {
    AppState: state, document: { getElementById: id => elements[id] },
    API: { getAll: async () => response },
  });
  const time = elements['sync-time-display'];
  const warning = elements['ward-sync-warning'];
  await render.call({});
  assert.match(time.innerHTML, /未同期/);
  assert.match(elements['import-time-display'].textContent, /取得できません/);
  state.lastUpdated = new Date(2026, 0, 1, 7, 8, 9).getTime();
  response = { data: [] };
  await render.call({ _syncPartial: true });
  assert.match(time.innerHTML, /一部.*07:08:09/);
  settings.show_sync_time = false;
  await render.call({ _syncPartial: true });
  assert.equal(time.style.display, 'none');
  assert.match(warning.textContent, /一部未同期/);
  await render.call({ _syncPartial: false });
  assert.equal(warning.textContent, '');
  settings.show_sync_time = true;
  await render.call({});
  assert.match(time.innerHTML, /最終同期.*07:08:09/);
}

function cards() {
  let masked = true;
  const bed = { id: 'a', bed_number: '501-1', patient_name: '模擬氏名', patient_id: 'T12345' };
  let event = { current_status: 'PICKUP_REQUIRED', estimated_pickup_at: Date.now() - 60000 };
  const map = vm.runInNewContext(readRoot('js/bedmap.js') + '\nBedMap', {
    AppState: {
      getActiveEventForBed: () => event, getExamTypeById: () => ({ code: 'CT' }),
      getExamRoomById: () => null, getStaffById: () => null,
    },
    CONFIG: { STATUS_LABEL: { PICKUP_REQUIRED: '迎え要' }, DEPART_STATUSES: ['PICKUP_REQUIRED'] },
    UI: {
      formatBedName: b => b.bed_number, escapeHTML: String, isPatientMaskEnabled: () => masked,
      pickupAssistanceLabel: () => '車椅子', examImage: () => '',
      remainingClass: ms => ms < 0 ? 'overdue' : '', formatRemaining: () => '1分超過',
    },
  });
  const html = map._renderBedCard(bed);
  assert.doesNotMatch(html, /模擬氏名|T12345/);
  assert.match(html, /<button[^>]*aria-label="501-1号床 - 迎え要の詳細"/);
  assert.match(html, /bed-timer overdue">1分超過/);
  assert.ok(html.indexOf('1分超過') < html.indexOf('bed-exam-info'));
  assert.match(html, /車椅子/);
  masked = false;
  event = null;
  assert.match(map._renderBedCard(bed), /status-ABSENT[\s\S]*模擬氏名[\s\S]*T12345/);
  assert.match(map._renderBedCard({ ...bed, is_present: true }), /status-IN_BED/);
  assert.match(map._renderBedCard({ id: 'b', bed_number: '501-2' }), /status-EMPTY/);
}

cards();
syncDisplay().then(() => console.log('Ward display checks passed.'))
  .catch(error => { console.error(error); process.exitCode = 1; });
