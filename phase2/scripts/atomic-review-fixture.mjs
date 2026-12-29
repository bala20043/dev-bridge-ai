// Test-only in-memory equivalent of commit_task_review_tx. Exercise the existing
// fixture ledger/telemetry assertions. Database integration uses real SQL.
import assert from 'node:assert/strict';
export async function reviewFixture(db, url, method, body, fetchFixture) {
  const u = new URL(url);
  const eq = k => u.searchParams.get(k)?.replace(/^eq\./,'');
  const projects = db.projects ? [...db.projects.values()] : [db.project];
  for (const p of projects) {
    if (p && !p.brief_hash && !p.brief_spec) {
      p.brief_hash = 'a'.repeat(64);
      p.brief_revision ??= 1;
    }
  }
  if (method === 'GET' && u.pathname.endsWith('/reviews')) {
    return Response.json(db.reviews.filter(r=>!eq('task_id') || r.task_id===eq('task_id')));
  }
  if (method === 'GET' && eq('id') && /\/(tasks|reports)$/.test(u.pathname)) {
    return Response.json(db[u.pathname.split('/').pop()].filter(r=>r.id===eq('id')));
  }
  if (!u.pathname.endsWith('/rpc/commit_task_review_tx')) return null;
  assert.equal(method,'POST');
  const b = body;
  const t = db.tasks.find(x=>x.id===b.p_task_id);
  const p = projects.find(x=>x.id===b.p_project_id);
  const r = db.reports.find(x=>x.id===b.p_report_id);
  assert.equal(p.status,'RUNNING');
  assert.equal(p.brief_hash ?? p.brief_spec.hash,b.p_expected_brief_hash);
  assert.equal(t.status,'WAITING_FOR_REVIEW');
  assert.equal(t.version,b.p_expected_task_version);
  assert.equal(t.attempt_number,b.p_expected_attempt);
  assert.equal(r.task_id,t.id);
  assert.equal(r.attempt_number,t.attempt_number);
  assert.equal(b.p_debit_idempotency_key,'debit:rev:'+t.id+':'+t.attempt_number);
  const id = 'review-'+(db.reviews.length+1);
  db.reviews.push({id,project_id:p.id,owner_id:p.owner_id,task_id:t.id,report_id:r.id,
    review_decision:b.p_review_decision,review_summary:b.p_review_summary,
    requested_corrections:b.p_requested_corrections,idempotency_key:b.p_idempotency_key});
  let debit;
  if (fetchFixture) {
    const res=await fetchFixture(u.origin+'/rest/v1/rpc/debit_project_credits_safe',{method:'POST',
      body:JSON.stringify({...b,p_stage:'review',p_idempotency_key:b.p_debit_idempotency_key})});
    debit=await res.json();
    assert.equal(debit.ok,true);
  } else {
    db.walletBalance-=300;
    db.lifetimeConsumed+=300;
    debit={ok:true,balance:db.walletBalance};
  }
  if (fetchFixture) {
    const res=await fetchFixture(u.origin+'/rest/v1/tasks?id=eq.'+encodeURIComponent(t.id)+'&version=eq.'+t.version,
      {method:'PATCH',body:JSON.stringify({status:b.p_next_task_status})});
    assert.equal(res.ok,true);
    assert.equal(t.status,b.p_next_task_status);
  } else {
    t.status=b.p_next_task_status;
    t.version++;
  }
  return Response.json({ok:true,reviewId:id,debit});
}
