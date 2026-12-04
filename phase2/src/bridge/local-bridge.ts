import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import { DevBridgeDomainError } from '../communication/schemas.js';
import {
  readJsonWithRecovery,
  writeJsonAtomicWithBackup
} from '../storage/atomic-write.js';
import { getCommStorePaths } from '../storage/shared-store.js';
import {
  DEFAULT_SUPABASE_PUBLISHABLE_KEY,
  DEFAULT_SUPABASE_URL
} from '../storage/supabase-store-sync.js';
import {
  validateAndAuthorizeWorkspacePath,
  type WorkspaceGuardOptions
} from './workspace-guard.js';

export const DEFAULT_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_BRIDGE_PORT = 43117;
const MAX_BODY_BYTES = 64 * 1024;
const CHALLENGE_TTL_MS = 120_000;
const PAIRING_TTL_MS = 30 * 60_000;
const REPLAY_WINDOW_MS = 60_000;
const JWT_CACHE_TTL_MS = 30_000;

const EXTENSION_ORIGIN_RE = /^(chrome-extension|extension):\/\/[a-p]{32}$/i;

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

interface PairingChallenge {
  challengeId: string;
  nonce: string;
  userId: string;
  origin: string;
  expiresAt: number;
  consumed: boolean;
}

interface PairingSession {
  pairingId: string;
  pairingToken: string;
  userId: string;
  origin: string;
  expiresAt: number;
  revoked: boolean;
}

interface VerifiedJwt {
  userId: string;
  email: string;
  cachedUntil: number;
}

export interface LocalBridgeOptions {
  port?: number;
  supabaseUrl?: string;
  publishableKey?: string;
  fetchFn?: typeof fetch;
  allowedOrigins?: readonly string[];
  workspaceGuard?: WorkspaceGuardOptions;
  env?: Record<string, string | undefined>;
  logger?: StderrLogger;
}

export class LocalBridgeServer {
  private readonly requestedPort: number;
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly allowedOrigins: ReadonlySet<string> | null;
  private readonly workspaceGuard: WorkspaceGuardOptions;
  private readonly env: Record<string, string | undefined>;
  private readonly logger: StderrLogger;

  private server: http.Server | null = null;
  private boundPort = 0;

  private readonly challenges = new Map<string, PairingChallenge>();
  private readonly pairingSessions = new Map<string, PairingSession>();
  private readonly seenNonces = new Map<string, number>();
  private readonly jwtCache = new Map<string, VerifiedJwt>();

  public constructor(options: LocalBridgeOptions = {}) {
    this.requestedPort = options.port ?? DEFAULT_BRIDGE_PORT;
    this.supabaseUrl = (options.supabaseUrl ?? DEFAULT_SUPABASE_URL).replace(/\/+$/, '');
    this.publishableKey = options.publishableKey ?? DEFAULT_SUPABASE_PUBLISHABLE_KEY;
    if (/service_role/i.test(this.publishableKey) || this.publishableKey.startsWith('sb_secret_')) {
      throw new DevBridgeDomainError(
        'FORBIDDEN_KEY_TYPE',
        'LocalBridgeServer must never use a service_role or secret key.'
      );
    }
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.allowedOrigins = options.allowedOrigins ? new Set(options.allowedOrigins) : null;
    this.workspaceGuard = options.workspaceGuard ?? {};
    this.env = options.env ?? process.env;
    this.logger = options.logger ?? createStderrLogger('devbridge-local-bridge');
  }

  public getAddress(): { host: string; port: number; url: string } {
    return {
      host: DEFAULT_BRIDGE_HOST,
      port: this.boundPort,
      url: `http://${DEFAULT_BRIDGE_HOST}:${this.boundPort}`
    };
  }

