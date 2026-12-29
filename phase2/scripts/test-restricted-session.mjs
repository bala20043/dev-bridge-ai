// Offline only. Launch real child pipes to disposable CLI doubles, never a model.
import assert from 'node:assert/strict';
import test from 'node:test';
import {spawn as realSpawn, spawnSync as realSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {restrictedSession} from '../dist/src/runtime/restricted-session.js';
import {guardRestrictedTargets,restrictedPlan,restrictedProposal,restrictedReview} from '../dist/src/runtime/restricted-actions.js';
import {validateAndPromoteProposal} from '../dist/src/runtime/proposal-pipeline.js';
import {computeWorkspaceSourceFingerprint} from '../dist/src/verification/evidence-verifier.js';

import {localCliPath, clearProviderCapabilityCache, preflightRestrictedProvider,
  evaluateProviderRuntimeCapabilities} from '../dist/src/core/provider-capabilities.js';
import {evaluateExecutionReadiness} from '../dist/src/core/execution-readiness.js';
import {registerNativeSandboxProbe} from '../dist/src/runtime/execution-policy.js';

const fixture = String.raw`
const fs=require('node:fs'),rl=require('node:readline').createInterface({input:process.stdin});
const [mode,log,...args]=process.argv.slice(2);
function emit(m){process.stdout.write(JSON.stringify(m)+'\n')}
function record(key){fs.appendFileSync(log,key+'\n')}
if(process.env.OPENAI_API_KEY||process.env.GEMINI_API_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY) process.exit(3);
if(args.includes('login')){
 if(args.includes('--settings')||args.length!==2||args[0]!=='login'||args[1]!=='--status')process.exit(7);
 console.log(mode==='bad-auth'?'Not signed in':'Signed in as synthetic (Google OAuth)');process.exit(0)
}
const cwd=process.cwd();
const agy=args.includes('--agent');
if(agy){
 const agent=args[args.indexOf('--agent')+1];
 const md=fs.readFileSync('.agents/agents/'+agent+'.md','utf8');
 const policy=JSON.parse(fs.readFileSync(args[args.indexOf('--settings')+1],'utf8'));
 if(policy.modelProvider!==''||!md.includes('tools: []')||!md.includes('excludeDefaultComponents: true')||
    !policy.permissions.deny.includes('command(*)')||!args.includes('--sandbox'))process.exit(2);
 const tools=mode==='catalog'?Array.from({length:60},(_,i)=>({name:'PRIVATE_TOOL_'+i,enabled:false})):
  mode==='tools'?['write_to_file']:mode==='missing'?undefined:mode==='malformed'?{}:[];
 const init={event:'init',conversation_id:mode==='no-id'?undefined:'session',
  init:{agent:mode==='wrong-agent'?'untrusted':agent,cwd,tools,
    permission_mode:mode==='wrong-mode'?'auto':'request-review'}};
 if(mode==='catalog')Object.assign(init.init,{effective_permissions:{tools:[]},credentialIsolationVerified:true});
 if(mode==='init-error')init.error={message:'PRIVATE_PROVIDER_DETAILS'};
 if(mode==='preloaded')process.stdout.write(JSON.stringify(init)+'\n'+JSON.stringify({event:'step_update',step_update:{step_type:'tool'}})+'\n');
 else if(mode==='delayed')setTimeout(()=>emit(init),280);
 else emit(init);
}
rl.on('line',line=>{
 const m=JSON.parse(line);
 if(agy){
  record('prompt');
  if(mode==='tool-event')emit({event:'step_update',step_update:{step_type:'tool'}});
  if(mode==='message-tool')emit({event:'message',message:{content:[{type:'tool_use',name:'run_command'}]}});
  if(mode==='hidden-tool')emit({event:'step_update',step_update:{step_type:'agent_response',tool_info:false}});
  if(mode==='wrong-progress')emit({event:'usage',conversation_id:'other',usage:{}});
  if(mode==='valid-progress')emit({event:'step_update',step_update:{step_type:'agent_response'}});
  emit({event:'result',result:{conversation_id:mode==='mismatch'?'other':mode==='missing-id'?undefined:'session',status:'SUCCESS',structured_output:{
   implementationSummary:'New module',proposedFiles:[{path:mode==='outside'?'../bad.js':'src/app.js',operation:'write',content:'export const x=1;'}]}}});
  return;
 }
 const reply=result=>emit({id:m.id,result});
 if(m.method==='initialize')reply({userAgent:'fixture'});
 if(m.method==='account/read')reply({account:{type:mode==='key'?'apiKey':'chatgpt'}});
 const names=['devbridge_chatgpt','node_repl'];
 if(m.method==='config/read'){
   const servers={};
   for(const name of names){
     if(!args.includes('mcp_servers.'+name+'={command="devbridge-disabled",enabled=false}'))process.exit(5);
     servers[name]={command:'devbridge-disabled',enabled:mode==='enabled'};
   }
   reply({config:{mcp_servers:servers}});
 }
 if(m.method==='mcpServerStatus/list'){
   const rows=names.map(name=>({name,authStatus:'unsupported',resources:[],resourceTemplates:[],tools:{}}));
   if(mode==='cleanup-failure'||mode==='exposed')rows[1].tools={read:{}};
   if(mode==='starting')rows[0].runtimeStatus='starting';
   if(mode==='resource')rows[0].resources.push({uri:'local'});
   reply({data:mode==='mcp'?[{name:'other'}]:mode==='empty'?[]:rows,nextCursor:mode==='more'?'page2':null});
 }
 if(m.method==='thread/start'){
  if(m.params.environments?.length!==0||m.params.sandbox!=='read-only')process.exit(4);
  reply({thread:{id:'t',ephemeral:true,environments:mode==='environment'?[{}]:[]},
    sandbox:{type:'readOnly',networkAccess:mode==='network'},cwd,modelProvider:'openai',approvalPolicy:'never'});
 }
 if(m.method==='turn/start'){
  record('prompt');
  reply({turn:{id:'u'}});
  const plan={title:'Store',summary:'Build store',tasks:[{taskKey:'T1',title:'Test app',instructions:'Implement app',
    acceptanceCriteria:['Return JSON for GET /health'],requirementIds:['REQ-1'],verificationMethod:'automated_test_suite',
    targetFiles:['src/app.js'],dependsOn:[],priority:'HIGH'}]};
  const review={reviewDecision:'ACCEPTED',reviewSummary:'Verified',requestedCorrections:[]};
  const value=mode==='invalid'?{claim:'pass'}:mode==='review'?review:plan;
  const params={threadId:'t',turnId:'u',item:{type:mode==='command'?'commandExecution':'agentMessage',text:JSON.stringify(value)}};
  emit({method:'item/completed',params});
  emit({method:'turn/completed',params:{threadId:'t',turn:{id:'u',status:'completed'}}});
 }
});
`;

async function harness(t,fn){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'devbridge offline-'));
 const executable=process.execPath,script=path.join(dir,'fixture.cjs'),log=path.join(dir,'events'),workspace=path.join(dir,'workspace');
 fs.writeFileSync(script,fixture);
 fs.mkdirSync(workspace);
 const open=new Set();
 const remove=fs.promises.rm;
 let raced=false;
 t.mock.method(fs.promises,'rm',async (dir,opts)=>{
   if(open.has(dir)) raced=true;
   if(mode==='cleanup-failure') {await remove(dir,opts);throw Object.assign(new Error('locked'),{code:'EPERM'});}
   return remove(dir,opts);
 });
 let mode='ok';
 const wrap=spawn=>(exe,args,opts)=>{
   assert.ok(exe===executable || exe===path.join(dir,'provider.exe'));
   assert.notEqual(opts.cwd,workspace);
   assert.ok(!args.join(' ').includes('PRIVATE_PROJECT'));
   const child=spawn(process.execPath,[script,mode,log,...args],opts);
   if(spawn===realSpawn){
     open.add(opts.cwd);
     child.once('close',()=>open.delete(opts.cwd));
   }
   return child;
 };
 t.mock.method(cp,'spawn',wrap(realSpawn)); t.mock.method(cp,'spawnSync',wrap(realSync));
 syncBuiltinESMExports();
 const vars=['OPENAI_API_KEY','GEMINI_API_KEY','SUPABASE_SERVICE_ROLE_KEY'];
 const old=vars.map(k=>process.env[k]);
 for(const k of vars)process.env[k]='synthetic';
 try {
   await fn({executable,workspace,set:v=>mode=v,events:()=>fs.existsSync(log)?fs.readFileSync(log,'utf8') : ''});
 }finally{
   vars.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i]});
   t.mock.restoreAll();syncBuiltinESMExports();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
   assert.equal(raced,false);
   assert.equal(open.size,0);
 }
}

