/**
 * Phase 4D — SQLite Database Engine & Secure Local Authentication (Built-in Node 24).
 *
 * - Uses Node's built-in `node:sqlite` (`DatabaseSync`) with parameterized statements,
 *   foreign keys enabled, explicit transactions, and restart-safe file persistence.
 * - Uses `crypto.scryptSync` with cryptographically random per-user salts and
 *   `crypto.timingSafeEqual` for password verification (ZERO plaintext passwords,
 *   ZERO hardcoded default passwords, ZERO custom crypto).
 * - Server-managed opaque session tokens with expiration and RBAC enforcement.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function hashPassword(password) {
  const pw = String(password || '');
  if (pw.length < 8) throw new Error('PASSWORD_TOO_SHORT');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, hexHash] = stored.split(':');
  if (!salt || !hexHash) return false;
  const candidate = crypto.scryptSync(String(password || ''), salt, 64);
  const expected = Buffer.from(hexHash, 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

export function createSessionStore({ ttlMs = 30 * 60 * 1000 } = {}) {
  const sessions = new Map();
  return {
    create(user) {
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = Date.now() + ttlMs;
      sessions.set(token, { userId: user.id, username: user.username, role: user.role, expiresAt });
      return { token, expiresAt };
    },
    get(token) {
      if (!token) return null;
      const s = sessions.get(token);
      if (!s) return null;
      if (Date.now() > s.expiresAt) {
        sessions.delete(token);
        return null;
      }
      return s;
    },
    revoke(token) {
      sessions.delete(token);
    }
  };
}

export function hasRole(session, allowedRoles = []) {
  if (!session || !session.role) return false;
  return allowedRoles.includes(session.role);
}

/**
 * Opens or creates a SQLite database at dbPath with foreign keys enabled.
 * Always keeps mutable DB files separate from immutable application source files.
 */
export function openAppDatabase(dbPath, schemaSql = '') {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  if (schemaSql && schemaSql.trim()) {
    db.exec(schemaSql);
  }
  return {
    db,
    transaction(fn) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const res = fn(db);
        db.exec('COMMIT;');
        return res;
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch {}
        throw err;
      }
    },
    close() {
      db.close();
    }
  };
}

export const CAMPUSFLOW_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin', 'teacher', 'student')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  roll_number TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  department TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL,
  present_days INTEGER NOT NULL CHECK(present_days >= 0),
  total_days INTEGER NOT NULL CHECK(total_days > 0 AND present_days <= total_days),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL,
  subject TEXT NOT NULL,
  mark REAL NOT NULL CHECK(mark >= 0 AND mark <= 100),
  grade TEXT NOT NULL,
  passed INTEGER NOT NULL CHECK(passed IN (0, 1)),
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
);
`;
