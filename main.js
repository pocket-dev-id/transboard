const { fingerprint, hasReceipt, recordReceipt, readPatientManifest, applyPatientImportReceipt, readScheduleManifest, recordScheduleManifest } = require('./main-modules/import-receipts');
const { cleanArchive, getArchiveDirectory, countArchiveFiles } = require('./main-modules/archive-retention');
const { prepareImportSettings, applyImportSettings } = require('./main-modules/import-settings');
const { createJobScheduler } = require('./main-modules/job-scheduler');
const { validParent, snapshotSettings } = require('./main-modules/terminal-settings');
const { planPatientImport } = require('./main-modules/patient-import');
const { migrateStorage } = require('./main-modules/storage-migration');
const { app, BrowserWindow, ipcMain, powerSaveBlocker, safeStorage, dialog } = require('electron');
const path = require('path');
const { Tray, Menu } = require('electron');
const fs = require('fs');
const chokidar = require('chokidar');
const csv = require('csv-parser');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const { execFileSync, execFile, spawn } = require('child_process');
const { pathToFileURL } = require('url');
const packageMetadata = require('./package.json');
const { createWebrtcSignalingService } = require('./main-modules/webrtc-signaling');
const {
  configureParentHttp,
  parentHttpRequest,
} = require('./main-modules/parent-http');
const {
  isAllowedLocalDbRequestUrl,
  isAllowedWebrtcRequestUrl,
} = require('./main-modules/ipc-routes');
const {
  configureOdbc,
  getOdbcTablesOnParent,
  getOdbcDsnsOnParent,
  testOdbcConnectionOnParent,
  runOdbcSyncOnParent,
  previewOdbcQueryOnParent,
} = require('./main-modules/odbc');
const {
  configureScheduleCsv,
  parseScheduleDatetimeMs,
  previewScheduleDatetime,
  SCHEDULE_TIME_RE_SRC,
  MAX_CSV_ROWS,
  MAX_BACKUP_FILE_BYTES,
  assertCsvFileSize,
  decodeScheduleCsvBuffer,
  findFeedForFolder,
  readScheduleCsvHeaders,
} = require('./main-modules/schedule-csv');
const {
  configureTransferStatus,
  ACTIVE_TRANSFER_STATUSES,
  KNOWN_TRANSFER_STATUSES,
  WRITE_HOOKS,
  getJsonSetting,
  applyBedOccupancyTransition,
  pruneBedOccupancyLogFromDb,
  pruneExpiredTransferEventsFromDb,
  statusMismatchConflictResponse,
  createStatusSpeechMessage,
  processTransferStartRequest,
  processStatusUpdateRequest,
  processStatusNoteRequest,
  processStatusAcknowledgeRequest,
  findActiveBedEventConflict,
  shouldCheckActiveBedConflict,
  activeBedConflictResponse,
} = require('./main-modules/transfer-status');
const {
  configureUpdater,
  registerUpdaterIpc,
} = require('./main-modules/updater');
const {
  MASKED_SECRET_VALUE,
  isFeedSmbPasswordSettingId,
  feedSmbPasswordSettingId,
  serverSmbPasswordSettingId,
  isServerSmbPasswordSettingId,
  normalizeGlobalSmbMode,
  parseUncTarget,
  credentialFingerprint,
  resolveFeedSmbCredentials,
  createSmbSessionRegistry,
} = require('./main-modules/smb-credentials');

// このプロセスは親機として動いていれば全子機を支える共有サーバーも兼ねる。
// 個々の非同期処理内で拾いきれなかった例外・rejectionでアプリ全体が
// 無言で落ちて全端末が巻き添えになる事態を避けるため、最後の砦としてログに
// 残す(個別のtry/catchを置き換えるものではなく、あくまでフォールバック)。
process.on('uncaughtException', (err) => {
  console.error('[Fatal] 捕捉されない例外が発生しました:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Fatal] 捕捉されないPromise rejectionが発生しました:', reason);
});

const { Readable } = require('stream');
const WINDOWS_SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows';
const POWERSHELL_EXE = path.join(
  WINDOWS_SYSTEM_ROOT,
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe'
);
const REG_EXE = path.join(WINDOWS_SYSTEM_ROOT, 'System32', 'reg.exe');
const NET_EXE = path.join(WINDOWS_SYSTEM_ROOT, 'System32', 'net.exe');
const EXPECTED_UPDATE_PUBLISHER = String(
  process.env.TRANSBOARD_UPDATE_PUBLISHER ||
  packageMetadata.transboard?.updatePublisherName ||
  ''
).trim();
const EXPECTED_UPDATE_PUBLISHER_THUMBPRINT = String(
  process.env.TRANSBOARD_UPDATE_PUBLISHER_THUMBPRINT ||
  packageMetadata.transboard?.updatePublisherThumbprint ||
  ''
).replace(/[^0-9a-f]/gi, '').toUpperCase();

let mainWindow;
let tray = null;
let isQuitting = false;
let currentWatcher = null;
let currentWatchDir = null;
let nfcProcess = null;
let nfcStdoutBuffer = '';
let nfcRestartTimer = null;
let nfcStopping = false;
let nfcProcessStartedAt = 0;
let nfcConsecutiveQuickExits = 0;
const NFC_QUICK_EXIT_THRESHOLD_MS = 3000;
const NFC_RESTART_BASE_DELAY_MS = 5000;
const NFC_RESTART_MAX_DELAY_MS = 60000;
let powerSaveBlockerId = null;
// 親機で処理中のCSVを記録し、監視と手動実行の重複を抑える。
const pendingImportJobs = new Map();
const TRUSTED_RENDERER_URL = pathToFileURL(path.join(__dirname, 'index.html')).href;

function isTrustedRendererFrame(frame) {
  if (!frame || !mainWindow || mainWindow.isDestroyed()) return false;
  if (frame !== mainWindow.webContents.mainFrame) return false;
  try {
    const actual = new URL(frame.url);
    actual.hash = '';
    actual.search = '';
    return actual.href === TRUSTED_RENDERER_URL;
  } catch {
    return false;
  }
}

function handleTrusted(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedRendererFrame(event.senderFrame)) {
      console.warn(`[Security] 信頼できないIPC送信元を拒否: channel=${channel}`);
      throw new Error('IPC request was rejected');
    }
    return listener(event, ...args);
  });
}

// chokidar v4 はglob文字列の ignored を廃止したため、監視除外を関数で判定する。
// 「先頭がドットの隠しファイル・フォルダ」と「archiveフォルダ配下」を除外する
// （取り込み済みCSVはarchiveへ退避されるため、再取り込みを防ぐ）。
function isIgnoredWatchPath(p) {
  return String(p).split(/[\\/]/).some(seg => seg.startsWith('.') || seg === 'archive');
}

// バーコードモードはキーボード入力型スキャナーを前提とし、NFCカードリーダーの
// 常時監視プロセス(PowerShell)は不要なため起動しない
function isNfcWatcherEnabled(db) {
  const icEnabled = getSettingRecord(db, 'enable_patient_ic_association')?.value === 'true';
  const scanMode = getSettingRecord(db, 'patient_id_scan_mode')?.value || 'ic_card';
  return icEnabled && scanMode !== 'barcode';
}

function startNfcWatcher() {
  if (nfcProcess) return;
  nfcStopping = false;
  const scriptPath = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'nfc-reader.ps1')
    : path.join(__dirname, 'nfc-reader.ps1');
  if (!fs.existsSync(scriptPath)) return;

  nfcProcessStartedAt = Date.now();
  nfcProcess = spawn(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-File', scriptPath], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });

  // リーダー未検出時、nfc-reader.ps1は起動直後に即終了する。無条件の固定間隔
  // 再起動だと、リーダーが検出できない状態が続く限りPowerShellランタイム起動＋
  // インラインC#のJITコンパイルという重い処理を延々と繰り返しCPU負荷が高止まりする。
  // 直近の起動が短命終了だった回数に応じて再起動間隔を指数的に伸ばし、逆に
  // ある程度動作していた（＝実際にリーダーを検出しブロッキング待機に入っていた
  // 可能性が高い）場合はカウントをリセットして次回は素早く再検出できるようにする。
  const registerExitAndScheduleRestart = () => {
    const ranMs = Date.now() - nfcProcessStartedAt;
    if (ranMs < NFC_QUICK_EXIT_THRESHOLD_MS) {
      nfcConsecutiveQuickExits += 1;
    } else {
      nfcConsecutiveQuickExits = 0;
    }
    scheduleNfcRestart();
  };

  const scheduleNfcRestart = () => {
    if (nfcStopping || isQuitting || nfcRestartTimer) return;
    const enabled = isNfcWatcherEnabled(readDB());
    if (!enabled) {
      nfcConsecutiveQuickExits = 0;
      return;
    }
    const delay = Math.min(
      NFC_RESTART_MAX_DELAY_MS,
      NFC_RESTART_BASE_DELAY_MS * Math.pow(2, nfcConsecutiveQuickExits)
    );
    nfcRestartTimer = setTimeout(() => {
      nfcRestartTimer = null;
      startNfcWatcher();
    }, delay);
  };

  nfcProcess.on('error', (err) => {
    console.error('[NFC] PowerShellプロセスの起動に失敗しました:', err.message);
    nfcProcess = null;
    registerExitAndScheduleRestart();
  });

  nfcProcess.stdout.on('data', (data) => {
    nfcStdoutBuffer += data.toString();
    const lines = nfcStdoutBuffer.split(/\r?\n/);
    nfcStdoutBuffer = lines.pop() || '';
    for (const line of lines) {
      const m = line.trim().match(/^UID:([0-9A-Fa-f]+)$/);
      if (m && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('card-scanned', m[1].toUpperCase());
      }
    }
  });

  nfcProcess.on('exit', (code, signal) => {
    nfcProcess = null;
    nfcStdoutBuffer = '';
    if (!nfcStopping) {
      console.warn(`[NFC] リーダープロセスが終了しました code=${code ?? '-'} signal=${signal ?? '-'}`);
      registerExitAndScheduleRestart();
    }
  });
}

function stopNfcWatcher() {
  nfcStopping = true;
  nfcConsecutiveQuickExits = 0;
  if (nfcRestartTimer) {
    clearTimeout(nfcRestartTimer);
    nfcRestartTimer = null;
  }
  nfcStdoutBuffer = '';
  if (nfcProcess) { nfcProcess.kill(); nfcProcess = null; }
}

// 共有設定のパスとデータベースのパスを取得
const USER_DATA_DIR = app.getPath('userData');
const COMMON_DATA_DIR = path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'transboard');
const GLOBAL_CONFIG_FILE = path.join(COMMON_DATA_DIR, 'storage_mode.json');
const TERMINAL_ROLE_FILE = path.join(USER_DATA_DIR, 'terminal_role.json');
// 配布管理ツールが端末へ事前配置する初期設定ファイル。APIトークンはsafeStorage
// (Windows DPAPI)でユーザー+マシンに紐づけて暗号化されるため、管理PC側から
// terminal-secrets.jsonを直接生成することは原理的にできない。そのため
// 「平文のこのファイルを置く → 初回起動時に本体が取り込んで安全な形式へ変換し、
// 元ファイルを削除する」という受け渡しにしている（下記 applyProvisioningFile）
const PROVISIONING_FILE = path.join(USER_DATA_DIR, 'provisioning.json');
const PROVISIONING_RESULT_FILE = path.join(USER_DATA_DIR, 'provisioning-result.json');
// 管理配布された端末の目印。自己更新の案内文を「管理者が配布します」に切り替える
const MANAGED_DEPLOYMENT_FILE = path.join(USER_DATA_DIR, 'managed_deployment.json');

function checkCommonWritePermission() {
  try {
    if (!fs.existsSync(COMMON_DATA_DIR)) {
      fs.mkdirSync(COMMON_DATA_DIR, { recursive: true });
    }
    const testFile = path.join(COMMON_DATA_DIR, '.permission_test');
    fs.writeFileSync(testFile, 'test', 'utf8');
    fs.unlinkSync(testFile);
    return true;
  } catch (err) {
    return false;
  }
}

function getDBPath() {
  let targetDir = USER_DATA_DIR;
  try {
    if (fs.existsSync(GLOBAL_CONFIG_FILE)) {
      const config = JSON.parse(fs.readFileSync(GLOBAL_CONFIG_FILE, 'utf8'));
      if (config.mode === 'common') {
        targetDir = COMMON_DATA_DIR;
        console.log(`[DB] 共有データフォルダを保存先に指定されました: ${targetDir}`);
      }
    }
  } catch (err) {
    console.warn('[DB] 共有設定の読み込みに失敗しました。デフォルトのユーザーフォルダを使用します。', err.message);
  }
  return path.join(targetDir, 'db.json');
}

// アトミック書き込みユーティリティ: tmpファイルに書いてからrenameする。
// 複数起動（親機＋管理端末など）で同じ保存先を使う場合も、同一ファイルへの
// 書き込みが競合してtmpファイルを上書きしないよう、短時間のロックを取得する。
function safeWriteFile(targetPath, content) {
  const lockPath = targetPath + '.lock';
  const tmpPath = targetPath + '.tmp';
  const lockTimeoutMs = 5000;
  const staleLockMs = 30000;
  const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
  const startedAt = Date.now();
  let lockFd = null;
  while (lockFd === null) {
    try {
      lockFd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(lockFd, `${process.pid}\n`, 'utf8');
    } catch (err) {
      if (err.code !== 'EEXIST') {
        if (lockFd !== null) {
          try { fs.closeSync(lockFd); } catch {}
          try { fs.unlinkSync(lockPath); } catch {}
        }
        throw err;
      }
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleLockMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (statErr) {
        if (statErr.code !== 'ENOENT') throw statErr;
      }
      if (Date.now() - startedAt >= lockTimeoutMs) {
        throw new Error(`ファイルロック取得がタイムアウトしました: ${targetPath}`);
      }
      Atomics.wait(waitBuffer, 0, 0, 25);
    }
  }

  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (renameErr) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw renameErr;
  } finally {
    try { fs.closeSync(lockFd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

let DB_FILE = getDBPath();
// 監査ログ(audit_logs)は db.json から分離し、専用ファイルへ1行=1件で追記する。
// db.audit_logsとしてメモリ上のdbオブジェクトには従来通り乗せ続けるため、
// GET・バックアップ出力・診断画面など既存の参照箇所は無改修で動く。
// db.jsonへは書き込まないため、毎回のwriteDB()のstringify/クローンコストから
// audit_logs分(DB全体の数割を占めうる)が外れる。
const AUDIT_LOG_FILE = path.join(path.dirname(DB_FILE), 'audit-log.jsonl');
const DB_BACKUP_MIN_INTERVAL_MS = 30000;
let dbBackupTimer = null;
let lastDbBackupAt = 0;
let dbBackupInFlight = false;

function scheduleDbBackup() {
  const backupPath = DB_FILE + '.bak';
  if (!fs.existsSync(backupPath)) {
    try {
      fs.copyFileSync(DB_FILE, backupPath);
      lastDbBackupAt = Date.now();
    } catch (err) {
      console.warn('[DB] 初回バックアップ作成に失敗:', err.message);
    }
    return;
  }

  if (dbBackupInFlight) {
    if (!dbBackupTimer) {
      dbBackupTimer = setTimeout(() => {
        dbBackupTimer = null;
        scheduleDbBackup();
      }, 1000);
    }
    return;
  }

  const runBackup = () => {
    dbBackupTimer = null;
    dbBackupInFlight = true;
    fs.copyFile(DB_FILE, backupPath, err => {
      dbBackupInFlight = false;
      if (err) {
        console.warn('[DB] バックアップ更新に失敗:', err.message);
        return;
      }
      lastDbBackupAt = Date.now();
    });
  };

  const elapsed = Date.now() - lastDbBackupAt;
  if (elapsed >= DB_BACKUP_MIN_INTERVAL_MS) {
    runBackup();
  } else if (!dbBackupTimer) {
    dbBackupTimer = setTimeout(runBackup, DB_BACKUP_MIN_INTERVAL_MS - elapsed);
  }
}

// 起動時に前回クラッシュで残ったtmpファイルをクリーンアップする
function cleanupStaleTmpFiles() {
  const tmpPath = DB_FILE + '.tmp';
  if (fs.existsSync(tmpPath)) {
    try {
      fs.unlinkSync(tmpPath);
      console.warn('[DB] 前回の異常終了で残留した一時ファイルを削除しました:', tmpPath);
    } catch (err) {
      console.error('[DB] 残留一時ファイルの削除に失敗しました:', err.message);
    }
  }
  const lockPath = DB_FILE + '.lock';
  if (fs.existsSync(lockPath)) {
    try {
      const stat = fs.statSync(lockPath);
      if (Date.now() - stat.mtimeMs > 30000) {
        fs.unlinkSync(lockPath);
        console.warn('[DB] 前回の異常終了で残留したロックを削除しました:', lockPath);
      }
    } catch (err) {
      console.error('[DB] 残留ロックの確認に失敗しました:', err.message);
    }
  }
}
cleanupStaleTmpFiles();

// WebRTCシグナリングは独立サービスに分離し、キューの上限・入力検証を一箇所で管理する。
const webrtcSignaling = createWebrtcSignalingService();

// データベースの初期シードデータ（マスタデータ）
const SEEDS = {
  wards: [],
  beds: [],
  exam_rooms: [],
  exam_types: [],
  pickup_assistance_types: [],
  staffs: [],
  system_settings: [
    { id: "import_directory", value: "" },
    { id: "import_mapping", value: "{\"bed_number\":\"\",\"room_code\":\"\",\"bed_code\":\"\",\"join_char\":\"-\",\"patient_id\":\"\",\"patient_name\":\"\",\"is_present\":\"\"}" },
    { id: "import_schedule", value: "{\"mode\":\"interval\",\"intervalMin\":\"10\",\"times\":[]}" },
    { id: "import_retention_policy", value: "{\"action\":\"archive\",\"retentionDays\":\"30\",\"clearUnlisted\":false}" },
    { id: "import_connection_type", value: "csv" },
    { id: "odbc_connection_string", value: "" },
    { id: "odbc_sql_query", value: "SELECT BED_NO, PATIENT_ID, PATIENT_NAME, IS_PRESENT FROM V_BED_STATUS" },
    { id: "notification_sounds", value: "{\"PICKUP_REQUIRED\":{\"enabled\":true,\"sound\":\"alarm\"},\"NEARLY_DONE\":{\"enabled\":true,\"sound\":\"chime\"},\"SOON\":{\"enabled\":true,\"sound\":\"chime\"},\"MOVING\":{\"enabled\":false,\"sound\":\"ding\"},\"ARRIVED\":{\"enabled\":false,\"sound\":\"ding\"},\"IN_EXAM\":{\"enabled\":false,\"sound\":\"ding\"},\"RETURNED\":{\"enabled\":false,\"sound\":\"ding\"}}" },
    { id: "incoming_ring_sound", value: "ring" },
    { id: "share_mode", value: "parent" },
    { id: "parent_ip", value: "" },
    { id: "api_token", value: "" },
    { id: "enable_webrtc_call", value: "true" },
    { id: "enable_patient_ic_association", value: "false" },
    { id: "patient_id_scan_mode", value: "ic_card" },
    { id: "enable_auto_set_patient_id", value: "false" },
    { id: "auto_set_patient_id_default_checked", value: "false" },
    { id: "default_zoom", value: "1.0" },
    { id: "font_style", value: "ud" },
    { id: "bed_card_size", value: "medium" },
    { id: "wizard_completed", value: "false" },
    { id: "show_sync_time", value: "true" },
    { id: "show_import_time", value: "true" },
    { id: "smb_auth_mode", value: "current" },
    { id: "smb_username", value: "" },
    { id: "smb_password", value: "" },
    { id: "admin_passcode", value: "0000" },
    { id: "speech_templates", value: "[\"連絡事項があります。\",\"間もなく、患者が出発します。\",\"患者が到着しました。\",\"検査が終了しました。お迎えをお願いします。\",\"移送をキャンセルします。\",\"至急、ご連絡ください。\"]" },
    { id: "speech_include_patient_name", value: "false" },
    { id: "admission_mode", value: "csv" },
    { id: "notification_volume", value: "80" },
    { id: "notification_scan_sound", value: "true" },
    { id: "notification_auto_speech", value: "true" },
    { id: "notification_mute", value: "{\"enabled\":false,\"start\":\"22:00\",\"end\":\"06:00\"}" },
    { id: "notification_import_toast", value: "true" },
    { id: "status_custom_labels", value: "{}" },
    { id: "nearly_done_minutes", value: "10" },
    { id: "soon_threshold_min", value: "15" },
    { id: "status_colors", value: "{}" },
    { id: "action_button_labels", value: "{}" },
    { id: "hidden_statuses", value: "[]" },
    { id: "event_retention_days", value: "0" },
    { id: "bed_occupancy_retention_days", value: "7" }
  ],
  transfer_events: [],
  transfer_status_logs: [],
  audit_logs: [],
  calls: [],
  import_logs: [],
  schedule_feeds: [],
  schedule_items: [],
  chat_messages: [],
  bed_occupancy_log: []
};

// センシティブな設定情報の暗号化リストと暗号・復号ヘルパー
const SENSITIVE_SETTING_IDS = ['odbc_connection_string', 'smb_password', 'api_token'];
const AUDIT_SECRET_SETTING_IDS = new Set(['admin_passcode', 'api_token', 'smb_password', 'odbc_connection_string']);
// スケジュールフィード個別のSMBパスワード(smb_password__<feedId>)は動的なIDのため
// 完全一致のリストでは拾えない。暗号化・子機マスク・監査マスク・エクスポート除外の
// 4機構すべてを以下の述語経由にし、フィード用IDも同じ保護を受けるようにする。
function isSensitiveSettingId(id) {
  return SENSITIVE_SETTING_IDS.includes(id) || isFeedSmbPasswordSettingId(id) || isServerSmbPasswordSettingId(id);
}
function isAuditSecretSettingId(id) {
  return AUDIT_SECRET_SETTING_IDS.has(String(id || '')) || isFeedSmbPasswordSettingId(id) || isServerSmbPasswordSettingId(id);
}
const AUDIT_PATIENT_FIELD_IDS = new Set(['patient_name', 'patient_id', 'patient_ic_tag_id', 'patient_note']);
const AUDIT_LOG_MAX_ENTRIES = 20000;
const AUDIT_LOG_MAX_FILE_BYTES = 64 * 1024 * 1024;
const AUDIT_LOG_TARGET_FILE_BYTES = 32 * 1024 * 1024;
// 監査ログ専用ファイルの間引き(rewriteAuditLogFile、O(n))は追記のたびではなく、
// この閾値を超えたときだけ実行する。MAX_ENTRIESぴったりで間引くと、上限到達後は
// 追記のたびに全件書き直しが走ってしまうため、猶予を持たせて頻度を抑える
const AUDIT_LOG_COMPACT_THRESHOLD = AUDIT_LOG_MAX_ENTRIES + 4000;
// 在室ログの保持は bed_occupancy_retention_days（既定7日）が主軸。この件数上限は
// 通常運用では作動しない安全弁で、最長90日設定でも現実的な回転率に対し十分な余裕がある。
const BED_OCCUPANCY_LOG_MAX_ENTRIES = 20000;
const BED_OCCUPANCY_RETENTION_DAYS_DEFAULT = 7;
// 端末間チャット(chat_messages)は追記専用で、業務ルール上「消してはいけない1件」が
// 無いため、単純に新しい順でN件だけ残す(trimTable)。1対1の会話履歴として
// 十分遡れる件数を確保しつつ、DBファイルの肥大化を防ぐ安全弁
const CHAT_MESSAGE_MAX_ENTRIES = 2000;
// POSTボディは全体をクライアントが組み立てて送ってくるため、種別だけは
// サーバー側でallow-list検証する。chatは通常のチャット発言、announceは
// 音声アナウンス送信の履歴(call.js の recordChatMessage 呼び出し元はこの2種類のみ)
const CHAT_MESSAGE_KINDS = new Set(['chat', 'announce']);
// 本文の上限。チャット入力欄側の上限(js/call.js CHAT_MAX_LENGTH)と揃える。
// アナウンス文言はクライアント側に文字数上限が無いため、サーバー側でも
// 上限を掛けてDBの肥大化を防ぐ(超過分は拒否せず切り詰める)
const CHAT_MESSAGE_BODY_MAX_LENGTH = 500;

// 上限件数を超えたテーブルを古い順に間引く共通ヘルパー。単純な「新しいN件だけ残す」
// テーブル(audit_logs/import_logs/calls等)で共有する。
// 進行中イベントのログ保護(pruneTransferStatusLogs)・保持期間+安全弁の複合ロジック
// (pruneBedOccupancyLog)など、間引く対象の選び方に業務ルールがあるものは対象外
function trimTable(list, max, label) {
  if (!Array.isArray(list) || list.length <= max) return false;
  list.splice(0, list.length - max);
  if (label) console.log(`[DB Cleaner] Trimmed ${label} to ${max} entries.`);
  return true;
}

// ステータス変更ログは移送1件ごとに複数件追記される高頻度テーブルのため、上限を超えたら
// 古い順に間引く。外部からのtransfer_status_logsへの直接書き込みは禁止されている
// （main.js内の processTransferStartRequest / processStatusUpdateRequest /
// processStatusNoteRequest / 旧端末互換のPOST正規化からのみ追記される）ため、
// 各追記箇所の直後でこの関数を呼ぶ必要がある。
// transfer_events の保持は event_retention_days（既定0=無効）が主軸。この件数上限は
// 通常運用では作動しない安全弁で、他の蓄積テーブルと同様にトリムする
const TRANSFER_EVENTS_MAX_ENTRIES = 50000;
configureTransferStatus({
  appendAuditLog,
  normalizeTerminalRole,
  parseJsonBody,
  pushStatusLog,
  readDB,
  requireExternalAuth,
  summarizeAuditRecord,
  trimTable,
  writeDB,
  writeDbOrThrow,
  processWebrtcRequest,
  BED_OCCUPANCY_RETENTION_DAYS_DEFAULT,
  BED_OCCUPANCY_LOG_MAX_ENTRIES,
  TRANSFER_EVENTS_MAX_ENTRIES,
});
// ward-status/exam-room-status表示は進行中イベントの直近ログを参照するため、
// 監査証跡としての保持期間を確保しつつ他の蓄積テーブル(audit_logs等)と揃える。
// 通常運用では作動しない安全弁で、複数病棟の同時稼働でも十分な余裕がある。
const TRANSFER_STATUS_LOG_MAX_ENTRIES = 20000;

// 進行中の移送に属するログは業務表示（ward-status/exam-room-status）が参照するため
// 削除対象から除外し、完了済みイベントのログだけを古い順に間引く安全弁。
function pruneTransferStatusLogs(db) {
  const logs = Array.isArray(db.transfer_status_logs) ? db.transfer_status_logs : [];
  if (logs.length <= TRANSFER_STATUS_LOG_MAX_ENTRIES) return 0;

  const activeEventIds = new Set(
    (Array.isArray(db.transfer_events) ? db.transfer_events : [])
      .filter(event => event && ACTIVE_TRANSFER_STATUSES.has(event.current_status))
      .map(event => String(event.id))
  );
  const removeCount = logs.length - TRANSFER_STATUS_LOG_MAX_ENTRIES;
  const removableIds = new Set(
    logs
      .filter(log => !activeEventIds.has(String(log.transfer_event_id)))
      .slice(0, removeCount)
      .map(log => log.id)
  );
  if (removableIds.size === 0) return 0;
  db.transfer_status_logs = logs.filter(log => !removableIds.has(log.id));
  console.log(`[DB Cleaner] Trimmed transfer_status_logs to ${db.transfer_status_logs.length} entries.`);
  return removableIds.size;
}

// transfer_status_logsへのエントリ追加を共通化する。ステータス変更が発生する
// 複数の経路(移送開始/ステータス更新/メモ追記/旧端末互換の移送統合)で
// 個別に重複実装されていた
function pushStatusLog(db, { transferEventId, fromStatus, toStatus, changedBy, changedAt, note }) {
  db.transfer_status_logs = db.transfer_status_logs || [];
  db.transfer_status_logs.push({
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    transfer_event_id: transferEventId,
    from_status: fromStatus,
    to_status: toStatus,
    changed_by: changedBy,
    changed_at: changedAt,
    note: note || '',
  });
  pruneTransferStatusLogs(db);
}

function encryptSensitiveValue(value) {
  if (!value) return value;
  if (value.startsWith('ENCRYPTED:')) return value; // 既に暗号化済み
  
  if (safeStorage && safeStorage.isEncryptionAvailable()) {
    try {
      const encryptedBuffer = safeStorage.encryptString(value);
      return 'ENCRYPTED:' + encryptedBuffer.toString('base64');
    } catch (err) {
      console.error('[Crypto] Encryption failed:', err);
    }
  }
  return value; // 暗号化不可時のフォールバック（平文保存）
}

function decryptSensitiveValue(value) {
  if (!value) return value;
  if (!value.startsWith('ENCRYPTED:')) return value; // 暗号化されていない

  const base64Str = value.substring('ENCRYPTED:'.length);
  if (safeStorage && safeStorage.isEncryptionAvailable()) {
    try {
      const encryptedBuffer = Buffer.from(base64Str, 'base64');
      return safeStorage.decryptString(encryptedBuffer);
    } catch (err) {
      console.error('[Crypto] Decryption failed:', err);
    }
  }
  // 復号エラー時は空文字を返さない。readDbShared()の復号結果はキャッシュされ、
  // それをreadDB()経由でwriteDB()に渡すと、system_settingsの機微な値は
  // 「ENCRYPTED:で始まる値は既に暗号化済みとしてそのまま素通り」する
  // encryptSensitiveValue()により、空文字が「空文字を暗号化した結果」として
  // そのままディスクへ書き戻されてしまう(SMBパスワード等が無言で消失する)。
  // 元の暗号化済み値をそのまま返すことで、この値が使われても認証に失敗する
  // だけで済み(復号できないので当然)、実際に保存されている秘密情報自体は
  // 次回書き込み時も無傷のまま残る。
  return value;
}

function getTerminalSecretsPath() {
  return path.join(app.getPath('userData'), 'terminal-secrets.json');
}

function getTerminalApiToken() {
  const secretsPath = getTerminalSecretsPath();
  if (!fs.existsSync(secretsPath)) return { success: true, token: '', secure: true };
  try {
    const stored = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    const encryptedToken = String(stored.encryptedApiToken || '');
    if (!encryptedToken) return { success: true, token: '', secure: true };
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
      return { success: false, token: '', secure: false, message: 'OSの資格情報保護機能を利用できません' };
    }
    const token = safeStorage.decryptString(Buffer.from(encryptedToken, 'base64'));
    return { success: true, token, secure: true };
  } catch (error) {
    console.warn('[Security] 端末APIトークンの読み込みに失敗:', error.message);
    return { success: false, token: '', secure: false, message: '端末APIトークンを読み込めませんでした' };
  }
}

function setTerminalApiToken(rawToken) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (token.length > 256) {
    return { success: false, secure: false, message: 'APIトークンが長すぎます' };
  }
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
    return { success: false, secure: false, message: 'OSの資格情報保護機能を利用できません' };
  }
  try {
    const encryptedApiToken = token
      ? safeStorage.encryptString(token).toString('base64')
      : '';
    safeWriteFile(
      getTerminalSecretsPath(),
      JSON.stringify({ version: 1, encryptedApiToken }, null, 2)
    );
    return { success: true, secure: true };
  } catch (error) {
    console.warn('[Security] 端末APIトークンの保存に失敗:', error.message);
    return { success: false, secure: false, message: '端末APIトークンを安全に保存できませんでした' };
  }
}

