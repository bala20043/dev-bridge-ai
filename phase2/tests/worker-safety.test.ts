import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {restoreWorkerFromRollbackJournal,runWorkerSetup,writeAtomicJsonFile,type WorkerOsExecutor} from '../src/worker/worker-provisioner.js';
import {createRealEngineAdapters} from '../src/bridge/real-engine-adapters.js';
for(const [name,ok,stdout] of [['access denied',false,''],['invalid response',true,'{}'],['ambiguous result',true,'{"sid":"S-1-5-21-1100","existingAccount":false,"createdNew":false}']] as const){
 test('ambiguous account status stops setup and rollback: '+name,t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'db-lookup-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const journal=path.join(dir,'journal.json');
  const exec: WorkerOsExecutor={isDryRun:true,execute:async kind=>{
   assert.equal(kind,'check_account');
   return {ok,stdout,stderr:name,exitCode:ok?0:1};
  }};
  return (async()=>{
   const setup=await runWorkerSetup({mainUserProfile:dir,workerWorkspaceRoot:path.join(dir,'workspace'),rollbackJournalPath:journal},exec);
   assert.equal(setup.code,'ACCOUNT_LOOKUP_FAILED');
   assert.equal(fs.existsSync(journal),false);
   writeAtomicJsonFile(journal,{version:1,createdAt:new Date().toISOString(),accountName:'DevBridgeWorker',workerSid:'S-1-5-21-1100',accountCreatedByDevBridge:true,modifiedPaths:[],firewallRulesCreated:[],notes:[]});
   const res=await restoreWorkerFromRollbackJournal(journal,exec,{removeAccount:true});
   assert.equal(res.ok,false);
   assert.equal(res.code,'ROLLBACK_INCOMPLETE');
   assert.deepEqual(res.restoredSteps,[]);
  })();
 });
}
test('worker CLI refuses to simulate login, repair or elevated operations',()=>{
 const cli=fileURLToPath(new URL('../src/worker/worker-cli.js',import.meta.url));
 for(const action of ['login','repair','setup','restore','remove']){
  const p=spawnSync(process.execPath,[cli,action],{encoding:'utf8'});
  assert.equal(p.status,1);
  assert.deepEqual([JSON.parse(p.stdout).ok,JSON.parse(p.stdout).changed],[false,false]);
 }
});
test('full cycle checks user-scoped worker evidence before provider dispatch',async t=>{
 const storeDir=fs.mkdtempSync(path.join(os.tmpdir(),'db-ready-'));
 t.after(()=>fs.rmSync(storeDir,{recursive:true,force:true}));
 const seen:string[]=[];
 const adapter=createRealEngineAdapters({storeDir,restrictedAutomatic:true,dedicatedWorkerPipePath:'unused',
  readWorkerConnections:async id=>{seen.push(id);return {chatgptConnected:true,antigravityConnected:true,mcpConnected:true,workerAuthVerified:false,personalFilesProtected:false,credentialProtectionVerified:false};}});
 await assert.rejects(async()=>adapter.assertAutomaticExecutionAllowed?.(undefined,'offline-user'),{code:'SECURE_PROVIDER_EXECUTION_UNAVAILABLE'});
 assert.deepEqual(seen,['offline-user']);
});
