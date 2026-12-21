import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import { writeJsonAtomicWithBackup, readJsonWithRecovery } from '../storage/atomic-write.js';
import { withStoreLock } from '../storage/locking.js';
import { resolveSafeStorePath, resolveSharedStoreLocation } from '../storage/shared-store-path.js';

export const REVIEW_TX_STORE_SCHEMA_VERSION = 1 as const;

export const ReviewTransactionStateSchema = z.enum([
  'PREPARED',
  'SUBMITTING',
  'COMMIT_OUTCOME_UNKNOWN',
  'COMMIT_CONFIRMED',
  'COMMIT_RECONCILED',
  'COMMIT_REJECTED',
  'MANUAL_REVIEW_REQUIRED'
]);

export type ReviewTransactionState = z.infer<typeof ReviewTransactionStateSchema>;

export const UNRESOLVED_REVIEW_TX_STATES: ReadonlySet<ReviewTransactionState> = new Set([
  'PREPARED',
  'SUBMITTING',
  'COMMIT_OUTCOME_UNKNOWN',
  'MANUAL_REVIEW_REQUIRED'
]);

export const ReviewTransactionRecordSchema = z.object({
  schemaVersion: z.literal(REVIEW_TX_STORE_SCHEMA_VERSION),
  ownerId: z.string().min(1),
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  reportId: z.string().min(1),
  attemptNumber: z.number().int().positive(),
  taskVersion: z.number().int().positive(),
  briefRevision: z.number().int().positive(),
  briefHash: z.string().regex(/^[0-9a-f]{64}$/i),
  sourceFingerprint: z.string().nullable(),
  requiredRequirementIds: z.array(z.string()).default([]),
  reviewIdentity: z.string().min(1),
  reviewDecision: z.enum(['ACCEPTED', 'CHANGES_REQUIRED', 'REJECTED']),
  reviewIdempotencyKey: z.string().min(1),
  debitIdempotencyKey: z.string().min(1),
  expectedDebitAmount: z.number().int().negative(),
  expectedResultingTaskStatus: z.enum(['COMPLETED', 'READY', 'BLOCKED']),
  state: ReviewTransactionStateSchema,
  billingConfirmed: z.boolean().default(false),
  currentEvidenceEligible: z.boolean().default(true),
  reviewId: z.string().min(1).optional(),
  ledgerId: z.string().min(1).optional(),
  lastReasonCode: z.string().optional(),
  lastMessage: z.string().optional(),
  createdAt: z.string().min(1),
  lastReconciliationAt: z.string().min(1)
});

export type ReviewTransactionRecord = z.infer<typeof ReviewTransactionRecordSchema>;

const ReviewTxEnvelopeSchema = z.object({
  schemaVersion: z.literal(REVIEW_TX_STORE_SCHEMA_VERSION),
  ownerId: z.string().min(1),
  records: z.array(ReviewTransactionRecordSchema),
  checksum: z.string().regex(/^[0-9a-f]{64}$/)
});

type ReviewTxEnvelope = z.infer<typeof ReviewTxEnvelopeSchema>;

function computeRecordsChecksum(ownerId: string, records: ReviewTransactionRecord[]): string {
  const payload = JSON.stringify({ schemaVersion: REVIEW_TX_STORE_SCHEMA_VERSION, ownerId, records });
  return createHash('sha256').update(payload).digest('hex');
}

function ownerBucketKey(ownerId: string): string {
  return createHash('sha256').update(`owner:${ownerId.trim()}`).digest('hex').slice(0, 32);
}

export function isUnresolvedReviewTxState(state: ReviewTransactionState): boolean {
  return UNRESOLVED_REVIEW_TX_STATES.has(state);
}

export class ReviewTransactionStoreError extends Error {
  public readonly code: 'REVIEW_STORE_CORRUPT' | 'REVIEW_STORE_UNAVAILABLE' | 'REVIEW_STORE_OWNER_MISMATCH';

  public constructor(
    code: 'REVIEW_STORE_CORRUPT' | 'REVIEW_STORE_UNAVAILABLE' | 'REVIEW_STORE_OWNER_MISMATCH',
    message: string
  ) {
    super(message);
    this.name = 'ReviewTransactionStoreError';
    this.code = code;
  }
}