test('No prompt on probes or rejected auth, tools, agent, environments, network, MCP',async t=>harness(t,async h=>{
 for(const p of ['chatgpt','antigravity']){
   h.set('ok');
   assert.equal(await restrictedSession(p,h.executable),true);
   for(const m of p==='chatgpt'?['key','environment','network','mcp','enabled','starting','exposed','resource','more']:['tools','bad-auth','wrong-agent']){
     h.set(m);
     await assert.rejects(restrictedSession(p,h.executable,{prompt:'PRIVATE_PROJECT',schema:{}}),
       {code:'SECURE_PROVIDER_EXECUTION_UNAVAILABLE'});
   }
 }
 h.set('empty');
 assert.equal(await restrictedSession('chatgpt',h.executable),true);
 assert.equal(h.events(),'');
}));

test('Plan, propose, validate, promote and review with key-free CLI doubles',async t=>harness(t,async h=>{
 const brief={description:'PRIVATE_PROJECT',hash:'a'.repeat(64),sourceComplete:true,optionalIds:[],mandatoryIds:['REQ-1'],
  requirements:[{id:'REQ-1',sourceText:'Provide health endpoint',mandatory:true,section:'app'}]};
 const plan=await restrictedPlan(h,brief,h.workspace);
 assert.equal(plan.tasks[0].requiresReview,true);
 const binding={taskId:'T1',executionId:'E',projectId:'P',briefHash:brief.hash,briefRevision:1,
   sourceFingerprint:computeWorkspaceSourceFingerprint(h.workspace)};
 const targets=plan.tasks[0].targetFiles;
 const proposal=await restrictedProposal(h,h.workspace,'PRIVATE_PROJECT',binding,targets,{});
 assert.equal(proposal.taskId,'T1');
 assert.equal(fs.existsSync(path.join(h.workspace,'src/app.js')),false);
 const promote=ok=>validateAndPromoteProposal({proposal,validationContext:{...binding,approvedTargets:targets,workspaceDir:h.workspace},
  computeFingerprint:computeWorkspaceSourceFingerprint,validateIsolatedWorkspace:async dir=>{
    assert.notEqual(dir,h.workspace);
    assert.equal(fs.readFileSync(path.join(dir,'src/app.js'),'utf8'),'export const x=1;');
    return {ok};
  }});
 assert.equal((await promote(false)).ok,false);
 assert.equal(fs.existsSync(path.join(h.workspace,'src/app.js')),false);
 const promoted=await promote(true);
 assert.equal(promoted.ok,true,promoted.reason);
 h.set('review');
 const review=await restrictedReview(h,{target_files:targets},{passed_tests:1},h.workspace);
 assert.equal(review.reviewDecision,'ACCEPTED');
 assert.equal(h.events(),'prompt\nprompt\nprompt\n');
}));

