'use strict';
const crypto = require('node:crypto');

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

module.exports = { BACKUP_ENCRYPTION_MAGIC, encryptBackupContent, decryptBackupContent };