export class DurableReviewTransactionStore {
  private readonly env: Record<string, string | undefined>;

  public constructor(env: Record<string, string | undefined> = process.env) {
    this.env = env;
  }

  private getOwnerPaths(ownerId: string): {
    dirPath: string;
    primaryPath: string;
    backupPath: string;
    lockPath: string;
  } {
    const cleanOwner = ownerId.trim();
    if (!cleanOwner) {
      throw new ReviewTransactionStoreError(
        'REVIEW_STORE_OWNER_MISMATCH',
        'Review transaction store requires a non-empty ownerId.'
      );
    }
    const { storeRoot } = resolveSharedStoreLocation(this.env);
    const bucket = ownerBucketKey(cleanOwner);
    const dirPath = resolveSafeStorePath(storeRoot, 'review-transactions');
    return {
      dirPath,
      primaryPath: resolveSafeStorePath(storeRoot, 'review-transactions', `${bucket}.json`),
      backupPath: resolveSafeStorePath(storeRoot, 'review-transactions', `${bucket}.bak.json`),
      lockPath: resolveSafeStorePath(storeRoot, 'review-transactions', `${bucket}.lock`)
    };
  }

  private readEnvelopeUnlocked(ownerId: string, primaryPath: string, backupPath: string): ReviewTxEnvelope {
    const readRes = readJsonWithRecovery(primaryPath, backupPath, ReviewTxEnvelopeSchema);
    if (readRes.status === 'missing') {
      return {
        schemaVersion: REVIEW_TX_STORE_SCHEMA_VERSION,
        ownerId,
        records: [],
        checksum: computeRecordsChecksum(ownerId, [])
      };
    }
    if (readRes.status === 'corrupted') {
      throw new ReviewTransactionStoreError(
        'REVIEW_STORE_CORRUPT',
        `Durable review transaction store is corrupt: ${readRes.reason}`
      );
    }
    if (readRes.status === 'access_error') {
      throw new ReviewTransactionStoreError(
        'REVIEW_STORE_UNAVAILABLE',
        `Durable review transaction store is unavailable (${readRes.code}): ${readRes.message}`
      );
    }

    const envData = readRes.data;
    if (envData.ownerId !== ownerId) {
      throw new ReviewTransactionStoreError(
        'REVIEW_STORE_OWNER_MISMATCH',
        'Review transaction store owner mismatch detected.'
      );
    }
    const expectedChecksum = computeRecordsChecksum(envData.ownerId, envData.records);
    if (envData.checksum !== expectedChecksum) {
      throw new ReviewTransactionStoreError(
        'REVIEW_STORE_CORRUPT',
        'Durable review transaction store checksum mismatch (possible tampering or corruption).'
      );
    }
    for (const rec of envData.records) {
      if (rec.ownerId !== ownerId) {
        throw new ReviewTransactionStoreError(
          'REVIEW_STORE_OWNER_MISMATCH',
          'Review transaction record ownerId does not match store owner.'
        );
      }
    }
    return envData;
  }

