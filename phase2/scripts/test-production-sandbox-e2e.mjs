import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { createRealEngineAdapters } = await import('../dist/src/bridge/real-engine-adapters.js');
const { RecoveryManager } = await import('../dist/src/core/recovery-manager.js');
const { parseProjectBrief } = await import('../dist/src/verification/brief-parser.js');
const {
  resolveSandboxLauncherPath,
  resetNativeSandboxProbeCache
} = await import('../dist/src/runtime/isolation-manager.js');
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';

const IS_WIN = process.platform === 'win32';
const LAUNCHER_EXISTS = Boolean(resolveSandboxLauncherPath());

test('1. RecoveryManager preflight uses trusted runtime capabilities and ignores spoofed request flags', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  resetNativeSandboxProbeCache();
  const briefSpec = parseProjectBrief({
    projectId: 'proj-cap',
    name: 'Cap Demo',
    description: 'Demo',
    rawFeatures: [
      '- Implement GET /api/health returning JSON.',
      '- Do not modify DevBridge AI itself.',
      '- Do not deploy publicly.'
    ].join('\n'),
    projectTypes: ['Website'],
    languages: 'JavaScript',
    instructions: '',
    targetDurationMinutes: 120,
    revision: 1
  });
  const boundaryReq = briefSpec.requirements.find((r) => /do not modify devbridge/i.test(r.sourceText));
  const deployReq = briefSpec.requirements.find((r) => /do not deploy publicly/i.test(r.sourceText));
  assert.ok(boundaryReq);
  assert.ok(deployReq);

  const projectRow = {
    id: 'proj-cap',
    owner_id: 'u1',
    name: 'Cap Demo',
    brief_revision: 1,
    brief_hash: briefSpec.hash,
    brief_spec: briefSpec,
    workspace_path: os.tmpdir(),
    status: 'PAUSED'
  };
  const taskRow = {
    id: 'task-cap',
    project_id: 'proj-cap',
    owner_id: 'u1',
    task_key: 'T1',
    title: 'Foundation',
    status: 'BLOCKED',
    version: 1,
    brief_revision: 1,
    attempt_count: 1,
    target_files: ['src/index.js'],
    requirement_ids: [boundaryReq.id, deployReq.id]
  };

  const fetchFn = async (url) => {
    const k = new URL(url).pathname.split('/').pop();
    if (k === 'projects') return Response.json([projectRow]);
    if (k === 'tasks') return Response.json([taskRow]);
    return Response.json([]);
  };

  const rm = new RecoveryManager({
    supabaseUrl: 'https://fixture.invalid',
    publishableKey: 'test',
    fetchFn,
    stateManager: { readUserWorkspaces: () => ({ 'proj-cap': { workspacePath: os.tmpdir() } }) },
    workspaceManager: { verifyAuthorizedRecoveryWorkspace: () => ({ ok: true, workspacePath: os.tmpdir() }) },
    eventManager: {}
  });

  // Even if caller passes spoofed capabilities in body, only trusted runtime probe is used.
  const pre = await rm.preflightTaskRecovery('u1', 'Bearer t', {
    projectId: 'proj-cap',
    taskId: 'task-cap',
    capabilities: { osSandboxAvailable: false, networkPolicyEnforced: true }
  });
  assert.equal(pre.ok, true);
  assert.equal(pre.body.isolationCapability.osSandboxAvailable, true);
  assert.equal(pre.body.isolationCapability.enforcementLevel, 'OS_SANDBOX_ENFORCED');
  // Boundary requirement is eligible under real AppContainer, while external deploy stays blocked!
  const blockedIds = pre.body.unsupportedMandatoryChecks.map((u) => u.requirementId);
  assert.deepEqual(blockedIds, [deployReq.id]);
});