// db.jsonファイル全体の暗号化（セキュリティ B-1: 患者データを含む全内容を保護）
// safeStorageはOSユーザー資格情報に紐づくため、暗号化後のファイルは同一PC・同一ユーザーでのみ復号可能
const DB_ENCRYPTION_PREFIX = 'ENCDB1:';

function encryptDbFileContent(jsonStr) {
  if (safeStorage && safeStorage.isEncryptionAvailable()) {
    try {
      const encrypted = safeStorage.encryptString(jsonStr);
      return DB_ENCRYPTION_PREFIX + encrypted.toString('base64');
    } catch (err) {
      console.error('[DB] DBファイル全体の暗号化に失敗しました。平文で保存します:', err);
    }
  }
  return jsonStr; // 暗号化不可時のフォールバック（平文保存）
}

function decryptDbFileContent(raw) {
  if (!raw.startsWith(DB_ENCRYPTION_PREFIX)) {
    return raw; // 未暗号化（旧形式・平文）のDBファイル
  }
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
    throw new Error('このDBファイルは暗号化されていますが、この環境では復号機能（safeStorage）が利用できません。');
  }
  const base64Str = raw.slice(DB_ENCRYPTION_PREFIX.length);
  const encryptedBuffer = Buffer.from(base64Str, 'base64');
  try {
    return safeStorage.decryptString(encryptedBuffer);
  } catch (err) {
    throw new Error('DBファイルの復号に失敗しました。別のPCまたは別のOSユーザーで暗号化されたファイルの可能性があります。');
  }
}

// 監査ログ専用ファイル(AUDIT_LOG_FILE)の末尾を読み込む。1行=暗号化された
// JSON1件で、既存のdb.json暗号化(encryptDbFileContent/decryptDbFileContent)と
// 同じ方式を1件単位に適用する。行単位で壊れていても他の行は読み続ける
function loadAuditLogFile() {
  try {
    if (!fs.existsSync(AUDIT_LOG_FILE)) return [];
    // 起動時に巨大な監査ログ全体を文字列化・splitすると、数GBの一時メモリを
    // 消費してElectronが画面を出す前に終了する。表示対象の末尾だけを読む。
    const fd = fs.openSync(AUDIT_LOG_FILE, 'r');
    let raw;
    try {
      const size = fs.fstatSync(fd).size;
      const bytes = Math.min(size, AUDIT_LOG_MAX_FILE_BYTES);
      const buffer = Buffer.alloc(bytes);
      const read = fs.readSync(fd, buffer, 0, bytes, size - bytes);
      raw = buffer.subarray(0, read).toString('utf8');
      if (size > bytes) raw = raw.slice(raw.indexOf('\n') + 1);
    } finally {
      fs.closeSync(fd);
    }
    const entries = [];
    for (const line of raw.split('\n').slice(-AUDIT_LOG_MAX_ENTRIES - 1)) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(decryptDbFileContent(line)));
      } catch (err) {
        console.warn('[AuditLog] 1行の読み込みに失敗したためスキップします:', err.message);
      }
    }
    return entries;
  } catch (err) {
    console.error('[AuditLog] ファイルの読み込みに失敗:', err.message);
    return [];
  }
}

// 監査ログ1件をO(1)で追記する。呼び出し元のdb.audit_logs配列への
// push直後に呼ぶことで、db.json側の書き込み頻度に関わらず即座に永続化する
function appendAuditLogFile(entry) {
  try {
    fs.appendFileSync(AUDIT_LOG_FILE, encryptDbFileContent(JSON.stringify(entry)) + '\n', 'utf8');
  } catch (err) {
    console.warn('[AuditLog] ファイルへの追記に失敗しました:', err.message);
  }
}

function getAuditLogFileSize() {
  try { return fs.statSync(AUDIT_LOG_FILE).size; } catch { return 0; }
}

// 監査ログ専用ファイルをentriesの内容で丸ごと置き換える(O(n))。
// 上限超過時の間引き・DBリストア時の反映・旧形式からの一度きりの移行で使う
function rewriteAuditLogFile(entries) {
  try {
    const list = Array.isArray(entries) ? entries : [];
    // 既に大幅に肥大化した旧ファイルだけ原本を保全する。通常の64MiB到達ごとに
    // アーカイブを作ると、アーカイブ側が無制限に増えるため行わない。
    if (getAuditLogFileSize() > AUDIT_LOG_MAX_FILE_BYTES * 2) {
      const archive = `${AUDIT_LOG_FILE}.oversized-${Date.now()}`;
      fs.copyFileSync(AUDIT_LOG_FILE, archive, fs.constants.COPYFILE_EXCL);
      console.warn(`[AuditLog] 巨大な監査ログを保全しました: ${archive}`);
    }
    // 件数が少なくても1件が大きいとファイルは際限なく増える。暗号化後の
    // 実際のバイト数で上限を掛け、直近の履歴を残す。
    const retained = [];
    const lines = [];
    let bytes = 0;
    for (let i = list.length - 1; i >= 0 && retained.length < AUDIT_LOG_MAX_ENTRIES; i--) {
      const line = encryptDbFileContent(JSON.stringify(list[i]));
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      if (bytes + lineBytes > AUDIT_LOG_TARGET_FILE_BYTES) break;
      bytes += lineBytes;
      retained.push(list[i]);
      lines.push(line);
    }
    if (retained.length < list.length) {
      console.warn(`[AuditLog] 保存対象を直近${retained.length}件 (${bytes} bytes) に整理しました`);
    }
    const content = lines.reverse().join('\n') + (lines.length ? '\n' : '');
    safeWriteFile(AUDIT_LOG_FILE, content);
    return retained.reverse();
  } catch (err) {
    console.warn('[AuditLog] ファイルの再構築に失敗しました:', err.message);
    return null;
  }
}

// 2つの監査ログ列をid基準の和集合でマージし、created_at昇順で返す。
// 同じ共有DBフォルダを複数プロセスが指す運用で、あるプロセスのメモリ上の
// スナップショットには無いが、別プロセスが既にファイルへ追記済みのエントリを
// 圧縮(rewriteAuditLogFile)で消してしまわないようにするために使う
function mergeAuditLogEntries(a, b) {
  const byId = new Map();
  for (const entry of Array.isArray(a) ? a : []) {
    if (entry && entry.id != null) byId.set(String(entry.id), entry);
  }
  for (const entry of Array.isArray(b) ? b : []) {
    if (entry && entry.id != null && !byId.has(String(entry.id))) byId.set(String(entry.id), entry);
  }
  return Array.from(byId.values()).sort((x, y) => Number(x.created_at || 0) - Number(y.created_at || 0));
}

// db.jsonに埋め込まれた旧形式のaudit_logsを検出したら、専用ファイルが
// まだ無い場合に限り一度だけ移行する。専用ファイルが既に存在する場合は
// そちらを正として使う(db.json側の内容は無視する)
function loadOrMigrateAuditLogs(embeddedAuditLogs) {
  if (!fs.existsSync(AUDIT_LOG_FILE) && Array.isArray(embeddedAuditLogs) && embeddedAuditLogs.length > 0) {
    console.log(`[AuditLog] db.json内の${embeddedAuditLogs.length}件を専用ファイルへ移行します`);
    rewriteAuditLogFile(embeddedAuditLogs);
  }
  return loadAuditLogFile();
}

// ローカルデータベースのメモリキャッシュ（毎リクエストごとのディスク読み込み・JSON.parseを回避）。
// 親機・子機や複数端末が同じ共有DBを使う場合は別プロセスから更新されるため、
// ファイルサイズと更新時刻を署名として確認し、外部更新時にはキャッシュを破棄する。
let dbCache = null;
let dbCacheSignature = null;

function getDbFileSignature() {
  try {
    const stat = fs.statSync(DB_FILE);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}
// ユーザーがフォルダ選択ダイアログで明示的に選択したCSVフォルダ。
// read-csv-headersはこの一覧または保存済みフィードのフォルダだけを読めるようにする。
const approvedCsvHeaderFolders = new Set();

function normalizeLocalFolderPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return path.resolve(raw).replace(/[\\/]+$/, '').toLowerCase();
}

function isApprovedCsvHeaderFolder(folderPath) {
  const requested = normalizeLocalFolderPath(folderPath);
  if (!requested) return false;
  if (approvedCsvHeaderFolders.has(requested)) return true;
  const db = readDB();
  const configured = [
    getSettingRecord(db, 'import_directory')?.value,
    ...(db.schedule_feeds || []).map(feed => feed.watch_dir),
  ].map(normalizeLocalFolderPath).filter(Boolean);
  return configured.includes(requested);
}

function getLegacyDepartureTimestamp(event, statusLogs, migrationTime) {
  const directCandidates = [
    ['departed_at', event.departed_at],
    ['registered_at', event.registered_at],
    ['created_at', event.created_at],
  ];
  for (const [source, value] of directCandidates) {
    const timestamp = Number(value);
    if (Number.isFinite(timestamp) && timestamp > 0) return { timestamp, source };
  }

  const firstStatusLog = (statusLogs || [])
    .filter(log =>
      String(log.transfer_event_id) === String(event.id) &&
      ['DEPART_REGISTERED', 'MOVING'].includes(log.to_status) &&
      Number.isFinite(Number(log.changed_at))
    )
    .sort((a, b) => Number(a.changed_at) - Number(b.changed_at))[0];
  if (firstStatusLog) {
    return { timestamp: Number(firstStatusLog.changed_at), source: 'status_log' };
  }

  const idMatch = String(event.id || '').match(/(?:^|[-_:])(\d{13})(?:[-_:]|$)/);
  if (idMatch) {
    const timestamp = Number(idMatch[1]);
    if (Number.isFinite(timestamp) && timestamp > 946684800000 && timestamp <= migrationTime + 86400000) {
      return { timestamp, source: 'event_id' };
    }
  }

  return { timestamp: migrationTime, source: 'migration_time' };
}

function migrateTransferWorkflow(db) {
  db.transfer_events = Array.isArray(db.transfer_events) ? db.transfer_events : [];
  db.transfer_status_logs = Array.isArray(db.transfer_status_logs) ? db.transfer_status_logs : [];

  let changed = false;
  const migrationTime = Date.now();
  const departureTimeSources = {};
  const migratedEventIds = [];

  for (const event of db.transfer_events) {
    if (event.current_status !== 'DEPART_REGISTERED') continue;

    const inferred = getLegacyDepartureTimestamp(event, db.transfer_status_logs, migrationTime);
    event.current_status = 'MOVING';
    event.departed_at = inferred.timestamp;
    if (!event.registered_at) event.registered_at = inferred.timestamp;
    if (!event.created_at) event.created_at = inferred.timestamp;

    db.transfer_status_logs.push({
      id: `log-${migrationTime}-${Math.random().toString(36).slice(2, 7)}`,
      transfer_event_id: event.id,
      from_status: 'DEPART_REGISTERED',
      to_status: 'MOVING',
      changed_by: 'system-migration',
      changed_at: migrationTime,
      note: `出棟登録済から移動中へ統合（出棟時刻: ${inferred.source}）`,
    });
    departureTimeSources[inferred.source] = (departureTimeSources[inferred.source] || 0) + 1;
    migratedEventIds.push(event.id);
    changed = true;
  }

  const hiddenSetting = (db.system_settings || []).find(s => s.id === 'hidden_statuses');
  if (hiddenSetting?.value) {
    try {
      const hidden = JSON.parse(hiddenSetting.value);
      if (Array.isArray(hidden) && hidden.includes('MOVING')) {
        hiddenSetting.value = JSON.stringify(hidden.filter(status => status !== 'MOVING'));
        changed = true;
      }
    } catch {}
  }

  const systemSettings = db.system_settings || (db.system_settings = []);
  const notificationSetting = systemSettings.find(s => s.id === 'notification_sounds');
  if (notificationSetting?.value) {
    try {
      const settings = JSON.parse(notificationSetting.value);
      let notificationSettingsChanged = false;
      if (
        settings &&
        typeof settings === 'object' &&
        settings.DEPART_REGISTERED &&
        !Object.prototype.hasOwnProperty.call(settings, 'MOVING')
      ) {
        settings.MOVING = { ...settings.DEPART_REGISTERED };
        notificationSettingsChanged = true;
      }
      if (
        settings &&
        typeof settings === 'object' &&
        !Object.prototype.hasOwnProperty.call(settings, 'IN_EXAM')
      ) {
        settings.IN_EXAM = { enabled: false, sound: 'ding', toast: true };
        notificationSettingsChanged = true;
      }
      if (notificationSettingsChanged) {
        notificationSetting.value = JSON.stringify(settings);
        changed = true;
      }
    } catch {}
  }

  if (!systemSettings.some(s => s.id === 'notification_auto_speech')) {
    systemSettings.push({ id: 'notification_auto_speech', value: 'true' });
    changed = true;
  }

  // 旧バージョンのDBには履歴保持期間が存在しない。設定画面はPATCHで保存するため、
  // 読み込み時に不足レコードを追加して「Not Found」で保存できない状態を修復する。
  const retentionSettingDefaults = {
    event_retention_days: '0',
    bed_occupancy_retention_days: '7',
  };
  Object.entries(retentionSettingDefaults).forEach(([id, value]) => {
    if (!systemSettings.some(setting => setting.id === id)) {
      systemSettings.push({ id, value });
      changed = true;
    }
  });

  if (migratedEventIds.length > 0) {
    appendAuditLog(db, 'DATA_MIGRATION', {
      targetType: 'transfer_events',
      actorType: 'system',
      details: {
        migration: 'depart_registered_to_moving',
        migratedCount: migratedEventIds.length,
        eventIds: migratedEventIds,
        departureTimeSources,
      },
    });
  }

  return changed;
}

// ローカルデータベース読み込み（重複防止の自動クリーンアップ機能付き）。
// dbCacheそのもの、またはキャッシュと共有していない新規オブジェクトを返すため、
// 呼び出し元は返り値をミューテーションしてはならない（読み取り専用アクセサ）。
// 書き込みを行う場合は必ず readDB() を使うこと。
function readDbShared() {
  const currentSignature = getDbFileSignature();
  if (dbCache && dbCacheSignature === currentSignature) {
    return dbCache;
  }
  if (dbCache && dbCacheSignature !== currentSignature) {
    console.info('[DB] 外部プロセスによる更新を検知したため、キャッシュを再読み込みします。');
    dbCache = null;
    dbCacheSignature = null;
  }
  try {
    if (!fs.existsSync(DB_FILE)) {
      console.log(`[DB] データベースが存在しないため初期データを書き込みます: ${DB_FILE}`);
      safeWriteFile(DB_FILE, encryptDbFileContent(JSON.stringify(SEEDS, null, 2)));
      dbCache = JSON.parse(JSON.stringify(SEEDS));
      dbCacheSignature = getDbFileSignature();
      return JSON.parse(JSON.stringify(SEEDS));
    }
    const rawFileContent = fs.readFileSync(DB_FILE, 'utf8');
    const wasEncrypted = rawFileContent.startsWith(DB_ENCRYPTION_PREFIX);
    const data = decryptDbFileContent(rawFileContent);
    const db = JSON.parse(data);

    let hasDuplicates = false;
    // 病床タイプ機能を廃止した際の一回限りのデータ移行。
    if (!db._migrations || !db._migrations.bed_type_removed_v1) {
      if (Array.isArray(db.beds)) {
        db.beds.forEach(bed => { if (bed && typeof bed === 'object') delete bed.bed_type; });
      }
      delete db.bed_types;
      db._migrations = { ...(db._migrations || {}), bed_type_removed_v1: Date.now() };
      hasDuplicates = true;
    }
    // 旧形式（平文）のDBを検出した場合、暗号化が使える環境なら次回書き込み時に暗号化形式へ移行する
    let needsEncryptionRewrite = !wasEncrypted && safeStorage && safeStorage.isEncryptionAvailable();

    // 後方互換性：新規テーブル・新規設定項目のパッチ
    if (!db.import_logs) {
      db.import_logs = [];
      hasDuplicates = true;
    }
    // audit_logsは専用ファイル(AUDIT_LOG_FILE)側を正として読み込む。
    // db.json不在は正常な状態(分離後は書き込まれない)なので、書き直し要求(hasDuplicates)は立てない
    db.audit_logs = loadOrMigrateAuditLogs(db.audit_logs);
    if (!db.system_settings) {
      db.system_settings = SEEDS.system_settings;
      hasDuplicates = true;
    } else {
      SEEDS.system_settings.forEach(s => {
        if (!db.system_settings.some(x => x.id === s.id)) {
          db.system_settings.push(s);
          hasDuplicates = true;
        }
      });
    }
    if (!db.schedule_feeds) {
      db.schedule_feeds = [];
      hasDuplicates = true;
    }
    if (!db.schedule_items) {
      db.schedule_items = [];
      hasDuplicates = true;
    }
    if (!db.chat_messages) {
      db.chat_messages = [];
      hasDuplicates = true;
    }
    if (!db.bed_occupancy_log) {
      db.bed_occupancy_log = [];
      hasDuplicates = true;
    }
    if (!db.transfer_events) {
      db.transfer_events = [];
      hasDuplicates = true;
    }
    if (!db.transfer_status_logs) {
      db.transfer_status_logs = [];
      hasDuplicates = true;
    }

    // センシティブな設定情報の復号化
    if (db.system_settings && Array.isArray(db.system_settings)) {
      db.system_settings.forEach(s => {
        if (isSensitiveSettingId(s.id)) {
          if (s.value && !s.value.startsWith('ENCRYPTED:')) {
            needsEncryptionRewrite = true;
          }
          s.value = decryptSensitiveValue(s.value);
        }
      });
    }
    
    // 全テーブルの重複IDを排除（自己修復プログラム）
    for (const table in db) {
      if (Array.isArray(db[table])) {
        const seen = new Set();
        const uniqueList = [];
        for (const item of db[table]) {
          if (item && item.id) {
            const itemKey = String(item.id);
            if (!seen.has(itemKey)) {
              seen.add(itemKey);
              uniqueList.push(item);
            } else {
              hasDuplicates = true;
            }
          } else {
            uniqueList.push(item);
          }
        }
        db[table] = uniqueList;
      }
    }

    if (migrateTransferWorkflow(db)) {
      hasDuplicates = true;
    }

    // 既存DBへマスター更新時刻を後付けし、古い端末からの無条件上書きを検知できるようにする。
    let revisionSeed = Date.now();
    for (const table of MASTER_REVISION_TABLES) {
      if (!Array.isArray(db[table])) continue;
      for (const item of db[table]) {
        if (item && item.id && !Number.isFinite(Number(item.updated_at))) {
          item.updated_at = revisionSeed++;
          hasDuplicates = true;
        }
      }
    }
    
    if (hasDuplicates || needsEncryptionRewrite) {
      console.log('[DB] データ補正または暗号化適用のための再書き込みを実施します。');
      if (!writeDB(db)) {
        console.warn('[DB] データ補正・暗号化適用の再書き込みに失敗しました。次回の書き込み時に再試行されます。');
      }
    }

    dbCache = structuredClone(db);
    dbCacheSignature = getDbFileSignature();
    return db;
  } catch (err) {
    console.error('[DB] データベースの読み込み失敗:', err);

    // バックアップファイルからのリカバリを試みる
    const bakPath = DB_FILE + '.bak';
    if (fs.existsSync(bakPath)) {
      try {
        const bakRaw = fs.readFileSync(bakPath, 'utf8');
        const bakData = decryptDbFileContent(bakRaw);
        const recovered = JSON.parse(bakData);
        // .bakが分離前の旧形式(audit_logs埋め込み)だった場合に備え、
        // 通常の読み込みパスと同じ移行処理を通す
        recovered.audit_logs = loadOrMigrateAuditLogs(recovered.audit_logs);
        console.warn('[DB] バックアップファイルからデータを復旧しました:', bakPath);
        if (!writeDB(recovered)) {
          throw new Error('バックアップデータの復旧保存に失敗しました');
        }
        return recovered;
      } catch (bakErr) {
        console.error('[DB] バックアップファイルの復旧にも失敗しました:', bakErr.message);
      }
    }

    // 破損ファイルを保全してから初期データで再起動できるようにする
    if (fs.existsSync(DB_FILE)) {
      const corruptPath = DB_FILE + '.corrupt';
      try {
        fs.copyFileSync(DB_FILE, corruptPath);
        console.warn('[DB] 破損したDBファイルを保全しました:', corruptPath);
      } catch {}
    }

    console.error('[DB] データを復旧できませんでした。破損したDBを初期データで上書きせず、起動を停止します。');
    dbCache = null;
    dbCacheSignature = null;
    throw new Error('データベースを読み込めませんでした。*.corrupt と *.bak を保全したため、管理者が復旧状態を確認してください。', { cause: err });
  }
}

// readDbShared()のディープコピーを返す、書き込み用の読み込みアクセサ。
// 返り値は呼び出し元が自由にミューテーションしてよい（dbCacheと共有しない）。
function readDB() {
  return structuredClone(readDbShared());
}

// ローカルデータベース書き込み
// 成功時は true、失敗時は false を返す（呼び出し元がハンドリング可能）
function writeDB(data) {
  try {
    // 読み込み後に別プロセスが更新していた場合、古いスナップショットで
    // 上書きしてしまわないよう保存を拒否する。呼び出し側はfalseを受けて
    // 再読み込み・再試行できる。
    if (dbCache && dbCacheSignature) {
      const currentSignature = getDbFileSignature();
      if (currentSignature !== dbCacheSignature) {
        console.warn('[DB] 保存前に外部更新を検知したため、古いデータの上書きを中止しました。');
        dbCache = null;
        dbCacheSignature = null;
        return false;
      }
    }
    // ディスク書き込み用オブジェクトを組み立てる。dataやsystem_settingsの
    // 各要素を直接ミューテーションせず、system_settingsの機微な要素だけ
    // 新規オブジェクト化するため、DB全体のディープコピーは不要
    // （読み取り専用のJSON.stringifyに渡すだけの使い捨てローカル変数）。
    // audit_logsはこの関数の下部でAUDIT_LOG_FILEへ個別に永続化するため、
    // db.json側には含めない(肥大化するとDB全体の数割を占め、毎回のstringify/暗号化
    // コストを不必要に増やすため)。_pendingAuditLogEntriesも同様に除外する
    // （appendAuditLog()が積んだ、まだファイル未反映の監査エントリの一時リスト）。
    const { audit_logs, _pendingAuditLogEntries, ...dbWithoutAuditLogs } = data;
    const dbForDisk = (dbWithoutAuditLogs.system_settings && Array.isArray(dbWithoutAuditLogs.system_settings))
      ? {
          ...dbWithoutAuditLogs,
          system_settings: dbWithoutAuditLogs.system_settings.map(s => (
            isSensitiveSettingId(s.id)
              ? { ...s, value: encryptSensitiveValue(s.value) }
              : s
          )),
        }
      : dbWithoutAuditLogs;

    // 保存先は基本的にsafeStorageで暗号化されるため整形(pretty-print)に
    // 可読性上の意味はなく、書き込みのたびに発生するコストなので省略する。
    safeWriteFile(DB_FILE, encryptDbFileContent(JSON.stringify(dbForDisk)));

    // 監査ログの永続化は、対応するDB書き込みが実際に成功した後にだけ行う。
    // ここより前(safeWriteFile失敗時や、この関数の先頭にある署名不一致による
    // 早期return false)でappendAuditLog()の分だけが先に永続化されてしまうと、
    // 「成功した」と主張する監査エントリだけが残り、実際の変更は
    // 書き込まれていないという矛盾した監査証跡になってしまうため
    const pendingAuditEntries = Array.isArray(_pendingAuditLogEntries) ? _pendingAuditLogEntries : [];
    for (const entry of pendingAuditEntries) {
      appendAuditLogFile(entry);
    }
    if (pendingAuditEntries.length > 0 && Array.isArray(audit_logs) &&
        (audit_logs.length > AUDIT_LOG_COMPACT_THRESHOLD || getAuditLogFileSize() > AUDIT_LOG_MAX_FILE_BYTES)) {
      // 圧縮前にディスクの最新内容を読み直してマージする。共有DBフォルダ運用で
      // 他プロセスが追記済みのエントリを、このプロセスの古いメモリ状態で
      // 上書き消去してしまわないようにするため(このプロセスのメモリだけを
      // 正として丸ごと書き換えると、他プロセスの追記分がサイレントに失われる)
      const merged = mergeAuditLogEntries(audit_logs, loadAuditLogFile());
      const candidates = merged.slice(Math.max(0, merged.length - AUDIT_LOG_MAX_ENTRIES));
      data.audit_logs = rewriteAuditLogFile(candidates) || candidates;
    }

    // 書き込み成功後にローリングバックアップを更新する
    // （破損時のリカバリ用。直前の正常状態を1世代保持）
    scheduleDbBackup();

    // メモリキャッシュを最新の状態（復号化された形）に更新する。
    // audit_logsはdb.json側に含めないためディープコピー対象から外し、
    // 配列だけ複製(浅いコピー)して引き継ぐ。要素(監査ログ1件ずつ)は
    // 生成後にミューテーションされない(appendAuditLog()が新規pushするのみ)ため、
    // 参照共有で問題ない
    dbCache = structuredClone(dbWithoutAuditLogs);
    dbCache.audit_logs = Array.isArray(data.audit_logs) ? data.audit_logs.slice() : [];
    dbCacheSignature = getDbFileSignature();

    return true;
  } catch (err) {
    console.error('[DB] データベースの書き込み失敗:', err);
    // 書き込み失敗時はキャッシュを更新しない（ディスク上の状態と不整合を避ける）
    return false;
  }
}

// writeDB()失敗時に共通のエラーメッセージでthrowする。POSTハンドラ各所で
// 同じチェック+エラーメッセージが重複していたため一本化した
function writeDbOrThrow(db) {
  if (!writeDB(db)) {
    throw new Error('データベースの保存に失敗しました。ディスク容量や書き込み権限を確認してください。');
  }
}

function getSettingRecord(db, id) {
  // Role file is canonical; legacy DB values are read only before migration.
  if (id === 'share_mode' || id === 'parent_ip') {
    const role = readTerminalRole();
    if (role) return { id, value: id === 'share_mode' ? role.shareMode : role.parentIp };
  }
  return (db.system_settings || []).find(s => s.id === id);
}

function normalizeShareMode(value) {
  return value === 'client' || value === 'child' ? 'client' : 'parent';
}

configureParentHttp({ readDbShared, getSettingRecord, normalizeShareMode });
configureOdbc({ getMainWindow: () => mainWindow, commitPatientRows, getImportSignature: () => getPatientImportSignature(readDB()) });
configureScheduleCsv({ isUtf8, authenticateSMBSync });
configureUpdater({
  readDB,
  writeDB,
  getSettingRecord,
  normalizeShareMode,
  isClientTerminal,
  appendAuditLog,
  dialog,
  app,
  getTerminalApiToken,
  ensureApiToken,
  getMainWindow: () => mainWindow,
  getDbFile: () => DB_FILE,
  isManagedDeployment,
  EXPECTED_UPDATE_PUBLISHER,
  EXPECTED_UPDATE_PUBLISHER_THUMBPRINT,
});

function normalizeTerminalRole(value) {
  return value === 'exam' ? 'exam' : 'ward';
}

// 端末が子機かどうか（渡されたdbのshare_modeで判定する）。
// CSV/スケジュールの取り込みなど「親機だけが行うべき処理」のガードに使う。
function isClientTerminal(db) {
  return normalizeShareMode(getSettingRecord(db, 'share_mode')?.value) === 'client';
}

function maskAuditValue(table, id, value) {
  if (table === 'system_settings' && isAuditSecretSettingId(id)) {
    return value === undefined ? undefined : '[changed]';
  }
  if (AUDIT_PATIENT_FIELD_IDS.has(String(id || ''))) {
    return value === undefined ? undefined : '[redacted]';
  }
  if (value && typeof value === 'object') {
    if (Array.isArray(value)) return value.map(item => maskAuditValue(table, id, item));
    const masked = {};
    Object.entries(value).forEach(([key, val]) => {
      masked[key] = maskAuditValue(table, key, val);
    });
    return masked;
  }
  return value;
}

function summarizeAuditRecord(table, record) {
  if (!record || typeof record !== 'object') return record ?? null;
  const summary = {};
  Object.entries(record).forEach(([key, value]) => {
    summary[key] = maskAuditValue(table, table === 'system_settings' ? record.id : key, value);
  });
  return summary;
}

function appendAuditLog(db, action, {
  targetType = '',
  targetId = null,
  staffId = null,
  actorType = 'system',
  terminalRole = '',
  deviceId = '',
  remoteIp = '',
  result = 'success',
  before = null,
  after = null,
  reason = '',
  details = {},
} = {}) {
  try {
    db.audit_logs = Array.isArray(db.audit_logs) ? db.audit_logs : [];
    const now = Date.now();
    const entry = {
      id: `audit-${now}-${Math.random().toString(36).slice(2, 7)}`,
      action,
      target_type: targetType,
      target_id: targetId,
      staff_id: staffId,
      actor_type: actorType,
      terminal_role: terminalRole || normalizeShareMode(getSettingRecord(db, 'share_mode')?.value),
      device_id: deviceId || '',
      remote_ip: remoteIp || '',
      result,
      before: before == null ? '' : JSON.stringify(before),
      after: after == null ? '' : JSON.stringify(after),
      reason,
      details: JSON.stringify(details || {}),
      created_at: now,
    };
    db.audit_logs.push(entry);
    // 専用ファイル(AUDIT_LOG_FILE)への実際の永続化はここでは行わず、
    // writeDB()が対応するdb.json書き込みに成功した後にまとめて行う
    // （このappendAuditLog単体では、呼び出し元のwriteDB(db)が失敗しても
    // 「成功した」と主張する監査エントリだけが残ってしまうため）。
    // ここではwriteDB()に渡すための一時的な保留リストに積むだけ。
    db._pendingAuditLogEntries = Array.isArray(db._pendingAuditLogEntries) ? db._pendingAuditLogEntries : [];
    db._pendingAuditLogEntries.push(entry);
  } catch (err) {
    console.warn('[AuditLog] 追記に失敗:', err.message);
  }
}