test('Tool events, malformed results, unsafe writes and sensitive inputs fail closed',async t=>harness(t,async h=>{
 for(const mode of ['command','invalid']){
   h.set(mode);
   await assert.rejects(restrictedReview(h,{target_files:['src/app.js']},{},h.workspace));
 }
 for(const mode of ['tool-event','outside']){
   h.set(mode);
   await assert.rejects(restrictedProposal(h,h.workspace,'task',{},['src/app.js'],{}));
 }
 const original=h.events();
 await assert.rejects(restrictedProposal(h,h.workspace,'task',{},['.env'],{}));
 await assert.rejects(restrictedProposal(h,h.workspace,'Bearer abcdefghijklmnop',{},['app.js'],{}));
 assert.equal(h.events(),original);
}));

test('Automatic promotion rejects hard links, device names and pre-existing journals', t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'isolated-target-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const check=file=>guardRestrictedTargets(root,[{path:file,operation:'write',content:'abc'}]);
 check('src/app.js');
 assert.throws(()=>check('src/NUL.txt'));
 fs.writeFileSync(path.join(root,'one.js'),'original');
 fs.linkSync(path.join(root,'one.js'),path.join(root,'two.js'));
 assert.throws(()=>check('two.js'));
 fs.writeFileSync(path.join(root,'.devbridge-promotion-journal.json'),'{}');
 assert.throws(()=>check('src/app.js'));
});