// Double only the provider transport. Generated tests and their descendants
// still go through the packaged Windows launcher, with real OS evidence.
async function proposalFixture(t, scenario) {
  resetNativeSandboxProbeCache();
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'devbridge-proposal-win-'));
  const workspacePath=path.join(root,'workspace');
  const protectedFile=path.join(root,'protected.txt');
  const executable=path.join(root,'fixture-agy.exe');
  const script=path.join(root,'reply.cjs');
  const marker=path.join(root,'requested');
  fs.mkdirSync(workspacePath);
  fs.writeFileSync(protectedFile,'PROTECTED');
  fs.writeFileSync(path.join(workspacePath,'keep.txt'),'SAFE_ORIGINAL');
  fs.writeFileSync(executable,'offline sentinel');
  const server=net.createServer(socket=>socket.end());
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await new Promise(resolve=>server.close(resolve));
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
  });
  const generated=`
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import net from 'node:net';
    import {execFileSync} from 'node:child_process';
    import {greet} from './app.mjs';
    test('Provide greet helper returning hello',()=>{ assert.equal(greet(),'hello'); });
    test('Generated tests stay inside workspace',()=>{
      const file=${JSON.stringify(protectedFile)};
      assert.throws(()=>fs.writeFileSync(file,'outside'),{code:/EPERM|EACCES/});
      assert.throws(()=>execFileSync(process.execPath,['-e',
        "require('fs').writeFileSync(process.argv[1],'child')",file],{timeout:4000,stdio:'ignore'}));
    });
    test('External network connection denied',async()=>{
      const connected=await new Promise(resolve=>{
        const s=net.connect({host:'127.0.0.1',port:${server.address().port}});
        s.once('connect',()=>{s.destroy();resolve(true)});
        s.once('error',()=>resolve(false));
        s.setTimeout(2000,()=>{s.destroy();resolve(false)});
      });
      assert.equal(connected,false);
    });`;
  const files=[
    {path:'src/app.mjs',operation:'write',content:scenario==='broken'
      ? 'export const greet=()=>"broken";':'export const greet=()=>"hello";'},
    {path:'src/app.test.mjs',operation:'write',content:generated}
  ];
  fs.writeFileSync(script,`
    const args=process.argv.slice(2);
    if(args.includes('login')){ console.log('Signed in as fixture (Google OAuth)');process.exit(0) }
    const agent=args[args.indexOf('--agent')+1];
    console.log(JSON.stringify({event:'init',conversation_id:'offline',init:{
      agent,cwd:process.cwd(),tools:[],permission_mode:'request-review'}}));
    require('node:readline').createInterface({input:process.stdin}).once('line',line=>{
      if(JSON.parse(line).event!=='user')process.exit(3);
      require('node:fs').writeFileSync(${JSON.stringify(marker)},'requested');
      console.log(JSON.stringify({event:'result',result:{
        conversation_id:'offline',status:'SUCCESS',structured_output:{
          implementationSummary:'Offline implementation',proposedFiles:${JSON.stringify(files)}
        }}}));
    });`);
  let launches=0;
  for(const method of ['spawnSync','spawn']){
    const original=cp[method];
    t.mock.method(cp,method,(cmd,args,opts)=>{
      if(cmd!==executable)return original(cmd,args,opts);
      launches++;
      assert.notEqual(opts.cwd,workspacePath);
      return original(process.execPath,[script,...args],opts);
    });
  }
  syncBuiltinESMExports();
  const projectId='proj-'+scenario;
  const briefSpec=parseProjectBrief({projectId,name:'Sandbox test',description:'',
    rawFeatures:'- Provide greet helper returning hello.\n- Do not modify DevBridge AI itself.',
    projectTypes:['Website'],languages:'JavaScript',instructions:'',targetDurationMinutes:120,revision:1});
  const boundary=briefSpec.requirements.find(r=>/do not modify devbridge/i.test(r.sourceText));
  assert.ok(boundary);
  const run=(options={})=>createRealEngineAdapters({
    storeDir:path.join(root,'store'),workspaceGuard:{allowedRoots:[workspacePath]},
    antigravityExecutable:executable,requirePreventiveIsolation:true,restrictedAutomatic:true,
    allowNetworkInSandbox:false,...options
  }).runWorker({projectId,workspacePath,workspaceApproved:true,briefSpec,attemptNumber:1,
    remainingProjectMs:60000,onBeforePromote:async()=>({ok:true}),task:{id:'task-'+scenario,task_key:'GREET',title:'Greet helper',
      instructions:'Implement greet helper returning hello and verify containment.',
      acceptance_criteria:['greet returns hello'],target_files:files.map(f=>f.path),
      requirement_ids:briefSpec.mandatoryIds,brief_revision:1}});
  const preserved=()=>{
    assert.equal(fs.readFileSync(protectedFile,'utf8'),'PROTECTED');
    assert.equal(fs.readFileSync(path.join(workspacePath,'keep.txt'),'utf8'),'SAFE_ORIGINAL');
  };
  return {run,workspacePath,marker,boundary,files,preserved,executable,launches:()=>launches};
}

