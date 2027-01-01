import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_KEY_STORE_DIR = 'C:\\Users\\balam\\DevBridge-Projects\\.mode3-keys';
export const KEY_FILE_NAME = 'evidence-key.dpapi.json';
export const EVIDENCE_KEY_ID = 'DEVBRIDGE_MODE3_EVIDENCE_KEY';
export const EVIDENCE_KEY_VERSION = 1;

let cachedKey = null;
let cachedDir = null;

function dpapiProtectBase64(plainBase64) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    `$bytes = [Convert]::FromBase64String('${plainBase64}')`,
    '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($enc))'
  ].join('; ');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function dpapiUnprotectBase64(encBase64) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    `$enc = [Convert]::FromBase64String('${encBase64}')`,
    '$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($bytes))'
  ].join('; ');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

/**
 * Loads or creates the dedicated Windows DPAPI-protected Mode 3 evidence signing key.
 * - Independent from DEVBRIDGE_MODE3_GATEWAY_KEY, GATEWAY_API_KEY, and all provider/OAuth creds.
 * - NEVER stores plaintext key bytes on disk, logs them, or exposes them to extension JS.
 * - Fails closed if an existing key file is corrupted or unreadable (never silently overwrites it).
 */
export function loadOrCreateEvidenceKey(storeDir = DEFAULT_KEY_STORE_DIR, { createIfMissing = true } = {}) {
  const dir = path.resolve(storeDir);
  if (cachedKey && cachedDir === dir) {
    return { ok: true, key: cachedKey, keyVersion: EVIDENCE_KEY_VERSION, source: 'cache' };
  }
  const keyPath = path.join(dir, KEY_FILE_NAME);
  if (fs.existsSync(keyPath)) {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
    } catch {
      return { ok: false, code: 'EVIDENCE_KEY_CORRUPTED', message: 'Protected evidence key file is corrupted.' };
    }
    if (!record || record.keyId !== EVIDENCE_KEY_ID || record.protection !== 'dpapi-current-user' || typeof record.ciphertext !== 'string') {
      return { ok: false, code: 'EVIDENCE_KEY_INVALID', message: 'Unsupported or invalid protected evidence key format.' };
    }
    if (record.keyVersion !== EVIDENCE_KEY_VERSION) {
      return { ok: false, code: 'EVIDENCE_KEY_VERSION_MISMATCH', message: `Unsupported key version: ${record.keyVersion}` };
    }
    try {
      const plainB64 = dpapiUnprotectBase64(record.ciphertext);
      const key = Buffer.from(plainB64, 'base64');
      if (key.byteLength !== 32) {
        return { ok: false, code: 'EVIDENCE_KEY_INVALID', message: 'Decrypted evidence key has unexpected length.' };
      }
      cachedKey = key;
      cachedDir = dir;
      return { ok: true, key, keyVersion: record.keyVersion, source: 'dpapi' };
    } catch {
      return { ok: false, code: 'DPAPI_UNPROTECT_FAILED', message: 'Unable to decrypt Mode 3 evidence key with Windows DPAPI.' };
    }
  }

  if (!createIfMissing) {
    return { ok: false, code: 'EVIDENCE_KEY_MISSING', message: 'Protected Mode 3 evidence key has not been initialized.' };
  }

  fs.mkdirSync(dir, { recursive: true });
  const key = crypto.randomBytes(32);
  let ciphertext;
  try {
    ciphertext = dpapiProtectBase64(key.toString('base64'));
  } catch {
    return { ok: false, code: 'DPAPI_PROTECT_FAILED', message: 'Failed to protect Mode 3 evidence key with Windows DPAPI.' };
  }

  const record = {
    keyId: EVIDENCE_KEY_ID,
    keyVersion: EVIDENCE_KEY_VERSION,
    algorithm: 'hmac-sha256',
    protection: 'dpapi-current-user',
    createdAt: new Date().toISOString(),
    ciphertext
  };
  const tmpPath = `${keyPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), 'utf8');
  try {
    // Atomic non-overwriting publish when possible
    if (!fs.existsSync(keyPath)) {
      fs.renameSync(tmpPath, keyPath);
    } else {
      fs.rmSync(tmpPath, { force: true });
      return loadOrCreateEvidenceKey(storeDir, { createIfMissing: false });
    }
  } catch {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    if (fs.existsSync(keyPath)) {
      return loadOrCreateEvidenceKey(storeDir, { createIfMissing: false });
    }
    return { ok: false, code: 'EVIDENCE_KEY_WRITE_FAILED', message: 'Failed to persist protected evidence key.' };
  }
  cachedKey = key;
  cachedDir = dir;
  return { ok: true, key, keyVersion: EVIDENCE_KEY_VERSION, source: 'created' };
}

export function clearEvidenceKeyCache() {
  cachedKey = null;
  cachedDir = null;
}

export function getPersistentEvidenceKeyOrThrow(storeDir = DEFAULT_KEY_STORE_DIR) {
  const res = loadOrCreateEvidenceKey(storeDir, { createIfMissing: true });
  if (!res.ok) {
    throw Object.assign(new Error(res.code), { code: res.code, detail: res.message });
  }
  return res.key;
}

/**
 * Atomic HMAC-SHA-256 sealing & verification helpers bound to the persistent DPAPI key.
 */
export function sealPersistentEvidence(payloadObj, keyBuffer) {
  const copy = { ...payloadObj };
  delete copy.integrity;
  const canonical = JSON.stringify(copy, Object.keys(copy).sort());
  const signature = crypto.createHmac('sha256', keyBuffer).update(canonical).digest('hex');
  return {
    ...copy,
    integrity: {
      authority: 'devbridge-trusted-backend',
      keyId: EVIDENCE_KEY_ID,
      keyVersion: EVIDENCE_KEY_VERSION,
      algorithm: 'hmac-sha256',
      signature
    }
  };
}

export function verifyPersistentEvidence(record, keyBuffer) {
  if (!record || typeof record !== 'object' || !record.integrity) {
    return { ok: false, code: 'UNTRUSTED_EVIDENCE' };
  }
  if (record.integrity.authority !== 'devbridge-trusted-backend' || record.integrity.algorithm !== 'hmac-sha256') {
    return { ok: false, code: 'UNTRUSTED_EVIDENCE' };
  }
  if (record.integrity.keyVersion !== EVIDENCE_KEY_VERSION) {
    return { ok: false, code: 'EVIDENCE_KEY_VERSION_MISMATCH' };
  }
  const copy = { ...record };
  delete copy.integrity;
  const canonical = JSON.stringify(copy, Object.keys(copy).sort());
  const expected = crypto.createHmac('sha256', keyBuffer).update(canonical).digest('hex');
  const a = Buffer.from(String(record.integrity.signature || ''), 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, code: 'INVALID_EVIDENCE_SIGNATURE' };
  }
  return { ok: true };
}

/**
 * Persists structured revision evidence under .mode3-checkpoints/<projectId>/revisions/<candidateId>/
 * using atomic temp-file writes. Never stores keys in project directories.
 */
export function saveRevisionEvidence(deliveryRoot, projectId, candidateId, artifacts = {}) {
  const safeProj = String(projectId).replace(/[^a-zA-Z0-9_-]/g, '');
  const safeCand = String(candidateId).replace(/[^a-zA-Z0-9_-]/g, '');
  const revDir = path.join(deliveryRoot, '.mode3-checkpoints', safeProj, 'revisions', safeCand);
  fs.mkdirSync(revDir, { recursive: true });
  const saved = [];
  for (const [name, obj] of Object.entries(artifacts)) {
    if (!/^[a-z0-9-]+\.json$/i.test(name)) continue;
    const dest = path.join(revDir, name);
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, dest);
    saved.push(name);
  }
  return { revDir, saved };
}

export function loadRevisionEvidence(deliveryRoot, projectId, candidateId, fileName) {
  if (!/^[a-z0-9-]+\.json$/i.test(fileName)) return { ok: false, code: 'INVALID_FILENAME' };
  const safeProj = String(projectId).replace(/[^a-zA-Z0-9_-]/g, '');
  const safeCand = String(candidateId).replace(/[^a-zA-Z0-9_-]/g, '');
  const full = path.join(deliveryRoot, '.mode3-checkpoints', safeProj, 'revisions', safeCand, fileName);
  if (!fs.existsSync(full)) return { ok: false, code: 'EVIDENCE_NOT_FOUND' };
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(full, 'utf8')) };
  } catch {
    return { ok: false, code: 'EVIDENCE_CORRUPTED' };
  }
}
