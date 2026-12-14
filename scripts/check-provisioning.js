// 配布管理ツールが端末へ事前配置する provisioning.json の取り込み
// (main.js の applyProvisioningFile)を固定する回帰テスト。
//
// この機能は「平文のAPIトークンを一時的にディスクへ置く」という、性質上
// 慎重さが要る受け渡しを行う。そのため下記を重点的に検証する:
//   - 取り込みの成否に関わらず、平文ファイルが**必ず削除される**こと
//   - 有効期限切れ・形式不正のファイルを取り込まないこと
//   - 監査ログにトークンの値そのものを残さないこと
//
// ファイル削除まで含めて本物の挙動を確認したいため、fsはモックせず実物を使い、
// PROVISIONING_FILE だけをテンポラリディレクトリへ差し替えて実行する。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { readRoot, extractByBraceEnd } = require('./lib/extract-source');

const source = readRoot('main.js');

const { createProvisioning } = require('../main-modules/provisioning');

const managedFnSource = extractByBraceEnd(source, 'function isManagedDeployment() {');
assert(managedFnSource, 'isManagedDeployment()の抽出に失敗しました');

// 「未指定のフィールドは既存値を引き継ぐ」の実際の永続化を確認するため、
// この3つだけは実物(readTerminalRole/writeTerminalRole/safeWriteFile)を使う
const safeWriteFileSource = extractByBraceEnd(source, 'function safeWriteFile(targetPath, content) {');
assert(safeWriteFileSource, 'safeWriteFile()の抽出に失敗しました');
const readTerminalRoleSource = extractByBraceEnd(source, 'function readTerminalRole() {');
assert(readTerminalRoleSource, 'readTerminalRole()の抽出に失敗しました');
const writeTerminalRoleSource = extractByBraceEnd(source, 'function writeTerminalRole(');
assert(writeTerminalRoleSource, 'writeTerminalRole()の抽出に失敗しました');