function appendParentActionAudit(action, result, requestMeta = {}) {
  const db = readDB();
  appendAuditLog(db, 'PARENT_ACTION', {
    targetType: 'parent-actions',
    targetId: action,
    actorType: 'child_api',
    remoteIp: requestMeta.remoteIp || '',
    result: result && result.success === false ? 'failure' : 'success',
    details: { action, message: result?.message || '' },
  });
  if (!writeDB(db)) {
    console.warn(`[AuditLog] 親機アクション監査ログの永続化に失敗しました: action=${action}`);
  }
  return result;
}

function sanitizeAuditWritePayload(payload) {
  const clean = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const limit = (value, max = 120) => String(value || '').slice(0, max);
  return {
    action: limit(clean.action || 'USER_ACTION', 80),
    targetType: limit(clean.targetType || clean.target_type || '', 80),
    targetId: clean.targetId ?? clean.target_id ?? null,
    staffId: clean.staffId ?? clean.staff_id ?? null,
    details: clean.details && typeof clean.details === 'object' && !Array.isArray(clean.details)
      ? maskAuditValue('', '', clean.details)
      : {},
  };
}

function processAuditWriteRequest(method, bodyStr, isExternal = false, apiToken = null, requestMeta = {}) {
  if (method !== 'POST') {
    return { success: false, message: 'Method Not Allowed' };
  }
  if (!requireExternalAuth(isExternal, apiToken, '監査ログ')) {
    return { success: false, message: 'Unauthorized', unauthorized: true };
  }

  const { ok, payload } = parseJsonBody(bodyStr);
  if (!ok) {
    return { success: false, message: 'リクエストボディのJSONが不正です' };
  }

  const audit = sanitizeAuditWritePayload(payload);
  const db = readDB();
  appendAuditLog(db, audit.action, {
    targetType: audit.targetType,
    targetId: audit.targetId,
    staffId: audit.staffId,
    actorType: isExternal ? 'child_api' : 'local_ui',
    remoteIp: requestMeta.remoteIp || '',
    details: audit.details,
  });
  writeDbOrThrow(db);
  return { success: true };
}

function readTerminalRole() {
  try {
    if (!fs.existsSync(TERMINAL_ROLE_FILE)) return null;
    const role = JSON.parse(fs.readFileSync(TERMINAL_ROLE_FILE, 'utf8'));
    if (!role || typeof role !== 'object') return null;
    return {
      shareMode: normalizeShareMode(role.shareMode || role.share_mode),
      parentIp: String(role.parentIp || role.parent_ip || ''),
      terminalRole: normalizeTerminalRole(role.terminalRole || role.terminal_role),
      // 配布管理ツールが投入した既定の病棟。端末ごとに異なる値のため、
      // 全端末で共有されるsystem_settingsではなくこの端末ローカルのファイルに置く
      wardId: String(role.wardId || role.ward_id || ''),
      // 以下3件も配布管理ツールが投入する端末ごとの既定値。真偽値は「未指定」を
      // falseと区別するためnullを使う(nullなら画面側は利用者の選択を上書きしない)
      deviceName: String(role.deviceName || role.device_name || ''),
      preventSleep: typeof role.preventSleep === 'boolean' ? role.preventSleep : null,
      alwaysOnTop: typeof role.alwaysOnTop === 'boolean' ? role.alwaysOnTop : null,
      setupCompleted: typeof role.setupCompleted === 'boolean' ? role.setupCompleted : null,
      provisioningError: String(role.provisioningError || ''),
      updatedAt: Number(role.updatedAt || 0) || 0,
    };
  } catch (err) {
    console.warn('[Role] 端末役割ファイルの読み込みに失敗:', err.message);
    return null;
  }
}

function writeTerminalRole(
  { shareMode, parentIp = '', terminalRole, wardId, deviceName, preventSleep, alwaysOnTop, setupCompleted, provisioningError } = {}
) {
  try {
    const existing = readTerminalRole();
    const role = {
      shareMode: normalizeShareMode(shareMode),
      parentIp: String(parentIp || ''),
      terminalRole: normalizeTerminalRole(terminalRole || existing?.terminalRole),
      // terminalRoleと同様、明示的に渡されなければ既存値を引き継ぐ。
      // 役割変更(set-terminal-role)のたびに配布時の病棟が消えないようにするため
      wardId: String(wardId ?? existing?.wardId ?? ''),
      deviceName: String(deviceName ?? existing?.deviceName ?? ''),
      preventSleep: typeof preventSleep === 'boolean' ? preventSleep : (existing?.preventSleep ?? null),
      alwaysOnTop: typeof alwaysOnTop === 'boolean' ? alwaysOnTop : (existing?.alwaysOnTop ?? null),
      setupCompleted: typeof setupCompleted === 'boolean' ? setupCompleted : (existing?.setupCompleted ?? null),
      provisioningError: provisioningError === undefined ? (existing?.provisioningError || '') : String(provisioningError),
      updatedAt: Date.now(),
    };
    safeWriteFile(TERMINAL_ROLE_FILE, JSON.stringify(role, null, 2));
    return role;
  } catch (err) {
    console.warn('[Role] 端末役割ファイルの保存に失敗:', err.message);
    return null;
  }
}

function saveTerminalConnection({ mode, parentIp = '', token = null } = {}) {
  if (!['parent', 'client', 'child'].includes(mode)) return { success: false, message: '稼働モードが不正です' };
  mode = normalizeShareMode(mode);
  parentIp = mode === 'client' ? String(parentIp).trim() : '';
  if (mode === 'client' && !validParent(parentIp)) {
    return { success: false, message: '親機のホスト名またはIPv4アドレスを確認してください' };
  }
  const oldRole = readTerminalRole();
  if (!oldRole) return { success: false, message: '端末設定を読み込めません。再起動して初期設定を確認してください' };
  if (token !== null) {
    const previous = getTerminalApiToken();
    if (!previous.success) return previous;
  }
  let snapshot;
  try {
    snapshot = snapshotSettings(token === null ? [] : [getTerminalSecretsPath()], safeWriteFile);
  } catch { return { success: false, message: '変更前の資格情報を読み込めません' }; }
  if (token !== null) {
    const saved = setTerminalApiToken(token);
    if (!saved.success) return saved;
  }
  const changed = oldRole.shareMode !== mode || oldRole.parentIp !== parentIp;
  const saved = writeTerminalRole({ ...oldRole, shareMode: mode, parentIp,
    setupCompleted: changed ? false : oldRole.setupCompleted,
  });
  if (!saved) {
    const restored = snapshot.restore();
    return { success: false, message: restored ? '接続設定を保存できませんでした' : '接続設定と資格情報の復元に失敗しました。再設定してください' };
  }
  return { success: true, changed, role: saved };
}

function syncTerminalRoleFromLocalDbRequest(url, method, bodyStr) {
  if (!/^tables\/system_settings\/(share_mode|parent_ip)$/.test(url || '')) return;
  if (method !== 'PATCH' && method !== 'PUT' && method !== 'POST') return;
  try {
    const body = JSON.parse(bodyStr || '{}');
    const current = readTerminalRole() || {};
    const id = url.split('/').pop();
    const next = {
      shareMode: current.shareMode || 'parent',
      parentIp: current.parentIp || '',
    };
    if (id === 'share_mode') next.shareMode = body.value;
    if (id === 'parent_ip') next.parentIp = body.value;
    writeTerminalRole(next);
  } catch (err) {
    console.warn('[Role] 端末役割の同期に失敗:', err.message);
  }
}

function isLocalParentAddress(parentIp) {
  const value = String(parentIp || '').trim().toLowerCase();
  if (!value) return true;
  if (value === 'localhost' || value === '127.0.0.1' || value === '::1') return true;
  const localAddresses = new Set();
  Object.values(os.networkInterfaces()).forEach(addrs => {
    (addrs || []).forEach(addr => {
      if (addr && addr.address) localAddresses.add(String(addr.address).toLowerCase());
    });
  });
  return localAddresses.has(value);
}

// 配布管理ツールが置いた provisioning.json を初回起動時に取り込む。
//
// 【この受け渡し方式にしている理由】
// 子機のAPIトークンは terminal-secrets.json にsafeStorage(Windows DPAPI)で
// 暗号化保存される。DPAPIの鍵は「そのユーザー・そのPC」に紐づくため、管理PC側で
// 暗号化済みファイルを作って配ることは原理的にできない。そこで平文のJSONを一時的に
// 置いてもらい、本体が起動時に読み取って安全な形式へ変換したうえで、
// **平文ファイルを必ず削除する**という一方通行の受け渡しにしている。
//
// 【平文トークンがディスクに存在する時間を最小化する対策】
//  1. 取り込み後（成功・失敗いずれでも）即座に削除する
//  2. expiresAt を過ぎたファイルは取り込まずに破棄する（配布し損ねた古いファイルが
//     いつまでも有効なトークンを晒したままにならないようにする）
//  3. 監査ログに記録する（トークン本体はマスクし、値そのものは残さない）
let provisioningResult = null;

// A request-matched receipt lets the deployer distinguish saving from rejection.
// Only fixed status fields are emitted; never serialize the input or token.
function writeProvisioningResult(raw, success, reason = '') {
  try {
    const requestId = typeof raw?.requestId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(raw.requestId) ? raw.requestId : '';
    safeWriteFile(PROVISIONING_RESULT_FILE, JSON.stringify({
      version: 1, requestId, success, reason, setupCompleted: false, at: Date.now(),
    }, null, 2));
  } catch {
    console.error('[Provisioning] 取り込み結果を保存できませんでした');
  }
}

function applyProvisioningFile() {
  if (!fs.existsSync(PROVISIONING_FILE)) return null;

  let raw;
  const discard = (reason) => {
    writeProvisioningResult(raw, false, reason);
    try {
      fs.unlinkSync(PROVISIONING_FILE);
    } catch (err) {
      // 消せない場合は平文トークンが残るため、警告として明確に残す
      console.error('[Provisioning] 初期設定ファイルを削除できませんでした。手動で削除してください:', err.message);
    }
    console.warn(`[Provisioning] 初期設定ファイルを取り込みませんでした: ${reason}`);
    return { success: false, reason };
  };

  try {
    raw = JSON.parse(fs.readFileSync(PROVISIONING_FILE, 'utf8'));
  } catch (err) {
    return discard('JSONとして読み取れません。配布設定を作成し直してください');
  }
  if (!raw || typeof raw !== 'object') return discard('内容がオブジェクトではありません');
  if (Number(raw.version) !== 1) return discard('未対応のversionです');

  const expiresAt = Number(raw.expiresAt || 0);
  if (expiresAt && Date.now() > expiresAt) {
    return discard('有効期限を過ぎています');
  }

  if (!['parent', 'client', 'child'].includes(raw.shareMode)) return discard('shareModeが不正です');
  const shareMode = normalizeShareMode(raw.shareMode);
  const parentIp = String(raw.parentIp || '').trim();
  if (shareMode === 'client' && !validParent(parentIp)) {
    return discard('子機として設定するには parentIp が必要です');
  }
  const terminalRole = normalizeTerminalRole(raw.terminalRole);
  // wardId/deviceNameは「未指定」なら既存値を引き継ぎたいので、absentの場合は
  // undefinedのままwriteTerminalRoleへ渡す(空文字を渡すと既存値を消してしまう)。
  // トークン入れ替えだけを目的にした再投入(更新時の再インストール等)で、
  // 病棟や端末名がその都度リセットされないようにするため
  const wardId = raw.wardId === undefined ? undefined : String(raw.wardId || '').trim();
  const apiToken = typeof raw.apiToken === 'string' ? raw.apiToken.trim() : '';
  if (apiToken && !/^[A-Za-z0-9._-]{8,256}$/.test(apiToken)) {
    return discard('apiTokenの形式が不正です');
  }
  const deviceName = raw.deviceName === undefined ? undefined : String(raw.deviceName || '').trim().slice(0, 64);
  // preventSleep/alwaysOnTopも同様に「未指定(=利用者の選択を尊重)」と「明示的に
  // false」を区別する必要があるため、真偽値で来た場合だけ値として扱う
  const preventSleep = typeof raw.preventSleep === 'boolean' ? raw.preventSleep : undefined;
  const alwaysOnTop = typeof raw.alwaysOnTop === 'boolean' ? raw.alwaysOnTop : undefined;

  let snapshot;
  try {
    snapshot = snapshotSettings(apiToken ? [TERMINAL_ROLE_FILE, getTerminalSecretsPath()] : [TERMINAL_ROLE_FILE], safeWriteFile);
  } catch { return discard('変更前の端末設定を読み込めません'); }
  const savedRole = writeTerminalRole({ shareMode, parentIp, terminalRole, wardId, deviceName, preventSleep, alwaysOnTop, setupCompleted: false, provisioningError: '' });
  if (!savedRole) return discard('端末役割の保存に失敗しました。初期設定から再設定してください');
  const failPartial = (reason) => {
    const existing = snapshot.existed(TERMINAL_ROLE_FILE);
    const restored = snapshot.restore();
    if (!restored) reason += ' 元の設定を復元できません。端末設定を確認してください。';
    if (restored && existing) return discard(reason + ' 変更前の設定に戻しました。');
    if (!existing && restored) {
      writeTerminalRole({ shareMode: 'client', parentIp: '', terminalRole: 'ward',
        setupCompleted: false, provisioningError: reason });
    }
    discard(reason);
    return { success: false, partial: true, reason };
  };

  // 実際に保存された値(未指定なら既存値を引き継いだ結果)を以後の記録に使う
  const applied = {
    shareMode, parentIp, terminalRole,
    wardId: savedRole.wardId, deviceName: savedRole.deviceName,
    preventSleep: savedRole.preventSleep, alwaysOnTop: savedRole.alwaysOnTop,
    tokenSet: false, managed: raw.managed === true,
  };

  if (apiToken) {
    const tokenResult = setTerminalApiToken(apiToken);
    if (!tokenResult.success) {
      return failPartial('APIトークンの保存に失敗しました。初期設定からトークンを再入力してください');
    }
    applied.tokenSet = true;
  }

  try {
    const db = JSON.parse(JSON.stringify(readDB()));
    db.system_settings = db.system_settings || [];
    const wizardSetting = getSettingRecord(db, 'wizard_completed');
    if (wizardSetting) wizardSetting.value = 'true';
    else db.system_settings.push({ id: 'wizard_completed', value: 'true' });
    appendAuditLog(db, 'PROVISIONING_APPLIED', {
      targetType: 'terminal',
      actorType: 'system',
      details: {
        shareMode,
        parentIp,
        terminalRole,
        wardId: applied.wardId,
        deviceName: applied.deviceName,
        preventSleep: applied.preventSleep,
        alwaysOnTop: applied.alwaysOnTop,
        // トークンは値を残さず、投入されたかどうかだけを記録する
        apiTokenProvisioned: applied.tokenSet,
        managed: applied.managed,
      },
    });
    if (!writeDB(db)) {
      return failPartial('初期設定のDB保存に失敗しました。ディスク容量や権限を確認して再設定してください');
    }
  } catch (err) {
    return failPartial('初期設定のDB反映に失敗しました。初期設定から再設定してください');
  }

  if (applied.managed) {
    try {
      safeWriteFile(MANAGED_DEPLOYMENT_FILE, JSON.stringify({ version: 1, appliedAt: Date.now() }, null, 2));
    } catch (err) {
      // 目印が書けなくても配布自体は成立する（更新案内の文言が変わらないだけ）
      console.warn('[Provisioning] 管理配布マーカーの保存に失敗:', err.message);
    }
  }

  writeProvisioningResult(raw, true);

  // 保存済みと利用準備完了を分ける。接続・担当病棟の確認は端末の初期設定で行う。
  // 平文トークンを含むファイルは、取り込みが済んだら必ず消す
  try {
    fs.unlinkSync(PROVISIONING_FILE);
  } catch (err) {
    console.error('[Provisioning] 初期設定ファイルを削除できませんでした。手動で削除してください:', err.message);
  }

  console.log(`[Provisioning] 初期設定を取り込みました (mode=${shareMode}, role=${terminalRole}, ward=${applied.wardId || '未指定'}, token=${applied.tokenSet ? '設定済み' : '未指定'})`);
  return { success: true, ...applied };
}

// 管理配布(配布管理ツール経由)で導入された端末か。自己更新の案内文の出し分けに使う
function isManagedDeployment() {
  try {
    return fs.existsSync(MANAGED_DEPLOYMENT_FILE);
  } catch {
    return false;
  }
}

function repairShareModeBeforeServerStart() {
  const db = readDB();
  db.system_settings = db.system_settings || [];
  const shareModeSetting = db.system_settings.find(s => s.id === 'share_mode');
  const parentIpSetting = db.system_settings.find(s => s.id === 'parent_ip');
  const dbShareMode = normalizeShareMode(shareModeSetting?.value);
  const dbParentIp = String(parentIpSetting?.value || '');
  let terminalRole = readTerminalRole();

  if (!terminalRole) {
    const inferredShareMode = dbShareMode === 'client' && isLocalParentAddress(dbParentIp)
      ? 'parent'
      : dbShareMode;
    terminalRole = writeTerminalRole({ shareMode: inferredShareMode, parentIp: dbParentIp }) ||
      { shareMode: inferredShareMode, parentIp: dbParentIp };
  }

  const roleShareMode = normalizeShareMode(terminalRole.shareMode);
  const roleParentIp = String(terminalRole.parentIp || '');
  let changed = false;

  if (shareModeSetting) {
    if (normalizeShareMode(shareModeSetting.value) !== roleShareMode) {
      shareModeSetting.value = roleShareMode;
      changed = true;
    }
  } else {
    db.system_settings.push({ id: 'share_mode', value: roleShareMode });
    changed = true;
  }

  if (parentIpSetting) {
    if (String(parentIpSetting.value || '') !== roleParentIp) {
      parentIpSetting.value = roleParentIp;
      changed = true;
    }
  } else {
    db.system_settings.push({ id: 'parent_ip', value: roleParentIp });
    changed = true;
  }

  if (changed) {
    if (writeDB(db)) {
      console.warn(`[Role] 起動時にshare_modeを端末役割(${roleShareMode})へ自動修復しました`);
    } else {
      console.error('[Role] share_modeの自動修復の保存に失敗しました。ディスク容量や書き込み権限を確認してください。');
    }
  }

  return roleShareMode;
}

// このプロセスが張ったSMBセッションの記録。無用な張り直し（稼働中のchokidarが
// 掴んでいる共有を切ると、監視は生きたままイベントが二度と来ない無言故障になる）と、
// 同一サーバーへの資格情報競合（Windowsのシステムエラー1219）を避けるために使う。
const smbSessionRegistry = createSmbSessionRegistry();
// 直近のsetupScheduleFeedTriggers実行で発生した資格情報の競合。UIへ返して通知する。
let smbAuthWarnings = [];

// 共通のSMB認証情報（system_settings）を読む
function readGlobalSmbCredentials(db) {
  const mode = normalizeGlobalSmbMode(getSettingRecord(db, 'smb_auth_mode')?.value);
  return {
    mode,
    username: String(getSettingRecord(db, 'smb_username')?.value || '').trim(),
    password: String(getSettingRecord(db, 'smb_password')?.value || '').trim(),
  };
}

function readSmbServerProfiles(db) {
  try {
    const parsed = JSON.parse(getSettingRecord(db, 'smb_server_profiles')?.value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function resolveSmbServerProfile(db, watchPath, fallback) {
  const target = parseUncTarget(watchPath);
  if (!target) return fallback;
  const profiles = readSmbServerProfiles(db);
  const profile = Object.prototype.hasOwnProperty.call(profiles, target.serverKey)
    ? profiles[target.serverKey] : null;
  if (!profile) return fallback;
  return {
    mode: profile.mode === 'custom' ? 'custom' : 'current',
    username: profile.username || '',
    password: getSettingRecord(db, serverSmbPasswordSettingId(target.serverKey))?.value || '',
    source: 'server',
  };
}

function saveSmbServerProfile({ server, mode, username, password = '', remove = false } = {}) {
  try {
    const key = String(server || '').trim().toLowerCase();
    const secretId = serverSmbPasswordSettingId(key);
    if (!['custom', 'current'].includes(mode) && !remove) throw new Error('認証方式が不正です');
    const db = readDB();
    db.system_settings = db.system_settings || [];
    const profiles = readSmbServerProfiles(db);
    const old = db.system_settings.find(s => s.id === secretId);
    const existing = Object.prototype.hasOwnProperty.call(profiles, key) ? profiles[key] : null;
    if (!remove && mode === 'custom' && (!String(username || '').trim() ||
        ((!password || password === MASKED_SECRET_VALUE) && !old?.value))) {
      throw new Error('ユーザー名とパスワードを入力してください');
    }
    if (remove) delete profiles[key];
    else profiles[key] = { mode, username: mode === 'custom' ? String(username).trim() : '' };
    const set = (id, value) => {
      const record = db.system_settings.find(s => s.id === id);
      if (record) record.value = value;
      else db.system_settings.push({ id, value });
    };
    set('smb_server_profiles', JSON.stringify(profiles));
    if (remove || mode === 'current') set(secretId, '');
    else if (password && password !== MASKED_SECRET_VALUE) set(secretId, String(password));
    appendAuditLog(db, 'SMB_PROFILE_CHANGE', { targetType: 'smb_server', targetId: key, actorType: 'local_ui',
      details: { action: remove ? 'remove' : 'save', mode: remove ? '' : mode } });
    if (!writeDB(db)) throw new Error('保存に失敗しました');
    const restartRequired = smbSessionRegistry.servers().includes(key) &&
      (remove || existing?.mode !== mode || existing?.username !== username || !!password);
    if (!restartRequired) {
      setupImportTrigger();
      setupScheduleFeedTriggers();
    }
    return { success: true, restartRequired };
  } catch (error) { return { success: false, message: error.message }; }
}

// スケジュールフィードが実際に使う認証情報を決める（inherit=共通設定を継承）。
// パスワードはフィード行ではなくsystem_settingsのフィード専用IDに入っている。
function readFeedSmbCredentials(db, feed) {
  const feedWithPassword = {
    smb_auth_mode: feed?.smb_auth_mode,
    smb_username: feed?.smb_username,
    smb_password: getSettingRecord(db, feedSmbPasswordSettingId(feed?.id))?.value || '',
  };
  return resolveSmbServerProfile(db, feed?.watch_dir,
    resolveFeedSmbCredentials(feedWithPassword, readGlobalSmbCredentials(db)));
}

// SMBネットワーク共有フォルダの同期認証（Windows用）
// credentials省略時は共通設定を使う（従来の呼び出し元はそのまま動く）。
function authenticateSMBSync(watchPath, credentials = null) {
  if (!watchPath || !watchPath.startsWith('\\\\')) return { skipped: true };
  const db = readDB();
  const cred = resolveSmbServerProfile(db, watchPath, credentials || readGlobalSmbCredentials(db));
  if (cred.mode !== 'custom') return { skipped: true };

  const username = String(cred.username || '').trim();
  const password = String(cred.password || '').trim();
  if (!username || !password) return { skipped: true };

  const uncTarget = parseUncTarget(watchPath);
  if (!uncTarget) return { skipped: true };
  const targetShare = uncTarget.target;

  const fingerprint = credentialFingerprint(username, password);
  const planned = smbSessionRegistry.plan(uncTarget, fingerprint);
  if (planned.action === 'skip') {
    return { success: true, reused: true };
  }
  if (planned.action === 'conflict') {
    console.warn(`[SMB Auth Conflict] ${planned.message}`);
    return { success: false, conflict: true, message: planned.message };
  }

  console.log(`[SMB Auth] 同期認証中: target=${targetShare}, user=${username}`);

  try {
    // 前回起動の残骸を掃除する。同一資格情報で共有を追加するだけのときは
    // 切断すると稼働中の監視まで巻き添えにするため、初回だけに限定する。
    if (planned.deleteFirst) {
      try {
        execFileSync('net', ['use', targetShare, '/delete', '/y'], { stdio: 'ignore', timeout: 3000 });
      } catch(e) {}
    }

    // 新規接続セッションの作成
    // 注: パスワードはargv要素として渡るため、実行中はローカル管理者から
    // Win32_Process.CommandLineで見えうる（既存実装からの継承事項）。
    execFileSync('net', ['use', targetShare, password, `/user:${username}`, '/persistent:no'], { stdio: 'ignore', timeout: 5000 });
    smbSessionRegistry.commit(uncTarget, fingerprint);
    console.log(`[SMB Auth Success] ネットワークパス認証成功: ${targetShare}`);
    return { success: true };
  } catch (err) {
    console.error(`[SMB Auth Error] ネットワークパス認証失敗:`, err.message);
    return { success: false, message: `ネットワークパスの認証に失敗しました: ${targetShare}` };
  }
}

// 利用されなくなったサーバーのセッションを解放する。放置すると、フィード削除後に
// 同じサーバーを別の資格情報で使おうとした瞬間にOSレベルで1219になる。
function pruneUnusedSmbSessions(db) {
  const activeServerKeys = new Set();
  const collect = (p) => {
    const t = parseUncTarget(p);
    if (t) activeServerKeys.add(t.serverKey);
  };
  collect(getSettingRecord(db, 'import_directory')?.value || '');
  (db.schedule_feeds || []).forEach(feed => {
    if (feed?.is_active && feed?.watch_dir) collect(String(feed.watch_dir).trim());
  });
  smbSessionRegistry.prune([...activeServerKeys]).forEach(target => {
    try {
      execFileSync('net', ['use', target, '/delete', '/y'], { stdio: 'ignore', timeout: 3000 });
      console.log(`[SMB Auth] 未使用のセッションを解放しました: ${target}`);
    } catch (e) {}
  });
}

// 監視フォルダパスの決定
function resolveWatchDir() {
  const db = readDB();
  const setting = db.system_settings?.find(s => s.id === 'import_directory');
  let watchPath = setting && setting.value ? setting.value.trim() : '';
  if (!watchPath) {
    // パッケージ後のASARは読み取り専用のため、既定の監視先はuserData配下に置く。
    watchPath = path.join(app.getPath('userData'), 'import_folder');
  }

  // UNCパスの場合のみSMBネットワーク共有フォルダの認証を実行
  authenticateSMBSync(watchPath);

  if (!fs.existsSync(watchPath)) {
    try {
      fs.mkdirSync(watchPath, { recursive: true });
    } catch (err) {
      console.error(`[Watcher] フォルダの作成に失敗しました: ${watchPath}`, err);
    }
  }
  return watchPath;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'TransBoard',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: !app.isPackaged,
    }
  });

  mainWindow.setMenu(null); // Hide file menu on Windows/Linux

  if (!app.isPackaged) {
    // 開発時だけ Ctrl+Shift+I で開発者ツールを開く
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.control && input.shift && input.key === 'I') {
        mainWindow.webContents.toggleDevTools();
      }
    });
  }

  // このウィンドウは同梱したindex.htmlだけを表示する。外部ページや子ウィンドウへ
  // preload権限が引き継がれないよう、画面遷移とwindow.openを既定拒否する。
  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    try {
      const target = new URL(navigationUrl);
      target.hash = '';
      target.search = '';
      if (target.href === TRUSTED_RENDERER_URL) return;
    } catch {}
    event.preventDefault();
    console.warn('[Security] 予期しないナビゲーションを拒否しました');
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // マイク・カメラ・クリップボード等は、同梱rendererからの要求に限って許可する。
  const ALLOWED_PERMISSIONS = new Set(['media', 'clipboard-sanitized-write', 'clipboard-read', 'local-network-access']);
  mainWindow.webContents.session.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(
      webContents === mainWindow?.webContents &&
      isTrustedRendererFrame(webContents.mainFrame) &&
      ALLOWED_PERMISSIONS.has(permission)
    );
  });
  mainWindow.webContents.session.setPermissionCheckHandler((webContents, permission) => (
    webContents === mainWindow?.webContents &&
    isTrustedRendererFrame(webContents.mainFrame) &&
    ALLOWED_PERMISSIONS.has(permission)
  ));

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('close', (event) => {
    let shareMode = 'client';
    try {
      shareMode = normalizeShareMode(getSettingRecord(readDB(), 'share_mode')?.value);
    } catch (err) {
      // DB障害時にcloseイベント自体を失敗させず、安全に終了させる。
      console.error('[App] 終了時の設定読み込みに失敗しました:', err);
      isQuitting = true;
    }
    if (!isQuitting && shareMode === 'parent') {
      event.preventDefault();
      mainWindow.hide();
      if (tray) {
        tray.displayBalloon?.({
          title: 'TransBoard',
          content: '親機サーバーはバックグラウンドで稼働中です。',
        });
      }
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.on('enter-full-screen', () => {
    mainWindow.webContents.send('fullscreen-changed', true);
  });
  mainWindow.on('leave-full-screen', () => {
    mainWindow.webContents.send('fullscreen-changed', false);
  });

  console.log(`[DB] ローカルデータベースファイルの場所: ${DB_FILE}`);
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray) return;
  const iconPath = fs.existsSync(path.join(__dirname, 'build', 'icon.ico'))
    ? path.join(__dirname, 'build', 'icon.ico')
    : path.join(__dirname, 'build', 'icon.png');
  tray = new Tray(iconPath);
  tray.setToolTip('TransBoard 親機サーバー');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'TransBoardを開く', click: showMainWindow },
    { type: 'separator' },
    {
      label: '終了',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]));
  tray.on('double-click', showMainWindow);
}

let currentIntervalTimer = null;
let patientScheduleJob = null;
let scheduleFeedJobs = [];

