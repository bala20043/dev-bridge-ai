import crypto from 'node:crypto';
import { DevBridgeDomainError } from '../communication/schemas.js';
import type {
  AuthContext,
  PairingChallenge,
  PairingSession,
  VerifiedJwt
} from './types.js';

const CHALLENGE_TTL_MS = 120_000;
const PAIRING_TTL_MS = 30 * 60_000;
const REPLAY_WINDOW_MS = 60_000;
const JWT_CACHE_TTL_MS = 30_000;
const EXTENSION_ORIGIN_RE = /^(chrome-extension|extension):\/\/[a-p]{32}$/i;

export class SessionManager {
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly allowedOrigins: ReadonlySet<string> | null;

  private readonly challenges = new Map<string, PairingChallenge>();
  private readonly pairingSessions = new Map<string, PairingSession>();
  private readonly seenNonces = new Map<string, number>();
  private readonly jwtCache = new Map<string, VerifiedJwt>();

  public constructor(options: {
    supabaseUrl: string;
    publishableKey: string;
    fetchFn: typeof fetch;
    allowedOrigins?: readonly string[];
  }) {
    if (
      /service_role/i.test(options.publishableKey) ||
      options.publishableKey.startsWith('sb_secret_')
    ) {
      throw new DevBridgeDomainError(
        'FORBIDDEN_KEY_TYPE',
        'DevBridge backend must never use a service_role or secret key.'
      );
    }
    this.supabaseUrl = options.supabaseUrl.replace(/\/+$/, '');
    this.publishableKey = options.publishableKey;
    this.fetchFn = options.fetchFn;
    this.allowedOrigins = options.allowedOrigins ? new Set(options.allowedOrigins) : null;
  }

  public isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin) return false;
    if (this.allowedOrigins) {
      return this.allowedOrigins.has(origin);
    }
    return EXTENSION_ORIGIN_RE.test(origin);
  }

  public extractBearerToken(auth: AuthContext): string {
    const rawHeader = String(auth.authorization ?? '').trim();
    if (rawHeader.toLowerCase().startsWith('bearer ')) {
      return rawHeader.slice(7).trim();
    }
    const direct = String(auth.accessToken ?? '').trim();
    return direct;
  }

  public toBearerHeader(auth: AuthContext): string {
    const token = this.extractBearerToken(auth);
    return token ? `Bearer ${token}` : '';
  }

  public async verifySupabaseJwt(auth: AuthContext): Promise<VerifiedJwt> {
    if (auth.verifiedUser && auth.verifiedUser.cachedUntil > Date.now()) {
      return auth.verifiedUser;
    }
    const token = this.extractBearerToken(auth);
    if (!token || token.length > 8192) {
      throw new DevBridgeDomainError('UNAUTHORIZED', 'Bearer access token is required.');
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

  public createChallenge(userId: string, origin: string): PairingChallenge {
    const challengeId = crypto.randomUUID();
    const nonce = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + CHALLENGE_TTL_MS;
    const challenge: PairingChallenge = {
      challengeId,
      nonce,
      userId,
      origin,
      expiresAt,
      consumed: false
    };
    this.challenges.set(challengeId, challenge);
    return challenge;
  }

  public verifyChallenge(params: {
    challengeId: string;
    nonce: string;
    userId: string;
    origin: string;
  }): PairingSession {
    const challenge = this.challenges.get(params.challengeId);
    if (!challenge) {
      throw new DevBridgeDomainError('CHALLENGE_NOT_FOUND', 'Pairing challenge not found.');
    }
    if (challenge.consumed) {
      throw new DevBridgeDomainError('CHALLENGE_ALREADY_USED', 'Pairing challenge already consumed.');
    }
    challenge.consumed = true;
    this.challenges.delete(params.challengeId);

    if (challenge.expiresAt <= Date.now()) {
      throw new DevBridgeDomainError('CHALLENGE_EXPIRED', 'Pairing challenge expired.');
    }
    const a = Buffer.from(challenge.nonce);
    const b = Buffer.from(params.nonce);
    if (
      challenge.userId !== params.userId ||
      challenge.origin !== params.origin ||
      a.length !== b.length ||
      !crypto.timingSafeEqual(a, b)
    ) {
      throw new DevBridgeDomainError('CHALLENGE_MISMATCH', 'Pairing challenge verification failed.');
    }

    const session: PairingSession = {
      pairingId: crypto.randomUUID(),
      pairingToken: crypto.randomBytes(32).toString('hex'),
      userId: params.userId,
      origin: params.origin,
      expiresAt: Date.now() + PAIRING_TTL_MS,
      revoked: false
    };
    this.pairingSessions.set(session.pairingToken, session);
    return session;
  }

  public revokeSession(pairingToken: string): boolean {
    const session = this.pairingSessions.get(pairingToken);
    if (!session) return false;
    session.revoked = true;
    this.pairingSessions.delete(pairingToken);
    return true;
  }

  public verifyReplayAndNonce(key: string, nonce: string | undefined, timestamp: number | undefined): void {
    if (!nonce || timestamp === undefined) return;
    const now = Date.now();
    if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > REPLAY_WINDOW_MS) {
      throw new DevBridgeDomainError('STALE_TIMESTAMP', 'Request timestamp outside replay window.');
    }
    for (const [k, exp] of this.seenNonces.entries()) {
      if (exp <= now) this.seenNonces.delete(k);
    }
    const nonceKey = `${key}:${nonce}`;
    if (this.seenNonces.has(nonceKey)) {
      throw new DevBridgeDomainError('REPLAY_DETECTED', 'Request nonce has already been used.');
    }
    if (this.seenNonces.size > 10_000) {
      this.seenNonces.clear();
    }
    this.seenNonces.set(nonceKey, now + REPLAY_WINDOW_MS);
  }

  public verifyPairingSession(
    auth: AuthContext,
    verified: VerifiedJwt
  ): PairingSession | null {
    // Native Messaging & trusted in-process/IPC callers rely on OS-enforced allowed_origins / ACLs + Supabase JWT.
    // If a pairingToken is explicitly supplied, validate it strictly (preserves full pairing replay semantics).
    if (!auth.pairingToken) {
      if (auth.nonce && auth.timestamp !== undefined) {
        this.verifyReplayAndNonce(`${verified.userId}:${auth.transport}`, auth.nonce, auth.timestamp);
      }
      return null;
    }

    const nonce = String(auth.nonce ?? '').trim();
    const ts = auth.timestamp;
    if (!nonce || ts === undefined) {
      throw new DevBridgeDomainError(
        'PAIRING_HEADERS_REQUIRED',
        'Missing pairing nonce or timestamp.'
      );
    }
    this.verifyReplayAndNonce(auth.pairingToken, nonce, ts);

    const session = this.pairingSessions.get(auth.pairingToken);
    const now = Date.now();
    if (!session || session.revoked || session.expiresAt <= now) {
      throw new DevBridgeDomainError('PAIRING_INVALID_OR_REVOKED', 'Pairing session is invalid or revoked.');
    }
    if (session.userId !== verified.userId) {
      throw new DevBridgeDomainError('ACCOUNT_MISMATCH', 'Pairing session belongs to a different account.');
    }
    if (auth.origin && session.origin !== auth.origin) {
      throw new DevBridgeDomainError('ORIGIN_MISMATCH', 'Pairing session bound to another origin.');
    }
    return session;
  }

  public clearAll(): void {
    this.challenges.clear();
    this.pairingSessions.clear();
    this.seenNonces.clear();
    this.jwtCache.clear();
  }
}