  private writeEnvelopeUnlocked(
    ownerId: string,
    primaryPath: string,
    backupPath: string,
    records: ReviewTransactionRecord[]
  ): void {
    const envelope: ReviewTxEnvelope = {
      schemaVersion: REVIEW_TX_STORE_SCHEMA_VERSION,
      ownerId,
      records,
      checksum: computeRecordsChecksum(ownerId, records)
    };
    try {
      writeJsonAtomicWithBackup(primaryPath, backupPath, envelope);
    } catch (err) {
      throw new ReviewTransactionStoreError(
        'REVIEW_STORE_UNAVAILABLE',
        `Failed to durably persist review transaction store: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  public getPathsForDiagnostics(ownerId: string): { primaryPath: string; backupPath: string } {
    const { primaryPath, backupPath } = this.getOwnerPaths(ownerId);
    return { primaryPath, backupPath };
  }

  public upsert(record: ReviewTransactionRecord): ReviewTransactionRecord {
    const validated = ReviewTransactionRecordSchema.parse(record);
    const { primaryPath, backupPath, lockPath } = this.getOwnerPaths(validated.ownerId);
    return withStoreLock(
      lockPath,
      'chatgpt',
      () => {
        const envData = this.readEnvelopeUnlocked(validated.ownerId, primaryPath, backupPath);
        const key = `${validated.projectId}:${validated.reviewIdempotencyKey}`;
        const nextRecords = envData.records.filter(
          (r) => `${r.projectId}:${r.reviewIdempotencyKey}` !== key
        );
        nextRecords.push(validated);
        this.writeEnvelopeUnlocked(validated.ownerId, primaryPath, backupPath, nextRecords);
        return validated;
      },
      { leaseMs: 10_000, timeoutMs: 6_000 }
    );
  }

  public updateState(
    ownerId: string,
    projectId: string,
    reviewIdempotencyKey: string,
    patch: Partial<
      Pick<
        ReviewTransactionRecord,
        | 'state'
        | 'billingConfirmed'
        | 'currentEvidenceEligible'
        | 'reviewId'
        | 'ledgerId'
        | 'lastReasonCode'
        | 'lastMessage'
        | 'lastReconciliationAt'
      >
    >
  ): ReviewTransactionRecord | null {
    const { primaryPath, backupPath, lockPath } = this.getOwnerPaths(ownerId);
    return withStoreLock(
      lockPath,
      'chatgpt',
      () => {
        const envData = this.readEnvelopeUnlocked(ownerId, primaryPath, backupPath);
        const targetKey = `${projectId}:${reviewIdempotencyKey}`;
        let updated: ReviewTransactionRecord | null = null;
        const nextRecords = envData.records.map((r) => {
          if (`${r.projectId}:${r.reviewIdempotencyKey}` !== targetKey) return r;
          updated = ReviewTransactionRecordSchema.parse({
            ...r,
            ...patch,
            lastReconciliationAt: patch.lastReconciliationAt ?? new Date().toISOString()
          });
          return updated;
        });
        if (!updated) return null;
        this.writeEnvelopeUnlocked(ownerId, primaryPath, backupPath, nextRecords);
        return updated;
      },
      { leaseMs: 10_000, timeoutMs: 6_000 }
    );
  }

  public listAll(ownerId: string, projectId?: string): ReviewTransactionRecord[] {
    const { primaryPath, backupPath } = this.getOwnerPaths(ownerId);
    if (!fs.existsSync(primaryPath) && !fs.existsSync(backupPath)) {
      return [];
    }
    const envData = this.readEnvelopeUnlocked(ownerId, primaryPath, backupPath);
    return projectId
      ? envData.records.filter((r) => r.projectId === projectId)
      : envData.records;
  }

  public listUnresolved(
    ownerId: string,
    filter?: { projectId?: string; taskId?: string; attemptNumber?: number }
  ): ReviewTransactionRecord[] {
    return this.listAll(ownerId, filter?.projectId).filter((r) => {
      if (!isUnresolvedReviewTxState(r.state)) return false;
      if (filter?.taskId !== undefined && r.taskId !== filter.taskId) return false;
      if (filter?.attemptNumber !== undefined && r.attemptNumber !== filter.attemptNumber) return false;
      return true;
    });
  }

  public hasUnresolvedForDebitKey(ownerId: string, projectId: string, debitIdempotencyKey: string): boolean {
    const norm = debitIdempotencyKey.trim().toLowerCase();
    return this.listAll(ownerId, projectId).some(
      (r) =>
        isUnresolvedReviewTxState(r.state) &&
        r.debitIdempotencyKey.trim().toLowerCase() === norm
    );
  }

  public ensureStoreHealthy(ownerId: string): void {
    const { dirPath, primaryPath, backupPath } = this.getOwnerPaths(ownerId);
    if (!fs.existsSync(primaryPath) && !fs.existsSync(backupPath)) {
      if (fs.existsSync(dirPath)) {
        // Verify directory is readable
        fs.readdirSync(dirPath);
      }
      return;
    }
    this.readEnvelopeUnlocked(ownerId, primaryPath, backupPath);
  }
}

export function buildReviewTxDirPath(env: Record<string, string | undefined> = process.env): string {
  const { storeRoot } = resolveSharedStoreLocation(env);
  return path.join(storeRoot, 'review-transactions');
}