// インポート実行のトリガー設定（監視・定期タイマー）
function setupImportTrigger() {
  const db = readDB();
  const schedule = getJsonSetting(db, 'import_schedule', { mode: 'interval', intervalMin: 10 });
  if (patientScheduleJob) { patientScheduleJob.stop(); patientScheduleJob = null; }

  // 既存の監視・タイマーをクリア
  if (currentWatcher) {
    console.log(`[Watcher] 既存のフォルダ監視を停止します: ${currentWatchDir}`);
    currentWatcher.close();
    currentWatcher = null;
  }
  if (currentIntervalTimer) {
    console.log(`[Watcher] 既存の定期実行タイマーを停止します`);
    clearInterval(currentIntervalTimer);
    currentIntervalTimer = null;
  }

  // 取り込みは親機だけが行う。import_directoryは共有DBにあるため、ガードが無いと
  // 全子機が親機と同じフォルダを監視し、取り込み後のアーカイブ/削除
  // (archiveFile)でソースCSVを先に消してしまい、親機が取り込めなくなる。
  // 停止処理のあとに置くことで、親機→子機へ切り替えた直後の呼び出しでも
  // 既存の監視を確実に止めてから抜ける。
  if (isClientTerminal(db)) {
    console.log('[Watcher] 子機のため取り込み監視は開始しません');
    return;
  }

  const connectionType = getSettingRecord(db, 'import_connection_type')?.value || 'csv';
  if (connectionType === 'none') return;
  if (connectionType === 'odbc') {
    try {
      patientScheduleJob = createJobScheduler(schedule.mode === 'realtime' ? {mode:'interval',intervalMin:10} : schedule,
        () => runOdbcSyncOnParent({ connectionString: getSettingRecord(readDB(), 'odbc_connection_string')?.value || '', sqlQuery: getSettingRecord(readDB(), 'odbc_sql_query')?.value || '' }));
    } catch (error) { console.error('[Scheduler]', error.message); }
    return;
  }
  const watchPath = resolveWatchDir();
  currentWatchDir = watchPath;
  try { patientScheduleJob = createJobScheduler(schedule, () => scanAndImportFolder(currentWatchDir)); }
  catch (error) { console.error('[Scheduler]', error.message); return; }

  if (schedule.mode === 'realtime') {
    console.log(`[Watcher] リアルタイム監視を開始します: ${currentWatchDir}`);
    currentWatcher = chokidar.watch(currentWatchDir, {
      ignored: isIgnoredWatchPath,
      depth: 0,
      persistent: true,
      awaitWriteFinish: {
        stabilityThreshold: 1000,
        pollInterval: 100
      }
    });

    const onPatientFile = (filePath) => {
      if (path.extname(filePath).toLowerCase() === '.csv') {
        console.log(`[Watcher] CSV追加検知: ${filePath}`);
        importCSV(filePath).catch(err => console.error(`[Watcher] CSV取り込みエラー: ${filePath}`, err));
      }
    };
    currentWatcher.on('add', onPatientFile);
    currentWatcher.on('change', onPatientFile);
    // chokidarはリスナー無しの'error'イベントで例外を投げ、Electronの
    // メインプロセスごとクラッシュさせる(EMFILE・共有フォルダの瞬断・
    // 権限変更等で発生しうる)。ログに残すだけに留め、プロセスは維持する。
    currentWatcher.on('error', (err) => {
      console.error(`[Watcher] フォルダ監視エラー: ${currentWatchDir}`, err);
    });
  }
}

// フォルダ内にあるCSVをすべてスキャンしてインポート
async function scanAndImportFolder(watchPath) {
  if (!fs.existsSync(watchPath)) return;
  const files = await fs.promises.readdir(watchPath);
  {
    await Promise.all(files.map(file => {
      const filePath = path.join(watchPath, file);
      try {
        if (fs.statSync(filePath).isFile() && path.extname(file).toLowerCase() === '.csv') {
          console.log(`[Scheduler] CSVファイルスキャン検出: ${filePath}`);
          return importCSV(filePath).catch(err => console.error(`[Scheduler] CSV取り込みエラー: ${filePath}`, err));
        }
      } catch (statErr) {
        console.warn(`[Scheduler] ファイル取得スキップ (削除済みの可能性): ${file}`);
      }
    }));
  }
}

// ============================================================
// 汎用スケジュール取り込み（schedule_feeds / schedule_items）
// ============================================================

let scheduleFeedWatchers = [];
let scheduleFeedTimers = [];
let scheduleFeedRetryTimer = null;
// リアルタイム監視(chokidarの'add')でフィード単位にデバウンスするためのタイマー。
// feed.id -> setTimeoutハンドル
let scheduleFeedRealtimeDebounceTimers = new Map();
// 起動時に既存CSVが複数見つかった場合や、運用者が複数ファイルをまとめて
// 投入した場合でも、addイベントが出揃ってから1回のフォルダ走査でまとめて
// 取り込むための待機時間
const SCHEDULE_FEED_REALTIME_DEBOUNCE_MS = 1500;

function setupScheduleFeedTriggers() {
  if (scheduleFeedRetryTimer) {
    clearTimeout(scheduleFeedRetryTimer);
    scheduleFeedRetryTimer = null;
  }
  scheduleFeedJobs.forEach(job => job.stop());
  scheduleFeedJobs = [];
  // 既存の監視・タイマーをすべて停止
  scheduleFeedWatchers.forEach(w => { try { w.close(); } catch (e) {} });
  scheduleFeedWatchers = [];
  scheduleFeedTimers.forEach(t => clearInterval(t));
  scheduleFeedTimers = [];
  scheduleFeedRealtimeDebounceTimers.forEach(t => clearTimeout(t));
  scheduleFeedRealtimeDebounceTimers = new Map();

  const db = readDB();

  // 取り込みは親機だけが行う。schedule_feedsは共有DBにあるため、ガードが無いと
  // 全子機が親機と同じフォルダを監視し、取り込み後のアーカイブ/削除
  // (archiveScheduleFeedFile)でソースCSVを先に消してしまう。
  // 既存の監視・タイマーを停止したあとに置く（上部の停止処理を参照）。
  if (isClientTerminal(db)) {
    console.log('[ScheduleFeed] 子機のためスケジュール監視は開始しません');
    return;
  }

  const feeds = (db.schedule_feeds || []).filter(f => f.is_active && f.watch_dir);
  let retryRequired = false;

  // 使われなくなったサーバーのセッションを先に解放する
  pruneUnusedSmbSessions(db);

  // パス1: 先に全フィードの認証を済ませる。認証と監視作成を1ループで混ぜると、
  // 後続フィードの net use がすでに稼働中のwatcherの共有を切りうるため分ける。
  smbAuthWarnings = [];
  feeds.forEach(feed => {
    const watchDir = feed.watch_dir.trim();
    if (!watchDir.startsWith('\\\\')) return;
    const result = authenticateSMBSync(watchDir, readFeedSmbCredentials(db, feed));
    if (result && result.success === false) {
      smbAuthWarnings.push({ feedId: feed.id, feedName: feed.name || '', message: result.message });
    }
  });

  // パス2: 監視・タイマーを作成する
  feeds.forEach(feed => {
    const watchDir = feed.watch_dir.trim();
    if (!fs.existsSync(watchDir)) {
      retryRequired = true;
      console.warn(`[ScheduleFeed] 監視フォルダが見つかりません。30秒後に再確認します: ${watchDir}`);
      return;
    }

    const schedule = feed.schedule || { mode: 'realtime' };
    let scheduledJob;
    try {
      scheduledJob = createJobScheduler(schedule, () => scanAndImportScheduleFolder(watchDir, feed));
      scheduleFeedJobs.push(scheduledJob);
    } catch (error) { console.error('[ScheduleFeed]', error.message); return; }


    if (schedule.mode === 'realtime') {
      const watcher = chokidar.watch(watchDir, {
        ignored: isIgnoredWatchPath,
        depth: 0,
        persistent: true,
        awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 100 }
      });
      const onScheduleFile = filePath => {
        if (path.extname(filePath).toLowerCase() !== '.csv') return;
        // 同じ監視フォルダに複数のCSVが立て続けに現れた場合(アプリ起動時に既存の
        // 複数CSVをまとめて検出した場合、運用者が複数ファイルを同時に投入した場合等)、
        // ファイル1件ごとにcommitScheduleFeedImport()を呼ぶと、それぞれの呼び出しが
        // 「このフィードの既存アイテムを全削除してから今回のファイル分だけ追加」する
        // ため、後から処理されたファイルが先に処理されたファイル分の予定を消してしまう。
        // フィード単位でaddイベントをデバウンスし、一定時間イベントが来なくなってから
        // フォルダ全体をscanAndImportScheduleFolder()でまとめて1回だけ取り込む
        // (フォルダ走査経路がすでに使っている、複数CSVをまとめてコミットする対策を
        // リアルタイム経路にも適用する)
        const existingTimer = scheduleFeedRealtimeDebounceTimers.get(feed.id);
        if (existingTimer) clearTimeout(existingTimer);
        const debounceTimer = setTimeout(() => {
          scheduleFeedRealtimeDebounceTimers.delete(feed.id);
          scheduledJob.trigger();
        }, SCHEDULE_FEED_REALTIME_DEBOUNCE_MS);
        scheduleFeedRealtimeDebounceTimers.set(feed.id, debounceTimer);
      };
      watcher.on('add', onScheduleFile);
      watcher.on('change', onScheduleFile);
      // chokidarはリスナー無しの'error'イベントで例外を投げ、Electronの
      // メインプロセスごとクラッシュさせる(共有フォルダの瞬断・権限変更等で
      // 発生しうる)。ログに残すだけに留め、他フィードの監視を巻き込まない。
      watcher.on('error', (err) => {
        console.error(`[ScheduleFeed] フォルダ監視エラー: ${watchDir}`, err);
      });
      scheduleFeedWatchers.push(watcher);
    }
  });

  console.log(`[ScheduleFeed] ${feeds.length}件のスケジュールフィード監視を設定しました`);
  if (retryRequired) {
    scheduleFeedRetryTimer = setTimeout(() => {
      scheduleFeedRetryTimer = null;
      setupScheduleFeedTriggers();
    }, 30000);
  }
}

// 手動取り込みAPI(triggerScheduleFeedImportOnParent)がフォルダ内のCSV全件の
// 取り込み完了を待ってから結果を返せるよう、Promiseを返す。同期例外はここで
// 全てcatchし、setInterval等のfire-and-forgetな呼び出し元でも安全に使える
async function scanAndImportScheduleFolder(watchDir, feed, { force = false } = {}) {
  const feedSignature = fingerprint('', feed);
  // UNC監視先はセッションが切れていることがあるため都度確認する
  // （同一資格情報で接続済みならレジストリがskipするので実質無コスト）
  if (String(watchDir || '').startsWith('\\\\')) {
    authenticateSMBSync(watchDir, readFeedSmbCredentials(readDB(), feed));
  }
  if (!fs.existsSync(watchDir)) return { success: false, importedCount: 0, message: '監視フォルダが存在しません' };
  let files;
  try {
    files = await fs.promises.readdir(watchDir);
  } catch (e) {
    return { success: false, importedCount: 0, message: e.message };
  }

  // 以前はここでファイル単位のtry/catchが例外を完全に握りつぶしており、
  // 権限エラーやレース状態(スキャン中に他プロセスが削除した等)でファイルを
  // 確認できなかったことがログにも結果にも一切残らなかった。記録した上で
  // 他のファイルの処理は継続する
  const csvFiles = [];
  const fileErrors = [];
  for (const file of files) {
    try {
      const filePath = path.join(watchDir, file);
      if (fs.statSync(filePath).isFile() && path.extname(file).toLowerCase() === '.csv') {
        csvFiles.push(filePath);
      }
    } catch (e) {
      fileErrors.push(`${file}: ${e.message}`);
      console.warn(`[ScheduleFeed] "${feed.name}" ファイル確認エラー: ${file}: ${e.message}`);
    }
  }

  let parsedFiles = [];
  for (const filePath of csvFiles) {
    const parsed = await parseScheduleFeedCsvFile(filePath, feed);
    parsedFiles.push({ filePath, ...parsed, receiptKey: fingerprint(path.resolve(filePath).toLowerCase(), feed.id),
      digest: parsed.contentHash ? fingerprint(parsed.contentHash, feed) : null });
    if (!parsed.success) {
      fileErrors.push(`${path.basename(filePath)}: ${parsed.message}`);
      console.warn(`[ScheduleFeed] "${feed.name}" 取り込みエラー: ${path.basename(filePath)}: ${parsed.message}`);
    }
  }

  // このフィードの既存アイテムは、フォルダ内の全CSVをまとめて1回だけ置換する。
  // 以前はファイルごとに個別へ置換していたため、同じフォルダに複数のCSVが
  // あると後続ファイルの書き込みで先行ファイル分が消えてしまい、
  // 取り込み件数の集計(全ファイルの合計)とDBの実際の中身(最後のファイル分のみ)
  // が食い違っていた
  // An entire unchanged batch needs one receipt even if it has >512 files.
  const receiptDb = readDB();
  const currentFeed = (receiptDb.schedule_feeds || []).find(f => f.id === feed.id);
  if (isClientTerminal(receiptDb) || !currentFeed || fingerprint('', currentFeed) !== feedSignature) {
    return { success: false, importedCount: 0, message: '取り込み設定が変更されたため中止しました。既存予定と原本を保持しました。' };
  }
  const policy = feed.retention_policy || {action:'archive'};
  const batchKey = fingerprint(path.resolve(watchDir).toLowerCase(), `schedule-batch:${feed.id}`);
  const batchDigest = fingerprint('', {feed, files:parsedFiles.map(p => [p.receiptKey,p.digest]).sort((a,b) => a[0].localeCompare(b[0]))});
  const manifest = new Map(readScheduleManifest(receiptDb, feed.id, feedSignature).map(p => [p.key,p.digest]));
  const known = p => manifest.get(p.receiptKey) === p.digest;
  const remainingCleanup = [];
  const validBatch = !fileErrors.length && parsedFiles.length && parsedFiles.every(p => p.success && !p.invalidRowCount);
  const cleanupWarnings = [];
  const retryCleanup = files => {
    for (const p of files) {
      const result = archiveScheduleFeedFile(p.filePath, feed, policy, p.contentHash);
      if (!result.success) { cleanupWarnings.push(result.message); remainingCleanup.push(p); }
    }
  };
  if (!force && validBatch) {
    if (hasReceipt(receiptDb, batchKey, batchDigest) || (policy.action !== 'skip' && parsedFiles.every(known))) {
      retryCleanup(parsedFiles);
      if (policy.action !== 'skip' && manifest.size) {
        const progress = readDB();
        const before = JSON.stringify(progress.schedule_import_manifests);
        if (!recordScheduleManifest(progress, feed.id, feedSignature, remainingCleanup) ||
          (before !== JSON.stringify(progress.schedule_import_manifests) && !writeDB(progress))) {
          cleanupWarnings.push('原本の後処理記録を更新できませんでした');
        }
      }
      return { success: true, importedCount: 0, skipped: true, message: cleanupWarnings.join(' / ') || null };
    }
    // Pending cleanup belongs to an earlier export, not the fresh snapshot.
    if (policy.action !== 'skip') {
      retryCleanup(parsedFiles.filter(known));
      parsedFiles = parsedFiles.filter(p => !known(p));
    }
  }
  if (validBatch && parsedFiles.length) {
    parsedFiles[0].batchReceipt = {key:batchKey,digest:batchDigest};
    // Include old originals which still need cleanup, even when they are not
    // part of this new snapshot. Their provenance must survive receipt eviction.
    if (policy.action !== 'skip') parsedFiles[0].cleanupManifest = {
      signature:feedSignature,
      files:remainingCleanup,
    };
  }
  // A full replacement is safe only when the entire directory was readable.
  const result = fileErrors.length
    ? { success: false, importedCount: 0, message: '全件の検証に失敗したため、既存予定と原本を保持しました。' }
    : commitScheduleFeedImport(feed, parsedFiles);
  const overallSuccess = result.success && fileErrors.length === 0;
  // アーカイブ/削除の失敗(result.archiveWarning)は予定の保存自体には
  // 影響しないため overallSuccess は変えないが、「保存はできたが元CSVの
  // 後処理には失敗した」という部分成功の事実はメッセージに含めて呼び出し元
  // (通知・手動取り込みAPIの戻り値)へ伝える
  const notices = [];
  if (fileErrors.length > 0) notices.push(`${fileErrors.length}件のファイルでエラー: ${fileErrors.join('; ')}`);
  if (result.archiveWarning) notices.push(result.archiveWarning);
  notices.push(...cleanupWarnings);
  const combinedMessage = notices.length > 0
    ? [result.message, ...notices].filter(Boolean).join(' / ')
    : result.message;

  if (csvFiles.length > 0 || fileErrors.length > 0) {
    const fileName = csvFiles.length === 1 ? path.basename(csvFiles[0]) : `${csvFiles.length}件のファイル`;
    notifyScheduleImported(feed, fileName, { success: overallSuccess, count: result.importedCount, message: combinedMessage });
  }

  if (!overallSuccess) {
    return { success: false, importedCount: result.importedCount, message: combinedMessage || '取り込みに失敗したファイルがあります' };
  }
  return { success: true, importedCount: result.importedCount, message: combinedMessage || null };
}

function parseScheduleFeedCsvFile(filePath, feed) {
  return new Promise(resolve => {
    try {
      assertCsvFileSize(filePath);
      const buffer = fs.readFileSync(filePath);
      const { text: decodedText, encoding } = decodeScheduleCsvBuffer(buffer, feed.encoding);

      const mapping = feed.mapping || {};
      const rows = [];
      const parser = csv();
      parser.on('data', row => {
        if (rows.length >= MAX_CSV_ROWS) {
          parser.destroy(new Error(`CSVの行数が上限${MAX_CSV_ROWS}件を超えています`));
          return;
        }
        rows.push(row);
      });
      Readable.from([decodedText])
        .pipe(parser)
        .on('end', () => {
          const items = [];
          rows.forEach(row => {
            const dateVal = mapping.col_date ? row[mapping.col_date] : null;
            const timeVal = mapping.col_time ? row[mapping.col_time] : null;
            const dtVal = mapping.col_datetime ? row[mapping.col_datetime] : null;

            const startMs = parseScheduleDatetimeMs(dtVal || dateVal, dtVal ? null : timeVal, mapping.date_format);
            if (!startMs) return;

            const title = mapping.col_title ? (row[mapping.col_title] || '') : '';
            const identifier = mapping.col_id ? (row[mapping.col_id] || '') : '';
            const durationMin = mapping.col_duration_min ? parseInt(row[mapping.col_duration_min]) || null : null;
            // 時刻列が無い/空のCSV行はparseScheduleDatetimeMs内で00:00として
            // デフォルト処理されるため、start_msだけでは「実際に0:00の予定」と
            // 「時刻情報が無い」を区別できない。ここで元の文字列に実際に時刻表記
            // (SCHEDULE_TIME_RE_SRC)が含まれていたかを見て、has_timeとして残す
            const timeSource = dtVal || timeVal;
            const hasTime = !!timeSource && new RegExp(SCHEDULE_TIME_RE_SRC).test(String(timeSource));

            // 複数ファイル分をまとめて挿入することがあるため、ファイル名も含めて
            // ID衝突を避ける(同じstart_msの行が別ファイルにもあり得るため)
            items.push({
              id: `sched-${feed.id}-${startMs}-${items.length}-${path.basename(filePath)}`,
              feed_id: feed.id,
              feed_name: feed.name || '取り込みスケジュール',
              color: feed.color || '#7c3aed',
              ward_ids: feed.ward_ids || [], // 空配列 = 全病棟
              title,
              identifier,
              start_ms: startMs,
              has_time: hasTime,
              duration_min: durationMin,
              raw: row,
              imported_at: Date.now()
            });
          });
          resolve({ success: true, items, rowCount: rows.length, contentHash: crypto.createHash('sha256').update(buffer).digest('hex'), invalidRowCount: rows.length - items.length, message: null, encoding });
        })
        .on('error', err => {
          console.error(`[ScheduleFeed] "${feed.name}" パースエラー: ${path.basename(filePath)}:`, err);
          resolve({ success: false, items: [], rowCount: 0, message: err.message, encoding });
        });
    } catch (err) {
      console.error(`[ScheduleFeed] "${feed.name}" 読み込みエラー: ${path.basename(filePath)}:`, err);
      resolve({ success: false, items: [], rowCount: 0, message: err.message, encoding: null });
    }
  });
}

// parseScheduleFeedCsvFileの結果1件以上をまとめて1回のDB書き込みで反映する。
// scanAndImportScheduleFolder(フォルダ走査・リアルタイム監視のいずれも、
// 最終的にこの関数を通ってフォルダ内の全CSVをまとめて渡す)から使う。
// 以前はファイルごとに個別へ「このフィードの既存アイテムを全削除してから再挿入」
// していたため、同じフォルダに複数のCSVがあると後続ファイルの書き込みで
// 先行ファイル分が消えてしまい、取り込み件数の集計とDBの実際の中身が
// 食い違うバグがあった。既存アイテムの置換は、渡された全ファイル分をまとめて
// 1回だけ行う
function commitScheduleFeedImport(feed, parsedFiles) {
  if (parsedFiles.some(p => !p.success || p.invalidRowCount > 0)) {
    return { success: false, importedCount: 0, message: '読み込みまたは日時の検証に失敗したため、既存予定と原本を保持しました。' };
  }
  const succeeded = parsedFiles.filter(p => p.success);
  const totalRowCount = succeeded.reduce((sum, p) => sum + p.rowCount, 0);
  const allItems = succeeded.flatMap(p => p.items);
  if (succeeded.length && totalRowCount === 0) {
    return {success:false,importedCount:0,message:'CSVが空のため、既存予定と原本を保持しました。'};
  }

  // 行はあるのに日時を1件も解釈できなかった場合、列マッピングの誤りやCSV形式の
  // 変更である可能性が高い。このまま進めるとそのフィードの予定が全て消えるため、
  // 既存アイテムには触れずに中止する（患者CSV取り込み側の空振りガードと同じ方針）
  if (totalRowCount > 0 && allItems.length === 0) {
    const message = `${totalRowCount}行すべてで日時を解釈できなかったため、取り込みを中止しました。日付・時刻の列マッピングを確認してください。`;
    console.warn(`[ScheduleFeed] "${feed.name}" ${message}`);
    return { success: false, importedCount: 0, message };
  }

  if (succeeded.length === 0) return { success: true, importedCount: 0, message: null };

  const db = readDB();
  if (succeeded[0]?.cleanupManifest) {
    const {signature,files} = succeeded[0].cleanupManifest;
    const combined = new Map([...files,...succeeded].map(p => [p.receiptKey,p]));
    if (!recordScheduleManifest(db, feed.id, signature, [...combined.values()])) {
      return {success:false,importedCount:0,message:'原本の処理記録が上限5000件を超えるため中止しました。取り込みフォルダを整理してください。'};
    }
  }
  if (!db.schedule_items) db.schedule_items = [];
  db.schedule_items = db.schedule_items.filter(x => x.feed_id !== feed.id);
  db.schedule_items.push(...allItems);

  if (succeeded[0]?.batchReceipt) recordReceipt(db, succeeded[0].batchReceipt.key, succeeded[0].batchReceipt.digest);
  const saved = writeDB(db);
  if (!saved) {
    const message = 'スケジュールの保存に失敗しました。ディスク容量や書き込み権限を確認してください。';
    console.error(`[ScheduleFeed] "${feed.name}" ${message}`);
    return { success: false, importedCount: 0, message };
  }

  const policy = feed.retention_policy || { action: 'archive' };
  // DB反映(予定の保存)自体はここまでで既に成功している。以降のアーカイブ/
  // 削除に失敗しても、それだけを理由に取り込み全体を失敗として報告しない
  // (成功したはずの予定保存を「失敗」と偽ることになるため)。ただし、
  // 失敗した事実は警告としてまとめ、呼び出し元がログ・通知・手動取り込み
  // APIの戻り値へ「部分成功」として反映できるようにする
  const archiveFailures = [];
  const pendingOriginals = [...(succeeded[0]?.cleanupManifest?.files || [])];
  succeeded.forEach(p => {
    const archiveResult = archiveScheduleFeedFile(p.filePath, feed, policy, p.contentHash);
    if (archiveResult && archiveResult.success === false) {
      archiveFailures.push(archiveResult.message);
      pendingOriginals.push(p);
    }
  });
  if (succeeded[0]?.cleanupManifest) {
    const latest = readDB();
    if (!recordScheduleManifest(latest, feed.id, succeeded[0].cleanupManifest.signature, pendingOriginals) || !writeDB(latest)) {
      archiveFailures.push('原本の後処理記録を更新できませんでした。保存前の記録を保持します。');
    }
  }
  const archiveWarning = archiveFailures.length > 0
    ? `予定の保存には成功しましたが、元CSVの${policy.action === 'delete' ? '削除' : 'アーカイブ移動'}に失敗しました: ${archiveFailures.join('; ')}`
    : null;
  if (archiveWarning) console.warn(`[ScheduleFeed] "${feed.name}" ${archiveWarning}`);

  return { success: true, importedCount: allItems.length, message: null, archiveWarning };
}

function notifyScheduleImported(feed, fileName, { success, count, message }) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('schedule-imported', {
    success,
    feedId: feed.id,
    feedName: feed.name,
    fileName,
    count,
    message: message || null,
  });
}

// 取り込み済みCSVの削除・アーカイブ移動を行う。DB反映は既に完了済みの前提で
// 呼ばれるため、この関数の失敗は「予定の保存自体」には影響しない。しかし
// 以前は unlinkSync/mkdirSync/renameSync の例外をすべて無条件で握りつぶして
// おり、共有フォルダが読み取り専用等の理由でこの後処理に失敗しても、UIには
// 取り込み成功としか表示されず、元CSVが監視フォルダに残り続けて
// インターバル/時刻指定モードで同じCSVを繰り返し取り込んでしまっていた。
// 呼び出し元がログ・通知・手動取り込みAPIの戻り値へ反映できるよう、
// 成否をそのまま返す
function archiveScheduleFeedFile(filePath, feed, policy, expectedHash = null) {
  const baseName = path.basename(filePath);
  if (policy.action === 'skip') return { success: true, message: null };
  if (expectedHash) {
    try {
      assertCsvFileSize(filePath);
      if (crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex') !== expectedHash) {
        return { success: false, message: `${baseName}が処理中に変更されたため、原本を残しました` };
      }
    } catch (error) { return { success: false, message: `${baseName}の原本確認に失敗しました: ${error.message}` }; }
  }
  if (policy.action === 'delete') {
    try {
      fs.unlinkSync(filePath);
      return { success: true, message: null };
    } catch (e) {
      const message = `${baseName}の削除に失敗しました: ${e.message}`;
      console.error(`[ScheduleFeed] "${feed.name}" ${message}`);
      return { success: false, message };
    }
  }
  // archive
  const archiveDir = getArchiveDirectory(path.dirname(filePath), feed);
  try {
    fs.mkdirSync(archiveDir, { recursive: true });
  } catch (e) {
    const message = `${baseName}のアーカイブフォルダ作成に失敗しました: ${e.message}`;
    console.error(`[ScheduleFeed] "${feed.name}" ${message}`);
    return { success: false, message };
  }
  const ext = path.extname(baseName);
  const stem = path.basename(baseName, ext);
  let destPath = path.join(archiveDir, baseName);
  if (fs.existsSync(destPath)) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    destPath = path.join(archiveDir, `${stem}_${ts}${ext}`);
    let suffix = 1;
    while (fs.existsSync(destPath)) destPath = path.join(archiveDir, `${stem}_${ts}_${suffix++}${ext}`);
  }
  try {
    // Start retention at successful processing, even for an old source CSV.
    // If timestamps cannot be set, keep the original rather than archive a
    // file which the next cleanup could immediately delete.
    const archivedAt = new Date();
    fs.utimesSync(filePath, archivedAt, archivedAt);
    fs.renameSync(filePath, destPath);
    return { success: true, message: null };
  } catch (e) {
    const message = `${baseName}のアーカイブへの移動に失敗しました: ${e.message}`;
    console.error(`[ScheduleFeed] "${feed.name}" ${message}`);
    return { success: false, message };
  }
}

