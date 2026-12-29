import type { CoreResponse } from './types.js';

export class ApprovalManager {
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;

  public constructor(options: {
    supabaseUrl: string;
    publishableKey: string;
    fetchFn: typeof fetch;
  }) {
    this.supabaseUrl = options.supabaseUrl.replace(/\/+$/, '');
    this.publishableKey = options.publishableKey;
    this.fetchFn = options.fetchFn;
  }

  public async consumeApproval(
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    const rpcRes = await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/consume_action_approval`, {
      method: 'POST',
      headers: {
        apikey: this.publishableKey,
        Authorization: bearer,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        p_approval_id: body.approvalId,
        p_project_id: body.projectId,
        p_task_id: body.taskId,
        p_attempt_number: body.attemptNumber,
        p_action_type: body.actionType,
        p_action_digest: body.actionDigest,
        p_execution_id: body.executionId
      })
    });
    const rpcData = (await rpcRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (!rpcRes.ok) {
      return {
        ok: false,
        status: 403,
        body: {
          ok: false,
          code: 'APPROVAL_REJECTED',
          message: String(rpcData.message ?? 'Approval invalid, expired, replayed, or mismatched.')
        }
      };
    }
    return { ok: true, status: 200, body: { ok: true, approval: rpcData } };
  }
}

