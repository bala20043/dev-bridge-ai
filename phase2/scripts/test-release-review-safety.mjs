// Offline fixtures only. No provider, wallet or hosted database operations.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AutoReviewDispatcher } from '../dist/src/watcher/auto-review-dispatcher.js';
import { registerAuthorizedProject } from '../dist/src/communication/project-service.js';
import { claimTask,createTask,updateTaskStatus } from '../dist/src/communication/task-service.js';
import { submitReport } from '../dist/src/communication/report-service.js';
import { claimedProposalContext,submitCodeProposal } from '../dist/src/communication/proposal-service.js';
import { isolatedTestPair } from '../dist/src/communication/workspace-binding.js';
import { readCommStoreSnapshot } from '../dist/src/storage/shared-store.js';
import { resolveSharedStoreLocation } from '../dist/src/storage/shared-store-path.js';
const accepted = {reviewDecision:'ACCEPTED',reviewSummary:'Fixture reviewed'};
const hash = buf => createHash('sha256').update(buf).digest('hex');
function fixture(t,waiting=true) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'devbridge-rc-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
  const store=path.join(root,'store'),ws=path.join(root,'workspace');
  fs.mkdirSync(store); fs.mkdirSync(ws);
  const env={DEVBRIDGE_STORE_DIR:store,DEVBRIDGE_PROPOSAL_WORKSPACE:ws};
  const project_id='proj_fixture',file='math.js',full=path.join(ws,file);
  fs.writeFileSync(full,'export const value = 5;');
  registerAuthorizedProject({project_id,project_name:'Review fixture',project_description:'Local only',
    requirements:['Check value'],approved_workspace_ref:'phase2/test-workspace/fixture'},env);
  const task=createTask('chatgpt',{project_id,title:'Math',instructions:'Check math',
    acceptance_criteria:['pass'],target_files:[file,'math.test.cjs']},env).task;
  const ids={project_id,task_id:task.task_id};
  claimTask('antigravity','owner',ids,env);
  const set=status=>updateTaskStatus('antigravity','owner',{...ids,status},env);
  set('IN_PROGRESS');
  const meta=claimedProposalContext('owner',project_id,task.task_id,env);
  const receipts=path.join(store,'proposal-receipts.json');
  const binding={...ids,attempt_number:1,proposal_id:'prop_fixture'};
  let n;
  if(waiting) {
    set('TESTING');
    const report=submitReport('antigravity','owner',{...ids,implementation_summary:'Tested',
      completion_status:'READY_FOR_REVIEW',modified_files:[file],passed_tests:1,failed_tests:0,
      evidence:{proposal_id:binding.proposal_id}},env).report;
    n={...ids,attempt_number:1,notification_type:'TASK_WAITING_FOR_REVIEW',related_report_id:report.report_id};
    const response={...binding,ok:true,enforcement_level:'OS_SANDBOX_ENFORCED',verification_output:'pass 1',
      source_fingerprint:meta.source_fingerprint,brief_revision:1,test_file:'math.test.cjs',
      promoted_files:[file],promoted_hashes:{[file]:hash(fs.readFileSync(full))}};
    fs.writeFileSync(receipts,JSON.stringify({prop_fixture:{...binding,response}}));
  }
  let charges=0,calls=0;
  const make=(options={})=>new AutoReviewDispatcher({env,workspaceDir:ws,isAuthorized:()=>true,
    chargeReview:(_,key)=>{assert.match(key,/^rev_auto_[a-f0-9]{64}$/);charges++;return true;},
    reviewFn:async()=>{calls++;return accepted;},...options});
  return {env,full,ws,store,receipts,meta,ids,n,make,counts:()=>[charges,calls],
    snap:()=>readCommStoreSnapshot('chatgpt',env).snapshot};
}
test('Standalone approval cannot enable paid review without both hooks',async t=>{
  const f=fixture(t);
  for (const opts of [{isAuthorized:undefined},{chargeReview:undefined,allowUnbilledLocalTest:true}]) {
    assert.equal((await f.make(opts).handleNotification(f.n)).reason,'AUTHORIZATION_OR_BILLING_REQUIRED');
  }
  assert.deepEqual(f.counts(),[0,0]);
});
test('Refused authorization and rejected charge leave no stranded lock',async t=>{
  const f=fixture(t);
  assert.equal((await f.make({isAuthorized:()=>false}).handleNotification(f.n)).reason,'NOT_AUTHORIZED_OR_BUDGET');
  assert.equal((await f.make({chargeReview:()=>false}).handleNotification(f.n)).reason,'BILLING_REJECTED');
  assert.deepEqual(f.counts(),[0,0]);
  assert.equal((await f.make().handleNotification(f.n)).status,'REVIEWED');
  assert.deepEqual(f.counts(),[1,1]);
});
test('Explicitly isolated local watcher reconciles startup once without billing',async t=>{
  const f=fixture(t);
  const local=()=>f.make({allowUnbilledLocalTest:true,isAuthorized:undefined,chargeReview:undefined});
  const d=local(); d.start();
  try {
    await d.awaitIdle();
    assert.equal(f.snap().projects.find(p=>p.project_id===f.ids.project_id).project_status,'COMPLETED');
    await local().handleNotification(f.n);
    assert.equal(f.snap().events.filter(e=>e.event_type==='FINAL_DELIVERY_REPORT').length,1);
    assert.deepEqual(f.counts(),[0,1]);
  } finally { d.stop(); }
});
test('Shared path, nested path and store/workspace overlap cannot qualify as an isolated test',t=>{
  const f=fixture(t);
  const shared=resolveSharedStoreLocation({}).storeRoot;
  for (const dir of [shared,path.join(shared,'custom'),f.ws,path.dirname(f.ws)])
    assert.equal(isolatedTestPair({DEVBRIDGE_STORE_DIR:dir},f.ws),false);
});
test('Wrong project binding, stale attempt and missing receipt cost zero',async t=>{
  const f=fixture(t);
  const other=f.make({env:{...f.env,DEVBRIDGE_PROPOSAL_PROJECT_ID:'proj_other'}});
  assert.equal((await other.handleNotification(f.n)).reason,'STALE_OR_UNBOUND_REVIEW');
  assert.equal((await f.make().handleNotification({...f.n,attempt_number:2})).reason,'STALE_OR_UNBOUND_REVIEW');
  fs.unlinkSync(f.receipts);
  assert.equal((await f.make().handleNotification(f.n)).reason,'VERIFIED_EXECUTION_REQUIRED');
  assert.deepEqual(f.counts(),[0,0]);
});
test('Unverified or inconsistent receipt cannot trigger billing or provider',async t=>{
  const f=fixture(t),raw=fs.readFileSync(f.receipts);
  for(const override of [{enforcement_level:'UNVERIFIED'},{proposal_id:'other'},{verification_output:''},
    {task_id:'other'},{brief_revision:3},{promoted_files:['math.js','math.js']}]) {
    const data=JSON.parse(raw);
    Object.assign(data.prop_fixture.response,override);
    fs.writeFileSync(f.receipts,JSON.stringify(data));
    assert.equal((await f.make().handleNotification(f.n)).reason,'VERIFIED_EXECUTION_REQUIRED');
  }
  assert.deepEqual(f.counts(),[0,0]);
});
test('Changed source during authorization stops before billing',async t=>{
  const f=fixture(t);
  const d=f.make({isAuthorized:async()=>{fs.writeFileSync(f.full,'edited');return true;}});
  assert.equal((await d.handleNotification(f.n)).reason,'VERIFIED_EXECUTION_REQUIRED');
  assert.deepEqual(f.counts(),[0,0]);
});
test('Changed bytes during review require reconciliation and cannot be accepted or charged again',async t=>{
  const f=fixture(t);
  const d=f.make({reviewFn:async()=>{fs.writeFileSync(f.full,'edited');return accepted;}});
  assert.equal((await d.handleNotification(f.n)).reason,'RECONCILIATION_REQUIRED');
  assert.equal((await f.make().handleNotification(f.n)).reason,'CONCURRENT_REVIEW_LOCKED');
  assert.equal(f.snap().reviews.length,0);
  assert.deepEqual(f.counts(),[1,0]);
});
test('Competing dispatchers share one lock and perform one review',async t=>{
  const f=fixture(t);
  const results=await Promise.all([f.make().handleNotification(f.n),f.make().handleNotification(f.n)]);
  assert.deepEqual(results.map(x=>x.status).sort(),['REVIEWED','SKIPPED']);
  assert.deepEqual(f.counts(),[1,1]);
  assert.equal(f.snap().reviews.length,1);
});
test('Ambiguous charge failure never retries automatically',async t=>{
  const f=fixture(t);let attempts=0;
  const d=f.make({chargeReview:()=>{attempts++;throw Error('lost response');}});
  assert.equal((await d.handleNotification(f.n)).reason,'RECONCILIATION_REQUIRED');
  assert.equal((await f.make().handleNotification(f.n)).reason,'CONCURRENT_REVIEW_LOCKED');
  assert.equal(attempts,1);assert.deepEqual(f.counts(),[0,0]);
});
test('Proposal metadata is lease-scoped and untested code cannot be promoted',async t=>{
  const f=fixture(t,false);
  assert.equal(claimedProposalContext('other',f.ids.project_id,f.ids.task_id,f.env),undefined);
  const original=fs.readFileSync(f.full);
  assert.equal(f.meta.original_hashes['math.js'],hash(original));
  const input={...f.ids,proposal_id:'no_test',implementation_summary:'No test',brief_revision:1,
    brief_hash:'0'.repeat(64),source_fingerprint:f.meta.source_fingerprint,
    proposed_files:[{path:'math.js',operation:'write',content:'changed',expected_original_hash:hash(original)}]};
  const reply=await submitCodeProposal('antigravity','owner',input,f.env);
  assert.equal(reply.ok,false);assert.equal(reply.error_code,'ISOLATED_VALIDATION_FAILED');
  assert.deepEqual(fs.readFileSync(f.full),original);
  await assert.rejects(submitCodeProposal('antigravity','owner',{...input,proposal_id:'other',test_file:'other.test.cjs'},f.env),
    {code:'UNSAFE_TEST_FILE'});
});