// UTF-8 のバイナリパターン検証（日本語対応）
function isUtf8(buf) {
  let i = 0;
  while (i < buf.length) {
    if (buf[i] <= 0x7F) { // 0xxxxxxx
      i += 1;
    } else if ((buf[i] & 0xE0) === 0xC0) { // 110xxxxx 10xxxxxx
      if (i + 1 >= buf.length || (buf[i + 1] & 0xC0) !== 0x80) return false;
      i += 2;
    } else if ((buf[i] & 0xF0) === 0xE0) { // 1110xxxx 10xxxxxx 10xxxxxx
      if (i + 2 >= buf.length || (buf[i + 1] & 0xC0) !== 0x80 || (buf[i + 2] & 0xC0) !== 0x80) return false;
      i += 3;
    } else if ((buf[i] & 0xF8) === 0xF0) { // 11110xxx 10xxxxxx 10xxxxxx 10xxxxxx
      if (i + 3 >= buf.length || (buf[i + 1] & 0xC0) !== 0x80 || (buf[i + 2] & 0xC0) !== 0x80 || (buf[i + 3] & 0xC0) !== 0x80) return false;
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

function registerImportJob(filePath) {
  for (const job of pendingImportJobs.values()) {
    if (job.filePath === filePath) {
      console.warn(`[Watcher] 同じCSVの取り込みが進行中のため重複実行を抑止しました: ${filePath}`);
      return null;
    }
  }
  const importId = `import-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
  pendingImportJobs.set(importId, { filePath });
  return importId;
}

// CSV and ODBC share one parent-side commit queue. Rendering is notification only.
let patientImportQueue = Promise.resolve();
function commitPatientRows(rows, fileName = 'ODBC同期', { expectedSignature = getPatientImportSignature(readDB()), patientImportReceipt } = {}) {
  const work = patientImportQueue.catch(() => {}).then(async () => {
    try {
      const db = readDB();
      if (isClientTerminal(db)) throw Error('患者取込は親機でのみ実行できます');
      if (expectedSignature !== getPatientImportSignature(db)) throw Error('取り込み設定が変更されたため中止しました。原本を残します');
      const plan = planPatientImport(rows, db);
      if (plan.updates.length || patientImportReceipt) {
        const saved = await processDbRequest('PATCH', 'tables/beds/bulk', JSON.stringify(plan.updates), false, null,
          patientImportReceipt ? { patientImportReceipt: { ...patientImportReceipt, held: Boolean(plan.heldBeds?.length) } } : {});
        if (!saved?.success) throw Error(saved?.message || '患者情報を保存できませんでした');
      }
      const result = { success: true, count: plan.importedCount, clearCount: plan.clearCount,
        heldBeds: plan.heldBeds, duplicateCount: plan.duplicateCount, heldCount: plan.heldCount,
        skipCount: plan.skipCount, overwrittenActiveBeds: plan.overwrittenActiveBeds,
        warning: plan.warning || '' };
      // A log failure must not claim that the already committed patient update failed.
      try {
        const logResult = await processDbRequest('POST', 'tables/import_logs', JSON.stringify({
          id: `log-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`, timestamp: Date.now(), fileName,
          status: plan.skipCount || plan.warning ? 'warning' : 'success',
          message: `${plan.importedCount}件更新、${plan.clearCount}件空床化、${plan.skipCount}件スキップ${plan.warning ? '。' + plan.warning : ''}`,
        }));
        if (logResult?.success === false) throw Error(logResult.message || '履歴の保存に失敗しました');
      } catch (error) { result.warning = [result.warning, '取込履歴を保存できませんでした: ' + error.message].filter(Boolean).join(' '); }
      return result;
    } catch (error) { return { success: false, message: error.message }; }
  });
  patientImportQueue = work;
  return work;
}

function getPatientImportSignature(db) {
  return fingerprint('', {
    mapping: getJsonSetting(db, 'import_mapping', {}),
    policy: getJsonSetting(db, 'import_retention_policy', {}),
    admission: getSettingRecord(db, 'admission_mode')?.value || 'csv',
    connection: getSettingRecord(db, 'import_connection_type')?.value || 'csv',
    directory: getSettingRecord(db, 'import_directory')?.value || '',
    odbc: [getSettingRecord(db, 'odbc_connection_string')?.value || '', getSettingRecord(db, 'odbc_sql_query')?.value || ''],
    beds: (db.beds || []).map(b => [b.id, b.ward_id, b.bed_number, b.room_code, b.room_number, b.bed_code]),
  });
}

async function importCSV(filePath, { force = false } = {}) {
  const importId = registerImportJob(filePath);
  if (!importId) return { success: false, message: '同じCSVを処理中です' };
  try {
    const dbAtStart = readDB();
    if (isClientTerminal(dbAtStart)) throw Error('患者取込は親機でのみ実行できます');
    assertCsvFileSize(filePath);
    const buffer = await fs.promises.readFile(filePath);
    const current = readDB();
    if (isClientTerminal(current) || getPatientImportSignature(current) !== getPatientImportSignature(dbAtStart)) {
      throw Error('取り込み設定が変更されたため中止しました。原本を残します');
    }
    const digest = fingerprint(buffer, getPatientImportSignature(dbAtStart));
    const receiptKey = fingerprint(path.resolve(filePath).toLowerCase(), 'patient');
    const policy = getJsonSetting(dbAtStart, 'import_retention_policy', { action: 'archive' });
    const importSignature = getPatientImportSignature(dbAtStart);
    const folderKey = fingerprint(path.resolve(path.dirname(filePath)).toLowerCase(), 'patient-folder');
    const durableReceipt = readPatientManifest(dbAtStart, folderKey, importSignature)
      .some(item => item.key === receiptKey && item.digest === digest);
    if (!force && (hasReceipt(dbAtStart, receiptKey, digest) || (policy.action === 'skip' && durableReceipt))) {
      if (policy.action === 'skip') return { success: true, count: 0, skipped: true };
      const held = dbAtStart.import_receipts?.some(r => r.key === receiptKey && r.digest === digest && r.held);
      const cleanup = archiveScheduleFeedFile(filePath, { name: '患者取込' },
        held && policy.action === 'delete' ? { ...policy, action: 'archive' } : policy,
        crypto.createHash('sha256').update(buffer).digest('hex'));
      return { success: true, count: 0, skipped: true, warning: cleanup.success ? '' : cleanup.message };
    }
    const mapping = getJsonSetting(dbAtStart, 'import_mapping', {});
    const encoding = isUtf8(buffer) ? 'utf-8' : (mapping.encoding || 'shift-jis');
    const decodedText = new TextDecoder(encoding).decode(buffer);
    const rows = await new Promise((resolve, reject) => {
      const results = [], parser = csv({ strict: true });
      parser.on('data', row => {
        if (results.length >= MAX_CSV_ROWS) parser.destroy(Error(`CSVの行数が上限${MAX_CSV_ROWS}件を超えています`));
        else results.push(row);
      });
      parser.on('end', () => resolve(results));
      parser.on('error', reject);
      Readable.from([decodedText]).pipe(parser);
    });
    const result = await commitPatientRows(rows, path.basename(filePath), {
      expectedSignature: importSignature,
      patientImportReceipt: { key: receiptKey, digest, folderKey, signature: importSignature, skip: policy.action === 'skip' },
    });
    if (!result.success) throw Error(result.message);
    const dbAfterCommit = readDB();
    if (isClientTerminal(dbAfterCommit) || getPatientImportSignature(dbAfterCommit) !== importSignature) {
      result.warning = [result.warning, '保存後に設定が変更されたため、原本を残しました'].filter(Boolean).join(' ');
      return result;
    }
    // Only a successful DB commit permits original-file cleanup.
    const cleanupPolicy = (result.heldCount || result.duplicateCount) && policy.action === 'delete'
      ? { ...policy, action: 'archive' } : policy;
    const archived = archiveScheduleFeedFile(filePath, { name: '患者取込' }, cleanupPolicy, crypto.createHash('sha256').update(buffer).digest('hex'));
    if (!archived.success) result.warning = [result.warning, archived.message].filter(Boolean).join(' ');
    mainWindow?.webContents.send('data-imported', { committed: true, fileName: path.basename(filePath), ...result });
    return result;
  } catch (error) {
    mainWindow?.webContents.send('data-import-failed', { fileName: path.basename(filePath), error: error.message });
    return { success: false, message: error.message };
  } finally {
    pendingImportJobs.delete(importId);
  }
}

// 古いアーカイブファイルを整理
function getArchiveCleanupPolicies(db) {
  const policies = new Map();
  const legacyPolicies = new Map();
  const add = (watchDir, source, policy, fallbackDays) => {
    if (!watchDir || policy.action !== 'archive') return;
    const directory = getArchiveDirectory(watchDir, source);
    const rawDays = Number(policy.retentionDays ?? fallbackDays);
    const days = Number.isInteger(rawDays) && rawDays >= 0 ? rawDays : 0;
    const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
    policies.set(key, { directory, days });
    // Older releases stored all sources directly under archive/. Their owner is
    // unknowable, so retain the former conservative longest-retention rule there.
    const legacyDirectory = path.resolve(watchDir, 'archive');
    const legacyKey = process.platform === 'win32' ? legacyDirectory.toLowerCase() : legacyDirectory;
    const previous = legacyPolicies.get(legacyKey);
    legacyPolicies.set(legacyKey, {
      directory: legacyDirectory,
      days: previous ? (!previous.days || !days ? 0 : Math.max(previous.days, days)) : days,
    });
  };
  const patientDirectory = String(getSettingRecord(db, 'import_directory')?.value || '').trim() || path.join(app.getPath('userData'), 'import_folder');
  add(patientDirectory, { name: '患者取込' }, getJsonSetting(db, 'import_retention_policy', { action: 'archive', retentionDays: '30' }), 30);
  for (const feed of db.schedule_feeds || []) {
    // Legacy schedule archives had no expiry. Preserve that until configured.
    add(feed.watch_dir, feed, feed.retention_policy || { action: 'archive' }, 0);
  }
  for (const [key, policy] of legacyPolicies) policies.set(key, policy);
  return policies;
}

let archiveCleanupPending = null;
function cleanOldArchives() {
  if (archiveCleanupPending) return archiveCleanupPending;
  archiveCleanupPending = (async () => {
    const db = readDB();
    if (isClientTerminal(db)) return;
    for (const [key, policy] of getArchiveCleanupPolicies(db)) {
      const result = await cleanArchive(policy.directory, policy.days, () => {
        const current = readDB();
        if (isClientTerminal(current)) return false;
        return getArchiveCleanupPolicies(current).get(key)?.days === policy.days;
      });
      if (result.deleted) console.log(`[Cleaner] ${policy.directory}: ${result.deleted}件の期限切れCSVを削除しました`);
      for (const message of result.errors) console.warn(`[Cleaner] ${policy.directory}: ${message}`);
    }
  })().catch(error => console.warn('[Cleaner]', error.message))
    .finally(() => { archiveCleanupPending = null; });
  return archiveCleanupPending;
}

// IPC通信で監視対象フォルダパスをフロントに返す
handleTrusted('get-watch-directory', () => {
  return currentWatchDir;
});

// 親機が既にSMB接続するよう設定されているサーバーの集合。
// 子機が指定したパスに対して親機の資格情報で net use するのは、
// 「既に設定済みのサーバーへ接続し直す」場合に限る。
function getConfiguredSmbServerKeys(db) {
  const keys = new Set();
  const collect = (p) => {
    const t = parseUncTarget(p);
    if (t) keys.add(t.serverKey);
  };
  collect(getSettingRecord(db, 'import_directory')?.value || '');
  (db.schedule_feeds || []).forEach(feed => collect(String(feed?.watch_dir || '').trim()));
  return keys;
}

function validateWatchDirectoryOnParent(newPath, { isExternal = false } = {}) {
  const resolved = newPath && newPath.trim()
    ? newPath.trim()
    : path.join(app.getPath('userData'), 'import_folder');

  // 子機からの要求で、まだ設定されていないサーバーのUNCパスが来た場合は拒否する。
  // ここを通すと、子機が指定した任意のホストへ親機が保存済みのSMB資格情報で
  // net use しに行き（authenticateSMBSync）、さらに mkdirSync まで実行してしまう。
  // 設定済みのフィード/監視先だけを触るという schedule-feed-headers と同じ方針。
  if (isExternal) {
    const target = parseUncTarget(resolved);
    if (target && !getConfiguredSmbServerKeys(readDB()).has(target.serverKey)) {
      return {
        success: false,
        message: `新しいネットワーク共有（\\\\${target.server}）の追加は親機で行ってください。`,
      };
    }
  }

  // UNCパスの場合のみSMBネットワーク共有フォルダの認証を実行
  authenticateSMBSync(resolved);

  if (!fs.existsSync(resolved)) {
    try {
      fs.mkdirSync(resolved, { recursive: true });
    } catch (err) {
      console.error(`[Watcher] フォルダの自動作成失敗:`, err);
      return { success: false, message: `監視フォルダを作成できません: ${err.message}` };
    }
  }

  try {
    if (!fs.statSync(resolved).isDirectory()) {
      return { success: false, message: '指定された監視先はフォルダではありません。' };
    }
    // 保存時点で一覧を取得できることまで確認し、「保存成功後に手動スキャンだけ失敗」
    // する状態を防ぐ。UNC切断・権限不足もここで利用者へ返す。
    fs.readdirSync(resolved);
    approvedCsvHeaderFolders.add(normalizeLocalFolderPath(resolved));
  } catch (err) {
    console.error('[Watcher] 監視フォルダを開けません:', err);
    return { success: false, message: `監視フォルダを開けません: ${err.message}` };
  }

  return { success: true, path: resolved };
}

function updateWatchDirectoryOnParent(newPath, { isExternal = false } = {}) {
  const validation = validateWatchDirectoryOnParent(newPath, { isExternal });
  if (!validation.success) return validation;
  setupImportTrigger();
  setupScheduleFeedTriggers();
  return validation;
}

// IPC通信で監視対象フォルダを動的に切り替える
handleTrusted('update-watch-directory', (event, newPath) => updateWatchDirectoryOnParent(newPath));

// 子機へ切り替えたとき、再起動を待たずに共有サーバーを閉じるためのIPC。
// あわせて取り込み監視も止める（setupImportTrigger/setupScheduleFeedTriggersは
// 子機なら停止処理だけ行って抜ける）。
handleTrusted('stop-parent-server', () => {
  const result = stopParentServer();
  setupImportTrigger();
  setupScheduleFeedTriggers();
  return result;
});

async function triggerManualImportOnParent() {
  const watchPath = resolveWatchDir();
  if (!fs.existsSync(watchPath)) {
    return { success: false, message: '監視フォルダが存在しません。' };
  }
  try {
    const files = fs.readdirSync(watchPath);
    const csvFiles = files.filter(file => {
      const filePath = path.join(watchPath, file);
      return fs.statSync(filePath).isFile() && path.extname(file).toLowerCase() === '.csv';
    });
    if (csvFiles.length === 0) {
      return { success: true, count: 0, message: '監視フォルダに未処理のCSVファイルはありません。' };
    }
    const results = await Promise.all(csvFiles.map(file => importCSV(path.join(watchPath, file), {force:true})));
    const failed = results.filter(result => !result?.success);
    return { success: failed.length === 0, count: results.filter(result => result?.success).length,
      message: failed.length ? `${failed.length}件の取込が失敗しました: ${failed[0]?.message || ''}` : `${csvFiles.length}件のCSV保存が完了しました。` };

  } catch (err) {
    console.error('[Manual Import] エラー:', err);
    return { success: false, message: err.message };
  }
}

// IPC通信で手動でのフォルダスキャン・CSV取り込みを実行する
handleTrusted('trigger-manual-import', () => triggerManualImportOnParent());

// ODBC読み取り専用安全対策: SQLクエリバリデーション
// 実装は main-modules/odbc.js。IPC登録だけここへ残す。
handleTrusted('get-odbc-tables', (event, config) => getOdbcTablesOnParent(config || {}));
handleTrusted('get-odbc-dsns', () => getOdbcDsnsOnParent());
handleTrusted('test-odbc-connection', (event, config) => testOdbcConnectionOnParent(config || {}));
handleTrusted('run-odbc-sync', (event, config) => runOdbcSyncOnParent(config || {}));
handleTrusted('preview-odbc-query', (event, config) => previewOdbcQueryOnParent(config || {}));

// IPC通信で出棟中（進行中）の移送情報をリセットする
handleTrusted('reset-database', () => {
  const db = readDB();
  
  // 進行中のステータス一覧
  const activeStatuses = ['DEPART_REGISTERED', 'MOVING', 'ARRIVED', 'IN_EXAM', 'NEARLY_DONE', 'PICKUP_REQUIRED'];
  
  if (Array.isArray(db.transfer_events)) {
    // 進行中のイベントIDを取得
    const activeEventIds = db.transfer_events
      .filter(e => activeStatuses.includes(e.current_status))
      .map(e => e.id);

    // 進行中のイベントのみを削除（完了・キャンセル済みは残す）
    db.transfer_events = db.transfer_events.filter(e => !activeStatuses.includes(e.current_status));

    // 進行中イベントに対応するステータス変更ログを削除
    if (Array.isArray(db.transfer_status_logs)) {
      db.transfer_status_logs = db.transfer_status_logs.filter(log => !activeEventIds.includes(log.transfer_event_id));
    }
  }

  // ※ 患者情報 (beds の patient_name, patient_id, is_present) は消去しません。
  // ※ 通話履歴 (calls) や 取り込み履歴 (import_logs) も消去しません。

  if (!writeDB(db)) {
    return { success: false, message: 'データベースの保存に失敗しました。ディスク容量や書き込み権限を確認してください。' };
  }
  console.log('[DB] 進行中の移送情報と関連ログをクリアしました');
  return { success: true };
});

// WebRTCシグナリング処理は、入力検証とキュー上限を含む専用サービスへ委譲する。
function processWebrtcRequest(method, urlPath, bodyStr) {
  return webrtcSignaling.handle(method, urlPath, bodyStr);
}

const ALLOWED_TABLES = new Set([
  'wards', 'beds', 'exam_rooms', 'exam_types', 'staffs',
  'pickup_assistance_types',
  'system_settings', 'transfer_events', 'transfer_status_logs',
  'calls', 'import_logs', 'schedule_feeds', 'schedule_items',
  'audit_logs', 'chat_messages', 'bed_occupancy_log',
]);

// 共有マスターは親機を唯一の書き込み元とし、更新時刻で子機同士の上書きを検知する。
const MASTER_REVISION_TABLES = new Set([
  'wards', 'beds', 'exam_rooms', 'exam_types', 'staffs', 'system_settings',
  'pickup_assistance_types',
]);

function checkMasterRevision(table, existing, payload) {
  if (!MASTER_REVISION_TABLES.has(table) || !payload || typeof payload !== 'object') return null;
  const expected = Object.prototype.hasOwnProperty.call(payload, '_expectedUpdatedAt')
    ? payload._expectedUpdatedAt
    : undefined;
  if (expected !== undefined && String(existing?.updated_at || '') !== String(expected || '')) {
    return {
      success: false,
      conflict: true,
      message: '他の端末でマスターが更新されています。最新データを取得してから再度保存してください。',
    };
  }
  return null;
}

function applyMasterRevision(table, existing, payload) {
  if (!MASTER_REVISION_TABLES.has(table) || !payload || typeof payload !== 'object') return null;
  const conflict = checkMasterRevision(table, existing, payload);
  if (conflict) return conflict;
  delete payload._expectedUpdatedAt;
  payload.updated_at = Math.max(Date.now(), Number(existing?.updated_at || 0) + 1);
  return null;
}

// UI.conversationKey(js/ui.js)と同じ組み立て規則をサーバー側でも独立に持つ。
// POST時にクライアント入力のconversation_keyを信用せず、検証済みのfrom_id/to_id
// から再計算して上書きするために使う。UI.conversationKeyの規則を変更する場合は
// 実装がズレて片方の端末にしか履歴が見えなくなるため、必ずこちらも揃えて直すこと
function chatConversationKey(idA, idB) {
  const a = String(idA || '').trim();
  const b = String(idB || '').trim();
  if (!a || !b) return '';
  return [a, b].sort().join('|');
}

function validateMasterReferences(db, table, existing, payload) {
  if (table !== 'beds' || !payload || typeof payload !== 'object') return null;
  delete payload.bed_type;
  if (Object.prototype.hasOwnProperty.call(payload, 'bed_number')) {
    const bedNumber = String(payload.bed_number || '').trim();
    if (!bedNumber) {
      return { success: false, message: '病床番号は必須です。' };
    }
    const duplicate = (db.beds || []).find(bed =>
      String(bed.id) !== String(existing?.id || '') &&
      String(bed.bed_number || '').trim().toLowerCase() === bedNumber.toLowerCase()
    );
    if (duplicate) {
      return { success: false, conflict: true, message: `病床番号が重複しています: ${bedNumber}` };
    }
  }
  if (!Object.prototype.hasOwnProperty.call(payload, 'ward_id') || !payload.ward_id) return null;
  const wardExists = (db.wards || []).some(ward => String(ward.id) === String(payload.ward_id));
  if (!wardExists) {
    return {
      success: false,
      conflict: true,
      message: '指定された病棟が存在しないため、病床を保存できません。最新の病棟マスターを取得してください。',
    };
  }
  return null;
}

// 患者情報（氏名・ID）を含むテーブル。追加のマスキング判断にも使用する。
// bed_occupancy_logは非マスクの氏名・IDを保持するため患者データ扱いとする
// 端末間チャット(chat_messages)も本文・アナウンス文に患者名が入りうるため同様に扱う
const PATIENT_DATA_TABLES = new Set(['beds', 'transfer_events', 'audit_logs', 'chat_messages', 'bed_occupancy_log']);
function processMasterBulkUpsert(table, records, db, isExternal, requestMeta = {}) {
  const bulkTables = new Set(['wards', 'beds', 'exam_rooms', 'exam_types', 'staffs']);
  if (!bulkTables.has(table)) {
    return { success: false, message: 'このテーブルの一括マスター更新は許可されていません。' };
  }
  if (!Array.isArray(records) || records.length === 0 || records.length > (isExternal ? 1000 : 100000)) {
    return { success: false, message: '一括マスター更新の件数が不正です。' };
  }

  const list = db[table] || [];
  const workingList = list.map(item => ({ ...item }));
  const indexById = new Map(workingList.map((item, index) => [String(item.id), index]));
  const seenIds = new Set();
  const operations = [];
  for (const raw of records) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { success: false, message: 'マスターデータの形式が不正です。' };
    }
    const data = { ...raw };
    if (!data.id) data.id = `${table}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const key = String(data.id);
    if (seenIds.has(key)) {
      return { success: false, conflict: true, message: '同じIDのマスターが複数含まれています。' };
    }
    seenIds.add(key);
    const index = indexById.has(key) ? indexById.get(key) : -1;
    const before = index === -1 ? null : workingList[index];
    const revisionError = applyMasterRevision(table, before, data);
    if (revisionError) return revisionError;
    const referenceError = validateMasterReferences(db, table, before, data);
    if (referenceError) return referenceError;
    const after = index === -1 ? data : { ...before, ...data };
    if (table === 'beds' && Object.prototype.hasOwnProperty.call(data, 'bed_number')) {
      const duplicate = workingList.find(item =>
        String(item.id) !== key &&
        String(item.bed_number || '').trim().toLowerCase() === String(data.bed_number || '').trim().toLowerCase()
      );
      if (duplicate) return { success: false, conflict: true, message: `病床番号が重複しています: ${data.bed_number}` };
    }
    if (index === -1) {
      indexById.set(key, workingList.length);
      workingList.push(after);
    }
    else workingList[index] = after;
    operations.push({ before: before ? JSON.parse(JSON.stringify(before)) : null, after });
  }

  const now = Date.now();
  if (table === 'beds') {
    db.bed_occupancy_log = db.bed_occupancy_log || [];
    for (const operation of operations) {
      WRITE_HOOKS.beds.onUpsert(db, operation.after.id, operation.after.ward_id, operation.before, operation.after, operation.after, now, null);
    }
    WRITE_HOOKS.beds.finalize(db, now);
  }
  db[table] = workingList;
  appendAuditLog(db, 'DB_BULK_UPSERT', {
    targetType: table,
    targetId: 'bulk',
    actorType: isExternal ? 'child_api' : 'local_ui',
    remoteIp: requestMeta.remoteIp || '',
    before: operations.map(operation => operation.before ? summarizeAuditRecord(table, operation.before) : null),
    after: operations.map(operation => summarizeAuditRecord(table, operation.after)),
    details: { method: 'POST', count: operations.length },
  });
  writeDbOrThrow(db);
  return { success: true, count: operations.length, data: operations.map(operation => operation.after) };
}

// 共通のデータベース操作処理関数
async function processDbRequest(method, url, bodyStr, isExternal = false, apiToken = null, requestMeta = {}) {
  // GETはDB全体をディープコピーせずキャッシュを直接参照する（高頻度ポーリングでの
  // CPU負荷対策）。GET経路はdbやdb[table]の中身をミューテーションしてはならない。
  // 書き込み系メソッドは従来どおりreadDB()で専用のディープコピーを取得する。
  const db = method === 'GET' ? readDbShared() : readDB();

  // URL解析 (例: "tables/transfer_events?limit=200" や "tables/beds/bed-701")
  const cleanUrl = url.replace(/^\//, '').replace(/^tables\//, '');
  const [urlPath, queryString] = cleanUrl.split('?');
  const searchParams = new URLSearchParams(queryString || '');
  const urlParts = urlPath.split('/');
  const table = urlParts[0];
  const id = urlParts[1];

  // 高頻度・低診断価値なGETポーリング(ダッシュボード5秒間隔等、接続端末数×
  // ポーリング頻度に比例して呼ばれる)では出力せず、書き込み系のみログする
  if (method !== 'GET') {
    console.log(`[DB Request] ${method} tables/${table}${id ? '/' + id : ''}`);
  }

  // テーブル名の許可リストチェック（不正テーブル名インジェクション防止）
  if (!ALLOWED_TABLES.has(table)) {
    console.warn(`[DB] 未許可のテーブル名へのアクセス: ${table}`);
    return { success: false, message: 'Not Found' };
  }

  if (table === 'audit_logs' && method !== 'GET') {
    return { success: false, message: 'Audit logs are append-only' };
  }

  // bed_occupancy_logはbedsへの書き込みの副作用として内部でのみ更新される
  // サーバー管理テーブル（applyBedOccupancyTransition等がdb.bed_occupancy_logを
  // 直接書き換える。このtableに対するPOST/PATCH/DELETEは経由しない）。
  // 外部からの直接書き換え・改ざんを防ぐため、GET以外は拒否する
  if (table === 'bed_occupancy_log' && method !== 'GET') {
    return { success: false, message: 'bed_occupancy_log is server-managed and cannot be written directly' };
  }

  // 状態変更ログは status/update / status/note からmainプロセスだけが追加する。
  // 汎用テーブルAPIを開けたままにすると、履歴の状態や操作者を任意に偽装できる。
  if (table === 'transfer_status_logs' && method !== 'GET') {
    return { success: false, message: 'transfer_status_logs is server-managed' };
  }

  // 端末間チャット/アナウンス履歴は追記専用の証跡として扱う。PATCH/PUT/DELETEを
  // 汎用テーブルAPIで許すと、共有APIトークンを持つ任意端末が過去の会話や
  // アナウンス送信履歴を書き換え・削除できてしまう(audit_logs等と同じ理由)
  if (table === 'chat_messages' && method !== 'GET' && method !== 'POST') {
    return { success: false, message: 'chat_messages is append-only and cannot be modified or deleted' };
  }

  // 管理者パスコードは専用IPCでのみ扱う。汎用DB APIからハッシュを取得・更新できると、
  // renderer上のXSSがオフライン解析やロックの無効化に悪用できるため、ローカルでも拒否する。
  if (table === 'system_settings') {
    if (id === 'admin_passcode') {
      return { success: false, message: 'Forbidden' };
    }
    if (method !== 'GET' && bodyStr) {
      try {
        const payload = JSON.parse(bodyStr);
        const records = Array.isArray(payload) ? payload : [payload];
        if (records.some(record => record?.id === 'admin_passcode')) {
          return { success: false, message: 'Forbidden' };
        }
      } catch {}
    }
  }

  // 患者情報を含むテーブルへの外部アクセスはAPIトークンで保護する
  if (isExternal && PATIENT_DATA_TABLES.has(table)) {
    if (!isValidApiToken(apiToken)) {
      console.warn(`[Security] APIトークン認証失敗: table=${table}`);
      return { success: false, message: 'Unauthorized', unauthorized: true };
    }
  }

  // 外部(HTTP)からのアクセスに対するセキュリティ制限（機密データの保護）
  if (isExternal && table === 'system_settings') {
    // パスコードは検証APIで照合し、ハッシュ自体は子機へ返さない。
    // ODBC接続文字列・SMBパスワード・APIトークンも単体GETを禁止する。
    // フィード個別のSMBパスワード(smb_password__<feedId>)も同じ扱いにするため、
    // 完全一致の配列ではなく述語で判定する
    const isBlockedSecret = (settingId) =>
      ['odbc_connection_string', 'smb_password', 'admin_passcode', 'api_token'].includes(settingId)
      || isFeedSmbPasswordSettingId(settingId) || isServerSmbPasswordSettingId(settingId);
    // 稼働モード・親機IPは各端末ローカルの設定。外部（子機）からの書き換えを許すと
    // 親機のDBの share_mode が'client'に上書きされ、再起動後に共有サーバーが
    // 起動しなくなるため、書き込みのみ遮断する（読み取りは従来どおり許可）
    const isWriteBlocked = (settingId) =>
      isBlockedSecret(settingId) || ['share_mode', 'parent_ip', 'wizard_completed'].includes(settingId);

    if (method === 'GET') {
      if (id) {
        if (isBlockedSecret(id)) {
          return { success: false, message: 'Forbidden' };
        }
      } else {
        // 全件取得時は機密設定の値をマスクして返す
        const list = db[table] || [];
        const filteredList = list.map(s => {
          if (isBlockedSecret(s.id)) {
            return { ...s, value: MASKED_SECRET_VALUE };
          }
          return s;
        });
        return { data: filteredList };
      }
    } else {
      // POST/PUT/PATCH/DELETE による機密設定・端末ローカル設定の更新・削除を禁止
      if (id && isWriteBlocked(id)) {
        return { success: false, message: 'Forbidden' };
      }
      if (bodyStr) {
        try {
          const data = JSON.parse(bodyStr);
          if (Array.isArray(data)) {
            if (data.some(x => isWriteBlocked(x.id))) {
              return { success: false, message: 'Forbidden' };
            }
          } else {
            if (isWriteBlocked(data.id)) {
              return { success: false, message: 'Forbidden' };
            }
          }
        } catch (e) {}
      }
    }
  }

  // GETはdbがdbCacheと共有されている可能性があるため、db[table]への代入で
  // キャッシュをミューテーションしない。書き込み系は従来どおりdb[table]を初期化する。
  if (!db[table] && method !== 'GET') {
    db[table] = [];
  }

  const list = db[table] || [];

  if (method === 'GET') {
    if (table === 'transfer_events' && id === 'ward-status') {
      const wardId = searchParams.get('ward_id') || '';
      const todayMs = Number(searchParams.get('today_ms') || 0);
      const scoped = wardId ? list.filter(e => e.ward_id === wardId) : list;
      const activeEvents = scoped.filter(e => ACTIVE_TRANSFER_STATUSES.has(e.current_status));
      const todayEvents = scoped.filter(e => {
        if (ACTIVE_TRANSFER_STATUSES.has(e.current_status)) return true;
        return Number.isFinite(todayMs) && todayMs > 0 && e.departed_at != null && e.departed_at >= todayMs;
      });
      const scopedEventById = new Map(scoped.map(event => [String(event.id), event]));
      const recentStatusLogs = (db.transfer_status_logs || [])
        .filter(log => {
          const event = scopedEventById.get(String(log.transfer_event_id));
          const changedToday = !Number.isFinite(todayMs) || todayMs <= 0 || Number(log.changed_at || 0) >= todayMs;
          const isCurrentActiveStatus = event &&
            ACTIVE_TRANSFER_STATUSES.has(event.current_status) &&
            log.to_status === event.current_status;
          return event && log.from_status !== log.to_status && (changedToday || isCurrentActiveStatus);
        })
        .sort((a, b) => Number(b.changed_at || 0) - Number(a.changed_at || 0))
        .slice(0, 20)
        .map(log => {
          const event = scopedEventById.get(String(log.transfer_event_id));
          return {
            ...log,
            bed_id: event?.bed_id || null,
            exam_room_id: event?.exam_room_id || null,
            patient_name: event?.patient_name || null,
          };
        });
      // この病棟宛に届いたアナウンス送信履歴(chat_messagesのkind:'announce')。
      // 通知履歴パネルに状態変更ログと合わせて時系列表示するため、同じ形で用意する。
      // 送信した分は「自分が言ったこと」であって通知ではないため、to_id一致(受信)のみ対象にする
      const recentAnnouncements = wardId
        ? (db.chat_messages || [])
            .filter(m => m.kind === 'announce' && m.to_id === wardId &&
              (!Number.isFinite(todayMs) || todayMs <= 0 || Number(m.created_at || 0) >= todayMs))
            .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0))
            .slice(0, 20)
        : [];
      return { success: true, activeEvents, todayEvents, recentStatusLogs, recentAnnouncements };
    }

    // 検査室一覧の件数集計専用。検査室は病棟横断で共有されるが、一覧表示に
    // 患者名・患者ID・病床・イベントIDは不要なため、最小限の項目だけを返す。
    // transfer_events全件をrendererへ渡すと、別病棟の患者情報まで露出する。
    if (table === 'transfer_events' && id === 'exam-room-grid-status') {
      return {
        data: list
          .filter(event => ACTIVE_TRANSFER_STATUSES.has(event.current_status))
          .map(event => ({
            exam_room_id: event.exam_room_id || null,
            current_status: event.current_status,
          })),
      };
    }

    if (table === 'transfer_events' && id === 'exam-room-status') {
      const examRoomId = String(searchParams.get('exam_room_id') || '');
      const todayMs = Number(searchParams.get('today_ms') || 0);
      // exam_room_id未指定時は「全検査室の患者一覧」表示向けに、検査室が
      // 割り当てられている全イベントを対象にする(以降のロジックはscopedEvents
      // を汎用的に処理しているため変更不要)
      const scopedEvents = examRoomId
        ? list.filter(event => String(event.exam_room_id || '') === examRoomId)
        : list.filter(event => !!event.exam_room_id);
      const activeEvents = scopedEvents.filter(event => ACTIVE_TRANSFER_STATUSES.has(event.current_status));
      const scopedEventById = new Map(scopedEvents.map(event => [String(event.id), event]));
      const eventById = new Map(activeEvents.map(event => [String(event.id), event]));
      const latestLogByEventId = new Map();
      // 対象診察室に無関係なログはlatestLogByEventId/recentStatusLogsの
      // どちらにも影響しないため、全件ソートの前にscopedEventByIdで
      // 絞り込んでからソートし、ソート対象を縮小する。
      const sortedLogs = (db.transfer_status_logs || [])
        .filter(log => scopedEventById.has(String(log.transfer_event_id)))
        .sort((a, b) => Number(b.changed_at || 0) - Number(a.changed_at || 0));
      sortedLogs.forEach(log => {
          const key = String(log.transfer_event_id);
          const event = eventById.get(key);
          if (
            event &&
            !latestLogByEventId.has(key) &&
            log.from_status !== log.to_status &&
            log.to_status === event.current_status
          ) {
            latestLogByEventId.set(key, log);
          }
        });
      const recentStatusLogs = sortedLogs
        .filter(log => {
          const event = scopedEventById.get(String(log.transfer_event_id));
          const changedToday = !Number.isFinite(todayMs) || todayMs <= 0 || Number(log.changed_at || 0) >= todayMs;
          const isCurrentActiveStatus = event &&
            ACTIVE_TRANSFER_STATUSES.has(event.current_status) &&
            log.to_status === event.current_status;
          return event && log.from_status !== log.to_status && (changedToday || isCurrentActiveStatus);
        })
        .slice(0, 20)
        .map(log => {
          const event = scopedEventById.get(String(log.transfer_event_id));
          return {
            ...log,
            bed_id: event?.bed_id || null,
            ward_id: event?.ward_id || null,
            patient_name: event?.patient_name || null,
          };
        });
      // この検査室宛に届いたアナウンス送信履歴(chat_messagesのkind:'announce')。
      // ward-statusと同じ考え方で、受信(to_id一致)分だけを通知履歴パネル向けに用意する
      const recentAnnouncements = examRoomId
        ? (db.chat_messages || [])
            .filter(m => m.kind === 'announce' && m.to_id === examRoomId &&
              (!Number.isFinite(todayMs) || todayMs <= 0 || Number(m.created_at || 0) >= todayMs))
            .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0))
            .slice(0, 20)
        : [];
      return {
        success: true,
        data: activeEvents.map(event => ({
          ...event,
          latest_status_log: latestLogByEventId.get(String(event.id)) || null,
        })),
        recentStatusLogs,
        recentAnnouncements,
      };
    }

    if (id) {
      const item = list.find(x => String(x.id) === String(id));
      if (!item) {
        console.warn(`[DB] GET Not Found: table=${table}, id=${id}`);
        return { success: false, message: 'Not Found' };
      }
      return item;
    } else {
      if (table === 'transfer_events') {
        const wardId = searchParams.get('ward_id');
        const bedId = searchParams.get('bed_id');
        const completedOnly = searchParams.get('completed_only') === 'true';
        // CSVインポート時の病床競合チェック等、全病棟横断で進行中イベントだけを
        // 必要とする場面向け。event_retention_daysが未設定の長期運用でtransfer_events
        // が肥大化しても、MAX_PARENT_RESPONSE_BYTES(5MB)超過で子機取得が失敗しないよう、
        // 全件返却ではなくサーバー側で進行中分だけに絞る
        const activeOnly = searchParams.get('active_only') === 'true';
        const completedStatuses = new Set(['RETURNED', 'CANCELLED']);
        const filtered = list.filter(event => (
          (!wardId || String(event.ward_id) === String(wardId)) &&
          (!bedId || String(event.bed_id) === String(bedId)) &&
          (!completedOnly || completedStatuses.has(event.current_status)) &&
          (!activeOnly || ACTIVE_TRANSFER_STATUSES.has(event.current_status))
        ));
        return { data: filtered };
      }
      if (table === 'transfer_status_logs') {
        const wardId = searchParams.get('ward_id');
        const eventId = searchParams.get('transfer_event_id');
        const eventWardById = new Map((db.transfer_events || []).map(event => [String(event.id), String(event.ward_id || '')]));
        const filtered = list.filter(log => (
          (!wardId || eventWardById.get(String(log.transfer_event_id)) === String(wardId)) &&
          (!eventId || String(log.transfer_event_id) === String(eventId))
        ));
        return { data: filtered };
      }
      // 在室ログは全件だと最大2万件になりうるため、病床指定時はサーバー側で絞る
      // （病床履歴パネルは1病床分しか使わない。子機では転送量にも効く）
      if (table === 'bed_occupancy_log') {
        const bedId = searchParams.get('bed_id');
        if (bedId) {
          return { data: list.filter(o => String(o.bed_id) === String(bedId)) };
        }
      }
      if (table === 'system_settings') {
        return {
          data: list.map(setting => (
            setting.id === 'admin_passcode'
              ? { ...setting, value: '********' }
              : setting
          )),
        };
      }
      // チャットは開いている会話のメッセージだけを使うため、conversation_key指定時は
      // サーバー側で絞る(5秒ポーリングごとの転送量にも効く)
      if (table === 'chat_messages') {
        const conversationKey = searchParams.get('conversation_key');
        if (conversationKey) {
          return { data: list.filter(m => m.conversation_key === conversationKey) };
        }
      }
      // スケジュール項目は日次表示のたびに当日分しか使わないため、範囲指定時は
      // サーバー側で絞る（5秒ポーリングごとの全件転送・全件クローンを避ける）
      if (table === 'schedule_items' && searchParams.has('start_ms') && searchParams.has('end_ms')) {
        const startMs = Number(searchParams.get('start_ms'));
        const endMs = Number(searchParams.get('end_ms'));
        if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
          return { data: list.filter(item => item.start_ms != null && item.start_ms >= startMs && item.start_ms < endMs) };
        }
      }
      return { data: list };
    }
  }

  if (method === 'POST') {
    let data;
    try { data = JSON.parse(bodyStr); } catch {
      return { success: false, message: 'リクエストボディのJSONが不正です' };
    }
    if (id === 'bulk') {
      return processMasterBulkUpsert(table, data, db, isExternal, requestMeta);
    }
    // _occupancySourceは在室ログ用の内部ヒントであり、他のテーブルにも誤って
    // 送られた場合にレコード本体へ紛れ込まないよう、テーブルを問わず必ず除去する
    let postOccupancySource = null;
    if (Object.prototype.hasOwnProperty.call(data, '_occupancySource')) {
      postOccupancySource = data._occupancySource || null;
      delete data._occupancySource;
    }
    let normalizedLegacyTransfer = false;
    if (table === 'transfer_events' && data.current_status === 'DEPART_REGISTERED') {
      const now = Date.now();
      const inferred = getLegacyDepartureTimestamp(data, db.transfer_status_logs || [], now);
      data.current_status = 'MOVING';
      data.departed_at = inferred.timestamp;
      if (!data.registered_at) data.registered_at = inferred.timestamp;
      if (!data.created_at) data.created_at = inferred.timestamp;
      normalizedLegacyTransfer = true;
    }
    if (
      table === 'transfer_status_logs' &&
      !data.from_status &&
      data.to_status === 'DEPART_REGISTERED'
    ) {
      const event = (db.transfer_events || []).find(item =>
        String(item.id) === String(data.transfer_event_id) &&
        item.current_status === 'MOVING'
      );
      if (event) {
        const existingInitialLog = list.find(log =>
          String(log.transfer_event_id) === String(event.id) &&
          !log.from_status &&
          log.to_status === 'MOVING'
        );
        if (existingInitialLog) return existingInitialLog;
        data.to_status = 'MOVING';
        data.note = data.note || '旧端末の出棟登録ログを移動中へ統合';
      }
    }
    // chat_messages(端末間チャット/アナウンス履歴)はボディ全体をクライアントが
    // 組み立てて送ってくる。append-onlyガードでPATCH/PUT/DELETEは防いだが、POSTは
    // 通す必要があるため、ここで最低限の妥当性を検証し、会話キー・ID・作成時刻は
    // クライアント入力を信用せずサーバー側で確定させる。idを必ず新規発行にする
    // ことで、下のindex検索が常に-1(新規作成)になり、既存メッセージへの
    // 上書きが構造的に起こらなくなる
    if (table === 'chat_messages') {
      if (!CHAT_MESSAGE_KINDS.has(data.kind)) {
        return { success: false, message: `Invalid chat_messages kind: ${data.kind}` };
      }
      const body = typeof data.body === 'string' ? data.body.trim() : '';
      if (!body) {
        return { success: false, message: 'chat_messages body must be a non-empty string' };
      }
      data.body = body.slice(0, CHAT_MESSAGE_BODY_MAX_LENGTH);
      const fromExists = (db.wards || []).some(w => String(w.id) === String(data.from_id))
        || (db.exam_rooms || []).some(r => String(r.id) === String(data.from_id));
      if (!fromExists) {
        return { success: false, message: `Unknown chat_messages from_id: ${data.from_id}` };
      }
      const toExists = (db.wards || []).some(w => String(w.id) === String(data.to_id))
        || (db.exam_rooms || []).some(r => String(r.id) === String(data.to_id));
      if (!toExists) {
        return { success: false, message: `Unknown chat_messages to_id: ${data.to_id}` };
      }
      data.conversation_key = chatConversationKey(data.from_id, data.to_id);
      delete data.id;
      data.created_at = Date.now();
    }
    if (!data.id) {
      data.id = `${table}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    }
    const index = list.findIndex(x => String(x.id) === String(data.id));
    const beforeItem = index !== -1 ? JSON.parse(JSON.stringify(list[index])) : null;
    const masterRevisionError = applyMasterRevision(table, beforeItem, data);
    if (masterRevisionError) return masterRevisionError;
    const referenceError = validateMasterReferences(db, table, beforeItem, data);
    if (referenceError) return referenceError;
    if (index !== -1) {
      // current_statusの変更はstatus/update(processStatusUpdateRequest)の1経路に
      // 集約する。ここを素通しにすると、スコープ別ルールではなく緩い和集合の判定
      // だけで通ってしまい、タイムスタンプ・transfer_status_logs行・監査ログ・
      // 音声通知の副作用も一切伴わない状態変更が発生しうる(isExternalかどうかを
      // 問わない。ローカル(親機UI)側もこの経路を使っていないことを確認済み)
      if (
        table === 'transfer_events' &&
        Object.prototype.hasOwnProperty.call(data, 'current_status')
      ) {
        return { success: false, message: 'Use status/update for status changes' };
      }
      if (table === 'transfer_events') {
        const merged = { ...list[index], ...data };
        if (shouldCheckActiveBedConflict(list[index], merged, false)) {
          const conflict = findActiveBedEventConflict(list, merged, merged.id);
          if (conflict) return activeBedConflictResponse(conflict);
        }
      }
      list[index] = { ...list[index], ...data };
      console.log(`[DB] POST (Update instead of duplicate): table=${table}, id=${data.id}`);
    } else {
      if (
        table === 'transfer_events' &&
        Object.prototype.hasOwnProperty.call(data, 'current_status') &&
        !KNOWN_TRANSFER_STATUSES.has(data.current_status)
      ) {
        return { success: false, message: `Invalid current_status: ${data.current_status}` };
      }
      if (table === 'transfer_events' && shouldCheckActiveBedConflict(null, data, true)) {
        const conflict = findActiveBedEventConflict(list, data, data.id);
        if (conflict) return activeBedConflictResponse(conflict);
      }
      list.push(data);
      if (table === 'transfer_events' && normalizedLegacyTransfer) {
        const changedAt = data.departed_at || Date.now();
        pushStatusLog(db, {
          transferEventId: data.id,
          fromStatus: null,
          toStatus: 'MOVING',
          changedBy: 'legacy-client',
          changedAt: changedAt,
          note: '旧端末の出棟登録を移動中へ統合',
        });
      }
      console.log(`[DB] POST Created: table=${table}, id=${data.id}`);
    }

    // beds はPATCHだけでなくPOSTでも患者情報が入りうるため、同じ経路で在室ログへ反映する
    if (table === 'beds') {
      const occupancyNow = Date.now();
      const afterRecord = index !== -1 ? list[index] : data;
      WRITE_HOOKS.beds.onUpsert(db, data.id, afterRecord.ward_id, beforeItem, afterRecord, data, occupancyNow, postOccupancySource);
      WRITE_HOOKS.beds.finalize(db, occupancyNow);
    }

    // ディスク・メモリの管理：ログ・通話などの蓄積データテーブルの肥大化防止（自動トリム）
    if (table === 'import_logs') {
      trimTable(list, 100, 'import_logs');
    }
    // transfer_status_logsは外部からの直接POST/PATCH/DELETEを拒否しているため
    // (table === 'transfer_status_logs' && method !== 'GET' のガード)、ここには
    // 到達しない。トリムは pruneTransferStatusLogs() が各追記箇所で行う
    if (table === 'calls') {
      trimTable(list, 500, 'calls');
    }
    if (table === 'transfer_events') {
      trimTable(list, TRANSFER_EVENTS_MAX_ENTRIES, 'transfer_events');
    }
    // チャットは追記専用で保護すべき個別レコードが無いため、単純に新しい順で残す
    if (table === 'chat_messages') {
      trimTable(list, CHAT_MESSAGE_MAX_ENTRIES, 'chat_messages');
    }

    appendAuditLog(db, index !== -1 ? 'DB_UPDATE' : 'DB_CREATE', {
      targetType: table,
      targetId: data.id,
      actorType: isExternal ? 'child_api' : 'local_ui',
      remoteIp: requestMeta.remoteIp || '',
      before: summarizeAuditRecord(table, beforeItem),
      after: summarizeAuditRecord(table, list.find(x => String(x.id) === String(data.id))),
      details: { method: 'POST' },
    });

    writeDbOrThrow(db);
    if (table === 'transfer_events' && normalizedLegacyTransfer && index === -1) {
      const speechMsg = createStatusSpeechMessage(db, data, 'MOVING', false);
      if (speechMsg?.to) {
        processWebrtcRequest('POST', 'webrtc/send', JSON.stringify(speechMsg));
      }
    }
    return data;
  }

  if (method === 'PUT' || method === 'PATCH') {
    if (id === 'bulk') {
      let bulkData;
      try { bulkData = JSON.parse(bodyStr); } catch {
        return { success: false, message: 'リクエストボディのJSONが不正です' };
      }
      if (!Array.isArray(bulkData)) {
        return { success: false, message: 'Body must be an array for bulk updates' };
      }
      const positions = new Map();
      list.forEach((item, i) => {
        const key = String(item.id);
        if (!positions.has(key)) positions.set(key, i);
      });
      const bulkTargetIds = new Set();
      for (const patchItem of bulkData) {
        const targetId = patchItem?.id;
        if (targetId == null) continue;
        const targetKey = String(targetId);
        if (bulkTargetIds.has(targetKey)) {
          return { success: false, conflict: true, message: '同じマスターを複数回更新する要求は処理できません。' };
        }
        bulkTargetIds.add(targetKey);
        const existing = list[positions.get(targetKey)];
        if (existing) {
          const revisionError = checkMasterRevision(table, existing, patchItem);
          if (revisionError) return revisionError;
          const referenceError = validateMasterReferences(db, table, existing, patchItem);
          if (referenceError) return referenceError;
        }
      }
      if (table === 'transfer_events') {
        // current_statusの変更はstatus/update(processStatusUpdateRequest)の
        // 1経路に集約する(isExternalを問わない。理由は単体PATCH分岐と同じ)
        if (bulkData.some(patchItem => Object.prototype.hasOwnProperty.call(patchItem, 'current_status'))) {
          return { success: false, message: 'Use status/update for status changes' };
        }
        const simulated = list.map(item => ({ ...item }));
        for (const patchItem of bulkData) {
          const targetId = patchItem.id;
          const index = positions.get(String(targetId)) ?? -1;
          if (index === -1) continue;
          const before = simulated[index];
          const merged = { ...before, ...patchItem };
          if (shouldCheckActiveBedConflict(before, merged, false)) {
            const conflict = findActiveBedEventConflict(simulated, merged, merged.id);
            if (conflict) return activeBedConflictResponse(conflict);
          }
          simulated[index] = merged;
        }
      }
      const updatedItems = [];
      const beforeItems = [];
      const bulkOccupancyNow = Date.now();
      // Array.prototype.forEach ではコールバック内のreturnがforEach自身に対する
      // ものになり、processDbRequest本体へ伝播しない（＝revisionError/referenceError
      // をここでreturnしても呼び出し元には返らず握りつぶされる）。事前チェックループ
      // (上のfor...of)が同じ組み合わせを検証済みのため現状は到達しないはずだが、
      // 万一到達した場合に正しくエラーを返せるようfor...ofで統一する
      for (const patchItem of bulkData) {
        const targetId = patchItem.id;
        const occupancySource = patchItem._occupancySource;
        if (Object.prototype.hasOwnProperty.call(patchItem, '_occupancySource')) {
          delete patchItem._occupancySource;
        }
        const index = positions.get(String(targetId)) ?? -1;
        if (index !== -1) {
          const beforeSnap = JSON.parse(JSON.stringify(list[index]));
          const revisionError = applyMasterRevision(table, list[index], patchItem);
          if (revisionError) return revisionError;
          const referenceError = validateMasterReferences(db, table, beforeSnap, patchItem);
          if (referenceError) return referenceError;
          beforeItems.push(beforeSnap);
          list[index] = { ...list[index], ...patchItem };
          updatedItems.push(list[index]);
          if (table === 'beds') {
            WRITE_HOOKS.beds.onUpsert(db, targetId, list[index].ward_id, beforeSnap, list[index], patchItem, bulkOccupancyNow, occupancySource);
          }
        }
      }
      if (table === 'beds') {
        WRITE_HOOKS.beds.finalize(db, bulkOccupancyNow);
      }
      if (requestMeta.patientImportReceipt) {
        const receipt = requestMeta.patientImportReceipt;
        if (isExternal || table !== 'beds' || !receipt.key || !receipt.digest || !receipt.folderKey ||
            receipt.signature !== getPatientImportSignature(db)) {
          return { success: false, message: '患者CSVの再処理防止記録を検証できませんでした。原本を保持します' };
        }
        const receiptResult = applyPatientImportReceipt(db, receipt);
        if (!receiptResult.success) return receiptResult;
      }
      appendAuditLog(db, 'DB_BULK_UPDATE', {
        targetType: table,
        targetId: 'bulk',
        actorType: isExternal ? 'child_api' : 'local_ui',
        remoteIp: requestMeta.remoteIp || '',
        before: beforeItems.map(item => summarizeAuditRecord(table, item)),
        after: updatedItems.map(item => summarizeAuditRecord(table, item)),
        details: { method, count: updatedItems.length },
      });
      writeDbOrThrow(db);
      console.log(`[DB] Bulk ${method} Updated: table=${table}, items=${updatedItems.length}`);
      return { success: true, count: updatedItems.length, data: updatedItems };
    }

    let data;
    try { data = JSON.parse(bodyStr); } catch {
      return { success: false, message: 'リクエストボディのJSONが不正です' };
    }
    const index = list.findIndex(x => String(x.id) === String(id));
    if (index === -1) {
      console.warn(`[DB] PATCH Not Found: table=${table}, id=${id}`);
      return { success: false, message: 'Not Found' };
    }
    const masterRevisionError = applyMasterRevision(table, list[index], data);
    if (masterRevisionError) return masterRevisionError;
    const referenceError = validateMasterReferences(db, table, list[index], data);
    if (referenceError) return referenceError;
    // current_statusの変更はstatus/update(processStatusUpdateRequest)の1経路に
    // 集約する(isExternalを問わない。理由は上のPOST-as-update分岐と同じ)
    if (
      table === 'transfer_events' &&
      Object.prototype.hasOwnProperty.call(data, 'current_status')
    ) {
      return { success: false, message: 'Use status/update for status changes' };
    }
    let expectedStatus = null;
    if (table === 'transfer_events' && Object.prototype.hasOwnProperty.call(data, 'expectedStatus')) {
      expectedStatus = data.expectedStatus || null;
      delete data.expectedStatus;
    }
    // _occupancySourceは在室ログ用の内部ヒントであり、他のテーブルにも誤って
    // 送られた場合にレコード本体へ紛れ込まないよう、テーブルを問わず必ず除去する
    let occupancySource = null;
    if (Object.prototype.hasOwnProperty.call(data, '_occupancySource')) {
      occupancySource = data._occupancySource || null;
      delete data._occupancySource;
    }
    if (expectedStatus && list[index].current_status !== expectedStatus) {
      return statusMismatchConflictResponse(expectedStatus, list[index]);
    }
    if (table === 'transfer_events') {
      const merged = { ...list[index], ...data };
      if (shouldCheckActiveBedConflict(list[index], merged, false)) {
        const conflict = findActiveBedEventConflict(list, merged, merged.id);
        if (conflict) return activeBedConflictResponse(conflict);
      }
    }
    const beforeItem = JSON.parse(JSON.stringify(list[index]));
    list[index] = { ...list[index], ...data };
    if (table === 'beds') {
      const occupancyNow = Date.now();
      WRITE_HOOKS.beds.onUpsert(db, id, list[index].ward_id, beforeItem, list[index], data, occupancyNow, occupancySource);
      WRITE_HOOKS.beds.finalize(db, occupancyNow);
    }
    appendAuditLog(db, 'DB_UPDATE', {
      targetType: table,
      targetId: id,
      actorType: isExternal ? 'child_api' : 'local_ui',
      remoteIp: requestMeta.remoteIp || '',
      before: summarizeAuditRecord(table, beforeItem),
      after: summarizeAuditRecord(table, list[index]),
      details: { method, fields: Object.keys(data) },
    });
    writeDbOrThrow(db);
    console.log(`[DB] PATCH Updated: table=${table}, id=${id}, updated fields:`, Object.keys(data));
    return list[index];
  }

  if (method === 'DELETE') {
    const index = list.findIndex(x => String(x.id) === String(id));
    if (index === -1) {
      console.warn(`[DB] DELETE Not Found: table=${table}, id=${id}`);
      return { success: false, message: 'Not Found' };
    }
    // 病棟は病床が残った状態で削除しない。renderer側の確認だけでは、
    // 別の子機が直前に病床を追加した競合を防げないため、親機DBで再確認する。
    if (table === 'wards') {
      const linkedBeds = (db.beds || []).filter(bed => String(bed.ward_id) === String(id));
      if (linkedBeds.length > 0) {
        return {
          success: false,
          conflict: true,
          message: `この病棟には${linkedBeds.length}件の病床が登録されています。病床を先に削除してください。`,
        };
      }
    }
    // 進行中の移送がある病床は削除しない。削除すると移送イベントのbed_idが宙に浮き、
    // 迎え要請が「病床不明」となって帰棟先を追えなくなる。病棟の削除と同様、
    // renderer側の確認だけでは他端末との競合を防げないため親機DBで再確認する。
    if (table === 'beds') {
      const activeEvents = (db.transfer_events || []).filter(event =>
        String(event.bed_id) === String(id) && ACTIVE_TRANSFER_STATUSES.has(event.current_status)
      );
      if (activeEvents.length > 0) {
        return {
          success: false,
          conflict: true,
          message: 'この病床には進行中の移送があります。帰棟またはキャンセルしてから削除してください。',
        };
      }
    }
    const removed = list.splice(index, 1)[0];
    if (table === 'beds') {
      const occupancyNow = Date.now();
      WRITE_HOOKS.beds.onDelete(db, id, occupancyNow);
      WRITE_HOOKS.beds.finalize(db, occupancyNow);
    }
    if (table === 'schedule_feeds') {
      // フィード個別のSMBパスワードはsystem_settings側にあるため、
      // フィードを消したら資格情報も残さない（親機・子機どちらの削除経路も通る）
      const settingId = feedSmbPasswordSettingId(id);
      if (Array.isArray(db.system_settings)) {
        db.system_settings = db.system_settings.filter(s => s.id !== settingId);
      }
    }
    appendAuditLog(db, 'DB_DELETE', {
      targetType: table,
      targetId: id,
      actorType: isExternal ? 'child_api' : 'local_ui',
      remoteIp: requestMeta.remoteIp || '',
      before: summarizeAuditRecord(table, removed),
      details: { method: 'DELETE' },
    });
    writeDbOrThrow(db);
    console.log(`[DB] DELETE Success: table=${table}, id=${id}`);
    return removed;
  }

  return { success: false, message: 'Unsupported Method' };
}

// IPC通信でフロントからのREST-likeなデータベース操作を仲介する（ローカル処理のため isExternal = false）
handleTrusted('db-request', async (event, { url, options }) => {
  // 個々のprocess*Request関数はほぼ全ての想定内失敗を{success:false,message}で
  // 返す規約だが、writeDbOrThrow()由来のディスク書き込み失敗だけは例外を投げる。
  // 外部HTTP経路にはparent-server側に同種の受け皿があるが、ローカルIPC経路には
  // 無かったため、ここで統一的に受け止めてrejectではなく規約通りの戻り値にする。
  try {
    if (!isAllowedLocalDbRequestUrl(url, ALLOWED_TABLES)) {
      return { success: false, message: 'Not Found' };
    }
    // デバイス管理エンドポイント（DBを使わず親機メモリで処理）
    if (url === 'device/heartbeat') {
      let info;
      try { info = JSON.parse((options && options.body) || '{}'); } catch { info = {}; }
      return applyHeartbeat(info, '127.0.0.1');
    }
    if (url === 'device/list') return { success: true, devices: getActiveDevices() };
    if (url === 'device/disconnect') {
      let info;
      try { info = JSON.parse((options && options.body) || '{}'); } catch { info = {}; }
      delete connectedDevices[info.deviceId];
      return { success: true };
    }
    const method = (options.method || 'GET').toUpperCase();
    const terminalRole = readTerminalRole()?.terminalRole || 'ward';
    if (url === 'audit/write') {
      return processAuditWriteRequest(method, options.body || '', false);
    }
    if (url === 'status/update') {
      return processStatusUpdateRequest(method, options.body || '', false, null, { terminalRole });
    }
    if (url === 'status/note') {
      return processStatusNoteRequest(method, options.body || '', false);
    }
    if (url === 'status/ack') {
      return processStatusAcknowledgeRequest(method, options.body || '', false, null, { terminalRole });
    }
    if (url === 'transfer/start') {
      return processTransferStartRequest(method, options.body || '', false, null, { terminalRole });
    }
    if (url === 'actions/save-import-settings') {
      if (method !== 'POST') return { success: false, message: 'Method Not Allowed' };
      let payload;
      try { payload = JSON.parse(options.body || '{}'); } catch { return { success: false, message: '連携設定のJSONが不正です' }; }
      return saveImportSettingsOnParent(payload.settings || payload, {}, {
        actorType: 'local_ui', isExternal: false, reloadWatchers: false,
      });
    }
    const result = await processDbRequest(method, url, options.body || '', false);
    if (result?.success !== false) syncTerminalRoleFromLocalDbRequest(url, method, options.body || '');
    return result;
  } catch (err) {
    console.error('[DB Request] 予期しないエラー:', err);
    return { success: false, message: err.message || 'データベース要求の処理に失敗しました' };
  }
});

// IPC通信でフロントからのWebRTCシグナリング操作を仲介する
handleTrusted('webrtc-request', async (event, { url, options }) => {
  if (!isAllowedWebrtcRequestUrl(url)) {
    return { success: false, message: 'Not Found' };
  }
  const method = (options.method || 'GET').toUpperCase();
  return processWebrtcRequest(method, url, options.body || '');
});

handleTrusted('parent-http-request', async (event, opts) => {
  return parentHttpRequest(opts);
});

// このプロセスがWindows管理者権限(昇格)で起動されているかどうか。
// `net session`は管理者権限がある場合のみ正常終了し、無ければ
// 「アクセスが拒否されました」等で失敗するため、これを利用する
// (Node標準にWindows権限を判定するAPIが無いため)。結果は起動中に
// 変化しないためプロセス内でキャッシュする。Windows以外(開発環境等)
// では判定不能としてnullを返す
let _cachedIsElevated = null;
function checkIsElevated() {
  if (_cachedIsElevated !== null) return Promise.resolve(_cachedIsElevated);
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise(resolve => {
    execFile(NET_EXE, ['session'], { timeout: 5000, windowsHide: true }, (error) => {
      _cachedIsElevated = !error;
      resolve(_cachedIsElevated);
    });
  });
}

// アプリバージョンを返す
handleTrusted('get-app-version', () => app.getVersion());
handleTrusted('get-hostname', () => os.hostname());
handleTrusted('is-elevated', () => checkIsElevated());
handleTrusted('get-passcode-status', () => getAdminPasscodeStatus());
handleTrusted('verify-admin-passcode', (event, passcode) => (
  verifyAdminPasscodeAttempt(passcode, 'local-renderer')
));
handleTrusted('set-admin-passcode', (event, passcode) => setAdminPasscode(passcode));
handleTrusted('get-terminal-api-token', () => getTerminalApiToken());
handleTrusted('set-terminal-api-token', (event, token) => setTerminalApiToken(token));
handleTrusted('save-terminal-connection', (event, value) => saveTerminalConnection(value));
handleTrusted('get-terminal-role', () => {
  const role = readTerminalRole() || {};
  return {
    success: true,
    shareMode: role.shareMode || null,
    parentIp: String(role.parentIp || ''),
    authoritative: !!role.shareMode,
    managed: isManagedDeployment(),
    provisioningApplied: provisioningResult?.success === true,
    terminalRole: normalizeTerminalRole(role.terminalRole),
    setupCompleted: role.setupCompleted ?? null,
    provisioningError: provisioningResult?.success === false ? provisioningResult.reason : (role.provisioningError || ''),
    // 配布管理ツールが投入した既定値。画面側は「まだ利用者が選んだ/変更した
    // ことがない初回のみ」これらの値を採用する（利用者の選択を上書きしない）
    wardId: String(role.wardId || ''),
    deviceName: String(role.deviceName || ''),
    preventSleep: typeof role.preventSleep === 'boolean' ? role.preventSleep : null,
    alwaysOnTop: typeof role.alwaysOnTop === 'boolean' ? role.alwaysOnTop : null,
  };
});
handleTrusted('save-smb-server-profile', (event, profile) => saveSmbServerProfile(profile));
handleTrusted('set-terminal-role', (event, value) => {
  const current = readTerminalRole() || {};
  const db = readDB();
  const saved = writeTerminalRole({
    shareMode: current.shareMode || getSettingRecord(db, 'share_mode')?.value,
    parentIp: current.parentIp ?? getSettingRecord(db, 'parent_ip')?.value ?? '',
    ...(value && typeof value === 'object' ? {
      ...value,
      terminalRole: normalizeTerminalRole(value.terminalRole),
    } : { terminalRole: value }),
  });
  if (saved?.setupCompleted === true) provisioningResult = null;
  return saved
    ? { success: true, terminalRole: saved.terminalRole }
    : { success: false, message: '端末役割を保存できませんでした' };
});
handleTrusted('cleanup-event-retention', () => {
  const db = readDB();
  if (normalizeShareMode(getSettingRecord(db, 'share_mode')?.value) !== 'parent') {
    return { success: false, message: '親機でのみ実行できます' };
  }
  const removed = pruneExpiredTransferEventsFromDb(db);
  if (removed > 0 && !writeDB(db)) {
    return { success: false, message: 'クリーンアップ結果を保存できませんでした' };
  }
  return { success: true, removed };
});

// event_retention_days（既定"0"=無効）は設定しても管理者が上記ハンドラを
// 手動実行しない限り適用されないため、無期限に蓄積したtransfer_events/
// transfer_status_logsが各種ステータス取得エンドポイントの走査コストを
// 押し上げ続けてしまう。設定済みの場合のみ効果を持つ、24時間毎の自動実行を追加する。
const EVENT_RETENTION_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
setInterval(() => {
  try {
    const db = readDB();
    if (normalizeShareMode(getSettingRecord(db, 'share_mode')?.value) !== 'parent') return;
    const removed = pruneExpiredTransferEventsFromDb(db);
    if (removed > 0 && !writeDB(db)) {
      console.warn('[DB] 保持期間クリーンアップ結果の保存に失敗しました。次回の自動実行(24時間後)で再試行されます。');
    }
  } catch (err) {
    console.warn('[DB] 保持期間クリーンアップの自動実行に失敗:', err.message);
  }
}, EVENT_RETENTION_CHECK_INTERVAL_MS);

// ── 診断用デバッグログ ──
// パッケージ版（.exe）はターミナルが無くコンソール出力を確認できないため、
// 接続テスト等の失敗時にレンダラーから追記できる簡易ログファイルを用意する。
// ボタン一つでエクスプローラー/メモ帳から開けるようにし、DevTools操作を不要にする。
function getDebugLogPath() {
  return path.join(app.getPath('userData'), 'debug.log');
}

handleTrusted('append-debug-log', (event, line) => {
  try {
    const logPath = getDebugLogPath();
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] ${String(line).slice(0, 2000)}\n`;
    fs.appendFileSync(logPath, entry, 'utf-8');

    // 肥大化防止: 500行を超えたら直近500行に切り詰める
    const content = fs.readFileSync(logPath, 'utf-8');
    const lines = content.split('\n');
    if (lines.length > 500) {
      fs.writeFileSync(logPath, lines.slice(-500).join('\n'), 'utf-8');
    }
    return { success: true, path: logPath };
  } catch (e) {
    return { success: false, message: e.message };
  }
});

