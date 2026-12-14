/**
 * TransBoard - 設定画面
 * ・病床マスタ管理（CRUD）
 * ・検査室マスタ管理（電話番号含む）
 * ・病床マップ配置グリッドエディタ
 */

const SETTINGS_TAB_DEFS = {
  wards: ['fa-hospital', '病棟マスタ', 'global', '全体'],
  beds: ['fa-bed', '病床マスタ', 'global', '全体'],
  map: ['fa-map', 'マップ配置', 'global', '全体'],
  rooms: ['fa-x-ray', '検査室マスタ', 'global', '全体'],
  exam_types: ['fa-notes-medical', '検査種別', 'global', '全体'],
  pickup_assistance_types: ['fa-wheelchair', 'お迎え介助マスター', 'global', '全体'],
  staffs: ['fa-user-nurse', 'スタッフ', 'global', '全体'],
  speech_templates: ['fa-bullhorn', 'アナウンス定型文', 'global', '全体'],
  status_customize: ['fa-sliders-h', 'ステータスカスタマイズ', 'global', '全体'],
  import: ['fa-file-import', '取り込み設定', 'parent', '親機'],
  schedule_feeds: ['fa-calendar-alt', 'スケジュール取り込み', 'parent', '親機'],
  notifications: ['fa-bell', '通知音設定', 'terminal', '端末'],
  network: ['fa-network-wired', '共有・ネットワーク設定', 'mixed', '混在'],
  terminal_behavior: ['fa-desktop', '端末表示・動作', 'terminal', '端末'],
  access_protection: ['fa-lock', 'アクセス保護', 'global', '共通'],
  maintenance: ['fa-toolbox', 'システム保守', 'mixed', '混在'],
};

// 適用範囲（親機・端末・全体）は従来のタブ単位で管理する。
const SETTINGS_TAB_GROUPS = [
  ['基本設定', ['terminal_behavior', 'notifications', 'speech_templates', 'status_customize']],
  ['病院マスター', ['wards', 'beds', 'map', 'rooms', 'exam_types', 'pickup_assistance_types', 'staffs']],
  ['データ連携', ['import', 'schedule_feeds']],
  ['接続・共有', ['network']],
  ['管理・保守', ['access_protection', 'maintenance']],
];

const SETTINGS_TAB_CATEGORIES = {
  wards: 'global', beds: 'global',
  map: 'global', rooms: 'global', exam_types: 'global',
  pickup_assistance_types: 'global',
  staffs: 'global', speech_templates: 'global',
  status_customize: 'global',
  import: 'parent-only', schedule_feeds: 'parent-only',
  notifications: 'terminal', network: 'mixed',
  terminal_behavior: 'terminal', access_protection: 'global',
  maintenance: 'mixed',
};

const SETTINGS_CATEGORY_META = {
  global: {
    icon: 'fa-globe',
    cls: 'settings-category-banner--global',
    title: '全体共通設定',
    desc: 'この設定は親機に保存され、全端末に反映されます。',
  },
  terminal: {
    icon: 'fa-laptop',
    cls: 'settings-category-banner--terminal',
    title: '端末固有設定',
    desc: 'この設定はこの端末にのみ適用されます。他の端末には影響しません。',
  },
  'parent-only': {
    icon: 'fa-server',
    cls: 'settings-category-banner--parent-only',
    title: '親機専用機能',
    parentDesc: 'この機能は親機でのみ実行されます。',
    childDesc: '実際の処理（ファイル監視・取り込み）は親機で実行されます。設定自体は子機からも変更できます。',
  },
  mixed: {
    icon: 'fa-layer-group',
    cls: 'settings-category-banner--mixed',
    title: '適用範囲が項目ごとに異なります',
    desc: 'このタブには「この端末のみ」「親機専用」「全端末に同期」の設定が混在します。各項目の見出しにあるバッジで適用範囲を確認してください。',
  },
};

