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

const runNode=realSync, runAsync=realSpawn;
const fixture = String.raw`
const fs=require('node:fs'),rl=require('node:readline').createInterface({input:process.stdin});
const [mode,log,...args]=process.argv.slice(2);
function emit(m){process.stdout.write(JSON.stringify(m)+'\n')}
function record(key){fs.appendFileSync(log,key+'\n')}
if(process.env.OPENAI_API_KEY||process.env.GEMINI_API_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY) process.exit(3);
if(args.includes('login')){
 if(args.join(' ')!=='login --status')process.exit(7);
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
 emit({event:'init',conversation_id:'session',init:{agent:mode==='wrong-agent'?'untrusted':agent,cwd,
  tools:mode==='sixty'?['run_command','write_to_file','view_file','call_mcp_tool',...Array.from({length:56},(_,i)=>'example_'+i)]:[],permission_mode:'request-review'}})
}
rl.on('line',line=>{
 const m=JSON.parse(line);
 if(agy){
  record('prompt');
  if(mode==='tool-event')emit({event:'step_update',step_update:{step_type:'tool'}});
  emit({event:'result',result:{conversation_id:'session',status:'SUCCESS',structured_output:{
   implementationSummary:'Increment a counter',proposedFiles:[
   {path:'src/counter.mjs',operation:'write',content:'export const increment = n => n+1;'},
   {path:'src/counter.test.mjs',operation:'write',content:"import assert from 'node:assert/strict';import {increment} from './counter.mjs';assert.equal(increment(4),"+(mode==='wrong'?6:5)+");console.log('checked');"}]}}});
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
    acceptanceCriteria:['Increment a counter'],requirementIds:['REQ-1'],verificationMethod:'automated_test_suite',
    targetFiles:['src/counter.mjs','src/counter.test.mjs'],dependsOn:[],priority:'HIGH'}]};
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
   assert.equal(exe,executable);
   assert.notEqual(opts.cwd,workspace);
   assert.ok(!args.join(' ').includes('PRIVATE_PROJECT'));
   const child=spawn(process.execPath,[script,mode,log,...args],opts);
   if(spawn===runAsync){
     open.add(opts.cwd);
     child.once('close',()=>open.delete(opts.cwd));
     if(args.includes('--agent')){
       const write=child.stdin.write.bind(child.stdin);
       child.stdin.write=(...input)=>{fs.appendFileSync(log,'transmit\n');return write(...input)};
     }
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

// Run in phase2/scripts after compiling phase2. Only CLI doubles receive data.
// This validates orchestration components, not Windows or live provider permissions.
test('60 advertised tools stop project text before transmission',t=>harness(t,async h=>{
 h.set('sixty');
 await assert.rejects(restrictedSession('antigravity',h.executable,
   {prompt:'PRIVATE_PROJECT',schema:{}}),{code:'SECURE_PROVIDER_EXECUTION_UNAVAILABLE',message:/step 0/});
 assert.equal(h.events(),'');
 assert.deepEqual(fs.readdirSync(h.workspace),[]);
}));

test('Offline plan, draft, test failure, corrected edit and creation, promotion, review',t=>harness(t,async h=>{
 const root=h.workspace;
 const src=path.join(root,'src');
 fs.mkdirSync(src);
 const old=path.join(src,'counter.mjs'), added=path.join(src,'counter.test.mjs');
 const original='export const increment = n => n;';
 fs.writeFileSync(old,original);
 const brief={description:'PRIVATE_PROJECT',hash:'a'.repeat(64),sourceComplete:true,
   mandatoryIds:['REQ-1'],optionalIds:[],requirements:[{id:'REQ-1',sourceText:'Increment a counter',mandatory:true,section:'app'}]};
 const plan=await restrictedPlan(h,brief,root);
 const [task]=plan.tasks;
 assert.deepEqual(task.requirementIds,brief.mandatoryIds);
 const targets=task.targetFiles;
 const run=async mode=>{
   h.set(mode);
   const binding={taskId:'T1',projectId:'P',executionId:'E-'+mode,briefHash:brief.hash,briefRevision:1,
     sourceFingerprint:computeWorkspaceSourceFingerprint(root)};
   const proposal=await restrictedProposal(h,root,'Increment a counter',binding,targets,task);
   guardRestrictedTargets(root,proposal.proposedFiles);
   return validateAndPromoteProposal({proposal,validationContext:{...binding,workspaceDir:root,approvedTargets:targets},
    computeFingerprint:computeWorkspaceSourceFingerprint,validateIsolatedWorkspace:async dir=>{
     assert.notEqual(fs.realpathSync(dir),fs.realpathSync(root));
     assert.equal(fs.readFileSync(old,'utf8'),original);
     assert.equal(fs.existsSync(added),false);
     assert.equal(fs.readFileSync(path.join(dir,'src/counter.mjs'),'utf8'),'export const increment = n => n+1;');
     const env={SystemRoot:process.env.SystemRoot,PATH:path.dirname(process.execPath)};
     const exec=args=>runNode(process.execPath,['--permission','--allow-fs-read='+dir,...args],
       {cwd:dir,env,shell:false,encoding:'utf8',timeout:8000});
     const denied=exec(['-e',`const fs=require('node:fs');for (const op of [
       ()=>fs.readFileSync(process.argv[1]),()=>fs.writeFileSync(process.argv[2],'blocked'),
       ()=>require('node:child_process').spawnSync(process.execPath,['--version'])]){
       try {op();process.exit(1)} catch(e){if(e.code!=='ERR_ACCESS_DENIED')throw e}
     }`,old,path.join(dir,'denied.txt')]);
     assert.equal(denied.status,0,denied.stderr);
     const result=exec(['src/counter.test.mjs']);
     if(mode==='wrong')assert.match(result.stderr,/AssertionError/);
     else assert.equal(result.stdout.trim(),'checked',result.stderr);
     return {ok:result.status===0};
    }});
 };
 assert.equal((await run('wrong')).code,'ISOLATED_VALIDATION_FAILED');
 assert.equal(fs.readFileSync(old,'utf8'),original);
 assert.equal(fs.existsSync(added),false);
 const ok=await run('ok');
 assert.equal(ok.ok,true,ok.reason);
 assert.equal(fs.readFileSync(old,'utf8'),'export const increment = n => n+1;');
 assert.ok(fs.existsSync(added));
 h.set('review');
 const review=await restrictedReview(h,{target_files:targets,requirement_ids:task.requirementIds},
   {passed_tests:1,failed_tests:0},root);
 assert.equal(review.reviewDecision,'ACCEPTED');
 assert.equal(h.events().split('transmit').length-1,2);
}));