handleTrusted('open-debug-log', () => {
  const { shell } = require('electron');
  const logPath = getDebugLogPath();
  if (!fs.existsSync(logPath)) {
    fs.writeFileSync(logPath, `[${new Date().toISOString()}] (ログはまだありません)\n`, 'utf-8');
  }
  shell.openPath(logPath);
  return { success: true, path: logPath };
});

// フォルダ選択ダイアログ（スケジュール取り込みの監視フォルダ選択用）
handleTrusted('select-folder', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: '監視フォルダを選択',
  });
  if (canceled || !filePaths[0]) return null;
  const selected = filePaths[0];
  approvedCsvHeaderFolders.add(normalizeLocalFolderPath(selected));
  return selected;
});

// CSVのヘッダ行を読み取る（スケジュール取り込みの列マッピング補助用）
handleTrusted('read-csv-headers', async (event, request) => {
  const folderPath = typeof request === 'string' ? request : request?.folderPath;
  const encoding = typeof request === 'string' ? 'auto' : request?.encoding;
  if (!isApprovedCsvHeaderFolder(folderPath)) {
    return {
      success: false,
      ok: false,
      reason: 'not_approved',
      message: 'フォルダを選択ダイアログで選ぶか、スケジュール設定を保存してから読み込んでください。',
    };
  }
  // UNCフォルダの場合、そのフォルダを使うフィードの認証情報で接続してから読む
  const db = readDB();
  const ownerFeed = findFeedForFolder(db, folderPath);
  const credentials = ownerFeed ? readFeedSmbCredentials(db, ownerFeed) : readGlobalSmbCredentials(db);
  return readScheduleCsvHeaders(folderPath, encoding, credentials);
});