  public async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.server) {
      return this.getAddress();
    }
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.requestedPort, DEFAULT_BRIDGE_HOST, () => {
        const addr = this.server!.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
        resolve();
      });
    });
    this.logger.info('local_bridge_started', {
      host: DEFAULT_BRIDGE_HOST,
      port: this.boundPort
    });
    return this.getAddress();
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    this.challenges.clear();
    this.pairingSessions.clear();
    this.seenNonces.clear();
    this.jwtCache.clear();
    this.logger.info('local_bridge_stopped', {});
  }

  private isAllowedOrigin(originHeader: string | undefined): boolean {
    if (!originHeader) return false;
    if (this.allowedOrigins && this.allowedOrigins.has(originHeader)) {
      return true;
    }
    return EXTENSION_ORIGIN_RE.test(originHeader);
  }

  private isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    return (
      hostHeader === `${DEFAULT_BRIDGE_HOST}:${this.boundPort}` ||
      hostHeader === `localhost:${this.boundPort}`
    );
  }

  private writeJson(
    res: http.ServerResponse,
    status: number,
    payload: Record<string, unknown>,
    origin?: string
  ): void {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      Vary: 'Origin'
    };
    if (origin && this.isAllowedOrigin(origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
      headers['Access-Control-Allow-Headers'] =
        'Authorization, Content-Type, X-DevBridge-Pairing, X-DevBridge-Nonce, X-DevBridge-Timestamp';
    }
    res.writeHead(status, headers);
    res.end(JSON.stringify(payload));
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        throw new DevBridgeDomainError('PAYLOAD_TOO_LARGE', 'Request body exceeds 64KB limit.');
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new DevBridgeDomainError('INVALID_JSON', 'JSON object body required.');
    }
    return parsed as Record<string, unknown>;
  }

  private async verifySupabaseJwt(authHeader: string | undefined): Promise<VerifiedJwt> {
    const raw = String(authHeader ?? '').trim();
    if (!raw.toLowerCase().startsWith('bearer ')) {
      throw new DevBridgeDomainError('UNAUTHORIZED', 'Bearer access token is required.');
    }
    const token = raw.slice(7).trim();
    if (!token || token.length > 8192) {
      throw new DevBridgeDomainError('UNAUTHORIZED', 'Invalid Bearer token.');
    }

    const now = Date.now();
    const cached = this.jwtCache.get(token);
    if (cached && cached.cachedUntil > now) {
      return cached;
    }

    const res = await this.fetchFn(`${this.supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: this.publishableKey,
        Authorization: `Bearer ${token}`
      }
    });
    if (!res.ok) {
      this.jwtCache.delete(token);
      throw new DevBridgeDomainError('INVALID_JWT', 'Supabase JWT verification failed.');
    }
    const user = (await res.json()) as { id?: string; email?: string };
    if (!user || typeof user.id !== 'string' || !user.id) {
      throw new DevBridgeDomainError('INVALID_JWT', 'Verified JWT did not return user id.');
    }
    const verified: VerifiedJwt = {
      userId: user.id,
      email: typeof user.email === 'string' ? user.email : '',
      cachedUntil: now + JWT_CACHE_TTL_MS
    };
    this.jwtCache.set(token, verified);
    return verified;
  }

  private verifyReplayAndPairing(
    req: http.IncomingMessage,
    verified: VerifiedJwt,
    origin: string
  ): PairingSession {
    const pairingToken = String(req.headers['x-devbridge-pairing'] ?? '').trim();
    const nonce = String(req.headers['x-devbridge-nonce'] ?? '').trim();
    const tsRaw = String(req.headers['x-devbridge-timestamp'] ?? '').trim();

    if (!pairingToken || !nonce || !tsRaw) {
      throw new DevBridgeDomainError(
        'PAIRING_HEADERS_REQUIRED',
        'Missing pairing token, nonce, or timestamp headers.'
      );
    }

    const ts = Number(tsRaw);
    const now = Date.now();
    if (!Number.isFinite(ts) || Math.abs(now - ts) > REPLAY_WINDOW_MS) {
      throw new DevBridgeDomainError('STALE_TIMESTAMP', 'Request timestamp outside replay window.');
    }

    for (const [k, exp] of this.seenNonces.entries()) {
      if (exp <= now) this.seenNonces.delete(k);
    }
    const nonceKey = `${pairingToken}:${nonce}`;
    if (this.seenNonces.has(nonceKey)) {
      throw new DevBridgeDomainError('REPLAY_DETECTED', 'Request nonce has already been used.');
    }
    if (this.seenNonces.size > 10_000) {
      this.seenNonces.clear();
    }
    this.seenNonces.set(nonceKey, now + REPLAY_WINDOW_MS);

    const session = this.pairingSessions.get(pairingToken);
    if (!session || session.revoked || session.expiresAt <= now) {
      throw new DevBridgeDomainError('PAIRING_INVALID_OR_REVOKED', 'Pairing session is invalid or revoked.');
    }
    if (session.userId !== verified.userId) {
      throw new DevBridgeDomainError('ACCOUNT_MISMATCH', 'Pairing session belongs to a different account.');
    }
    if (session.origin !== origin) {
      throw new DevBridgeDomainError('ORIGIN_MISMATCH', 'Pairing session bound to another origin.');
    }
    return session;
  }

  private getWorkspaceStorePaths(userId: string): { primary: string; backup: string } {
    const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const paths = getCommStorePaths(this.env);
    fs.mkdirSync(paths.commDir, { recursive: true });
    fs.mkdirSync(paths.backupDir, { recursive: true });
    return {
      primary: path.join(paths.commDir, `paired-workspaces.${safeUid}.json`),
      backup: path.join(paths.backupDir, `paired-workspaces.${safeUid}.bak.json`)
    };
  }

  private readUserWorkspaces(userId: string): Record<
    string,
    { projectId: string; workspacePath: string; authorizedAt: string }
  > {
    const { primary, backup } = this.getWorkspaceStorePaths(userId);
    const res = readJsonWithRecovery(primary, backup, pairedWorkspacesSchema);
    if ((res.status === 'found' || res.status === 'recovered') && res.data.userId === userId) {
      return res.data.workspaces;
    }
    return {};
  }

  private writeUserWorkspace(userId: string, projectId: string, workspacePath: string): void {
    const { primary, backup } = this.getWorkspaceStorePaths(userId);
    const current = this.readUserWorkspaces(userId);
    current[projectId] = {
      projectId,
      workspacePath,
      authorizedAt: new Date().toISOString()
    };
    writeJsonAtomicWithBackup(primary, backup, { userId, workspaces: current });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = req.headers.host;
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;

    if (!this.isAllowedHost(host)) {
      this.writeJson(res, 403, { ok: false, code: 'HOST_FORBIDDEN', message: 'Invalid Host header.' });
      return;
    }

    if (!this.isAllowedOrigin(origin)) {
      this.writeJson(res, 403, {
        ok: false,
        code: 'ORIGIN_FORBIDDEN',
        message: 'Origin is not an authorized extension.'
      });
      return;
    }

    if (req.method === 'OPTIONS') {
      this.writeJson(res, 204, {}, origin);
      return;
    }

    const urlPath = (req.url ?? '/').split('?')[0];

    try {
      if (req.method === 'GET' && urlPath === '/v1/health') {
        this.writeJson(
          res,
          200,
          { ok: true, service: 'devbridge-local-bridge', version: '0.2.2' },
          origin
        );
        return;
      }

      const verified = await this.verifySupabaseJwt(req.headers.authorization);

      if (req.method === 'POST' && urlPath === '/v1/pairing/challenge') {
        const challengeId = crypto.randomUUID();
        const nonce = crypto.randomBytes(32).toString('hex');
        const expiresAt = Date.now() + CHALLENGE_TTL_MS;
        this.challenges.set(challengeId, {
          challengeId,
          nonce,
          userId: verified.userId,
          origin: origin!,
          expiresAt,
          consumed: false
        });
        this.writeJson(res, 200, { ok: true, challengeId, nonce, expiresAt }, origin);
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/pairing/verify') {
        const body = await this.readJsonBody(req);
        const challengeId = String(body.challengeId ?? '');
        const nonce = String(body.nonce ?? '');
        const challenge = this.challenges.get(challengeId);
        if (!challenge) {
          this.writeJson(res, 401, { ok: false, code: 'CHALLENGE_NOT_FOUND' }, origin);
          return;
        }
        if (challenge.consumed) {
          this.writeJson(res, 401, { ok: false, code: 'CHALLENGE_ALREADY_USED' }, origin);
          return;
        }
        challenge.consumed = true;
        this.challenges.delete(challengeId);

        if (challenge.expiresAt <= Date.now()) {
          this.writeJson(res, 401, { ok: false, code: 'CHALLENGE_EXPIRED' }, origin);
          return;
        }
        if (
          challenge.userId !== verified.userId ||
          challenge.origin !== origin ||
          !crypto.timingSafeEqual(Buffer.from(challenge.nonce), Buffer.from(nonce))
        ) {
          this.writeJson(res, 403, { ok: false, code: 'CHALLENGE_MISMATCH' }, origin);
          return;
        }

        const pairingId = crypto.randomUUID();
        const pairingToken = crypto.randomBytes(32).toString('hex');
        const expiresAt = Date.now() + PAIRING_TTL_MS;
        this.pairingSessions.set(pairingToken, {
          pairingId,
          pairingToken,
          userId: verified.userId,
          origin: origin!,
          expiresAt,
          revoked: false
        });
        this.writeJson(res, 200, { ok: true, pairingId, pairingToken, expiresAt }, origin);
        return;
      }

      const pairingSession = this.verifyReplayAndPairing(req, verified, origin!);

      if (req.method === 'POST' && urlPath === '/v1/pairing/revoke') {
        pairingSession.revoked = true;
        this.pairingSessions.delete(pairingSession.pairingToken);
        this.writeJson(res, 200, { ok: true, revoked: true }, origin);
        return;
      }

      if (req.method === 'GET' && urlPath === '/v1/status') {
        const workspaces = this.readUserWorkspaces(verified.userId);
        this.writeJson(
          res,
          200,
          {
            ok: true,
            userId: verified.userId,
            pairingId: pairingSession.pairingId,
            authorizedWorkspacesCount: Object.keys(workspaces).length
          },
          origin
        );
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/workspace/authorize') {
        const body = await this.readJsonBody(req);
        if (body.approvedByUser !== true) {
          throw new DevBridgeDomainError(
            'EXPLICIT_APPROVAL_REQUIRED',
            'Explicit user approval (approvedByUser=true) is required.'
          );
        }
        const projectId = String(body.projectId ?? '').trim();
        const rawWorkspace = String(body.workspacePath ?? '');
        if (!projectId) {
          throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
        }
        const canonical = validateAndAuthorizeWorkspacePath(rawWorkspace, this.workspaceGuard);
        this.writeUserWorkspace(verified.userId, projectId, canonical);
        this.writeJson(
          res,
          200,
          { ok: true, projectId, authorizedPath: canonical },
          origin
        );
        return;
      }

      this.writeJson(res, 404, { ok: false, code: 'NOT_FOUND' }, origin);
    } catch (err) {
      if (err instanceof DevBridgeDomainError) {
        const status =
          err.code === 'UNAUTHORIZED' ||
          err.code === 'INVALID_JWT' ||
          err.code === 'PAIRING_INVALID_OR_REVOKED' ||
          err.code === 'REPLAY_DETECTED' ||
          err.code === 'STALE_TIMESTAMP' ||
          err.code === 'PAIRING_HEADERS_REQUIRED'
            ? 401
            : err.code === 'ACCOUNT_MISMATCH' ||
                err.code === 'ORIGIN_MISMATCH' ||
                err.code === 'SYMLINK_OR_JUNCTION_FORBIDDEN' ||
                err.code === 'SENSITIVE_PATH_FORBIDDEN' ||
                err.code === 'OUTSIDE_ALLOWED_ROOT'
              ? 403
              : 400;
        this.writeJson(res, status, { ok: false, code: err.code, message: err.message }, origin);
        return;
      }
      this.writeJson(
        res,
        500,
        { ok: false, code: 'INTERNAL_ERROR', message: 'Unexpected bridge error.' },
        origin
      );
    }
  }
}