const Settings = {

  // 現在の設定タブ
  _activeTab: 'wards',

  // グリッドエディタ状態
  _grid: {
    cols: 10,
    rows: 7,
    cells: {},   // "col,row" => { bedId } | { empty: true } | null
    dragBedId: null,
    wardId: null,
  },

  _csvDataRows: [],


  // ──────────────────────────────────
  //  共通ユーティリティ
  // ──────────────────────────────────

  // モーダルオーバーレイに Escape キーで閉じる機能を付与する
  _addEscapeClose(overlay, close) {
    const handler = (e) => {
      if (e.key === 'Escape') { close(); }
    };
    document.addEventListener('keydown', handler);
    overlay.addEventListener('remove', () => document.removeEventListener('keydown', handler), { once: true });
    // overlay.remove() では 'remove' イベントが発火しないため MutationObserver で監視
    const obs = new MutationObserver(() => {
      if (!document.body.contains(overlay)) {
        document.removeEventListener('keydown', handler);
        obs.disconnect();
      }
    });
    obs.observe(document.body, { childList: true, subtree: false });
  },

  // system_settingsをAppStateのキャッシュへ書き戻す。API.patch自体は呼び出し元が
  // 行う(複数設定を1回のPromise.all/allSettledでまとめて保存する画面が多いため)。
  // 各設定画面で個別に再実装されていた同型のクロージャをここへ集約したもの
  _writeLocalSetting(id, value) {
    const obj = AppState.systemSettings?.find(s => s.id === id);
    if (obj) obj.value = value;
    else AppState.systemSettings.push({ id, value });
  },

  updateImportPreview() {
    const previewContainer = document.getElementById('helper-preview-container');
    if (!previewContainer || !this._csvDataRows || this._csvDataRows.length === 0) return;

    const mapMode = document.getElementById('cfg-map-mode').value;
    const bedCol = document.getElementById('cfg-map-bed')?.value || '';
    const roomCol = document.getElementById('cfg-map-room')?.value || '';
    const bedCodeCol = document.getElementById('cfg-map-bed-code')?.value || '';
    const joinChar = document.getElementById('cfg-map-join')?.value || '-';
    
    const patIdCol = document.getElementById('cfg-map-pat-id')?.value || '';
    const patNameCol = document.getElementById('cfg-map-pat-name')?.value || '';
    const presentCol = document.getElementById('cfg-map-present')?.value || '';

    const tbody = document.querySelector('#helper-preview-table tbody');
    if (!tbody) return;
    let html = '';
    
    // 先頭5行をチェック
    const rowsToCheck = this._csvDataRows.slice(0, 5);
    let mismatchCount = 0;
    
    rowsToCheck.forEach((row, idx) => {
      let combinedBedNo = '';
      if (mapMode === 'single') {
        combinedBedNo = row[bedCol] || '';
      } else {
        const roomVal = row[roomCol] || '';
        const bedCodeVal = row[bedCodeCol] || '';
        combinedBedNo = (roomVal && bedCodeVal) ? `${roomVal}${joinChar}${bedCodeVal}` : (roomVal || bedCodeVal || '');
      }

      const patientName = row[patNameCol] || '';
      const isPresentVal = row[presentCol] || '';

      // マスタ（AppState.beds）に存在するか判定
      const exists = AppState.beds.some(b => String(b.bed_number).toLowerCase() === String(combinedBedNo).toLowerCase());
      
      let statusBadge = '';
      if (exists) {
        statusBadge = '<span style="color:#10b981; font-weight:800;"><i class="fas fa-check-circle"></i> 一致あり</span>';
      } else {
        statusBadge = '<span style="color:#ef4444; font-weight:800;"><i class="fas fa-times-circle"></i> マップに未登録</span>';
        mismatchCount++;
      }

      html += `
        <tr style="border-bottom:1px solid #f3f4f6;">
          <td style="padding:4px;">${idx + 1}</td>
          <td style="padding:4px; font-weight:bold;">${UI.escapeHTML(combinedBedNo) || '<span style="color:#a0aec0;font-style:italic;">なし</span>'}</td>
          <td style="padding:4px;">${UI.escapeHTML(patientName) || '<span style="color:#a0aec0;font-style:italic;">空</span>'}</td>
          <td style="padding:4px;">${UI.escapeHTML(isPresentVal) || '<span style="color:#a0aec0;font-style:italic;">なし</span>'}</td>
          <td style="padding:4px;">${statusBadge}</td>
        </tr>
      `;
    });

    tbody.innerHTML = html;
    previewContainer.style.display = 'block';

    const errorNote = document.getElementById('helper-preview-error-note');
    if (errorNote) {
      if (mismatchCount > 0) {
        errorNote.innerHTML = `⚠️ マップ上に登録されていない病床番号が検出されました。病室コード、病床コード、および「結合文字」の設定が、マスタ（病床設定）と完全に一致しているか確認してください。`;
      } else {
        errorNote.innerHTML = `<span style="color:#10b981;">✅ すべてのテスト行がマップ上の既存病床と一致しました！</span>`;
      }
    }
  },

  render() {
    const cont = document.getElementById('settings-content');
    if (!cont) return;
    const groups = this._getTabGroups();
    const current = groups.find(([, ids]) => ids.includes(this._activeTab)) || groups[0];
    if (!current[1].includes(this._activeTab)) this._activeTab = current[1][0];
    cont.innerHTML = `
      <nav class="settings-tabs" aria-label="設定メニュー">
        <div class="settings-groups" role="group" aria-label="設定の分類">
          ${groups.map(group => `
            <button type="button" class="settings-group-btn" data-group="${group[1][0]}"
                    aria-pressed="${group === current}" aria-controls="settings-topics">${group[0]}</button>
          `).join('')}
        </div>
        <div id="settings-topics" role="group" aria-label="${current[0]}">
          ${current[1].map(id => this._renderTabButton(id)).join('')}
        </div>
      </nav>
      <div id="settings-scope"></div>
      <div id="settings-tab-body"></div>
    `;
    cont.querySelectorAll('.settings-group-btn, .settings-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.getAttribute('aria-pressed') === 'true') return;
        this._activeTab = btn.dataset.stab || btn.dataset.group;
        const selector = btn.dataset.group ? '.settings-group-btn' : '.settings-tab-btn';
        this.render();
        cont.querySelector(selector + '[aria-pressed="true"]')?.focus({ preventScroll: true });
      });
    });
    this._renderTab();
  },

  _getTabGroups() {
    // 子機で接続先を探しやすいよう、接続・共有を先頭に置く。
    if (!isClientMode()) return SETTINGS_TAB_GROUPS;
    const connection = SETTINGS_TAB_GROUPS.find(([, ids]) => ids.includes('network'));
    return [connection, ...SETTINGS_TAB_GROUPS.filter(group => group !== connection)];
  },

  _renderTabButton(id) {
    const [icon, label, badgeClass, badgeLabel] = SETTINGS_TAB_DEFS[id];
    return `
      <button class="settings-tab-btn ${this._activeTab === id ? 'active' : ''}" type="button" data-stab="${id}" aria-pressed="${this._activeTab === id}" aria-controls="settings-tab-body">
        <i class="fas ${icon}" aria-hidden="true"></i> ${label}<span class="stab-badge stab-badge--${badgeClass}">${badgeLabel}</span>
      </button>
    `;
  },

  _renderTab() {
    const body = document.getElementById('settings-tab-body');
    if (!body) return;
    
    // キーボードショートカットの解除
    if (this._mapKeydownHandler) {
      window.removeEventListener('keydown', this._mapKeydownHandler);
      this._mapKeydownHandler = null;
    }

    const renderers = {
      beds: '_renderBeds',
      map: '_renderMapEditor',
      rooms: '_renderRooms',
      exam_types: '_renderExamTypes',
      pickup_assistance_types: '_renderPickupAssistanceTypes',
      staffs: '_renderStaffs',
      wards: '_renderWards',
      import: '_renderImportSettings',
      notifications: '_renderNotificationSettings',
      speech_templates: '_renderSpeechTemplates',
      schedule_feeds: '_renderScheduleFeeds',
      network: '_renderNetworkSettings',
      terminal_behavior: '_renderTerminalBehaviorSettings',
      access_protection: '_renderAccessProtectionSettings',
      maintenance: '_renderMaintenanceSettings',
      status_customize: '_renderStatusCustomize',
    };
    const renderer = renderers[this._activeTab];
    if (renderer && typeof this[renderer] === 'function') {
      this[renderer](body);
    }

    // 非同期描画や再読み込みで本文が置換されても適用範囲を残す。
    const scope = document.getElementById('settings-scope');
    if (scope) {
      scope.replaceChildren();
      this._injectCategoryBanner(scope);
    }
  },

  // 設定タブ種別バナーを先頭に挿入
  _injectCategoryBanner(body) {
    const isChild = isClientMode();
    const category = SETTINGS_TAB_CATEGORIES[this._activeTab];
    if (!category) return;

    const meta = SETTINGS_CATEGORY_META[category];
    const desc = category === 'parent-only'
      ? (isChild ? meta.childDesc : meta.parentDesc)
      : meta.desc;
    const banner = document.createElement('div');
    banner.className = `settings-category-banner ${meta.cls}`;
    banner.innerHTML = `<i class="fas ${meta.icon}"></i><span><strong>${meta.title}</strong> — ${desc}</span>`;
    body.insertBefore(banner, body.firstChild);
  },
};