function makeContext({ tokenResult = { success: true }, writeDbOk = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-provisioning-'));
  const state = {
    dir,
    provisioningFile: path.join(dir, 'provisioning.json'),
    managedFile: path.join(dir, 'managed_deployment.json'),
    roleWrites: [],
    tokenWrites: [],
    auditLogs: [],
    db: { system_settings: [{ id: 'wizard_completed', value: 'false' }] },
    dbWrites: 0,
    receipts: [],
  };

  const sandbox = {
    getTerminalSecretsPath: () => path.join(state.dir, 'secrets.json'),
    console: { log() {}, warn() {}, error() {} },
    fs,
    Date,
    JSON,
    Number,
    String,
    PROVISIONING_RESULT_FILE: path.join(state.dir, 'provisioning-result.json'),
    TERMINAL_ROLE_FILE: path.join(state.dir, 'terminal_role.json'),
    PROVISIONING_FILE: state.provisioningFile,
    MANAGED_DEPLOYMENT_FILE: state.managedFile,
    normalizeShareMode: (v) => (v === 'client' || v === 'child' ? 'client' : 'parent'),
    normalizeTerminalRole: (v) => (v === 'exam' ? 'exam' : 'ward'),
    writeTerminalRole(role) {
      fs.writeFileSync(path.join(state.dir, 'terminal_role.json'), JSON.stringify(role));
      state.roleWrites.push(role);
      return { ...role, updatedAt: Date.now() };
    },
    setTerminalApiToken(token) {
      if (tokenResult.success) fs.writeFileSync(path.join(state.dir, 'secrets.json'), 'new ciphertext');
      state.tokenWrites.push(token);
      return tokenResult;
    },
    safeWriteFile(target, content) {
      fs.writeFileSync(target, content, 'utf8');
    },
    readDB: () => state.db,
    writeDB: db => {
      state.dbWrites++;
      if (writeDbOk) state.db = db;
      return writeDbOk;
    },
    getSettingRecord: (db, id) => (db.system_settings || []).find((s) => s.id === id),
    appendAuditLog(db, action, opts) {
      state.auditLogs.push({ action, ...opts });
    },
  };

  const isManagedDeployment = vm.runInNewContext(managedFnSource + '\nisManagedDeployment', sandbox);
  return { state, isManagedDeployment, applyProvisioningFile: createProvisioning(sandbox) };
}

// makeContext()はwriteTerminalRoleをモックして「何が渡されたか」だけを見る。
// 「未指定のフィールドを既存値のまま引き継ぐ」という永続化そのものを確認するには
// 実物のreadTerminalRole/writeTerminalRoleを使い、実ファイルへ2回投入する必要がある
function makeRealRoleContext({ tokenResult = { success: true } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-provisioning-role-'));
  const state = {
    dir,
    provisioningFile: path.join(dir, 'provisioning.json'),
    managedFile: path.join(dir, 'managed_deployment.json'),
    roleFile: path.join(dir, 'terminal_role.json'),
    tokenWrites: [],
    auditLogs: [],
    db: { system_settings: [] },
  };

  const sandbox = {
    getTerminalSecretsPath: () => path.join(state.dir, 'secrets.json'),
    console: { log() {}, warn() {}, error() {} },
    fs,
    process,
    Date,
    JSON,
    Number,
    String,
    PROVISIONING_RESULT_FILE: path.join(state.dir, 'provisioning-result.json'),
    PROVISIONING_FILE: state.provisioningFile,
    MANAGED_DEPLOYMENT_FILE: state.managedFile,
    TERMINAL_ROLE_FILE: state.roleFile,
    normalizeShareMode: (v) => (v === 'client' || v === 'child' ? 'client' : 'parent'),
    normalizeTerminalRole: (v) => (v === 'exam' ? 'exam' : 'ward'),
    setTerminalApiToken(token) {
      if (tokenResult.success) fs.writeFileSync(path.join(state.dir, 'secrets.json'), 'new ciphertext');
      state.tokenWrites.push(token);
      return tokenResult;
    },
    readDB: () => state.db,
    writeDB: () => true,
    getSettingRecord: (db, id) => (db.system_settings || []).find((s) => s.id === id),
    appendAuditLog(db, action, opts) {
      state.auditLogs.push({ action, ...opts });
    },
  };

  const ctx = vm.runInNewContext(
    `${safeWriteFileSource}\n${readTerminalRoleSource}\n${writeTerminalRoleSource}\n`
    + '({ safeWriteFile, readTerminalRole, writeTerminalRole })',
    sandbox
  );
  return { state, ...ctx, applyProvisioningFile: createProvisioning({ ...sandbox, ...ctx }) };
}

function writeProvisioning(state, payload) {
  fs.writeFileSync(state.provisioningFile, typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
}

function main() {
  {
    const { state, applyProvisioningFile } = makeContext({ writeDbOk: false });
    const role = path.join(state.dir, 'terminal_role.json');
    const secret = path.join(state.dir, 'secrets.json');
    fs.writeFileSync(role, '{"parentIp":"previous"}');
    fs.writeFileSync(secret, 'old ciphertext');
    writeProvisioning(state, { version: 1, shareMode: 'client', parentIp: 'new-host',
      apiToken: 'x'.repeat(32), managed: true });
    assert.strictEqual(applyProvisioningFile().success, false);
    assert.strictEqual(fs.readFileSync(role, 'utf8'), '{"parentIp":"previous"}');
    assert.strictEqual(fs.readFileSync(secret, 'utf8'), 'old ciphertext');
    assert(!fs.existsSync(state.managedFile));
  }
  // DB failure is never reported as complete; plaintext still removed.
  {
    const { state, applyProvisioningFile } = makeContext({ writeDbOk: false });
    writeProvisioning(state, { version: 1, shareMode: 'parent' });
    const result = applyProvisioningFile();
    assert.strictEqual(result.success, false, 'DB failure must remain incomplete');
    assert.strictEqual(result.partial, true, 'Partial application must be explicit');
    assert.strictEqual(state.db.system_settings[0].value, 'false', 'Failed DB write must not change cached completion');
    assert.strictEqual(state.roleWrites.at(-1).setupCompleted, false);
    assert.ok(state.roleWrites.at(-1).provisioningError);
    assert.strictEqual(fs.existsSync(state.provisioningFile), false);
  }

  // After a partial token failure, re-provisioning succeeds without losing defaults.
  {
    const tokenResult = { success: false };
    const { state, applyProvisioningFile, readTerminalRole } = makeRealRoleContext({ tokenResult });
    const payload = { version: 1, shareMode: 'client', parentIp: '10.0.0.9', terminalRole: 'ward', wardId: 'ward-7', apiToken: 'z'.repeat(32) };
    writeProvisioning(state, payload);
    assert.strictEqual(applyProvisioningFile().success, false);
    assert.strictEqual(readTerminalRole().setupCompleted, false);
    assert.ok(readTerminalRole().provisioningError);
    tokenResult.success = true;
    writeProvisioning(state, payload);
    assert.strictEqual(applyProvisioningFile().success, true);
    assert.strictEqual(readTerminalRole().wardId, 'ward-7');
    assert.strictEqual(readTerminalRole().provisioningError, '');
    assert.strictEqual(readTerminalRole().setupCompleted, false, 'Saved provisioning still needs readiness verification');
    assert.strictEqual(fs.existsSync(state.provisioningFile), false);
  }

  // 1) 正常系(子機): 役割・トークンが保存され、平文ファイルが削除されること
  {
    const { state, applyProvisioningFile } = makeContext();
    writeProvisioning(state, {
      version: 1,
      requestId: 'new-request',
      shareMode: 'client',
      parentIp: '192.168.1.10',
      terminalRole: 'ward',
      wardId: 'ward-3',
      apiToken: 'a'.repeat(64),
    });
    const result = applyProvisioningFile();

    assert.strictEqual(result.success, true, '正常な初期設定ファイルは取り込まれること');
    const receiptText = fs.readFileSync(path.join(state.dir,'provisioning-result.json'),'utf8');
    const receipt = JSON.parse(receiptText);
    assert.strictEqual(receipt.requestId,'new-request');
    assert.strictEqual(receipt.success,true);
    assert.strictEqual(receipt.setupCompleted,false);
    assert.ok(!receiptText.includes('a'.repeat(64)), '結果ファイルにトークンを含めないこと');
    assert.strictEqual(state.roleWrites.length, 1, '端末役割が1回保存されること');
    assert.strictEqual(state.roleWrites[0].shareMode, 'client', 'shareModeが反映されること');
    assert.strictEqual(state.roleWrites[0].parentIp, '192.168.1.10', 'parentIpが反映されること');
    assert.strictEqual(state.roleWrites[0].terminalRole, 'ward', 'terminalRoleが反映されること');
    assert.strictEqual(state.roleWrites[0].wardId, 'ward-3', 'wardIdが反映されること');
    assert.deepStrictEqual(state.tokenWrites, ['a'.repeat(64)], 'APIトークンが安全な保存処理へ渡されること');
    assert.strictEqual(
      fs.existsSync(state.provisioningFile), false,
      'SECURITY: 取り込み後に平文の初期設定ファイルが削除されること'
    );
    assert.strictEqual(
      state.db.system_settings.find((s) => s.id === 'wizard_completed').value, 'true',
      '初期設定ウィザードが完了済みになること'
    );
  }

  // 2) SECURITY: 監査ログにトークンの値そのものを残さないこと
  {
    const { state, applyProvisioningFile } = makeContext();
    const token = 'b'.repeat(64);
    writeProvisioning(state, {
      version: 1, shareMode: 'client', parentIp: '10.0.0.2', terminalRole: 'exam', apiToken: token,
    });
    applyProvisioningFile();

    assert.strictEqual(state.auditLogs.length, 1, '取り込みが監査ログに記録されること');
    const serialized = JSON.stringify(state.auditLogs[0]);
    assert.ok(
      !serialized.includes(token),
      'SECURITY: 監査ログにAPIトークンの値そのものを残さないこと'
    );
    assert.strictEqual(
      state.auditLogs[0].details.apiTokenProvisioned, true,
      'トークンを投入したという事実(値ではなく真偽)は記録されること'
    );
  }

  // 3) ファイルが無ければ何もしない(冪等性: 2回目以降の起動)
  {
    const { state, applyProvisioningFile } = makeContext();
    const result = applyProvisioningFile();
    assert.strictEqual(result, null, '初期設定ファイルが無ければ何もしないこと');
    assert.strictEqual(state.roleWrites.length, 0, 'ファイルが無ければ端末役割を書き換えないこと');
    assert.strictEqual(state.tokenWrites.length, 0, 'ファイルが無ければトークンを書き換えないこと');
  }

  // 4) 有効期限切れは取り込まず、かつ平文ファイルを残さないこと
  {
    const { state, applyProvisioningFile } = makeContext();
    writeProvisioning(state, {
      version: 1, shareMode: 'client', parentIp: '10.0.0.3', terminalRole: 'ward',
      apiToken: 'c'.repeat(64),
      expiresAt: Date.now() - 1000,
    });
    const result = applyProvisioningFile();

    assert.strictEqual(result.success, false, 'SECURITY: 有効期限切れの初期設定ファイルは取り込まないこと');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(state.dir,'provisioning-result.json'),'utf8')).success,false);
    assert.strictEqual(state.tokenWrites.length, 0, 'SECURITY: 有効期限切れならトークンを保存しないこと');
    assert.strictEqual(state.roleWrites.length, 0, '有効期限切れなら役割も変更しないこと');
    assert.strictEqual(
      fs.existsSync(state.provisioningFile), false,
      'SECURITY: 有効期限切れでも平文ファイルは削除されること(古いトークンを晒したままにしない)'
    );
  }

  // 5) 壊れたJSON・未対応versionを安全に拒否し、ファイルを残さないこと
  for (const [label, payload] of [
    ['壊れたJSON', '{ this is not json'],
    ['未対応version', { version: 99, shareMode: 'parent' }],
    ['オブジェクトでない', '"just a string"'],
  ]) {
    const { state, applyProvisioningFile } = makeContext();
    writeProvisioning(state, payload);
    const result = applyProvisioningFile();
    assert.strictEqual(result.success, false, `${label}は取り込まないこと`);
    assert.strictEqual(state.roleWrites.length, 0, `${label}では役割を変更しないこと`);
    assert.strictEqual(fs.existsSync(state.provisioningFile), false, `${label}でもファイルは削除されること`);
  }

  // 6) 子機なのにparentIpが無い場合は拒否すること(接続不能な状態で確定させない)
  {
    const { state, applyProvisioningFile } = makeContext();
    writeProvisioning(state, { version: 1, shareMode: 'client', parentIp: '', terminalRole: 'ward' });
    const result = applyProvisioningFile();
    assert.strictEqual(result.success, false, '子機設定でparentIpが空なら取り込まないこと');
    assert.strictEqual(state.roleWrites.length, 0, 'parentIpが空なら役割を書き換えないこと');
  }

  // 7) 形式が不正なAPIトークンを拒否すること
  {
    const { state, applyProvisioningFile } = makeContext();
    writeProvisioning(state, {
      version: 1, shareMode: 'client', parentIp: '10.0.0.4', terminalRole: 'ward',
      apiToken: 'short',
    });
    const result = applyProvisioningFile();
    assert.strictEqual(result.success, false, '短すぎるAPIトークンは拒否すること');
    assert.strictEqual(state.tokenWrites.length, 0, '不正なトークンは保存処理へ渡さないこと');
  }

  // 8) トークンの安全な保存に失敗した場合でも、平文ファイルを残さないこと
  {
    const { state, applyProvisioningFile } = makeContext({
      tokenResult: { success: false, message: 'OSの資格情報保護機能を利用できません' },
    });
    writeProvisioning(state, {
      version: 1, shareMode: 'client', parentIp: '10.0.0.5', terminalRole: 'ward',
      apiToken: 'd'.repeat(64),
    });
    const result = applyProvisioningFile();
    assert.strictEqual(result.success, false, 'トークン保存に失敗したら成功扱いにしないこと');
    assert.strictEqual(
      fs.existsSync(state.provisioningFile), false,
      'SECURITY: トークン保存に失敗した場合でも平文ファイルは削除されること'
    );
  }

  // 9) managed:true のとき管理配布マーカーが作られ、isManagedDeployment()が真になること
  {
    const { state, applyProvisioningFile, isManagedDeployment } = makeContext();
    assert.strictEqual(isManagedDeployment(), false, '前提: 取り込み前は管理配布ではないこと');
    writeProvisioning(state, {
      version: 1, shareMode: 'client', parentIp: '10.0.0.6', terminalRole: 'ward', managed: true,
    });
    applyProvisioningFile();
    assert.strictEqual(
      fs.existsSync(state.managedFile), true,
      'managed:trueなら管理配布マーカーが作られること'
    );
    assert.strictEqual(isManagedDeployment(), true, '管理配布として判定されること');
  }

  // 10) managed指定が無ければマーカーを作らないこと(手動インストールの端末を巻き込まない)
  {
    const { state, applyProvisioningFile, isManagedDeployment } = makeContext();
    writeProvisioning(state, {
      version: 1, shareMode: 'parent', parentIp: '', terminalRole: 'ward',
    });
    applyProvisioningFile();
    assert.strictEqual(fs.existsSync(state.managedFile), false, 'managed未指定ならマーカーを作らないこと');
    assert.strictEqual(isManagedDeployment(), false, '管理配布とは判定されないこと');
  }

  // 11) 端末表示名・スリープ抑止・常に最前面が反映されること。preventSleep/
  //     alwaysOnTopは文字列など真偽値以外で来た場合は無視すること
  {
    const { state, applyProvisioningFile } = makeContext();
    writeProvisioning(state, {
      version: 1, shareMode: 'parent', parentIp: '', terminalRole: 'ward',
      deviceName: '  3F-PC1  ', preventSleep: true, alwaysOnTop: 'true',
    });
    const result = applyProvisioningFile();
    assert.strictEqual(result.success, true);
    assert.strictEqual(state.roleWrites[0].deviceName, '3F-PC1', '端末表示名は前後の空白を除いて反映されること');
    assert.strictEqual(state.roleWrites[0].preventSleep, true, '真偽値のpreventSleepは反映されること');
    assert.strictEqual(
      state.roleWrites[0].alwaysOnTop, undefined,
      '文字列"true"など真偽値でないalwaysOnTopは無視され、既存値を上書きしないこと'
    );
  }

  // 12) 端末表示名が長すぎる場合は64文字に切り詰めること(暴走した値でUIが壊れないように)
  {
    const { state, applyProvisioningFile } = makeContext();
    writeProvisioning(state, {
      version: 1, shareMode: 'parent', parentIp: '', terminalRole: 'ward',
      deviceName: 'x'.repeat(200),
    });
    applyProvisioningFile();
    assert.strictEqual(state.roleWrites[0].deviceName.length, 64, '端末表示名は64文字に切り詰められること');
  }

  // 13) BUG FIX: トークン入れ替えだけを目的にした再投入で、wardId/deviceName/
  //     preventSleep/alwaysOnTopを省略しても、既存の値を消さずに引き継ぐこと。
  //     (実物のreadTerminalRole/writeTerminalRoleを使い、実ファイルへの
  //     永続化を含めて確認する。省略値に空文字を渡すと既存値が消えるバグが
  //     一度実際に混入したため、モックではなく実物で固定する)
  {
    const { state, applyProvisioningFile, readTerminalRole } = makeRealRoleContext();
    writeProvisioning(state, {
      version: 1, shareMode: 'client', parentIp: '10.0.0.9', terminalRole: 'ward',
      wardId: 'ward-7', deviceName: '3F-PC1', preventSleep: true, alwaysOnTop: false,
    });
    let result = applyProvisioningFile();
    assert.strictEqual(result.success, true);
    let role = readTerminalRole();
    assert.strictEqual(role.wardId, 'ward-7');
    assert.strictEqual(role.deviceName, '3F-PC1');
    assert.strictEqual(role.preventSleep, true);
    assert.strictEqual(role.alwaysOnTop, false);

    // 2回目の投入(トークンの入れ替えだけが目的で、wardId等は指定しない)
    writeProvisioning(state, {
      version: 1, shareMode: 'client', parentIp: '10.0.0.9', terminalRole: 'ward',
      apiToken: 'z'.repeat(32),
    });
    result = applyProvisioningFile();
    assert.strictEqual(result.success, true);
    role = readTerminalRole();
    assert.strictEqual(role.wardId, 'ward-7', 'BUG FIX: 再投入でwardIdを省略しても消えないこと');
    assert.strictEqual(role.deviceName, '3F-PC1', 'BUG FIX: 再投入でdeviceNameを省略しても消えないこと');
    assert.strictEqual(role.preventSleep, true, 'BUG FIX: 再投入でpreventSleepを省略しても消えないこと');
    assert.strictEqual(role.alwaysOnTop, false, 'BUG FIX: 再投入でalwaysOnTopを省略しても消えないこと');
  }

  console.log('Provisioning checks passed.');
  process.exit(0);
}

main();