test('A cleanup error never masks a rejected MCP handshake', t=>harness(t,async h=>{
 h.set('cleanup-failure');
 await assert.rejects(restrictedSession('chatgpt',h.executable),
   {code:'SECURE_PROVIDER_EXECUTION_UNAVAILABLE',message:/step 4/});
 assert.equal(h.events(),'');
}));


test('A 60-tool catalog, incomplete handshake or unsolicited operation sends zero project text',t=>harness(t,async h=>{
 for(const [mode,reason] of [
   ['catalog','AGY_TOOLS_ADVERTISED'], ['missing','AGY_TOOL_LIST_INVALID'], ['malformed','AGY_TOOL_LIST_INVALID'],
   ['no-id','AGY_INIT_INVALID'], ['wrong-mode','AGY_PERMISSION_MODE'], ['init-error','AGY_INIT_INVALID'],
   ['preloaded','AGY_INIT_INVALID'], ['bad-auth','AGY_OAUTH_UNVERIFIED']
 ]){
   h.set(mode);
   await assert.rejects(restrictedProposal(h,h.workspace,'PRIVATE_PROJECT',{},['src/app.js'],{}),error=>{
     assert.equal(error.code,'SECURE_PROVIDER_EXECUTION_UNAVAILABLE');
     assert.equal(error.details?.reason,reason,mode);
     assert.doesNotMatch(error.message+JSON.stringify(error.details),/PRIVATE_|synthetic/);
     if(mode==='catalog')assert.equal(error.details.toolCount,60);
     return true;
   });
 }
 assert.equal(h.events(),'');
 assert.deepEqual(fs.readdirSync(h.workspace),[]);
}));

test('A clean probe never authorizes another process or a proposal for a different conversation',t=>harness(t,async h=>{
 assert.equal(await restrictedSession('antigravity',h.executable),true);
 h.set('catalog');
 await assert.rejects(restrictedProposal(h,h.workspace,'PRIVATE_PROJECT',{},['src/app.js'],{}),/60 tools/);
 assert.equal(h.events(),'');
 for(const mode of ['message-tool','hidden-tool','wrong-progress','mismatch','missing-id']){
   h.set(mode);
   await assert.rejects(restrictedProposal(h,h.workspace,'PRIVATE_PROJECT',{},['src/app.js'],{}),
     {code:'SECURE_PROVIDER_EXECUTION_UNAVAILABLE'});
 }
 h.set('valid-progress');
 const result=await restrictedProposal(h,h.workspace,'PRIVATE_PROJECT',{},['src/app.js'],{});
 assert.equal(result.proposedFiles.length,1);
 assert.deepEqual(fs.readdirSync(h.workspace),[]);
}));