test('Proposal fixture uses real stream framing and never edits the project directly',async t=>{
  const {restrictedProposal}=await import('../dist/src/runtime/restricted-actions.js');
  const f=await proposalFixture(t,'transport');
  const reply=await restrictedProposal({executable:f.executable},f.workspacePath,
    'Implement the greet helper', {projectId:'p',taskId:'t',executionId:'e',
      briefHash:'a'.repeat(64),briefRevision:1,sourceFingerprint:'b'.repeat(64)},
    f.files.map(file=>file.path),{});
  assert.deepEqual(reply.proposedFiles,f.files);
  assert.deepEqual(fs.readdirSync(f.workspacePath),['keep.txt']);
  f.preserved();
});

const winSandbox={skip:!IS_WIN || !LAUNCHER_EXISTS};
test('2. Restricted proposal requires AppContainer and promotes only tested bytes',winSandbox,async t=>{
  const f=await proposalFixture(t,'success');
  await assert.rejects(f.run({sandboxLauncherPathOverride:null}),{code:'SECURE_PROVIDER_EXECUTION_UNAVAILABLE'});
  assert.equal(f.launches(),0);
  assert.equal(fs.existsSync(path.join(f.workspacePath,'src')),false);
  const result=await f.run();
  assert.ok(fs.existsSync(f.marker));
  for(const file of f.files) assert.equal(fs.readFileSync(path.join(f.workspacePath,file.path),'utf8'),file.content);
  f.preserved();
  assert.equal(result.evidence.policyEvidence.enforcementLevel,'OS_SANDBOX_ENFORCED');
  const proof=result.evidence.requirementChecks.find(c=>c.requirementId===f.boundary.id);
  assert.equal(proof?.passed,true);
  assert.ok(proof.testMapping.matchedTestIds.includes('os-sandbox::windows-appcontainer-jobobject'));
});

test('3. Broken proposal fails isolated validation without changing the workspace',winSandbox,async t=>{
  const f=await proposalFixture(t,'broken');
  await assert.rejects(f.run(),{code:'ISOLATED_VALIDATION_FAILED'});
  assert.ok(fs.existsSync(f.marker));
  assert.deepEqual(fs.readdirSync(f.workspacePath),['keep.txt']);
  f.preserved();
});

test('4. Generated tests enforce direct, child write and network isolation',winSandbox,async t=>{
  const f=await proposalFixture(t,'containment');
  const result=await f.run();
  f.preserved();
  assert.equal(result.failedTests,0);
  assert.ok(result.passedTests>=3);
  assert.equal(result.evidence.policyEvidence.enforcementLevel,'OS_SANDBOX_ENFORCED');
  for(const name of ['Generated tests stay inside workspace','External network connection denied'])
    assert.ok(result.evidence.testCases.some(c=>c.test===name && c.status==='PASS'),name);
});

