// Offline regression. Use the real extension facade and modal with a local
// Native Messaging double. No Windows settings, AI providers or remote data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ready = {
  executionMode:'billable_recovery',provider:'antigravity',isAuthoritative:true,
  ready:true,canAuthorizeRecovery:true,providerExecutionSupported:true,
  blockingReasons:[],estimatedDevBridgeCredits:1500,chargedCredits:0
};
const blocked = {
  ...ready,ready:false,canAuthorizeRecovery:false,providerExecutionSupported:false,
  blockingReasons:[{code:'SECURE_PROVIDER_EXECUTION_UNAVAILABLE',message:'Antigravity advertised 60 tools.'}]
};
const envelope = data => ({ok:true,status:200,body:{ok:true,noCharge:true,zeroWorkers:true,...data}});
const results = {
  chargedCredits:0,aiWorkersStarted:0,grantIssued:false,grantConsumed:false,
  originalWorkspaceModified:false,autoAccepted:false,projectResumed:false,
  provenance:'verification_only_diagnostic_appcontainer',
  foundationCheck:{passed:true}, deterministicTests:{verified:true,passedTests:7,failedTests:0,skippedTests:0}
};

async function modal(reply, initial=blocked) {
  const calls=[], toasts=[], elements=[];
  const state={auth:{status:'signed_in',userId:'user-one'}};
  const app={
    State:{get:()=>state},
    AuthService:{ensureValidSession:async()=>({ok:true,accessToken:'session-fixture',userId:'user-one'})},
    NativeMessagingService:{send:async (action,params,auth)=>{
      calls.push({action,params,auth});
      return reply();
    }}
  };
  const window={DevBridge:app};
  const ctx=vm.createContext({window,console});
  for(const file of ['backend-service','task-service']){
    vm.runInContext(fs.readFileSync(new URL('../../extension/js/services/'+file+'.js',import.meta.url),'utf8'),ctx);
  }
  app.TaskService.preflightTaskRecovery=async()=>({
    ok:true,taskId:'task',projectId:'project',briefRevision:1,currentAttempt:2,nextAuthorizedAttempt:3,
    workspacePath:'C:/synthetic',scopeDigest:'f'.repeat(64),readiness:initial
  });
  const ui={
    openModal(){},closeModal(){},toast:(msg,tone)=>toasts.push({msg,tone}),
    el(tag,props,children=[]){const node={tag,...props,children}; elements.push(node);return node;}
  };
  await app.TaskService.openRecoveryModal('task',ui);
  const button=label=>elements.findLast(n=>n.tag==='button'&&String(n.children).startsWith(label));
  const consent=()=>elements.findLast(n=>n.type==='checkbox')?.onChange({target:{checked:true}});
  return {button,consent,app,state,calls,toasts,elements};
}

test('Check Readiness uses a valid session and shows the actual blocking reason',async()=>{
  const h=await modal(()=>envelope({readiness:blocked}),ready);
  h.consent();
  const authorize=h.button('Authorize Attempt');
  assert.equal(authorize.disabled,false);
  await h.button('Check Readiness').onClick();
  assert.equal(h.calls.length,1);
  assert.equal(h.calls[0].auth.accessToken,'session-fixture');
  assert.equal(h.calls[0].action,'readiness.check');
  assert.equal(h.calls[0].params.taskId,'task');
  assert.equal(h.calls[0].params.projectId,'project');
  assert.equal(authorize.disabled,true);
  assert.ok(h.elements.some(n=>String(n.text).includes('60 tools')));
  assert.equal(h.toasts.at(-1).tone,'warning');
});

test('Verify Existing Work reads actual counts and never calls a recovery grant',async()=>{
  const h=await modal(()=>envelope(results));
  await h.button('Verify Existing Work').onClick();
  assert.deepEqual(h.calls.map(c=>c.action),['recovery.verify_existing']);
  assert.equal(h.calls[0].auth.accessToken,'session-fixture');
  assert.match(h.toasts.at(-1).msg,/7 passed/);
  assert.equal(h.toasts.at(-1).tone,'success');
  assert.equal(h.button('Authorize Attempt').disabled,true);
});

test('No diagnostic can silently authorize a retry or turn missing evidence into passing tests',async()=>{
  for(const response of [
    envelope({...results,deterministicTests:{verified:false,passedTests:7,failedTests:1}}),
    envelope({...results,originalWorkspaceModified:true}),
    envelope({...results,deterministicTests:null}),
    envelope({...results,foundationCheck:null}),
    envelope({...results,grantConsumed:true}),
    envelope({...results,deterministicTests:{verified:true,passedTests:0,failedTests:0}}),
    {ok:false,status:409,body:{ok:false,message:'Workspace changed'}}
  ]){
    const h=await modal(()=>response);
    await h.button('Verify Existing Work').onClick();
    assert.notEqual(h.toasts.at(-1).tone,'success');
    assert.equal(h.button('Authorize Attempt').disabled,true);
    assert.equal(h.calls.length,1);
  }
});

test('A failed, invalid or misrouted refresh invalidates earlier consent',async()=>{
  for(const response of [
    {ok:false,status:401,body:{ok:false,message:'Sign in again'}},
    envelope({readiness:{...ready,provider:'chatgpt',executionMode:'review'}}),
    envelope({readiness:{...ready,isAuthoritative:false}}),
    envelope({readiness:{...ready,blockingReasons:blocked.blockingReasons}}),
    envelope({}),null
  ]){
    const h=await modal(()=>response,ready);
    h.consent();
    await h.button('Check Readiness').onClick();
    assert.equal(h.button('Authorize Attempt').disabled,true);
    assert.notEqual(h.toasts.at(-1).tone,'success');
  }
});

test('A fresh readiness result requires fresh consent before the button becomes available',async()=>{
  const h=await modal(()=>envelope({readiness:ready}));
  await h.button('Check Readiness').onClick();
  assert.equal(h.button('Authorize Attempt').disabled,true);
  h.consent();
  assert.equal(h.button('Authorize Attempt').disabled,false);
  assert.deepEqual(h.calls.map(c=>c.action),['readiness.check']);
});

test('No session or changed user blocks diagnostics before sending the request',async()=>{
  for(const session of [{ok:false},{ok:true,userId:'user-two',accessToken:'another'}]){
    const h=await modal(()=>envelope({readiness:ready}),ready);
    h.app.AuthService.ensureValidSession=async()=>session;
    h.consent();
    await h.button('Check Readiness').onClick();
    await h.button('Verify Existing Work').onClick();
    assert.equal(h.calls.length,0);
    assert.equal(h.button('Authorize Attempt').disabled,true);
    assert.ok(h.toasts.every(t=>t.tone!=='success'));
  }
});

test('Session refresh returns the newly persisted token only to the same signed-in user',async()=>{
  const state={auth:{status:'signed_in',userId:'user-one',accessToken:'old',expiresAt:1}};
  const window={DevBridge:{State:{get:()=>state}}};
  vm.runInNewContext(fs.readFileSync(new URL('../../extension/js/services/auth-service.js',import.meta.url),'utf8'),{window});
  const auth=window.DevBridge.AuthService;
  auth.refreshSession=async()=>{
    state.auth.accessToken='refreshed';
    return {ok:true,user:{id:'user-one'}};
  };
  const session=await auth.ensureValidSession();
  assert.equal(session.userId,'user-one');
  assert.equal(session.accessToken,'refreshed');
  auth.refreshSession=async()=>{
    state.auth.userId='user-two';
    return {ok:true,user:{id:'user-two'}};
  };
  assert.equal((await auth.ensureValidSession()).ok,false);
});
