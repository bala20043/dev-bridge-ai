import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  readJsonWithRecovery,
  writeJsonAtomicWithBackup
} from '../storage/atomic-write.js';
import { getCommStorePaths } from '../storage/shared-store.js';
import type { ProviderName, UserConnectionPreferences } from './types.js';

const pairedWorkspacesSchema = z.object({
  userId: z.string().min(1),
  workspaces: z.record(
    z.string(),
    z.object({
      projectId: z.string().min(1),
      workspacePath: z.string().min(1),
      authorizedAt: z.string().min(1)
    })
  )
});

const connectionPrefsSchema = z.object({
  userId: z.string().min(1),
  chatgpt: z.object({
    manuallyDisconnected: z.boolean(),
    updatedAt: z.string()
  }),
  antigravity: z.object({
    manuallyDisconnected: z.boolean(),
    updatedAt: z.string()
  })
});

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_RETURNED_LOGS = 200;

export interface AuthorizedWorkspaceRecord {
  projectId: string;
  workspacePath: string;
  authorizedAt: string;
}

export class StateManager {
  public readonly env: Record<string, string | undefined>;

  public constructor(env: Record<string, string | undefined> = process.env) {
    this.env = env;
  }

  public getStorePaths() {
    return getCommStorePaths(this.env);
  }

  private safeSegment(value: string): string {
    return value.replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  public getWorkspaceStorePaths(userId: string): { primary: string; backup: string } {
    const safeUid = this.safeSegment(userId);
    const paths = getCommStorePaths(this.env);
    fs.mkdirSync(paths.commDir, { recursive: true });
    fs.mkdirSync(paths.backupDir, { recursive: true });
    return {
      primary: path.join(paths.commDir, `paired-workspaces.${safeUid}.json`),
      backup: path.join(paths.backupDir, `paired-workspaces.${safeUid}.bak.json`)
    };
  }

  public readUserWorkspaces(userId: string): Record<string, AuthorizedWorkspaceRecord> {
    const { primary, backup } = this.getWorkspaceStorePaths(userId);
    const res = readJsonWithRecovery(primary, backup, pairedWorkspacesSchema);
    if ((res.status === 'found' || res.status === 'recovered') && res.data.userId === userId) {
      return res.data.workspaces;
    }
    return {};
  }

  public writeUserWorkspace(userId: string, projectId: string, workspacePath: string): void {
    const { primary, backup } = this.getWorkspaceStorePaths(userId);
    const current = this.readUserWorkspaces(userId);
    current[projectId] = {
      projectId,
      workspacePath,
      authorizedAt: new Date().toISOString()
    };
    writeJsonAtomicWithBackup(primary, backup, { userId, workspaces: current });
  }

  public getConnectionPrefsStorePaths(userId: string): { primary: string; backup: string } {
    const safeUid = this.safeSegment(userId);
    const paths = getCommStorePaths(this.env);
    fs.mkdirSync(paths.commDir, { recursive: true });
    fs.mkdirSync(paths.backupDir, { recursive: true });
    return {
      primary: path.join(paths.commDir, `connection-prefs.${safeUid}.json`),
      backup: path.join(paths.backupDir, `connection-prefs.${safeUid}.bak.json`)
    };
  }

  public readUserConnectionPrefs(userId: string): UserConnectionPreferences {
    const { primary, backup } = this.getConnectionPrefsStorePaths(userId);
    const res = readJsonWithRecovery(primary, backup, connectionPrefsSchema);
    if ((res.status === 'found' || res.status === 'recovered') && res.data.userId === userId) {
      return res.data;
    }
    const now = new Date().toISOString();
    return {
      userId,
      chatgpt: { manuallyDisconnected: false, updatedAt: now },
      antigravity: { manuallyDisconnected: false, updatedAt: now }
    };
  }

  public setProviderManualDisconnect(
    userId: string,
    provider: ProviderName,
    manuallyDisconnected: boolean
  ): UserConnectionPreferences {
    const { primary, backup } = this.getConnectionPrefsStorePaths(userId);
    const cur = this.readUserConnectionPrefs(userId);
    cur[provider] = { manuallyDisconnected, updatedAt: new Date().toISOString() };
    writeJsonAtomicWithBackup(primary, backup, cur);
    return cur;
  }

  public hasManualDisconnect(userId: string): boolean {
    const prefs = this.readUserConnectionPrefs(userId);
    return Boolean(prefs.chatgpt.manuallyDisconnected || prefs.antigravity.manuallyDisconnected);
  }

  public getInflightMarkerPath(userId: string, projectId: string): { primary: string; backup: string } {
    const safeUid = this.safeSegment(userId);
    const safePid = this.safeSegment(projectId);
    const paths = getCommStorePaths(this.env);
    fs.mkdirSync(paths.commDir, { recursive: true });
    fs.mkdirSync(paths.backupDir, { recursive: true });
    return {
      primary: path.join(paths.commDir, `inflight.${safePid}.${safeUid}.json`),
      backup: path.join(paths.backupDir, `inflight.${safePid}.${safeUid}.bak.json`)
    };
  }

  public clearInflightMarker(userId: string, projectId: string): void {
    const marker = this.getInflightMarkerPath(userId, projectId);
    for (const f of [marker.primary, marker.backup]) {
      if (fs.existsSync(f)) {
        fs.rmSync(f, { force: true });
      }
    }
  }

  public clearUserInflightMarkers(userId: string): number {
    const paths = getCommStorePaths(this.env);
    const safeUid = this.safeSegment(userId);
    let cleaned = 0;
    if (!fs.existsSync(paths.commDir)) return 0;
    for (const entry of fs.readdirSync(paths.commDir)) {
      if (entry.startsWith('inflight.') && entry.endsWith(`.${safeUid}.json`)) {
        fs.rmSync(path.join(paths.commDir, entry), { force: true });
        cleaned += 1;
      }
    }
    return cleaned;
  }

  public getLogFilePath(userId: string, projectId: string): string {
    const safeUid = this.safeSegment(userId);
    const safePid = this.safeSegment(projectId);
    const paths = getCommStorePaths(this.env);
    const logsDir = path.join(paths.commDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    return path.join(logsDir, `project-${safePid}.${safeUid}.ndjson`);
  }

  public appendProjectLog(
    userId: string,
    projectId: string,
    entry: { eventType: string; summary: string; metadata?: Record<string, unknown> }
  ): void {
    const file = this.getLogFilePath(userId, projectId);
    // Bounded log rotation
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) {
        const rotated = `${file}.1`;
        if (fs.existsSync(rotated)) fs.rmSync(rotated, { force: true });
        fs.renameSync(file, rotated);
      }
    } catch {
      // Best-effort rotation
    }
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      userId,
      projectId,
      eventType: entry.eventType,
      summary: entry.summary,
      metadata: entry.metadata ?? {}
    });
    fs.appendFileSync(file, `${line}\n`, 'utf8');
  }

  public readProjectLogs(userId: string, projectId: string): Record<string, unknown>[] {
    const file = this.getLogFilePath(userId, projectId);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const out: Record<string, unknown>[] = [];
    for (const line of lines.slice(-MAX_RETURNED_LOGS)) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.userId === userId && parsed.projectId === projectId) {
          out.push(parsed);
        }
      } catch {
        // skip malformed line
      }
    }
    return out;
  }
}