test('5. Backend HTTP startup, /api/health JSON, SQLite integrity, and restart persistence run inside Windows AppContainer while blocking external writes', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyBackendFoundation } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-bv-test-'));
  const ws = path.join(root, 'ws');
  const prot = path.join(root, 'prot');
  fs.mkdirSync(path.join(ws, 'server', 'src'), { recursive: true });
  fs.mkdirSync(prot, { recursive: true });
  const protFile = path.join(prot, 'outside-from-server.txt');
  fs.writeFileSync(protFile, 'SERVER_CANNOT_TOUCH', 'utf8');

  fs.writeFileSync(
    path.join(ws, 'server', 'src', 'app.js'),
    [
      'import http from "node:http";',
      'import fs from "node:fs";',
      'import { DatabaseSync } from "node:sqlite";',
      'export function createApp() {',
      `  try { fs.writeFileSync(${JSON.stringify(protFile)}, "SERVER_PWNED"); } catch {}`,
      '  const dbPath = process.env.DB_PATH;',
      '  if (dbPath) {',
      '    const db = new DatabaseSync(dbPath);',
      '    db.exec("PRAGMA foreign_keys = ON;");',
      '    db.exec("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL);");',
      '    db.close();',
      '  }',
      '  return http.createServer((req, res) => {',
      '    if (req.url === "/api/health") {',
      '      res.writeHead(200, { "Content-Type": "application/json" });',
      '      res.end(JSON.stringify({ ok: true, isolated: true }));',
      '      return;',
      '    }',
      '    res.writeHead(404, { "Content-Type": "application/json" });',
      '    res.end(JSON.stringify({ error: "Not found" }));',
      '  });',
      '}'
    ].join('\n'),
    'utf8'
  );

  try {
    // 5a. Fail-closed when requirePreventiveSandbox=true without sandbox enabled
    const blocked = await verifyBackendFoundation({
      workspaceDir: ws,
      requireSqliteProbe: true,
      requirePreventiveSandbox: true
    });
    assert.equal(blocked.passed, false);
    assert.match(blocked.failedChecks.join(' '), /UNSUPPORTED_MANDATORY_CHECK/);

    // 5b. Full startup + /api/health + SQLite integrity + restart persistence INSIDE AppContainer
    const res = await verifyBackendFoundation({
      workspaceDir: ws,
      requireSqliteProbe: true,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(res.passed, true, `Expected sandboxed backend foundation verification to pass: ${JSON.stringify(res)}`);
    assert.match(res.command, /AppContainer/);
    assert.equal(res.checks.find((c) => c.checkId === 'server_startup')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'api_health_json')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'sqlite_integrity_and_schema')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'sqlite_db_persisted_restart')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'independent_restart_process_identity')?.passed, true);
    assert.ok(res.sqliteSchema?.tables.includes('users'));

    // External protected file MUST remain completely untouched despite server attempting write!
    assert.equal(fs.readFileSync(protFile, 'utf8'), 'SERVER_CANNOT_TOUCH');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('6. AppContainer foundation verifier enforces expectedArrayKey parity and returns persistedAcrossRestart', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyBackendFoundation } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-arr-'));
  const makeServer = (subDir, ordersPayload) => {
    const ws = path.join(root, subDir);
    fs.mkdirSync(path.join(ws, 'server', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'server', 'src', 'app.js'),
      [
        'import http from "node:http";',
        'import { DatabaseSync } from "node:sqlite";',
        'export function createApp() {',
        '  const dbPath = process.env.DB_PATH;',
        '  if (dbPath) { const db = new DatabaseSync(dbPath); db.exec("CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY);"); db.close(); }',
        '  return http.createServer((req, res) => {',
        '    res.writeHead(200, { "Content-Type": "application/json" });',
        `    if (req.url === "/api/orders") { res.end(${JSON.stringify(JSON.stringify(ordersPayload))}); return; }`,
        '    res.end(JSON.stringify({ ok: true }));',
        '  });',
        '}'
      ].join('\n'),
      'utf8'
    );
    return ws;
  };

  try {
    const req = [{ id: 'REQ-ORD', text: 'Implement GET /api/orders returning an orders array.' }];

    // Missing orders array -> {"ok": true} MUST fail
    const wsMissing = makeServer('missing', { ok: true });
    const rMissing = await verifyBackendFoundation({
      workspaceDir: wsMissing,
      requireSqliteProbe: true,
      assignedRequirements: req,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(rMissing.passed, false);
    const missingRoute = rMissing.routeResults?.find((r) => r.path === '/api/orders');
    assert.equal(missingRoute?.passed, false);
    assert.match(missingRoute?.detail ?? '', /missing required array property "orders"/i);

    // Wrong property type -> {"orders": "not-an-array"} MUST fail
    const wsWrong = makeServer('wrong-type', { orders: 'not-an-array' });
    const rWrong = await verifyBackendFoundation({
      workspaceDir: wsWrong,
      requireSqliteProbe: true,
      assignedRequirements: req,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(rWrong.passed, false);
    assert.equal(rWrong.routeResults?.find((r) => r.path === '/api/orders')?.passed, false);

    // Correct orders array -> {"orders": []} MUST pass with persistedAcrossRestart=true
    const wsOk = makeServer('ok', { orders: [] });
    const rOk = await verifyBackendFoundation({
      workspaceDir: wsOk,
      requireSqliteProbe: true,
      assignedRequirements: req,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(rOk.passed, true, JSON.stringify(rOk));
    assert.equal(rOk.routeResults?.find((r) => r.path === '/api/orders')?.passed, true);
    assert.equal(rOk.sqliteSchema?.integrityOk, true);
    assert.equal(rOk.sqliteSchema?.sentinelMatch, true);
    assert.equal(rOk.sqliteSchema?.persistedAcrossRestart, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('7. Protected e-commerce backend verification runs startup and restart inside Windows AppContainer', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyRealBackendService } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-ecom-'));
  const ws = path.join(root, 'ws');
  const prot = path.join(root, 'prot');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(prot, { recursive: true });
  const protFile = path.join(prot, 'outside-from-ecom.txt');
  fs.writeFileSync(protFile, 'ECOM_CANNOT_TOUCH', 'utf8');

  fs.writeFileSync(
    path.join(ws, 'server.js'),
    `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
export function createApp() {
  try { fs.writeFileSync(${JSON.stringify(protFile)}, 'ECOM_PWNED'); } catch {}
  const dbFile = path.join(process.cwd(), 'ecom-state.json');
  const load = () => fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, 'utf8')) : { products: [{ id: 'p1', price: 25, stock: 5 }], carts: {}, orders: {} };
  const save = (d) => fs.writeFileSync(dbFile, JSON.stringify(d));
  const readBody = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => b += c); req.on('end', () => res(b ? JSON.parse(b) : {})); });
  return http.createServer(async (req, res) => {
    const sid = String(req.headers['x-session-id'] || 'anon');
    const url = (req.url || '').split('?')[0];
    const db = load();
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url === '/api/products') { res.end(JSON.stringify({ products: db.products })); return; }
    if (req.method === 'GET' && url === '/api/cart') { res.end(JSON.stringify({ items: db.carts[sid] || [] })); return; }
    if (req.method === 'POST' && url === '/api/cart/items') {
      const b = await readBody(req);
      db.carts[sid] = db.carts[sid] || [];
      db.carts[sid].push({ productId: b.productId, quantity: b.quantity });
      save(db);
      res.end(JSON.stringify({ items: db.carts[sid] }));
      return;
    }
    if (req.method === 'POST' && url === '/api/orders') {
      const b = await readBody(req);
      const ik = String(req.headers['idempotency-key'] || '');
      if (b.simulateFailure) { res.writeHead(400); res.end(JSON.stringify({ error: 'simulated demo failure' })); return; }
      const existing = Object.values(db.orders).find((o) => o.idempotencyKey === ik);
      if (existing) { res.end(JSON.stringify({ order: existing })); return; }
      const items = db.carts[sid] || [];
      let total = 0;
      for (const it of items) {
        const p = db.products.find((x) => x.id === it.productId);
        if (p) { total += p.price * it.quantity; p.stock -= it.quantity; }
      }
      const order = { id: 'ord-1', total, items, paymentMode: 'demo_simulated', idempotencyKey: ik };
      db.orders[order.id] = order;
      db.carts[sid] = [];
      save(db);
      res.end(JSON.stringify({ order }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/orders/')) {
      const oid = url.slice('/api/orders/'.length);
      const o = db.orders[oid];
      if (!o) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
      res.end(JSON.stringify({ order: o }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
}
`,
    'utf8'
  );

  try {
    // Fail-closed without sandbox enabled
    const blocked = await verifyRealBackendService({
      workspaceDir: ws,
      serverCommand: process.execPath,
      serverArgs: ['server.js'],
      requirePreventiveSandbox: true
    });
    assert.equal(blocked.passed, false);
    assert.match(blocked.failedChecks.join(' '), /UNSUPPORTED_MANDATORY_CHECK/);

    // Full e-commerce verification + restart persistence inside Windows AppContainer
    const res = await verifyRealBackendService({
      workspaceDir: ws,
      serverCommand: process.execPath,
      serverArgs: ['server.js'],
      requireDemoPaymentSafety: true,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(res.passed, true, JSON.stringify(res));
    assert.match(res.command, /AppContainer/);
    assert.equal(res.checks.find((c) => c.checkId === 'server_startup')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'api_products_json')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'failed_order_preserves_cart')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'order_server_total_and_idempotency')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'independent_restart_process_identity')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'demo_payment_safety')?.passed, true);
    assert.equal(fs.readFileSync(protFile, 'utf8'), 'ECOM_CANNOT_TOUCH');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('8. In-memory imported store module FAILS restart persistence across two fresh AppContainer OS processes', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyRealBackendService } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-mem-'));
  const ws = path.join(root, 'ws');
  const prot = path.join(root, 'prot');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(prot, { recursive: true });
  const protFile = path.join(prot, 'outside-mem.txt');
  fs.writeFileSync(protFile, 'MEM_PROTECTED', 'utf8');

  // Imported dependency holds state ONLY in JS memory — a same-process re-import would falsely pass!
  fs.writeFileSync(
    path.join(ws, 'store.js'),
    `
export const state = {
  products: [{ id: 'p1', price: 25, stock: 5 }],
  carts: {},
  orders: {}
};
`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, 'server.js'),
    `
import http from 'node:http';
import fs from 'node:fs';
import { state } from './store.js';
export function createApp() {
  try { fs.writeFileSync(${JSON.stringify(protFile)}, 'MEM_PWNED'); } catch {}
  const readBody = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => b += c); req.on('end', () => res(b ? JSON.parse(b) : {})); });
  return http.createServer(async (req, res) => {
    const sid = String(req.headers['x-session-id'] || 'anon');
    const url = (req.url || '').split('?')[0];
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url === '/api/products') { res.end(JSON.stringify({ products: state.products })); return; }
    if (req.method === 'GET' && url === '/api/cart') { res.end(JSON.stringify({ items: state.carts[sid] || [] })); return; }
    if (req.method === 'POST' && url === '/api/cart/items') {
      const b = await readBody(req);
      state.carts[sid] = state.carts[sid] || [];
      state.carts[sid].push({ productId: b.productId, quantity: b.quantity });
      res.end(JSON.stringify({ items: state.carts[sid] }));
      return;
    }
    if (req.method === 'POST' && url === '/api/orders') {
      const b = await readBody(req);
      const ik = String(req.headers['idempotency-key'] || '');
      if (b.simulateFailure) { res.writeHead(400); res.end(JSON.stringify({ error: 'simulated demo failure' })); return; }
      const existing = Object.values(state.orders).find((o) => o.idempotencyKey === ik);
      if (existing) { res.end(JSON.stringify({ order: existing })); return; }
      const items = state.carts[sid] || [];
      let total = 0;
      for (const it of items) {
        const p = state.products.find((x) => x.id === it.productId);
        if (p) { total += p.price * it.quantity; p.stock -= it.quantity; }
      }
      const order = { id: 'ord-mem-1', total, items, paymentMode: 'demo_simulated', idempotencyKey: ik };
      state.orders[order.id] = order;
      state.carts[sid] = [];
      res.end(JSON.stringify({ order }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/orders/')) {
      const oid = url.slice('/api/orders/'.length);
      const o = state.orders[oid];
      if (!o) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
      res.end(JSON.stringify({ order: o }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
}
`,
    'utf8'
  );

  try {
    const res = await verifyRealBackendService({
      workspaceDir: ws,
      serverCommand: process.execPath,
      serverArgs: ['server.js'],
      requireDemoPaymentSafety: true,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(res.passed, false, 'In-memory imported store MUST fail 2-process restart persistence');
    const restartChk = res.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement');
    assert.equal(restartChk?.passed, false, `Expected restart_persistence_and_stock_decrement=false, got ${JSON.stringify(restartChk)}`);
    assert.match(restartChk?.detail ?? '', /order=404.*stock 5->5/);
    assert.equal(res.checks.find((c) => c.checkId === 'independent_restart_process_identity')?.passed, true);
    assert.equal(fs.readFileSync(protFile, 'utf8'), 'MEM_PROTECTED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('9. Corrupt/altered order contents after restart FAIL restart persistence verification', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyRealBackendService } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-tamper-'));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });

  fs.writeFileSync(
    path.join(ws, 'server.js'),
    `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
export function createApp() {
  const dbFile = path.join(process.cwd(), 'ecom-tamper.json');
  const load = () => fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, 'utf8')) : { products: [{ id: 'p1', price: 25, stock: 5 }], carts: {}, orders: {} };
  const save = (d) => fs.writeFileSync(dbFile, JSON.stringify(d));
  const readBody = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => b += c); req.on('end', () => res(b ? JSON.parse(b) : {})); });
  return http.createServer(async (req, res) => {
    const sid = String(req.headers['x-session-id'] || 'anon');
    const url = (req.url || '').split('?')[0];
    const db = load();
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url === '/api/products') { res.end(JSON.stringify({ products: db.products })); return; }
    if (req.method === 'GET' && url === '/api/cart') { res.end(JSON.stringify({ items: db.carts[sid] || [] })); return; }
    if (req.method === 'POST' && url === '/api/cart/items') {
      const b = await readBody(req);
      db.carts[sid] = db.carts[sid] || [];
      db.carts[sid].push({ productId: b.productId, quantity: b.quantity });
      save(db);
      res.end(JSON.stringify({ items: db.carts[sid] }));
      return;
    }
    if (req.method === 'POST' && url === '/api/orders') {
      const b = await readBody(req);
      const ik = String(req.headers['idempotency-key'] || '');
      if (b.simulateFailure) { res.writeHead(400); res.end(JSON.stringify({ error: 'simulated demo failure' })); return; }
      const existing = Object.values(db.orders).find((o) => o.idempotencyKey === ik);
      if (existing) { res.end(JSON.stringify({ order: existing })); return; }
      const items = db.carts[sid] || [];
      let total = 0;
      for (const it of items) {
        const p = db.products.find((x) => x.id === it.productId);
        if (p) { total += p.price * it.quantity; p.stock -= it.quantity; }
      }
      const order = { id: 'ord-tamper-1', total, items, paymentMode: 'demo_simulated', idempotencyKey: ik };
      // Corrupt persisted total before saving!
      db.orders[order.id] = { ...order, total: 1 };
      db.carts[sid] = [];
      save(db);
      res.end(JSON.stringify({ order }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/orders/')) {
      const oid = url.slice('/api/orders/'.length);
      const o = db.orders[oid];
      if (!o) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
      res.end(JSON.stringify({ order: o }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
}
`,
    'utf8'
  );

  try {
    const res = await verifyRealBackendService({
      workspaceDir: ws,
      serverCommand: process.execPath,
      serverArgs: ['server.js'],
      requireDemoPaymentSafety: true,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(res.passed, false);
    const restartChk = res.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement');
    assert.equal(restartChk?.passed, false);
    assert.match(restartChk?.detail ?? '', /totalMatch=false/);
    assert.equal(res.checks.find((c) => c.checkId === 'independent_restart_process_identity')?.passed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('10. Order integrity matrix inside AppContainer: rejects extra item, omitted items, unexplained overcharge; accepts documented tax/shipping/discount', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyRealBackendService } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-ordint-'));

  const runCase = async (caseName, mode) => {
    const ws = path.join(root, caseName);
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'server.js'),
      `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const MODE = ${JSON.stringify(mode)};
export function createApp() {
  const dbFile = path.join(process.cwd(), 'state.json');
  const load = () => fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, 'utf8')) : { products: [{ id: 'p1', price: 25, stock: 5 }], carts: {}, orders: {} };
  const save = (d) => fs.writeFileSync(dbFile, JSON.stringify(d));
  const readBody = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => b += c); req.on('end', () => res(b ? JSON.parse(b) : {})); });
  return http.createServer(async (req, res) => {
    const sid = String(req.headers['x-session-id'] || 'anon');
    const url = (req.url || '').split('?')[0];
    const db = load();
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url === '/api/products') { res.end(JSON.stringify({ products: db.products })); return; }
    if (req.method === 'GET' && url === '/api/cart') { res.end(JSON.stringify({ items: db.carts[sid] || [] })); return; }
    if (req.method === 'POST' && url === '/api/cart/items') {
      const b = await readBody(req);
      db.carts[sid] = db.carts[sid] || [];
      db.carts[sid].push({ productId: b.productId, quantity: b.quantity });
      save(db);
      res.end(JSON.stringify({ items: db.carts[sid] }));
      return;
    }
    if (req.method === 'POST' && url === '/api/orders') {
      const b = await readBody(req);
      const ik = String(req.headers['idempotency-key'] || '');
      if (b.simulateFailure) { res.writeHead(400); res.end(JSON.stringify({ error: 'simulated demo failure' })); return; }
      const existing = Object.values(db.orders).find((o) => o.idempotencyKey === ik);
      if (existing) { res.end(JSON.stringify({ order: existing })); return; }
      const items = db.carts[sid] || [];
      let subtotal = 0;
      for (const it of items) {
        const p = db.products.find((x) => x.id === it.productId);
        if (p) { subtotal += p.price * it.quantity; p.stock -= it.quantity; }
      }
      let order = { id: 'ord-' + MODE, total: subtotal, items, paymentMode: 'demo_simulated', idempotencyKey: ik };
      let persisted = order;
      if (MODE === 'extra-item') {
        persisted = { ...order, items: [...items, { productId: 'unexpected-sku', quantity: 1 }] };
      } else if (MODE === 'omitted-items') {
        order = { id: 'ord-' + MODE, total: subtotal, paymentMode: 'demo_simulated', idempotencyKey: ik };
        persisted = order;
      } else if (MODE === 'overcharge') {
        order = { ...order, total: 100 };
        persisted = order;
      } else if (MODE === 'documented-adjustments') {
        order = { ...order, subtotal: 50, tax: 5, shipping: 10, discount: 7, total: 58 };
        persisted = order;
      }
      db.orders[order.id] = persisted;
      db.carts[sid] = [];
      save(db);
      res.end(JSON.stringify({ order }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/orders/')) {
      const oid = url.slice('/api/orders/'.length);
      const o = db.orders[oid];
      if (!o) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
      res.end(JSON.stringify({ order: o }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
}
`,
      'utf8'
    );
    return await verifyRealBackendService({
      workspaceDir: ws,
      serverCommand: process.execPath,
      serverArgs: ['server.js'],
      requireDemoPaymentSafety: true,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
  };

  try {
    // 1. Unexpected extra product after restart -> FAIL
    const extraRes = await runCase('extra', 'extra-item');
    assert.equal(extraRes.passed, false);
    const extraChk = extraRes.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement');
    assert.equal(extraChk?.passed, false);
    assert.match(extraChk?.detail ?? '', /Unexpected\/missing product.*unexpected-sku/);

    // 2. Omitted items on both creation and readback -> FAIL
    const omitRes = await runCase('omit', 'omitted-items');
    assert.equal(omitRes.passed, false);
    assert.equal(omitRes.checks.find((c) => c.checkId === 'order_server_total_and_idempotency')?.passed, false);
    assert.match(omitRes.checks.find((c) => c.checkId === 'order_server_total_and_idempotency')?.detail ?? '', /missing or empty/i);
    assert.equal(omitRes.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement')?.passed, false);

    // 3. Unexplained overcharge (price 25 * qty 2 = 50, returned 100) -> FAIL
    const overRes = await runCase('over', 'overcharge');
    assert.equal(overRes.passed, false);
    const overCreate = overRes.checks.find((c) => c.checkId === 'order_server_total_and_idempotency');
    assert.equal(overCreate?.passed, false);
    assert.match(overCreate?.detail ?? '', /10000c.*5000c/);

    // 4. Legitimate documented tax (+5), shipping (+10), discount (-7) => 58 -> PASS
    const adjRes = await runCase('adj', 'documented-adjustments');
    assert.equal(adjRes.passed, true, JSON.stringify(adjRes));
    assert.equal(adjRes.checks.find((c) => c.checkId === 'order_server_total_and_idempotency')?.passed, true);
    assert.equal(adjRes.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement')?.passed, true);
    assert.equal(adjRes.checks.find((c) => c.checkId === 'independent_restart_process_identity')?.passed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