test('Both compiled MCPs advertise ten tools and only the claiming IDE session receives proposal_context',async t=>{
  const {Client}=await import('@modelcontextprotocol/client');
  const {StdioClientTransport}=await import('@modelcontextprotocol/client/stdio');
  const {fileURLToPath}=await import('node:url');
  const f=fixture(t,false);
  const ids={project_id:f.ids.project_id};
  const task=createTask('chatgpt',{...ids,title:'Second',instructions:'Check another task',
    acceptance_criteria:['pass'],target_files:['math.js','math.test.cjs']},f.env).task;
  ids.task_id=task.task_id;
  async function connect(role){
    const client=new Client({name:'rc-offline',version:'1.0.0'});
    const file=fileURLToPath(new URL('../dist/src/mcp/'+role+'-server.js',import.meta.url));
    await client.connect(new StdioClientTransport({command:process.execPath,args:[file],stderr:'ignore',
      env:{...f.env, DEVBRIDGE_AUTO_REVIEW:'0'}}));
    t.after(()=>client.close());
    const tools=(await client.listTools()).tools;
    assert.equal(tools.length,10);
    assert.equal(tools.some(x=>x.name==='submit_code_proposal'),role==='antigravity');
    return async name=>{
      const result=await client.callTool({name,arguments:ids});
      assert.ok(!result.isError,result.content[0].text);
      return result.structuredContent;
    };
  }
  const ag=await connect('antigravity'), cg=await connect('chatgpt');
  assert.equal((await ag('get_task')).proposal_context,undefined);
  await ag('claim_task');
  const taskInfo=await ag('get_task');
  assert.equal(taskInfo.proposal_context.source_fingerprint,f.meta.source_fingerprint);
  assert.equal(taskInfo.proposal_context.original_hashes['math.js'],hash(fs.readFileSync(f.full)));
  assert.equal((await cg('get_task')).proposal_context,undefined);
});
