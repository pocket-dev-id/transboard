'use strict';
const { validParent, snapshotSettings } = require('./terminal-settings');

function createProvisioning({
  fs, PROVISIONING_FILE, PROVISIONING_RESULT_FILE, TERMINAL_ROLE_FILE,
  MANAGED_DEPLOYMENT_FILE, safeWriteFile, getTerminalSecretsPath,
  normalizeShareMode, normalizeTerminalRole, writeTerminalRole, setTerminalApiToken,
  readDB, writeDB, getSettingRecord, appendAuditLog,
  console = globalThis.console,
}) {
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

  return applyProvisioningFile;
}

module.exports = { createProvisioning };