// 列マッピング設定画面で、その設定だと実際にどう解釈されるかをプレビューする。
// ファイル/SMBアクセスを伴わない純粋計算(sampleRowは呼び出し元がread-csv-headers
// で既に取得済みのものを渡す)のため、read-csv-headersのような監査ログは残さない
handleTrusted('preview-schedule-datetime', async (event, request) => {
  const { sampleRow, mode, dateCol, timeCol, dateFormat } = request || {};
  return previewScheduleDatetime(sampleRow, mode, dateCol, timeCol, dateFormat);
});

// 開発/本番モード判定 (インフラ #4: 環境分離)
handleTrusted('is-dev-mode', () => !app.isPackaged || process.env.NODE_ENV === 'development');



// IPC通信でアプリの再起動を実行する
handleTrusted('relaunch-app', () => {
  app.relaunch();
  app.exit(0);
});

registerUpdaterIpc(handleTrusted);

async function triggerScheduleFeedImportOnParent(feedId) {
  const db = readDB();
  const feed = (db.schedule_feeds || []).find(f => f.id === feedId);
  if (!feed) return { success: false, message: 'フィードが見つかりません' };
  if (!feed.watch_dir) return { success: false, message: '監視フォルダが存在しません' };
  // 認証に失敗した場合は「フォルダが存在しません」ではなく実際の理由を返す
  const authResult = authenticateSMBSync(feed.watch_dir, readFeedSmbCredentials(db, feed));
  if (authResult && authResult.success === false) {
    return { success: false, message: authResult.message };
  }
  if (!fs.existsSync(feed.watch_dir)) {
    return { success: false, message: '監視フォルダが存在しません' };
  }
  // 取り込み完了を待たずに{success:true}を返すと、子機（親機アクション経由）
  // では「取り込みました」と表示された直後にまだ結果が反映されていない
  // ことがある。実際にCSVを読み終えるまで待ってから結果を返す
  const result = await scanAndImportScheduleFolder(feed.watch_dir, feed, { force: true });
  return { success: result.success, count: result.importedCount, message: result.message || undefined };
}

function reloadScheduleFeedTriggersOnParent() {
  setupScheduleFeedTriggers();
  return { success: true, warnings: smbAuthWarnings.slice() };
}

// スケジュールフィードの手動取り込みとウォッチャー再起動
handleTrusted('trigger-schedule-feed-import', (event, feedId) => triggerScheduleFeedImportOnParent(feedId));

handleTrusted('reload-schedule-feed-triggers', () => reloadScheduleFeedTriggersOnParent());

// スタートアップ登録の取得・設定
handleTrusted('get-startup-setting', () => {
  const settings = app.getLoginItemSettings();
  return { openAtLogin: settings.openAtLogin };
});

handleTrusted('set-startup-setting', (event, { openAtLogin }) => {
  try {
    app.setLoginItemSettings({ openAtLogin: Boolean(openAtLogin) });
    return { success: true, openAtLogin: Boolean(openAtLogin) };
  } catch (err) {
    console.error('[Startup] スタートアップ設定の変更に失敗しました:', err.message);
    return { success: false, message: err.message };
  }
});

// IPC通信でフルスクリーン表示を切り替える
handleTrusted('toggle-fullscreen', () => {
  if (mainWindow) {
    const isFS = mainWindow.isFullScreen();
    mainWindow.setFullScreen(!isFS);
    return !isFS;
  }
  return false;
});

// IPC通信でフルスクリーン表示を明示的な状態(ON/OFF)に設定する。トグルと違い、
// 呼び出し元(ビデオ通話の全画面ボタン等)が「必ずこの状態にしたい」を
// 指定できる。現在値と一致していれば何もしない
handleTrusted('set-fullscreen', (event, value) => {
  if (mainWindow) {
    mainWindow.setFullScreen(Boolean(value));
    return mainWindow.isFullScreen();
  }
  return false;
});

// IPC通信で現在のフルスクリーン状態を取得する
handleTrusted('is-fullscreen', () => (mainWindow ? mainWindow.isFullScreen() : false));

// スクリーンセイバー・ディスプレイスリープを抑制する
handleTrusted('set-power-save', (event, prevent) => {
  if (prevent) {
    if (powerSaveBlockerId === null) {
      powerSaveBlockerId = powerSaveBlocker.start('prevent-display-sleep');
    }
  } else {
    if (powerSaveBlockerId !== null) {
      powerSaveBlocker.stop(powerSaveBlockerId);
      powerSaveBlockerId = null;
    }
  }
  return { ok: true };
});

// ウィンドウを常に最前面に表示する
handleTrusted('set-always-on-top', (event, value) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(value, 'floating');
  }
  return { ok: true };
});

// IPC通信でデータベースのバックアップファイルをエクスポートする
// バックアップエクスポート用のパスワードベース暗号化（セキュリティ B-2: PC間移行時も患者データを保護）
// AES-256-GCM + scrypt鍵導出。safeStorageと異なりOS資格情報に依存しないため、他PCへの移行にも使える
const BACKUP_ENCRYPTION_MAGIC = 'TBENCV1:';

function encryptBackupContent(plaintext, password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const payload = Buffer.concat([salt, iv, authTag, encrypted]);
  return BACKUP_ENCRYPTION_MAGIC + payload.toString('base64');
}

