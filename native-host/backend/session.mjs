import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spec} from './spec.mjs';
import {probeGateway,normalizeApprovedProviders} from './gateway-client.mjs';
import {probeAntigravityCapabilities,evaluateBackendHybridReadiness,checkAssistedSharedStore,DEFAULT_HYBRID_BUDGETS} from './hybrid-workflow.mjs';
import {listVerifiedBackendProjects,getVerifiedBackendProject,listUnifiedProjects,getUnifiedProject,getUnifiedDelivery,getUnifiedVerificationSummary,getSafeFilePreview} from './project-sync.mjs';
import {DYNAMIC_RESOURCE_LIMITS,buildDynamicManifest,validateDynamicManifest} from './dynamic-project-manifest.mjs';
import {buildTaskGraph,calculateBudgetPreflight} from './dynamic-task-graph.mjs';
import {PHASE4_RUNTIME_CAPABILITIES,planAutomaticArchitecture} from './automatic-architecture-planner.mjs';
import {runAppContainerCanaryAttestation} from './fullstack-isolation-runtime.mjs';
import {assertNoUntrustedOverrides,inspectMode1FullStackCapabilities} from './mode1-fullstack-adapters.mjs';
import {buildRecoveryPreview,findRecoveryCheckpoint,resolveMode1RecoveryRoute,validateRecoveryApproval,RECOVERY_ROUTES} from './mode1-recovery-router.mjs';
import {setTimeout as delay} from 'node:timers/promises';
export function frame(obj){
 const body=Buffer.from(JSON.stringify(obj)),header=Buffer.alloc(4);
 header.writeUInt32LE(body.length);return Buffer.concat([header,body]);
}
export function reader(handle){
 let data=Buffer.alloc(0);
 return chunk=>{
  data=Buffer.concat([data,chunk]);
  while(data.length>=4){
   const size=data.readUInt32LE();
   if(!size||size>32000)throw Error('INVALID_FRAME');
   if(data.length<4+size)return;
   const msg=JSON.parse(data.subarray(4,4+size));
   data=data.subarray(4+size);handle(msg);
  }
 };
}
export function session({send,connect,run,runGateway,runHybrid,probeAntigravity,folder}){
 let state='initial',mode='codex',build,nonce,input,paused=false,cancelled=false;
 const finish=(type,message,extra)=>{state='finished';send({type,message,...(extra||{})})};
 const progress=message=>send({type:'progress',message});
 const checkpoint=async()=>{
  if(paused&&!cancelled){
   progress('Paused. Resume within 10 minutes.');
   const deadline=Date.now()+600000;
   while(paused&&!cancelled&&Date.now()<deadline)await delay(250);
   if(paused&&!cancelled)throw Error('PAUSE_TIMEOUT');
  }
  if(cancelled)throw Error('STOPPED');
 };
 function close(){cancelled=true;paused=false}
 async function handle(msg){
  if(state==='finished'||cancelled)return;
  if(state==='running'){
   if(msg.action==='stop')close();
   if(msg.action==='pause'||msg.action==='resume')paused=msg.action==='pause';
   return;
  }
  if(state==='checking')return;
  let lock;
  try{
   if(state==='initial'&&msg.action==='hybrid_list_projects'){
    const res=listVerifiedBackendProjects(folder,{modeFilter:'hybrid'});
    state='finished';send({type:'hybrid_projects',...res});return;
   }
   if(state==='initial'&&msg.action==='hybrid_get_project'){
    const res=getVerifiedBackendProject(folder,msg.projectId,{modeFilter:'hybrid'});
    state='finished';send({type:'hybrid_project',...res});return;
   }
   if(state==='initial'&&msg.action==='gateway_list_projects'){
    const res=listVerifiedBackendProjects(folder,{modeFilter:'gateway'});
    state='finished';send({type:'gateway_projects',...res});return;
   }
   if(state==='initial'&&msg.action==='gateway_get_project'){
    const res=getVerifiedBackendProject(folder,msg.projectId,{modeFilter:'gateway'});
    state='finished';send({type:'gateway_project',...res});return;
   }
   if(state==='initial'&&msg.action==='fullstack_readiness'){
    const att=runAppContainerCanaryAttestation({applicationIdentity:'readiness-probe'});
    const capabilities=await inspectMode1FullStackCapabilities();
    const overallOk=Boolean(att.enforcementLevel==='ISOLATION_VERIFIED'&&capabilities.productionAdaptersConfigured);
    state='finished';
    send({type:'fullstack_readiness',ok:overallOk,status:overallOk?'READY':(att.enforcementLevel!=='ISOLATION_VERIFIED'?att.enforcementLevel:'FULLSTACK_ADAPTERS_UNAVAILABLE'),attestation:att,capabilities});
    return;
   }
   if(state==='initial'&&(msg.action==='mode1_recovery_info'||msg.action==='mode1_recovery_preview')){
    const preview=buildRecoveryPreview(folder,{draftHash:msg.draftHash||null,projectId:msg.projectId||null});
    state='finished';
    send({type:msg.action,...preview});
    return;
   }
   if(state==='initial'&&msg.action==='mode1_recovery_status'){
    const preview=buildRecoveryPreview(folder,{draftHash:msg.draftHash||null,projectId:msg.projectId||null});
    state='finished';
    send({type:'mode1_recovery_status',ok:Boolean(preview.ok),status:preview.status||'NOT_FOUND',route:preview.route||null,projectId:preview.projectId||null,historicalCodexAttempted:preview.historicalCodexAttempted??0,historicalApprovedLimit:preview.historicalApprovedLimit??0,newRequestsAuthorized:preview.newRequestsAuthorized??0});
    return;
   }
   if(state==='initial'&&msg.action==='mode1_recovery_cancel'){
    state='finished';
    send({type:'mode1_recovery_cancel',ok:true,status:'RECOVERY_CANCELLED',projectId:msg.projectId||null,requestsConsumed:0,newRequestsAuthorized:0});
    return;
   }
   if(state==='initial'&&msg.action==='mode1_recovery_validate'){
    const lookup=findRecoveryCheckpoint(folder,{draftHash:msg.draftHash||null,projectId:msg.projectId||null});
    if(!lookup.ok||!lookup.checkpoint){
     state='finished';
     send({type:'mode1_recovery_validate',ok:false,code:lookup.code||'RECOVERY_RECORD_NOT_FOUND'});
     return;
    }
    const res=validateRecoveryApproval(msg.approval||msg,lookup.checkpoint);
    state='finished';
    send({type:'mode1_recovery_validate',...res});
    return;
   }
   if(state==='initial'&&msg.action==='campusflow_recovery_info'){
    const cpPath=path.join(folder,'.mode3-checkpoints','legacy-campusflow-dc7fe95949cc','checkpoint.json');
    if(!fs.existsSync(cpPath)){
     state='finished';
     send({type:'campusflow_recovery_info',ok:false,code:'RECOVERY_CHECKPOINT_MISSING'});
     return;
    }
    const cp=JSON.parse(fs.readFileSync(cpPath,'utf8'));
    const draftPath=path.join(folder,`Review-${cp.originalDraftSha256}.json`);
    const draftExists=fs.existsSync(draftPath);
    const draftHashMatch=draftExists&&crypto.createHash('sha256').update(fs.readFileSync(draftPath)).digest('hex')===cp.originalDraftSha256;
    state='finished';
    send({
     type:'campusflow_recovery_info',
     ok:true,
     projectId:cp.projectId,
     name:cp.name,
     status:cp.status,
     previousArchitecture:cp.previousArchitecture,
     proposedArchitecture:cp.proposedArchitecture,
     codexUsed:cp.codexUsed,
     codexLimit:cp.codexLimit,
     recommendedAdditionalCodexBudget:cp.recommendedAdditionalCodexBudget,
     newRequestsAuthorized:cp.newRequestsAuthorized,
     additionalRequestsConsumed:cp.additionalRequestsConsumed,
     hostedCreditsSpent:cp.hostedCreditsSpent,
     originalDraftSha256:cp.originalDraftSha256,
     originalDraftIntegrityVerified:draftHashMatch,
     architecture:cp.architecture
    });
    return;
   }
   if(state==='initial'&&msg.action==='architecture_capabilities'){
    state='finished';
    send({type:'architecture_capabilities',ok:true,...PHASE4_RUNTIME_CAPABILITIES});
    return;
   }
   if(state==='initial'&&msg.action==='architecture_plan'){
    const plan=planAutomaticArchitecture({
     projectId:msg.projectId||'pending',
     projectName:msg.projectName||msg.name||'Application',
     description:msg.description||'',
     requiredFeatures:msg.requiredFeatures||'',
     preferredTechnologies:msg.preferredTechnologies||'',
     executionMode:msg.executionMode||'codex',
     subMode:msg.subMode||null,
     approvedBudgets:msg.approvedBudgets||{}
    });
    state='finished';
    send({type:'architecture_planned',...plan});
    return;
   }
   if(state==='initial'&&msg.action==='dynamic_capabilities'){
    state='finished';
    send({type:'dynamic_capabilities',ok:true,manifestVersion:DYNAMIC_RESOURCE_LIMITS.manifestVersion,strategies:['classic','dynamic'],limits:DYNAMIC_RESOURCE_LIMITS});
    return;
   }
   if(state==='initial'&&msg.action==='dynamic_manifest_validate'){
    const built=buildDynamicManifest({...(msg.manifest||{}),projectId:msg.manifest?.projectId||'validate-only'});
    const graph=built.ok?buildTaskGraph(built.manifest):{valid:false,code:built.validation.code,errors:built.validation.errors,order:[],waves:[]};
    const budget=built.ok?calculateBudgetPreflight(built.manifest,msg.approvedBudgets||{}):null;
    state='finished';
    send({type:'dynamic_manifest_validated',ok:Boolean(built.ok&&graph.valid),manifestVersion:built.manifest.manifestVersion,manifestFingerprint:built.manifest.manifestFingerprint,validation:built.validation,graph:{valid:graph.valid,code:graph.code,order:graph.order,waves:graph.waves,errors:graph.errors},budgetPreflight:budget});
    return;
   }
   if(state==='initial'&&msg.action==='project_list'){
    const res=listUnifiedProjects(folder,{modeFilter:msg.modeFilter||null,page:msg.page,pageSize:msg.pageSize});
    state='finished';send({type:'project_list',...res});return;
   }
   if(state==='initial'&&msg.action==='project_get'){
    const res=getUnifiedProject(folder,msg.projectId,{modeFilter:msg.modeFilter||null});
    state='finished';send({type:'project_get',...res});return;
   }
   if(state==='initial'&&msg.action==='project_get_delivery'){
    const res=getUnifiedDelivery(folder,msg.projectId);
    state='finished';send({type:'project_delivery',...res});return;
   }
   if(state==='initial'&&msg.action==='project_get_verification_summary'){
    const res=getUnifiedVerificationSummary(folder,msg.projectId);
    state='finished';send({type:'project_verification_summary',...res});return;
   }
   if(state==='initial'&&msg.action==='project_get_file_preview'){
    const res=getSafeFilePreview(folder,msg.projectId,msg.relativePath,{offset:msg.offset,maxBytes:msg.maxBytes});
    state='finished';send({type:'project_file_preview',...res});return;
   }
   if(state==='initial'&&msg.action==='project_status_sync'){
    const codex=listUnifiedProjects(folder,{modeFilter:'codex',pageSize:20});
    const hybrid=listUnifiedProjects(folder,{modeFilter:'hybrid',pageSize:20});
    const gateway=listUnifiedProjects(folder,{modeFilter:'gateway',pageSize:20});
    state='finished';send({type:'project_status_synced',ok:true,codex:codex.items,hybrid:hybrid.items,gateway:gateway.items,total:codex.total+hybrid.total+gateway.total,hasMore:Boolean(codex.hasMore||hybrid.hasMore||gateway.hasMore),syncedAt:new Date().toISOString()});return;
   }
   if(state==='initial'&&msg.action==='hybrid_probe'){
    state='checking';
    const probeFn=typeof probeAntigravity==='function'?probeAntigravity:probeAntigravityCapabilities;
    const agy=await probeFn({inspectInit:msg.inspectInit!==false});
    if(cancelled)return;
    const sharedStore=checkAssistedSharedStore();
    const readiness=evaluateBackendHybridReadiness({antigravityProbe:agy,codexReady:true,sandboxReady:sharedStore.sandboxMatched,nativeHostConnected:true});
    state='finished';
    send({type:'hybrid_status',...readiness,sharedStore,assistedReady:Boolean(readiness.assistedReady&&sharedStore.sharedStoreMatched)});
    return;
   }
   if(state==='initial'&&msg.action==='hybrid_check'){
    state='checking';
    const subMode=msg.subMode==='assisted'?'assisted':'automatic';
    const codexBudget=msg.codexBudget===undefined?DEFAULT_HYBRID_BUDGETS.codex:Number.isInteger(msg.codexBudget)&&msg.codexBudget>=1&&msg.codexBudget<=12?msg.codexBudget:null;
    const antigravityBudget=msg.antigravityBudget===undefined?DEFAULT_HYBRID_BUDGETS.antigravity:Number.isInteger(msg.antigravityBudget)&&msg.antigravityBudget>=1&&msg.antigravityBudget<=12?msg.antigravityBudget:null;
    if(codexBudget===null||antigravityBudget===null)throw Error('INVALID_REQUEST_BUDGET');
    const autoArch=msg.architectureMode==='automatic'||!msg.kind?planAutomaticArchitecture({
     projectName:msg.name,description:msg.description,preferredTechnologies:msg.preferredTechnologies||'',
     executionMode:'hybrid',subMode,approvedBudgets:{codexBudget,antigravityBudget}
    }):null;
    if(autoArch&&!autoArch.ok)throw Object.assign(new Error(autoArch.code),{code:autoArch.code,readiness:{blockingReasons:[autoArch.reason]}});
    const resolvedKind=msg.kind||autoArch?.architecture?.internalKind||'web';
    const developmentStrategy=msg.developmentStrategy==='dynamic'||autoArch?.architecture?.internalStrategy==='dynamic'?'dynamic':'classic';
    const sizePreference=['auto','small','medium','large'].includes(msg.sizePreference)?msg.sizePreference:'auto';
    input={name:msg.name,kind:resolvedKind,description:msg.description,repair:msg.repair!==false,subMode,codexBudget,antigravityBudget,developmentStrategy,sizePreference,
     ...(autoArch?{architectureMode:'automatic',architecture:autoArch.architecture}:{}),
     ...(Array.isArray(msg.customTargets)?{customTargets:msg.customTargets}:{}),
     ...(typeof msg.independentTest==='string'?{independentTest:msg.independentTest}:{})};
    spec({name:input.name,kind:input.kind,description:input.description,repair:input.repair});
    if(subMode==='assisted'){
     progress('Checking shared Mode 2 assisted store, sandbox binary, and Codex session…');
     const sharedStore=checkAssistedSharedStore();
     if(!sharedStore.sharedStoreMatched){
      mode='hybrid';
      throw Object.assign(new Error(sharedStore.workspaceMatched?(sharedStore.sandboxMatched?'SHARED_STORE_MISMATCH':'SANDBOX_EXE_MISMATCH'):'PROPOSAL_WORKSPACE_MISMATCH'),{code:sharedStore.workspaceMatched?(sharedStore.sandboxMatched?'SHARED_STORE_MISMATCH':'SANDBOX_EXE_MISMATCH'):'PROPOSAL_WORKSPACE_MISMATCH',readiness:{blockingReasons:sharedStore.blockingReasons,sharedStore}});
     }
     build=await connect();await build.probe();
     if(cancelled)return;
     nonce=crypto.randomUUID();state='ready';mode='hybrid';
     send({type:'hybrid_ready',nonce,mode:'assisted_hybrid',developmentStrategy,sizePreference,sharedStore,message:'Assisted Hybrid ready. Waiting for /devbridge-run in Antigravity IDE.'});
     return;
    }
    progress('Checking Codex session, Windows sandbox, and Antigravity CLI capabilities…');
    const probeFn=typeof probeAntigravity==='function'?probeAntigravity:probeAntigravityCapabilities;
    const agy=await probeFn({inspectInit:true});
    const readiness=evaluateBackendHybridReadiness({antigravityProbe:agy,codexReady:true,sandboxReady:true,nativeHostConnected:true});
    if(!readiness.ready){
     mode='hybrid';
     throw Object.assign(new Error(readiness.blockingCode||'HYBRID_NOT_READY'),{code:readiness.blockingCode||'HYBRID_NOT_READY',readiness});
    }
    build=await connect();await build.probe();
    if(cancelled)return;
    nonce=crypto.randomUUID();state='ready';mode='hybrid';
    send({type:'hybrid_ready',nonce,readiness,message:'Mode 2 ready. New project folder under '+folder});
    return;
   }
   if(state==='initial'&&msg.action==='gateway_probe'){
    state='checking';
    const result=await probeGateway({approvedProviders:msg.approvedProviders});
    if(cancelled)return;
    state='finished';
    send({type:'gateway_status',...result});
    return;
   }
   if(state==='initial'&&msg.action==='gateway_check'){
    state='checking';
    mode='gateway';
    const approvedProviders=normalizeApprovedProviders(msg.approvedProviders);
    if(approvedProviders.length===0)throw Error('NO_APPROVED_PROVIDERS');
    const codexBudget=msg.codexBudget===undefined?3:Number.isInteger(msg.codexBudget)&&msg.codexBudget>=1&&msg.codexBudget<=6?msg.codexBudget:null;
    const gatewayBudget=msg.gatewayBudget===undefined?6:Number.isInteger(msg.gatewayBudget)&&msg.gatewayBudget>=1&&msg.gatewayBudget<=12?msg.gatewayBudget:null;
    if(codexBudget===null||gatewayBudget===null)throw Error('INVALID_REQUEST_BUDGET');
    const autoArch=msg.architectureMode==='automatic'||!msg.kind?planAutomaticArchitecture({
     projectName:msg.name,description:msg.description,preferredTechnologies:msg.preferredTechnologies||'',
     executionMode:'gateway',approvedBudgets:{codexBudget,gatewayBudget}
    }):null;
    if(autoArch&&!autoArch.ok)throw Object.assign(new Error(autoArch.code),{code:autoArch.code});
    const resolvedKind=msg.kind||autoArch?.architecture?.internalKind||'web';
    const developmentStrategy=msg.developmentStrategy==='dynamic'||autoArch?.architecture?.internalStrategy==='dynamic'?'dynamic':'classic';
    const sizePreference=['auto','small','medium','large'].includes(msg.sizePreference)?msg.sizePreference:'auto';
    input={name:msg.name,kind:resolvedKind,description:msg.description,repair:msg.repair!==false,codexBudget,gatewayBudget,approvedProviders,developmentStrategy,sizePreference,
     ...(autoArch?{architectureMode:'automatic',architecture:autoArch.architecture}:{}),
     ...(Array.isArray(msg.customTargets)?{customTargets:msg.customTargets}:{}),
     ...(typeof msg.independentTest==='string'?{independentTest:msg.independentTest}:{})};
    spec({name:input.name,kind:input.kind,description:input.description,repair:input.repair});
    progress('Checking ChatGPT session, Windows sandbox, and Alpha X Gateway…');
    const gw=await probeGateway({approvedProviders});
    if(!gw.ready)throw Object.assign(new Error(gw.status||'GATEWAY_NOT_READY'),{code:gw.status||'GATEWAY_NOT_READY'});
    build=await connect();await build.probe();
    if(cancelled)return;
    nonce=crypto.randomUUID();state='ready';mode='gateway';
    send({type:'gateway_ready',nonce,developmentStrategy,sizePreference,gateway:gw,message:'Mode 3 ready. New project folder under '+folder});
    return;
   }
   if(state==='initial'&&msg.action==='check'){
    assertNoUntrustedOverrides(msg);
    state='checking';
    const rawBudget=msg.requestBudget;
    const requestBudget=rawBudget===undefined?undefined:Number.isInteger(rawBudget)&&rawBudget>=1&&rawBudget<=12?rawBudget:null;
    if(requestBudget===null)throw Error('INVALID_REQUEST_BUDGET');
    const resumeMatch=/^RESUME-REVIEW\s+([a-f0-9]{64})$/i.exec(String(msg.description||'').trim());
    const isLegacyResume=Boolean(resumeMatch);
    if(isLegacyResume){
     const rec=resolveMode1RecoveryRoute({folder,draftHash:resumeMatch[1]});
     if(rec.route===RECOVERY_ROUTES.ARCHITECTURE_MIGRATION_RECOVERY){
      throw Object.assign(new Error('RECOVERY_ARCHITECTURE_DOWNGRADE_BLOCKED'),{code:'RECOVERY_ARCHITECTURE_DOWNGRADE_BLOCKED'});
     }
    }
    const autoArch=!isLegacyResume&&(msg.architectureMode==='automatic'||!msg.kind)?planAutomaticArchitecture({
     projectName:msg.name,description:msg.description,preferredTechnologies:msg.preferredTechnologies||'',
     executionMode:'codex',approvedBudgets:{codexBudget:requestBudget??4}
    }):null;
    if(autoArch&&!autoArch.ok)throw Object.assign(new Error(autoArch.code),{code:autoArch.code});
    if(autoArch&&msg.kind==='node'&&autoArch.architecture?.architectureClassification==='unified-fullstack-application'){
     throw Object.assign(new Error('ARCHITECTURE_DOWNGRADE_BLOCKED'),{code:'ARCHITECTURE_DOWNGRADE_BLOCKED'});
    }
    const resolvedKind=autoArch?.architecture?.internalKind||msg.kind||'web';
    const developmentStrategy=autoArch?.architecture?.internalStrategy==='dynamic'||msg.developmentStrategy==='dynamic'?'dynamic':'classic';
    const sizePreference=['auto','small','medium','large'].includes(msg.sizePreference)?msg.sizePreference:'auto';
    input={name:msg.name,kind:resolvedKind,description:msg.description,repair:msg.repair,developmentStrategy,sizePreference,
     ...(autoArch?{architectureMode:'automatic',architecture:autoArch.architecture}:{}),
     ...(requestBudget!==undefined?{requestBudget}:{})};
    if(!autoArch||!autoArch.architecture?.backendRequired){
     spec(input);
    }
    progress('Checking the ChatGPT session and Windows sandbox…');
    build=await connect();await build.probe();
    if(cancelled)return;
    nonce=crypto.randomUUID();state='ready';mode='codex';
    send({type:'ready',nonce,developmentStrategy,sizePreference,requestBudget:requestBudget??null,...(autoArch?{architecture:autoArch.architecture}:{}),message:'Ready. New project folder under '+folder});
    return;
   }
   if(mode==='hybrid'){
    if(state!=='ready'||msg.action!=='hybrid_start'||msg.nonce!==nonce||msg.approved!==true)throw Error('APPROVAL_REQUIRED');
    if(msg.subMode&&msg.subMode!==input.subMode)throw Error('SUBMODE_CHANGE_REJECTED');
    if(typeof runHybrid!=='function')throw Error('MODE2_BACKEND_MISSING');
    state='running';
    fs.mkdirSync(folder,{recursive:true});
    if(fs.lstatSync(folder).isSymbolicLink())throw Error('INVALID_FOLDER');
    const p=path.join(folder,'.active');
    try{fs.mkdirSync(p);lock=p}catch(e){if(e.code==='EEXIST')throw Error('BUILD_IN_PROGRESS');throw e}
    fs.writeFileSync(path.join(p,'pid'),String(process.pid));
    await checkpoint();
    const out=await runHybrid(build,progress,folder,input,checkpoint);
    finish('hybrid_done',out.status==='WAITING_FOR_ANTIGRAVITY'?out.projectId:out.outputDir,{result:out});
    return;
   }
   if(mode==='gateway'){
    if(state!=='ready'||msg.action!=='gateway_start'||msg.nonce!==nonce||msg.approved!==true)throw Error('APPROVAL_REQUIRED');
    if(typeof runGateway!=='function')throw Error('MODE3_BACKEND_MISSING');
    state='running';
    fs.mkdirSync(folder,{recursive:true});
    if(fs.lstatSync(folder).isSymbolicLink())throw Error('INVALID_FOLDER');
    const p=path.join(folder,'.active');
    try{fs.mkdirSync(p);lock=p}catch(e){if(e.code==='EEXIST')throw Error('BUILD_IN_PROGRESS');throw e}
    fs.writeFileSync(path.join(p,'pid'),String(process.pid));
    await checkpoint();
    const out=await runGateway(build,progress,folder,input,checkpoint);
    finish('gateway_done',out.outputDir,{result:out});
    return;
   }
   if(state!=='ready'||msg.action!=='start'||msg.nonce!==nonce||msg.approved!==true)throw Error('APPROVAL_REQUIRED');
   assertNoUntrustedOverrides(msg);
   state='running';
   fs.mkdirSync(folder,{recursive:true});
   if(fs.lstatSync(folder).isSymbolicLink())throw Error('INVALID_FOLDER');
   const p=path.join(folder,'.active');
   try{fs.mkdirSync(p);lock=p}catch(e){if(e.code==='EEXIST')throw Error('BUILD_IN_PROGRESS');throw e}
   fs.writeFileSync(path.join(p,'pid'),String(process.pid));
   await checkpoint();
   const out=await run(build,progress,folder,input,checkpoint);
   if(out&&typeof out==='object'){
    if(out.ok===true&&out.status==='COMPLETED'&&typeof out.outputDir==='string'&&out.outputDir.trim()){
     finish('done','Project delivered successfully',{schemaVersion:2,result:out});
    }else{
     finish('stop',String(out.status||'DELIVERY_FAILED'),{schemaVersion:2,result:out});
    }
   }else{
    finish('done',out);
   }
  }catch(e){
   const code=String(e.code||e.message);
   if(mode==='hybrid'){
    finish('hybrid_stop',code,{code,...(e.readiness?{readiness:e.readiness}:{})});
   }else if(mode==='gateway'){
    finish('gateway_stop',code,{code});
   }else{
    finish('stop',/^(?:[a-z]+ \/ )?[A-Z0-9_]{2,90}(?: \/ requests attempted [0-9]{1,2})?$/.test(code)?code:'LOCAL_CHECK_FAILED');
   }
  }finally{if(lock)fs.rmSync(lock,{recursive:true,force:true})}
 }
 return {handle,close};
}