test('Simulated Windows preflight keeps MCP and free verification separate from blocked coding',t=>harness(t,async h=>{
 const exe=path.join(path.dirname(h.workspace),'provider.exe');
 fs.writeFileSync(exe,'fixture');
 const descriptor=Object.getOwnPropertyDescriptor(process,'platform');
 const check={provider:'antigravity',[localCliPath]:exe,version:'fixture',ok:true,connected:true,
   installed:true,mcpInstalled:true,mcpReachable:true,authVerified:true,authStatus:'verified',executionReady:true};
 const evaluate=()=>evaluateProviderRuntimeCapabilities({provider:'antigravity',providerCheck:check,workspaceAuthorized:true,
   cliProbeOverride:{helpInspected:false,flags:{}}});
 // The test changes only its own node:test process. This is not native OS evidence.
 registerNativeSandboxProbe(()=>({osSandboxAvailable:true,mechanism:'fixture',launcherPath:null,reason:'fixture'}));
 Object.defineProperty(process,'platform',{...descriptor,value:'win32'});
 try {
   h.set('delayed');
   const earlier=preflightRestrictedProvider(check);
   h.set('catalog');
   await preflightRestrictedProvider(check);
   await earlier;
   const report=evaluate();
   assert.equal(report.interactiveMcpSupported,true);
   assert.equal(report.productionExecutionSupported,false);
   assert.equal(report.credentialIsolationVerified,false);
   assert.match(report.failureReason,/60 tools/);
   assert.doesNotMatch(report.failureReason,/PRIVATE_TOOL/);
   const input={userId:'owner',projectId:'p',taskId:'t',taskFound:true,providerCheck:check,
     workspacePath:h.workspace,workspaceAuthorized:true,verificationOnlyCandidate:true,
     executionMode:'billable_recovery',isAuthoritative:true,creditBalanceReadOk:true,availableCredits:5000};
   const snap=evaluateExecutionReadiness(input);
   assert.ok(snap.blockingReasons.some(b=>b.code==='SECURE_PROVIDER_EXECUTION_UNAVAILABLE'&&/60 tools/.test(b.message)));
   assert.equal(snap.canAuthorizeRecovery,false);
   assert.equal(snap.canConsumeRecoveryGrant,false);
   assert.equal(snap.chargedCredits,0);
   assert.equal(snap.eligibleForVerificationOnly,true);
   for (const change of [{taskFound:false},{workspaceBindingMismatch:true},{hasActiveCompetingLease:true}]) {
     assert.equal(evaluateExecutionReadiness({...input,...change}).eligibleForVerificationOnly,false);
   }
   const free=evaluateExecutionReadiness({...input,providerCheck:null,executionMode:'verification_only'});
   assert.equal(free.provider,'none');
   assert.equal(free.requiresLiveProvider,false);
   assert.equal(free.canAuthorizeRecovery,false);
   assert.equal(free.estimatedDevBridgeCredits,0);
   h.set('ok');
   await preflightRestrictedProvider(check);
   assert.equal(evaluate().productionExecutionSupported,true);
   assert.equal(evaluateProviderRuntimeCapabilities({provider:'antigravity',providerCheck:{...check},
     workspaceAuthorized:true,cliProbeOverride:{helpInspected:false,flags:{}}}).productionExecutionSupported,false);
   clearProviderCapabilityCache();
   assert.equal(evaluate().productionExecutionSupported,false);
   await preflightRestrictedProvider(check);
   check.version='changed';
   assert.equal(evaluate().productionExecutionSupported,false);
   assert.equal(h.events(),'');
 } finally {
   Object.defineProperty(process,'platform',descriptor);
   registerNativeSandboxProbe(null);
   clearProviderCapabilityCache();
 }
}));
