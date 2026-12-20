/**
 * Server-controlled DevBridge credit schedule & zero-charge invariants.
 * Never alters wallet balances directly; all debits flow through atomic Supabase RPCs.
 */
export const DEVBRIDGE_CREDIT_COSTS = {
  PLANNING: 500,
  DEVELOPMENT: 1500,
  REVIEW: 300
} as const;

export const ZERO_CHARGE_OPERATIONS = new Set<string>([
  'health.get',
  'status.get',
  'pairing.challenge',
  'pairing.verify',
  'pairing.revoke',
  'connections.status',
  'connections.disconnect',
  'connections.connect',
  'connections.verify',
  'workspace.validate',
  'workspace.browse',
  'workspace.authorize',
  'project.logs',
  'project.progress',
  'project.legacy_audit',
  'recovery.run',
  'task.recovery.preflight',
  'task.recovery.cancel',
  'brief.reconcile.preview',
  'brief.reconcile.apply',
  'brief.reconcile.rollback'
]);

export class CreditManager {
  public getStageCost(stage: 'planning' | 'development' | 'review'): number {
    if (stage === 'planning') return DEVBRIDGE_CREDIT_COSTS.PLANNING;
    if (stage === 'development') return DEVBRIDGE_CREDIT_COSTS.DEVELOPMENT;
    return DEVBRIDGE_CREDIT_COSTS.REVIEW;
  }

  public isZeroChargeAction(action: string): boolean {
    return ZERO_CHARGE_OPERATIONS.has(action);
  }

  public getCreditPolicySummary(): {
    planning: number;
    development: number;
    review: number;
    serverControlled: true;
  } {
    return {
      planning: DEVBRIDGE_CREDIT_COSTS.PLANNING,
      development: DEVBRIDGE_CREDIT_COSTS.DEVELOPMENT,
      review: DEVBRIDGE_CREDIT_COSTS.REVIEW,
      serverControlled: true
    };
  }
}