function decryptBackupContent(fileContent, password) {
  const payload = Buffer.from(fileContent.slice(BACKUP_ENCRYPTION_MAGIC.length), 'base64');
  const salt = payload.subarray(0, 16);
  const iv = payload.subarray(16, 28);
  const authTag = payload.subarray(28, 44);
  const encrypted = payload.subarray(44);
  const key = crypto.scryptSync(password, salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  // パスワード誤りの場合はGCM認証タグの検証に失敗し、ここで例外が投げられる
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

function redactAuditLogJsonField(record, field) {
  if (!record || !record[field]) return;
  try {
    const parsed = JSON.parse(record[field]);
    record[field] = JSON.stringify(maskAuditValue('', '', parsed));
  } catch {}
}

// エクスポート用に患者情報（氏名・ID等）を除去した複製を作る（セキュリティ B-2: 匿名化エクスポート）
function redactPatientData(dbObj) {
  const clone = JSON.parse(JSON.stringify(dbObj));
  if (Array.isArray(clone.beds)) {
    clone.beds.forEach(b => {
      b.patient_name = null;
      b.patient_id = null;
      if ('patient_ic_tag_id' in b) b.patient_ic_tag_id = null;
    });
  }
  if (Array.isArray(clone.audit_logs)) {
    clone.audit_logs.forEach(a => {
      redactAuditLogJsonField(a, 'before');
      redactAuditLogJsonField(a, 'after');
      redactAuditLogJsonField(a, 'details');
    });
  }
  return clone;
}

const EXPORT_REDACTED_SETTING_IDS = [...SENSITIVE_SETTING_IDS, 'admin_passcode'];
function isExportRedactedSettingId(id) {
  return EXPORT_REDACTED_SETTING_IDS.includes(id) || isFeedSmbPasswordSettingId(id) || isServerSmbPasswordSettingId(id);
}
function redactCredentials(dbObj) {
  if (Array.isArray(dbObj.system_settings)) {
    dbObj.system_settings.forEach(s => {
      if (isExportRedactedSettingId(s.id) && s.value) {
        s.value = '[REDACTED]';
      }
    });
  }
  return dbObj;
}

// IPC通信でデータベースをバックアップファイルとして保存する
// mode: 'encrypted'（パスワード保護・患者情報含む・既定）| 'redacted'（平文だが患者情報・認証情報を除去）
handleTrusted('backup-db', async (event, { mode = 'encrypted', password = '' } = {}) => {
  if (!mainWindow) return { success: false, message: 'Window not found' };
  if (mode === 'encrypted' && !password) {
    return { success: false, message: 'パスワードを入力してください' };
  }
  const { dialog } = require('electron');
  const { filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'データベースバックアップの保存',
    defaultPath: `ward_dashboard_backup_${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{ name: 'JSON Files', extensions: ['json'] }]
  });
  if (!filePath) return { success: false, message: 'Cancelled' };
  try {
    const dbObj = readDB();

    let outputContent;
    if (mode === 'redacted') {
      outputContent = JSON.stringify(redactCredentials(redactPatientData(dbObj)), null, 2);
    } else {
      outputContent = encryptBackupContent(JSON.stringify(dbObj), password);
    }
    fs.writeFileSync(filePath, outputContent, 'utf8');

    dbObj.system_settings = dbObj.system_settings || [];
    const backupTsSetting = dbObj.system_settings.find(s => s.id === 'last_backup_at');
    if (backupTsSetting) {
      backupTsSetting.value = String(Date.now());
    } else {
      dbObj.system_settings.push({ id: 'last_backup_at', value: String(Date.now()) });
    }
    appendAuditLog(dbObj, 'BACKUP_EXPORT', {
      targetType: 'database',
      targetId: mode,
      actorType: 'local_ui',
      details: { mode, fileName: path.basename(filePath) },
    });
    if (!writeDB(dbObj)) {
      console.warn('[DB] バックアップ日時・監査ログの保存に失敗しました(バックアップファイル自体は正常に作成されています)');
    }
    return { success: true, filePath };
  } catch (err) {
    console.error('[DB Backup Error]', err);
    return { success: false, message: err.message };
  }
});

// IPC通信でデータベースバックアップファイルから復元（リストア）する
handleTrusted('restore-db', async (event, { password = '' } = {}) => {
  if (!mainWindow) return { success: false, message: 'Window not found' };
  const { dialog } = require('electron');
  const { filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'データベースバックアップの復元',
    filters: [{ name: 'JSON Files', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (!filePaths || filePaths.length === 0) return { success: false, message: 'Cancelled' };
  const filePath = filePaths[0];
  try {
    if (fs.statSync(filePath).size > MAX_BACKUP_FILE_BYTES) {
      return { success: false, message: 'バックアップファイルが大きすぎます（上限100MB）' };
    }
    const fileContent = fs.readFileSync(filePath, 'utf8');
    let plaintextJson;
    if (fileContent.startsWith(BACKUP_ENCRYPTION_MAGIC)) {
      if (!password) {
        return { success: false, message: 'パスワードが必要です', passwordRequired: true };
      }
      try {
        plaintextJson = decryptBackupContent(fileContent, password);
      } catch (e) {
        return { success: false, message: 'パスワードが正しくないか、ファイルが破損しています。' };
      }
    } else if (fileContent.startsWith(DB_ENCRYPTION_PREFIX)) {
      // 自機のsafeStorageで暗号化されたdb.jsonをそのまま指定した場合
      plaintextJson = decryptDbFileContent(fileContent);
    } else {
      plaintextJson = fileContent; // 平文JSON（従来形式・匿名化エクスポート）
    }

    const parsed = JSON.parse(plaintextJson);
    // バックアップファイルの整合性を検証（親機や別設定を壊さない工夫）
    if (!parsed.system_settings || !parsed.beds || !parsed.wards) {
      throw new Error('無効なバックアップファイルフォーマットです。');
    }
    // 復元前に現在のDBを保全する
    if (fs.existsSync(DB_FILE)) {
      try {
        fs.copyFileSync(DB_FILE, DB_FILE + '.before_restore');
        console.log('[DB] 復元前のDBをバックアップしました:', DB_FILE + '.before_restore');
      } catch (bakErr) {
        console.warn('[DB] 復元前バックアップの作成に失敗しました:', bakErr.message);
      }
    }
    // 監査ログ専用ファイルも同様に復元前の状態を保全する
    // (db.jsonと違い、リストア操作自体はこのファイルを直接上書きしないため、
    // 保全しておかないと復元後に反映したバックアップ内容で無条件に置き換わってしまう)
    if (fs.existsSync(AUDIT_LOG_FILE)) {
      try {
        fs.copyFileSync(AUDIT_LOG_FILE, AUDIT_LOG_FILE + '.before_restore');
      } catch (bakErr) {
        console.warn('[AuditLog] 復元前バックアップの作成に失敗しました:', bakErr.message);
      }
    }
    // アトミックに上書きして復元する（自機のDB暗号化形式で保存）
    safeWriteFile(DB_FILE, encryptDbFileContent(plaintextJson));
    // リストアはDB全体を置き換える操作のため、バックアップにaudit_logsが
    // 埋め込まれていれば監査ログ専用ファイルも無条件に置き換える
    // (loadOrMigrateAuditLogsは「専用ファイルが無いときだけ移行」なので、
    // 既に専用ファイルがある通常運用でのリストアではこちらを使う必要がある)
    if (Array.isArray(parsed.audit_logs)) {
      rewriteAuditLogFile(parsed.audit_logs);
    }
    // writeDB()を経由しない直接書き込みのため、メモリキャッシュを無効化して次回読み込み時にディスクから再読込させる
    dbCache = null;
    dbCacheSignature = null;
    {
      const db = readDB();
      appendAuditLog(db, 'BACKUP_RESTORE', {
        targetType: 'database',
        targetId: path.basename(filePath),
        actorType: 'local_ui',
        details: { encrypted: fileContent.startsWith(BACKUP_ENCRYPTION_MAGIC), fileName: path.basename(filePath) },
      });
      if (!writeDB(db)) {
        console.warn('[DB] 復元操作の監査ログの保存に失敗しました(復元自体は正常に完了しています)');
      }

      // 端末役割ファイル(terminal_role.json)を復元後のDBに同期する。ここで揃えないと、
      // 次回起動時に repairShareModeBeforeServerStart() が「復元前の役割」を正としてDBを
      // 上書きしてしまい、バックアップに含まれるshare_mode/parent_ipが復元直後の1回しか
      // 有効にならない（次回起動で静かに元へ戻る）落とし穴になる。
      const restoredShareMode = normalizeShareMode(getSettingRecord(db, 'share_mode')?.value);
      const restoredParentIp = String(getSettingRecord(db, 'parent_ip')?.value || '');
      writeTerminalRole({ shareMode: restoredShareMode, parentIp: restoredParentIp });
      // localStorageはメインプロセスから触れないため、復元後の役割をrendererへ返して
      // 再起動の前に cfg_share_mode / cfg_parent_ip を揃えてもらう。これが無いと
      // 「DBと役割ファイルは親機／localStorageは子機」のような食い違いが残り、
      // 3005で配信しつつ子機として振る舞う状態になる。
      return { success: true, shareMode: restoredShareMode, parentIp: restoredParentIp };
    }
  } catch (err) {
    console.error('[DB Restore Error]', err);
    return { success: false, message: err.message };
  }
});

// IPC通信で親機PC自身のローカルIPアドレス一覧を取得する
handleTrusted('get-local-ips', () => {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push({ name, address: iface.address });
      }
    }
  }
  return addresses;
});

// IPC通信でデータベースの保存先設定情報を取得する
handleTrusted('get-database-storage-info', () => {
  const currentMode = DB_FILE.includes(COMMON_DATA_DIR) ? 'common' : 'user';
  return {
    currentMode,
    userPath: path.join(USER_DATA_DIR, 'db.json'),
    commonPath: path.join(COMMON_DATA_DIR, 'db.json'),
    currentPath: DB_FILE,
    hasCommonWritePermission: checkCommonWritePermission()
  };
});

// IPC通信で取り込み元CSVのアーカイブフォルダの状況を返す（セキュリティ C-1: 平文残留の可視化）
handleTrusted('get-archive-info', () => {
  try {
    const watchDir = resolveWatchDir();
    if (!watchDir) return { exists: false, count: 0 };
    const archiveDir = path.join(watchDir, 'archive');
    if (!fs.existsSync(archiveDir)) return { exists: false, count: 0 };
    return { exists: true, count: countArchiveFiles(archiveDir), path: archiveDir };
  } catch (err) {
    return { exists: false, count: 0, error: err.message };
  }
});

// IPC通信で保守画面向けの概況情報を返す
handleTrusted('get-db-info', () => {
  const db = readDB();
  let fileSizeBytes = 0;
  try { fileSizeBytes = fs.existsSync(DB_FILE) ? fs.statSync(DB_FILE).size : 0; } catch {}
  let auditFileSizeBytes = 0;
  try { auditFileSizeBytes = fs.existsSync(AUDIT_LOG_FILE) ? fs.statSync(AUDIT_LOG_FILE).size : 0; } catch {}
  let retainedBackupBytes = 0;
  let retainedBackupCount = 0;
  try {
    const candidates = [DB_FILE + '.bak', DB_FILE + '.before_restore', AUDIT_LOG_FILE + '.before_restore'];
    const auditName = path.basename(AUDIT_LOG_FILE);
    for (const name of fs.readdirSync(path.dirname(AUDIT_LOG_FILE))) {
      if (name.startsWith(auditName + '.oversized-')) candidates.push(path.join(path.dirname(AUDIT_LOG_FILE), name));
    }
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      retainedBackupBytes += fs.statSync(candidate).size;
      retainedBackupCount++;
    }
  } catch (error) { console.warn('[DB] バックアップ容量の取得に失敗:', error); }
  const lastBackupSetting = db.system_settings?.find(s => s.id === 'last_backup_at');
  return {
    appVersion: app.getVersion(),
    dbPath: DB_FILE,
    fileSizeBytes,
    auditFileSizeBytes,
    auditMaxFileBytes: AUDIT_LOG_MAX_FILE_BYTES,
    retainedBackupBytes,
    retainedBackupCount,
    counts: {
      transfer_events: (db.transfer_events || []).length,
      transfer_status_logs: (db.transfer_status_logs || []).length,
      audit_logs: (db.audit_logs || []).length,
      import_logs: (db.import_logs || []).length,
      calls: (db.calls || []).length,
      beds: (db.beds || []).length,
      wards: (db.wards || []).length,
    },
    lastBackupAt: lastBackupSetting?.value ? Number(lastBackupSetting.value) : null,
  };
});

// IPC通信でトラブルシューティング用の診断情報を1ファイルに出力する
handleTrusted('export-diagnostics-bundle', async () => {
  if (!mainWindow) return { success: false, message: 'Window not found' };
  const { filePath } = await dialog.showSaveDialog(mainWindow, {
    title: '診断情報の保存',
    defaultPath: `transboard_diagnostics_${new Date().toISOString().slice(0, 10)}.txt`,
    filters: [{ name: 'Text Files', extensions: ['txt'] }]
  });
  if (!filePath) return { success: false, message: 'Cancelled' };

  try {
    const db = readDB();
    let fileSizeBytes = 0;
    try { fileSizeBytes = fs.existsSync(DB_FILE) ? fs.statSync(DB_FILE).size : 0; } catch {}

    const importLogsTail = (db.import_logs || []).slice(-30);
    const redactedForDiag = redactCredentials(redactPatientData({ import_logs: importLogsTail }));

    let debugLogTail = '(debug.logはまだありません)';
    try {
      const logPath = getDebugLogPath();
      if (fs.existsSync(logPath)) {
        const lines = fs.readFileSync(logPath, 'utf-8').split('\n');
        debugLogTail = lines.slice(-200).join('\n');
      }
    } catch (e) {
      debugLogTail = `(debug.logの読み込みに失敗: ${e.message})`;
    }

    const shareMode = db.system_settings?.find(s => s.id === 'share_mode')?.value || 'parent';
    const lines = [
      '=== TransBoard 診断情報バンドル ===',
      `出力日時: ${new Date().toISOString()}`,
      `アプリバージョン: ${app.getVersion()}`,
      `OS: ${os.platform()} ${os.release()} (${os.arch()})`,
      `ホスト名: ${os.hostname()}`,
      `稼働モード: ${shareMode}`,
      `DBパス: ${DB_FILE}`,
      `DBファイルサイズ: ${fileSizeBytes} bytes`,
      `テーブル件数: transfer_events=${(db.transfer_events || []).length}, transfer_status_logs=${(db.transfer_status_logs || []).length}, audit_logs=${(db.audit_logs || []).length}, import_logs=${(db.import_logs || []).length}, calls=${(db.calls || []).length}, beds=${(db.beds || []).length}, wards=${(db.wards || []).length}`,
      '',
      '=== 直近の取り込みログ（最大30件、患者情報は除去済み） ===',
      JSON.stringify(redactedForDiag.import_logs || [], null, 2),
      '',
      '=== debug.log（直近200行） ===',
      debugLogTail,
    ];
    fs.writeFileSync(filePath, lines.join('\n'), 'utf-8');
    return { success: true, filePath };
  } catch (err) {
    console.error('[Diagnostics Export Error]', err);
    return { success: false, message: err.message };
  }
});

// IPC通信でDBファイル暗号化（safeStorage）の可用性を返す（セキュリティ B-3: 平文フォールバック時の警告表示用）
  handleTrusted('get-encryption-status', () => {
    const available = !!(safeStorage && safeStorage.isEncryptionAvailable());
    let dbIsEncrypted = false;
    let dbExists = false;
    try {
      dbExists = fs.existsSync(DB_FILE);
      if (dbExists) {
        const head = Buffer.alloc(DB_ENCRYPTION_PREFIX.length);
        const fd = fs.openSync(DB_FILE, 'r');
        try {
          fs.readSync(fd, head, 0, head.length, 0);
        } finally {
          fs.closeSync(fd);
        }
        dbIsEncrypted = head.toString('utf8') === DB_ENCRYPTION_PREFIX;
      }
    } catch {}
    return { available, dbIsEncrypted, dbExists };
  });

// IPC通信でデータベースの保存先設定を変更する
handleTrusted('change-database-storage-mode', (event, mode) => {
  if (!['user', 'common'].includes(mode)) return { success: false, message: '保存先が不正です' };
  const targetDir = mode === 'common' ? COMMON_DATA_DIR : USER_DATA_DIR;
  try {
    migrateStorage({
      sourceDir: path.dirname(DB_FILE), targetDir,
      validateDb: raw => { const db = JSON.parse(decryptDbFileContent(raw)); if (!Array.isArray(db.system_settings)) throw Error('DB形式を確認できません'); },
      commitMode: () => safeWriteFile(GLOBAL_CONFIG_FILE, JSON.stringify({ mode }, null, 2)),
    });
    return { success: true, message: 'DBと監査ログの移行を検証しました。再起動して反映します。復旧用の古いファイルは移行元フォルダに保管されます: ' + path.dirname(DB_FILE) };
  } catch (error) {
    return { success: false, message: '保存先を変更しませんでした: ' + error.message };
  }
});

// 接続中デバイス管理（ハートビート方式）
const connectedDevices = Object.create(null); // { deviceId: { name, ip, mode, lastSeen, wardId } }
const DEVICE_TIMEOUT_MS = 30000; // 30秒無応答で切断扱い
const MAX_REQUEST_BODY_BYTES = 5 * 1024 * 1024; // 外部HTTP APIの最大リクエストボディ (5MB)
const MAX_DEVICE_ID_LENGTH = 64;
const MAX_HEARTBEAT_FIELD_LENGTH = 200;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const HEARTBEAT_TEXT_FIELDS = ['name', 'hostname', 'wardId', 'mode', 'page', 'appVersion', 'isElevated'];

function sanitizeHeartbeatText(value) {
  if (typeof value !== 'string') return undefined;
  return value.slice(0, MAX_HEARTBEAT_FIELD_LENGTH);
}

function sanitizeHeartbeatInfo(info) {
  if (!info || typeof info !== 'object') return null;
  const deviceId = typeof info.deviceId === 'string' ? info.deviceId.trim() : '';
  if (!deviceId || deviceId.length > MAX_DEVICE_ID_LENGTH) return null;
  if (!DEVICE_ID_PATTERN.test(deviceId)) return null;

  const sanitized = { deviceId };
  HEARTBEAT_TEXT_FIELDS.forEach(field => {
    const value = sanitizeHeartbeatText(info[field]);
    if (value !== undefined) sanitized[field] = value;
  });
  return sanitized;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function getActiveDevices() {
  const now = Date.now();
  // secondsAgoはサーバー自身の時計で計算して返す。各端末が自分の時計で
  // lastSeen(親機の絶対時刻)との差分を計算し直すと、端末間の時計のずれが
  // そのまま「応答なし」の誤表示や見逃しにつながるため
  return Object.values(connectedDevices)
    .filter(d => (now - d.lastSeen) < DEVICE_TIMEOUT_MS)
    .map(d => ({ ...d, secondsAgo: Math.max(0, Math.floor((now - d.lastSeen) / 1000)) }));
}

// ハートビート送信元(親機自身のローカルIPC・子機からのHTTP)で共通の登録処理。
// 不正なペイロード(deviceId欠落等)はレジストリへ書き込まず、その旨を
// 呼び出し元へ返す（以前は常にsuccess:trueを返しており、無効なdeviceIdの
// 端末が「接続中」と表示され続けたまま他端末からは永久に見えなくなっていた）
function applyHeartbeat(info, ip) {
  const sanitizedInfo = sanitizeHeartbeatInfo(info);
  if (!sanitizedInfo) return { success: false, message: 'Invalid device heartbeat payload' };
  connectedDevices[sanitizedInfo.deviceId] = {
    ...sanitizedInfo,
    ip: ip || '',
    lastSeen: Date.now(),
  };
  return { success: true };
}

// 接続機器レジストリの定期クリーンアップ（切断・再インストール等で使われなくなった
// deviceIdがconnectedDevicesに残り続けメモリを圧迫するのを防ぐ。表示側の
// getActiveDevicesは読み取り時にフィルタするだけで削除しないため、別途GCする）
const DEVICE_ENTRY_MAX_AGE_MS = 10 * 60 * 1000; // 10分無応答でレジストリから削除
setInterval(() => {
  const now = Date.now();
  for (const deviceId in connectedDevices) {
    if ((now - connectedDevices[deviceId].lastSeen) >= DEVICE_ENTRY_MAX_AGE_MS) {
      delete connectedDevices[deviceId];
    }
  }
}, 60000); // 60秒毎に実行

const PASSCODE_SALT = 'transboard-passcode-v1';
const PASSCODE_MAX_ATTEMPTS = 5;
const PASSCODE_LOCKOUT_MS = 60 * 1000;
const passcodeAttempts = new Map();

function hashLegacyAdminPasscode(raw) {
  return `SHA256:${crypto.createHash('sha256')
    .update(`${String(raw)}${PASSCODE_SALT}`, 'utf8')
    .digest('hex')}`;
}

function timingSafeStringEqual(left, right) {
  const a = Buffer.from(String(left), 'utf8');
  const b = Buffer.from(String(right), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function getStoredAdminPasscode() {
  const db = readDB();
  return String(getSettingRecord(db, 'admin_passcode')?.value || '');
}

function isWeakAdminPasscode(raw) {
  const value = String(raw || '').trim();
  if (value.length < 6 || value.length > 128) return true;
  if (/^(\d)\1+$/.test(value)) return true;
  if (['000000', '111111', '123456', '654321', '12345678', 'password', 'passcode'].includes(value.toLowerCase())) {
    return true;
  }
  const digits = value.split('').map(character => Number(character));
  if (digits.every(number => Number.isInteger(number))) {
    const ascending = digits.every((number, index) => (
      index === 0 || number === digits[index - 1] + 1
    ));
    const descending = digits.every((number, index) => (
      index === 0 || number === digits[index - 1] - 1
    ));
    if (ascending || descending) return true;
  }
  return false;
}

function hashAdminPasscode(raw) {
  const salt = crypto.randomBytes(16);
  const derivedKey = crypto.scryptSync(String(raw), salt, 64);
  return `SCRYPT:${salt.toString('base64')}:${derivedKey.toString('base64')}`;
}

function verifyStoredAdminPasscode(rawPasscode, stored) {
  if (stored.startsWith('SCRYPT:')) {
    const [, saltBase64, hashBase64, ...extra] = stored.split(':');
    if (!saltBase64 || !hashBase64 || extra.length > 0) return false;
    try {
      const salt = Buffer.from(saltBase64, 'base64');
      const expected = Buffer.from(hashBase64, 'base64');
      const actual = crypto.scryptSync(String(rawPasscode), salt, expected.length);
      return expected.length > 0 &&
        actual.length === expected.length &&
        crypto.timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }
  const candidate = stored.startsWith('SHA256:')
    ? hashLegacyAdminPasscode(rawPasscode)
    : String(rawPasscode);
  return timingSafeStringEqual(candidate, stored);
}

function getAdminPasscodeStatus() {
  const stored = getStoredAdminPasscode();
  const defaultHash = hashLegacyAdminPasscode('0000');
  return {
    success: true,
    requiresSetup:
      !stored ||
      stored === '0000' ||
      timingSafeStringEqual(stored, defaultHash) ||
      (!stored.startsWith('SCRYPT:') && !stored.startsWith('SHA256:') && isWeakAdminPasscode(stored)),
  };
}

function setAdminPasscode(rawPasscode) {
  const passcode = typeof rawPasscode === 'string' ? rawPasscode.trim() : '';
  if (isWeakAdminPasscode(passcode)) {
    return {
      success: false,
      message: 'パスコードは6文字以上で、連番・同一数字のみ・推測されやすい値は避けてください',
    };
  }

  const db = readDB();
  if (isClientTerminal(db)) {
    return { success: false, message: '管理者パスコードは親機でのみ変更できます' };
  }
  const record = getSettingRecord(db, 'admin_passcode');
  const newValue = hashAdminPasscode(passcode);
  if (record) record.value = newValue;
  else {
    db.system_settings = db.system_settings || [];
    db.system_settings.push({ id: 'admin_passcode', value: newValue });
  }
  appendAuditLog(db, 'UPDATE', {
    targetType: 'system_settings',
    targetId: 'admin_passcode',
    actorType: 'local_ui',
    before: { id: 'admin_passcode', value: '[changed]' },
    after: { id: 'admin_passcode', value: '[changed]' },
  });
  if (!writeDB(db)) {
    return { success: false, message: 'パスコードを保存できませんでした' };
  }
  passcodeAttempts.clear();
  return { success: true };
}

function verifyAdminPasscodeAttempt(rawPasscode, rateKey) {
  const passcode = typeof rawPasscode === 'string' ? rawPasscode : '';
  if (passcode.length > 128) {
    return { success: false, valid: false, message: 'Invalid passcode' };
  }

  const key = String(rateKey || 'unknown').slice(0, 160);
  const now = Date.now();
  const state = passcodeAttempts.get(key) || { attempts: 0, lockedUntil: 0 };
  if (state.lockedUntil > now) {
    return {
      success: false,
      valid: false,
      locked: true,
      retryAfterSeconds: Math.ceil((state.lockedUntil - now) / 1000),
    };
  }

  const stored = getStoredAdminPasscode();
  const valid = Boolean(stored && verifyStoredAdminPasscode(passcode, stored));

  if (valid) {
    passcodeAttempts.delete(key);
    return { success: true, valid: true };
  }

  state.attempts += 1;
  if (state.attempts >= PASSCODE_MAX_ATTEMPTS) {
    state.attempts = 0;
    state.lockedUntil = now + PASSCODE_LOCKOUT_MS;
  }
  passcodeAttempts.set(key, state);
  return {
    success: true,
    valid: false,
    locked: state.lockedUntil > now,
    retryAfterSeconds: state.lockedUntil > now
      ? Math.ceil((state.lockedUntil - now) / 1000)
      : 0,
  };
}

// APIトークンの生成・確保（外部HTTP API全体のアクセス保護）
// 未設定の場合のみランダムトークンを生成して保存する（既存トークンは維持）
function ensureApiToken() {
  const db = readDB();
  const setting = (db.system_settings || []).find(s => s.id === 'api_token');
  if (setting && setting.value) return setting.value;

  const token = crypto.randomBytes(32).toString('hex');
  if (setting) {
    setting.value = token;
  } else {
    db.system_settings = db.system_settings || [];
    db.system_settings.push({ id: 'api_token', value: token });
  }
  if (!writeDB(db)) {
    console.error('[Security] APIトークンの永続化に失敗しました。今回の起動中は使用できますが、再起動すると別のトークンが生成され、既存の子機と不整合になります。ディスク容量や書き込み権限を確認してください。');
  } else {
    console.log('[Security] APIトークンを生成しました（子機側の共有・ネットワーク設定に同じ値を入力してください）');
  }
  return token;
}

// 親機を識別するID。APIトークンは全機共通のため、別マシンが親機になっても
// 子機は何の警告もなくそちらへ接続してしまう。子機がこの値の変化を見て
// 「接続先の親機が入れ替わった」ことに気づけるようにする。
// 注: これは切り替わりの検知であって、同一LAN上に親機が同時に2台存在する
// 状態そのものの検知ではない（それにはmDNS等の探索が必要）。
function ensureParentInstanceId() {
  const db = readDB();
  const setting = getSettingRecord(db, 'parent_instance_id');
  if (setting && setting.value) return setting.value;

  const instanceId = crypto.randomBytes(16).toString('hex');
  if (setting) {
    setting.value = instanceId;
  } else {
    db.system_settings = db.system_settings || [];
    db.system_settings.push({ id: 'parent_instance_id', value: instanceId });
  }
  if (!writeDB(db)) {
    console.error('[Server] 親機インスタンスIDの永続化に失敗しました。今回の起動中は使用できますが、再起動すると別のIDが生成され、子機側で「接続先の親機が入れ替わった」と誤検知される可能性があります。ディスク容量や書き込み権限を確認してください。');
  } else {
    console.log('[Server] 親機インスタンスIDを生成しました');
  }
  return instanceId;
}

// 外部(子機)からのPOSTリクエストを処理する各ハンドラの冒頭で共通の
// 「メソッドチェック→APIトークン検証」を行う。認証失敗時はwarnLabelを
// 含むログを出す(どのエンドポイントで失敗したか区別するため)
function requireExternalAuth(isExternal, apiToken, warnLabel) {
  if (isExternal && !isValidApiToken(apiToken)) {
    console.warn(`[Security] ${warnLabel}APIトークン認証失敗`);
    return false;
  }
  return true;
}

// POSTリクエストのJSON本文を安全にパースする共通ヘルパー
function parseJsonBody(bodyStr) {
  try {
    return { ok: true, payload: JSON.parse(bodyStr || '{}') };
  } catch {
    return { ok: false, payload: null };
  }
}

function isValidApiToken(apiToken) {
  // system_settingsの1レコードを読むだけで一切ミューテーションしないため、
  // DB全体をディープコピーするreadDB()ではなく非クローン版で十分。
  // isExternal経路では複数箇所(HTTPサーバー入口・処理内の冗長な再チェック・
  // 各ハンドラ)で毎リクエスト呼ばれるため、ここのクローンコストが
  // 子機ポーリング頻度×接続台数に比例して親機側に積み重なっていた。
  const db = readDbShared();
  const tokenSetting = (db.system_settings || []).find(s => s.id === 'api_token');
  const expectedToken = String(tokenSetting?.value || '');
  const receivedToken = typeof apiToken === 'string' ? apiToken : '';
  if (!expectedToken || !receivedToken) return false;
  const expected = Buffer.from(expectedToken, 'utf8');
  const received = Buffer.from(receivedToken, 'utf8');
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

async function processParentActionRequest(method, action, bodyStr, apiToken, requestMeta = {}) {
  if (!isValidApiToken(apiToken)) {
    console.warn(`[Security] 親機操作APIトークン認証失敗: action=${action}`);
    return { success: false, message: 'Unauthorized', unauthorized: true };
  }
  if (method !== 'GET' && method !== 'POST') {
    return { success: false, message: 'Method Not Allowed' };
  }

  let payload = {};
  if (bodyStr) {
    try { payload = JSON.parse(bodyStr); } catch { payload = {}; }
  }

  switch (action) {
    case 'save-smb-server-profile':
      return saveSmbServerProfile(payload);
    case 'save-import-settings':
      return saveImportSettingsOnParent(payload.settings || {}, requestMeta);
    case 'manual-import':
      return appendParentActionAudit(action, await triggerManualImportOnParent(), requestMeta);
    case 'update-watch-directory':
      return appendParentActionAudit(action, updateWatchDirectoryOnParent(payload.path || payload.newPath || '', { isExternal: true }), requestMeta);
    case 'odbc-dsns':
      return appendParentActionAudit(action, { success: true, ...getOdbcDsnsOnParent() }, requestMeta);
    case 'odbc-tables':
      return appendParentActionAudit(action, await getOdbcTablesOnParent(payload), requestMeta);
    case 'odbc-test':
      return appendParentActionAudit(action, await testOdbcConnectionOnParent(payload), requestMeta);
    case 'odbc-preview':
      return appendParentActionAudit(action, await previewOdbcQueryOnParent(payload), requestMeta);
    case 'odbc-sync':
      return appendParentActionAudit(action, await runOdbcSyncOnParent(payload), requestMeta);
    case 'schedule-feed-import':
      return appendParentActionAudit(action, await triggerScheduleFeedImportOnParent(payload.feedId), requestMeta);
    case 'schedule-feed-headers': {
      const requestedFolder = String(payload.folderPath || '').trim();
      const headerDb = readDB();
      const ownerFeed = findFeedForFolder(headerDb, requestedFolder);
      const result = ownerFeed
        ? readScheduleCsvHeaders(requestedFolder, payload.encoding, readFeedSmbCredentials(headerDb, ownerFeed))
        : { success: false, ok: false, reason: 'not_configured', message: '子機では監視フォルダを保存してからヘッダを読み込んでください。' };
      return appendParentActionAudit(action, result, requestMeta);
    }
    case 'schedule-feed-datetime-preview':
      // 入力のたびに高頻度で呼ばれる純粋計算(ファイルアクセス・副作用無し)のため、
      // schedule-feed-headers等と異なり監査ログ(appendParentActionAudit)は残さない
      return previewScheduleDatetime(payload?.sampleRow, payload?.mode, payload?.dateCol, payload?.timeCol, payload?.dateFormat);
    case 'save-schedule-feed-smb-password': {
      // フィード個別のSMBパスワードはsystem_settingsのフィード専用IDへ入るため、
      // 子機からは通常の書き込み経路(isWriteBlocked)で拒否される。ここを唯一の
      // 入口にして、実在するフィードのIDに対してのみ書き込む。
      const feedId = String(payload.feedId || '').trim();
      const passwordDb = readDB();
      if (!feedId || !(passwordDb.schedule_feeds || []).some(f => String(f.id) === feedId)) {
        return appendParentActionAudit(action, { success: false, message: 'フィードが見つかりません' }, requestMeta);
      }
      const settingId = feedSmbPasswordSettingId(feedId);
      const rawPassword = String(payload.password ?? '');
      passwordDb.system_settings = passwordDb.system_settings || [];
      if (rawPassword === MASKED_SECRET_VALUE) {
        // マスク値は「変更なし」。既存の値をそのまま残す
        return appendParentActionAudit(action, { success: true, unchanged: true }, requestMeta);
      }
      const existing = passwordDb.system_settings.find(s => s.id === settingId);
      if (rawPassword === '') {
        if (existing) passwordDb.system_settings = passwordDb.system_settings.filter(s => s.id !== settingId);
      } else if (existing) {
        existing.value = rawPassword;
      } else {
        passwordDb.system_settings.push({ id: settingId, value: rawPassword });
      }
      if (!writeDB(passwordDb)) {
        return appendParentActionAudit(action, { success: false, message: 'データベースの保存に失敗しました' }, requestMeta);
      }
      return appendParentActionAudit(action, { success: true }, requestMeta);
    }
    case 'reload-schedule-feed-triggers':
      return appendParentActionAudit(action, reloadScheduleFeedTriggersOnParent(), requestMeta);
    default:
      return { success: false, message: 'Unknown parent action' };
  }
}

// 'save-import-settings'アクションの実処理。他のcaseと違いappendParentActionAudit
// ではなく、保存内容(settingIds)を含む詳細な監査ログを自前で残すため、独立した
// 関数として切り出す(processParentActionRequestのswitch内は他caseと同様の
// 一行デリゲートに揃える)。
function saveImportSettingsOnParent(settings, requestMeta = {}, { actorType = 'child_api', isExternal = true, reloadWatchers = true } = {}) {
  let entries;
  try { entries = prepareImportSettings(settings, MASKED_SECRET_VALUE); }
  catch (error) { return { success: false, message: error.message }; }
  const next = readDB();
  if (isClientTerminal(next)) return { success: false, message: '連携設定は親機でのみ保存できます' };
  const hasImportDirectory = Object.prototype.hasOwnProperty.call(settings, 'import_directory');
  // DBへ書き込む前に監視先を検証し、設定だけ保存されて監視が壊れる状態を防ぐ。
  let watchValidation = null;
  if (hasImportDirectory) {
    watchValidation = validateWatchDirectoryOnParent(String(settings.import_directory || ''), { isExternal });
    if (!watchValidation.success) return watchValidation;
  }
  const db = applyImportSettings(next, entries);
  appendAuditLog(db, 'PARENT_ACTION', {
    targetType: 'parent-actions',
    targetId: 'save-import-settings',
    actorType,
    remoteIp: requestMeta.remoteIp || '',
    after: { settingIds: entries.map(([id]) => id) },
    details: { action: 'save-import-settings' },
  });
  if (!writeDB(db)) {
    return { success: false, message: '連携設定を保存できませんでした。' };
  }
  // 監視に影響しうる項目(import_directory以外にもimport_schedule・
  // import_connection_type・ODBC/SMB関連等)が部分的に送られてきた場合でも
  // 監視が古いままにならないよう、書き込み成功後は無条件で再読み込みする。
  // setupImportTrigger/setupScheduleFeedTriggersは冒頭で既存の監視を必ず
  // 停止してから張り直すため、変更が無かった場合でも安全な冪等操作である。
  if (reloadWatchers) {
    setupImportTrigger();
    setupScheduleFeedTriggers();
  }
  return { success: true };
}

// 親機としてのHTTP共有サーバー起動
let parentHttpServer = null;

// 共有サーバーを停止する。親機→子機へ切り替えたとき、再起動を促すだけでは
// 断られた場合に3005で配信を続けたまま子機として振る舞う（＝実質2台目の親機）
// ため、役割変更時にその場で閉じられる手段を用意する。
function stopParentServer() {
  if (!parentHttpServer) return { success: true, stopped: false };
  try { parentHttpServer.close(); } catch {}
  parentHttpServer = null;
  console.log('[Server] 共有サーバー（ポート3005）を停止しました');
  return { success: true, stopped: true };
}

function startParentServer() {
  if (parentHttpServer) return;
  ensureApiToken();
  ensureParentInstanceId();
  
  parentHttpServer = http.createServer((req, res) => {
    // CORSヘッダーを追加し、他のPC（子機）からの接続を許可
    // 子機はfile://から読み込まれ、Origin: null としてリクエストするためオリジン限定はできない。
    // 実質的なアクセス制御は、後段のAPIトークン検証で全/apiリクエストに対して行う。
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Token');

    // Chromium の Private Network Access (PNA) 対応:
    // file:// 等の「不明なアドレス空間」からLAN内プライベートIPへの fetch は、
    // Chrome 130+ で明示許可のプリフライトが必須になった（Access-Control-Allow-Origin だけでは不可）。
    // これが無いと、子機からの通信がプリフライト段階で無言でブロックされる。
    if (req.headers['access-control-request-private-network']) {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    // 静的アップデートファイルの配信 (親機配信サーバー機能)
    if (req.url.startsWith('/updates/')) {
      const updateToken = typeof req.headers['x-api-token'] === 'string'
        ? req.headers['x-api-token']
        : '';
      if (!isValidApiToken(updateToken)) {
        console.warn('[Security] 更新ファイル配信のAPIトークン認証失敗');
        sendJson(res, 401, { success: false, message: 'Unauthorized', unauthorized: true });
        return;
      }

      // ダウンロード側（download-and-install-update）はファイル名を
      // encodeURIComponentしてリクエストするため、ここでも対称にデコードする。
      // デコード後の文字列にパス区切りが混入し得るため、拡張子チェックだけでなく
      // 実際の解決先がupdatesDir配下に収まっていることも別途検証する。
      let fileName;
      try {
        fileName = decodeURIComponent(path.basename(req.url.split('?')[0]));
      } catch {
        sendJson(res, 404, { success: false, message: 'Update File Not Found' });
        return;
      }
      if (!/^(latest\.yml|.+\.(?:exe|blockmap))$/i.test(fileName)) {
        sendJson(res, 404, { success: false, message: 'Update File Not Found' });
        return;
      }
      const updatesDir = path.join(app.getPath('userData'), 'updates');
      const filePath = path.join(updatesDir, fileName);
      const updatesDirWithSep = path.resolve(updatesDir) + path.sep;
      if (!path.resolve(filePath).startsWith(updatesDirWithSep)) {
        sendJson(res, 404, { success: false, message: 'Update File Not Found' });
        return;
      }

      // updatesディレクトリが存在しない場合は作成
      if (!fs.existsSync(updatesDir)) {
        fs.mkdirSync(updatesDir, { recursive: true });
      }

      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        let contentType = 'application/octet-stream';
        if (fileName.endsWith('.yml')) contentType = 'text/yaml; charset=utf-8';
        else if (fileName.endsWith('.json')) contentType = 'application/json; charset=utf-8';

        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
        });
        const readStream = fs.createReadStream(filePath);
        readStream.on('error', (err) => {
          console.error('[Parent Server] ファイル配信エラー:', err.message);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
          }
          res.end(JSON.stringify({ success: false, message: 'File read error' }));
        });
        readStream.pipe(res);
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: 'Update File Not Found' }));
      }
      return;
    }

    // "/api/"で始まるリクエストのみ処理
    if (!req.url.startsWith('/api/')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, message: 'Not Found' }));
      return;
    }

    const cleanUrl = req.url.replace(/^\/api\//, '');

    // マスター、端末一覧、WebRTCを含む全APIを認証する。患者情報だけを保護すると、
    // 未認証端末から業務設定や表示内容を改変できるため、例外は設けない。
    const apiToken = typeof req.headers['x-api-token'] === 'string'
      ? req.headers['x-api-token']
      : '';
    if (!isValidApiToken(apiToken)) {
      console.warn(`[Security] APIトークン認証失敗: path=${cleanUrl.split('?')[0]}`);
      sendJson(res, 401, { success: false, message: 'Unauthorized', unauthorized: true });
      return;
    }
    
    const contentLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
      sendJson(res, 413, { success: false, message: 'Request body too large' });
      return;
    }

    // リクエストボディの受信
    const bodyChunks = [];
    let bodyBytes = 0;
    let bodyTooLarge = false;
    req.on('data', chunk => {
      if (bodyTooLarge) return;
      bodyBytes += chunk.length;
      if (bodyBytes > MAX_REQUEST_BODY_BYTES) {
        bodyTooLarge = true;
        sendJson(res, 413, { success: false, message: 'Request body too large' });
        req.destroy();
        return;
      }
      bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', async () => {
      if (bodyTooLarge) return;
      // Nodeのdataイベント境界はUTF-8文字境界を保証しないため、Bufferで結合してから一度だけ復号する。
      const body = Buffer.concat(bodyChunks).toString('utf8');
      try {
        let result;
        const remoteIp = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
        if (cleanUrl === 'auth/passcode-status' && req.method === 'GET') {
          result = getAdminPasscodeStatus();
        } else if (cleanUrl === 'auth/verify-passcode' && req.method === 'POST') {
          let payload;
          try { payload = JSON.parse(body || '{}'); } catch { payload = {}; }
          result = verifyAdminPasscodeAttempt(payload.passcode, `remote:${remoteIp}`);
        } else if (cleanUrl.startsWith('webrtc/')) {
          if (!isValidApiToken(req.headers['x-api-token'])) {
            console.warn('[Security] WebRTCシグナリングのAPIトークン認証失敗');
            result = { success: false, message: 'Unauthorized', unauthorized: true };
          } else {
            result = processWebrtcRequest(req.method, cleanUrl, body);
          }
        } else if (cleanUrl === 'audit/write') {
          result = processAuditWriteRequest(req.method, body, true, req.headers['x-api-token'], {
            remoteIp,
          });
        } else if (cleanUrl === 'status/update') {
          result = await processStatusUpdateRequest(req.method, body, true, req.headers['x-api-token'], {
            terminalRole: req.headers['x-terminal-role'],
          });
        } else if (cleanUrl === 'status/note') {
          result = processStatusNoteRequest(req.method, body, true, req.headers['x-api-token']);
        } else if (cleanUrl === 'status/ack') {
          result = processStatusAcknowledgeRequest(req.method, body, true, req.headers['x-api-token'], {
            remoteIp,
            terminalRole: req.headers['x-terminal-role'],
          });
        } else if (cleanUrl === 'transfer/start') {
          result = await processTransferStartRequest(req.method, body, true, req.headers['x-api-token'], {
            remoteIp,
            terminalRole: req.headers['x-terminal-role'],
          });
        } else if (cleanUrl.startsWith('parent-actions/')) {
          const action = cleanUrl.replace(/^parent-actions\//, '').split('?')[0];
          result = await processParentActionRequest(req.method, action, body, req.headers['x-api-token'], {
            remoteIp,
          });
        } else if (cleanUrl.startsWith('device/')) {
          const action = cleanUrl.replace(/^device\//, '').split('?')[0];
          if (action === 'heartbeat' && req.method === 'POST') {
            let info;
            try { info = JSON.parse(body || '{}'); } catch { info = {}; }
            result = applyHeartbeat(info, remoteIp);
          } else if (action === 'list' && req.method === 'GET') {
            result = { success: true, devices: getActiveDevices() };
          } else if (action === 'disconnect' && req.method === 'POST') {
            // 認証は全端末共通のAPIトークン1個のみで、プロトコル上「どの子機か」を
            // 識別できない。そのためHTTP経由で許すと、任意の子機が他端末のdeviceIdを
            // 指定して一覧から消せてしまう（しかも消えた端末は約10秒後の
            // ハートビートで再登録されるだけで実効性も無い）。親機のUIからのみ行う。
            result = { success: false, message: '接続端末の切断は親機で行ってください' };
          } else {
            result = { success: false, message: 'Unknown device action' };
          }
        } else {
          // 外部からのHTTP APIリクエストのため isExternal = true
          result = await processDbRequest(req.method, cleanUrl, body, true, req.headers['x-api-token'], {
            remoteIp,
          });
        }
        res.writeHead(result && result.unauthorized ? 401 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      } catch (err) {
        console.error('[Parent Server Error]', err);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, message: 'Internal Server Error' }));
      }
    });
  });

  parentHttpServer.requestTimeout = 30000;
  parentHttpServer.headersTimeout = 10000;
  parentHttpServer.keepAliveTimeout = 5000;

  parentHttpServer.on('clientError', (err, socket) => {
    console.warn('[Parent Server] クライアント接続エラー:', err.message);
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
  });

  parentHttpServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      dialog.showMessageBox({
        type: 'warning',
        title: 'アプリが既に起動しています',
        message: 'アプリは既に起動しています。\nタスクバーまたはタスクトレイをご確認ください。',
        buttons: ['OK'],
      }).then(() => app.quit());
    } else {
      console.error('[Parent Server] サーバーエラー:', err.message);
    }
  });

  // 親機モードの LAN 待受。病棟内の子機から接続するため 0.0.0.0 にする。
  // 子機モードでは startParentServer() 自体を呼ばない。127.0.0.1 にはしない。
  parentHttpServer.listen(3005, '0.0.0.0', () => {
    console.log('[Parent Server] 共有サーバーが起動しました: http://0.0.0.0:3005');
  });
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('before-quit', () => {
    isQuitting = true;
    stopNfcWatcher();
    if (currentWatcher) {
      try { currentWatcher.close(); } catch {}
      currentWatcher = null;
    }
    if (scheduleFeedRetryTimer) {
      clearTimeout(scheduleFeedRetryTimer);
      scheduleFeedRetryTimer = null;
    }
    webrtcSignaling.dispose();
    stopParentServer();
    if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlocker.stop(powerSaveBlockerId);
      powerSaveBlockerId = null;
    }
  });

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

app.whenReady().then(() => {
  // 配布管理ツールが置いた初期設定の取り込みは、役割の自動修復より前に行う。
  // 後だと、取り込んだ役割が同じ起動の repairShareModeBeforeServerStart() に
  // 反映されず、初回起動が旧役割のまま動いてしまう
  provisioningResult = applyProvisioningFile();
  const shareMode = repairShareModeBeforeServerStart();
  createWindow();
  if (shareMode === 'parent') {
    createTray();
  }
  setupImportTrigger();
  setupScheduleFeedTriggers();
  cleanOldArchives();
  const archiveCleanupTimer = setInterval(cleanOldArchives, 24 * 60 * 60 * 1000);
  archiveCleanupTimer.unref();
  app.on('before-quit', () => clearInterval(archiveCleanupTimer));

  // ネットワーク共有モードに基づき、必要に応じて親機サーバーを起動
  const db = readDB();

  // 病床の更新が長期間発生しない環境でも保持期間が守られるよう、起動時に1回掃除する。
  // 実際に削除が発生したときだけ書き込む
  const prunedOccupancy = pruneBedOccupancyLogFromDb(db);
  const prunedEvents = shareMode === 'parent' ? pruneExpiredTransferEventsFromDb(db) : 0;
  if (prunedOccupancy > 0 || prunedEvents > 0) {
    console.log(`[DB Cleaner] Pruned ${prunedOccupancy} expired bed_occupancy_log entries at startup.`);
    console.log(`[DB Cleaner] Pruned ${prunedEvents} expired transfer_events entries at startup.`);
    if (!writeDB(db)) {
      console.warn('[DB Cleaner] 起動時クリーンアップ結果の保存に失敗しました。次回のクリーンアップ機会で再試行されます。');
    }
  }

  const shareModeSetting = db.system_settings?.find(s => s.id === 'share_mode') || { value: shareMode };
  if (normalizeShareMode(shareModeSetting.value) !== 'client') {
    startParentServer();
  }

  if (isNfcWatcherEnabled(db)) {
    startNfcWatcher();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else if (mainWindow) showMainWindow();
  });
}).catch(err => {
  console.error('[App] 起動中にエラーが発生しました:', err);
  dialog.showErrorBox('起動エラー', `アプリの起動に失敗しました。\n\n${err.message}`);
  app.quit();
});

} // end of gotTheLock else block

app.on('window-all-closed', () => {
  let shareMode = 'client';
  try {
    shareMode = normalizeShareMode(getSettingRecord(readDB(), 'share_mode')?.value);
  } catch (err) {
    console.error('[App] 終了時の設定読み込みに失敗しました:', err);
  }
  if (shareMode === 'parent') return;
  if (process.platform !== 'darwin') app.quit();
});

