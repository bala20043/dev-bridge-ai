import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

const tscBin = path.join(ROOT, 'phase2', 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(process.execPath, [tscBin], { cwd: path.join(ROOT, 'phase2'), stdio: 'pipe' });

const { CoreTestFixture } = await import('./lib/core-test-fixture.mjs');
const { validateOrCreateWorkspacePath } = await import('../dist/src/bridge/workspace-guard.js');

const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-folder-val-'));
const allowedRoot = path.join(tempRoot, 'workspaces');
const existingWorkspace = path.join(allowedRoot, 'existing-proj');
const storeDir = path.join(tempRoot, 'store');
fs.mkdirSync(existingWorkspace, { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });

// 1. Direct workspace-guard checks (cross-platform)
assert.throws(
  () => validateOrCreateWorkspacePath('relative/folder', { allowedRoots: [allowedRoot] }),
  { code: 'RELATIVE_PATH_FORBIDDEN' }
);
assert.throws(
  () => validateOrCreateWorkspacePath(`${allowedRoot}/../escape`, { allowedRoots: [allowedRoot] }),
  { code: 'INVALID_WORKSPACE_REF' }
);
assert.throws(
  () =>
    validateOrCreateWorkspacePath(
      process.platform === 'win32' ? '\\\\server\\share\\folder' : '//server/share/folder',
      { allowedRoots: [allowedRoot] }
    ),
  { code: 'UNC_PATH_FORBIDDEN' }
);
const sensitiveTarget = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/etc';
const sensitiveAllowed = process.platform === 'win32' ? 'C:\\Windows' : '/etc';
assert.throws(
  () => validateOrCreateWorkspacePath(sensitiveTarget, { allowedRoots: [allowedRoot, sensitiveAllowed] }),
  { code: 'SENSITIVE_PATH_FORBIDDEN' }
);
assert.throws(
  () => validateOrCreateWorkspacePath(path.join(allowedRoot, 'missing-no-create'), {
    allowedRoots: [allowedRoot],
    createIfMissing: false
  }),
  { code: 'WORKSPACE_NOT_FOUND' }
);

// Symlink/junction check
const outsideTarget = path.join(tempRoot, 'outside-target');
fs.mkdirSync(outsideTarget, { recursive: true });
const junctionPath = path.join(allowedRoot, 'junction-escape');
fs.symlinkSync(outsideTarget, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
assert.throws(
  () => validateOrCreateWorkspacePath(path.join(junctionPath, 'sub'), {
    allowedRoots: [allowedRoot],
    createIfMissing: true
  }),
  (err) => err && (err.code === 'SYMLINK_OR_JUNCTION_FORBIDDEN' || err.code === 'OUTSIDE_ALLOWED_ROOT')
);

// 2. LocalBridgeServer + Extension ProjectService pre-creation validation
let createProjectSafeCalls = 0;
let planningRequestCalls = 0;

const backendFetch = async (url, init = {}) => {
  const u = String(url);
  const method = (init.method || 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;

  if (u.includes('/auth/v1/user')) {
    const auth = String((init.headers && init.headers.Authorization) || '');
    if (auth === 'Bearer jwt-folder-user') {
      return new Response(JSON.stringify({ id: 'user-folder-1', email: 'folder@example.com' }), { status: 200 });
    }
    return new Response('{}', { status: 401 });
  }
  if (u.includes('/rest/v1/rpc/create_project_safe')) {
    createProjectSafeCalls += 1;
    const proj = {
      id: `prj-folder-${createProjectSafeCalls}`,
      project_key: body.p_project_key,
      owner_id: 'user-folder-1',
      name: body.p_name,
      description: body.p_description,
      requirements: body.p_requirements || [],
      approved_workspace_ref: body.p_approved_workspace_ref,
      status: 'ACTIVE',
      version: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    return new Response(JSON.stringify(proj), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/planning_requests')) {
    planningRequestCalls += 1;
    return new Response(JSON.stringify([{ id: 'preq-folder-1', status: 'PENDING' }]), { status: 201 });
  }
  return new Response(JSON.stringify([]), { status: 200 });
};

const bridge = new CoreTestFixture({
  port: 0,
  fetchFn: backendFetch,
  workspaceGuard: { allowedRoots: [allowedRoot] },
  env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
  verifyProviderOverride: async (provider) => ({
    ok: true,
    provider,
    connected: true,
    status: 'Connected',
    error: '',
    accountLabel: `offline-${provider}`
  })
});
const addr = await bridge.start();

try {
  function createStorageMock() {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k)
    };
  }

  const extFetch = async (url, init = {}) => {
    if (String(url).startsWith(addr.url)) {
      return globalThis.fetch(url, {
        ...init,
        headers: { ...(init.headers || {}), Origin: EXT_ORIGIN }
      });
    }
    return backendFetch(url, init);
  };

  const sandbox = {
    window: null,
    fetch: extFetch,
    crypto: crypto.webcrypto,
    TextEncoder,
    URL,
    setTimeout,
    clearTimeout,
    localStorage: createStorageMock()
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  for (const rel of [
    'extension/js/config.js',
    'extension/js/storage.js',
    'extension/demo/demo-data.js',
    'extension/js/validation.js',
    'extension/js/state.js',
    'extension/js/services/native-messaging-service.js',
    'extension/js/services/backend-service.js',
    'extension/js/services/auth-service.js',
    'extension/js/services/connection-service.js',
    'extension/js/services/project-service.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox);
  }

  await sandbox.DevBridge.State.init();
  sandbox.DevBridge.NativeMessagingService.setTransportForTests((env) =>
    bridge.sendNative({ ...env, auth: { ...(env.auth || {}), origin: EXT_ORIGIN } })
  );
  sandbox.DevBridge.State.update((d) => {
    d.auth.status = 'signed_in';
    d.auth.user = { id: 'user-folder-1', email: 'folder@example.com', name: 'Folder User', role: 'owner' };
    d.tokens = { allocated: 100000, used: 0, remaining: 100000 };
    d.plan = 'free';
    d.lifetimeProjectsCreated = 0;
  });
  sandbox.DevBridge.AuthService.ensureValidSession = async () => ({
    ok: true,
    accessToken: 'jwt-folder-user',
    userId: 'user-folder-1',
    email: 'folder@example.com'
  });

  // A. Missing folder without createIfMissing -> rejected BEFORE create_project_safe
  const missingDir = path.join(allowedRoot, 'does-not-exist-yet');
  const failMissing = await sandbox.DevBridge.ProjectService.createProject({
    name: 'Should Fail Missing',
    folderRef: missingDir,
    folderApproved: true,
    createFolderIfMissing: false,
    description: 'Test rejection before allowance consumption',
    features: 'One feature',
    projectType: 'Web App'
  });
  assert.equal(failMissing.ok, false);
  assert.equal(failMissing.reason, 'WORKSPACE_NOT_FOUND');
  assert.equal(createProjectSafeCalls, 0, 'Must not consume project allowance for missing folder');
  assert.equal(planningRequestCalls, 0);

  // B. Missing user approval -> rejected BEFORE create_project_safe
  const failApproval = await sandbox.DevBridge.ProjectService.createProject({
    name: 'Should Fail Approval',
    folderRef: existingWorkspace,
    folderApproved: false,
    createFolderIfMissing: false,
    description: 'Test explicit approval requirement',
    features: 'One feature',
    projectType: 'Web App'
  });
  assert.equal(failApproval.ok, false);
  assert.ok(failApproval.reason);
  assert.equal(createProjectSafeCalls, 0, 'Must not consume project allowance without explicit approval');

  // C. Direct bridge call without approvedByUser -> rejected (400)
  const unapprovedRes = await sandbox.DevBridge.ConnectionService.validateWorkspaceFolder(existingWorkspace, {
    createIfMissing: false,
    approvedByUser: false
  });
  assert.equal(unapprovedRes.ok, false);

  // D. Missing folder WITH createFolderIfMissing + folderApproved -> created on disk + project created
  const autoCreateDir = path.join(allowedRoot, 'auto-created-app');
  assert.equal(fs.existsSync(autoCreateDir), false);
  const okCreated = await sandbox.DevBridge.ProjectService.createProject({
    name: 'Auto Created App',
    folderRef: autoCreateDir,
    folderApproved: true,
    createFolderIfMissing: true,
    description: 'Test auto folder creation with explicit approval',
    features: 'Calculator, History',
    projectType: 'Web App'
  });
  assert.equal(okCreated.ok, true);
  assert.equal(fs.existsSync(autoCreateDir), true, 'Folder must be created on disk when createFolderIfMissing is true');
  assert.equal(createProjectSafeCalls, 1, 'Project allowance consumed only after folder validation succeeds');
  assert.equal(planningRequestCalls, 1);

  console.log(
    JSON.stringify({
      folderValidation: 'PASS',
      rejectedBeforeAllowance: true,
      autoCreatedFolder: autoCreateDir,
      createProjectSafeCalls
    })
  );
} finally {
  await bridge.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

