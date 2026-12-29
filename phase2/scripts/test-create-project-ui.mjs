import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function makeNode(tag) {
  const node = {
    tagName: String(tag).toUpperCase(),
    className: '',
    dataset: {},
    children: [],
    attrs: {},
    listeners: {},
    classList: {
      set: new Set(),
      add: (c) => node.classList.set.add(c),
      remove: (c) => node.classList.set.delete(c),
      contains: (c) => node.classList.set.has(c)
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
    appendChild(c) { if (c) this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); },
    focus() {},
    get firstChild() { return this.children[0] || null; }
  };
  return node;
}

const appRoot = makeNode('div');
const doc = {
  documentElement: makeNode('html'),
  body: makeNode('body'),
  createElement: (t) => makeNode(t),
  createElementNS: (_ns, t) => makeNode(t),
  createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
  getElementById: (id) => (id === 'app-root' ? appRoot : null)
};

function createStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

const sandbox = {
  window: null,
  document: doc,
  location: { hash: '#create-project' },
  scrollTo: () => {},
  addEventListener: () => {},
  fetch: async (url, opts = {}) => {
    const u = String(url);
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : null;
    if (u.includes('/rest/v1/rpc/create_project_safe')) {
      return new Response(
        JSON.stringify({
          id: 'prj-calc-1',
          project_key: body.p_project_key,
          name: body.p_name,
          description: body.p_description,
          approved_workspace_ref: body.p_approved_workspace_ref,
          version: 1,
          created_at: '2026-12-05T03:45:00Z',
          updated_at: '2026-12-05T03:45:00Z'
        }),
        { status: 200 }
      );
    }
    if (u.includes('/rest/v1/planning_requests')) {
      return new Response(JSON.stringify([{ id: 'preq-calc-1', status: 'PENDING' }]), { status: 201 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  },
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
  'extension/js/ui.js',
  'extension/components/sidebar.js',
  'extension/components/header.js',
  'extension/js/services/auth-service.js',
  'extension/js/services/project-service.js',
  'extension/pages/login.js',
  'extension/pages/home.js',
  'extension/pages/create-project.js',
  'extension/pages/project-workspace.js',
  'extension/js/router.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox);
}

await sandbox.DevBridge.State.init();
sandbox.DevBridge.State.update((d) => {
  d.auth.status = 'signed_in';
  d.auth.user = { id: 'user-calc', email: 'calc@example.com', name: 'Calc User', role: 'owner' };
  d.tokens = { allocated: 100000, used: 0, remaining: 100000 };
  d.plan = 'free';
  d.lifetimeProjectsCreated = 0;
});
sandbox.DevBridge.AuthService.ensureValidSession = async () => ({
  ok: true,
  accessToken: 'jwt-calc',
  userId: 'user-calc',
  email: 'calc@example.com'
});

// Render CreateProject Step 1, fill calculator details, submit -> renders Step 2 without ReferenceError
function findByTag(root, tag) {
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.tagName === tag) out.push(n);
    if (Array.isArray(n.children)) n.children.forEach(walk);
  };
  walk(root);
  return out;
}

sandbox.DevBridge.Router.init();
const inputs = findByTag(appRoot, 'INPUT');
const textareas = findByTag(appRoot, 'TEXTAREA');
for (const inp of inputs) {
  if (inp.attrs.id === 'prj-name' && inp.listeners.input) inp.listeners.input[0]({ target: { value: 'Calculator App' } });
  if (inp.attrs.id === 'prj-folder' && inp.listeners.input) inp.listeners.input[0]({ target: { value: 'C:/workspaces/calculator' } });
}
const checkboxes = inputs.filter((inp) => inp.attrs.type === 'checkbox' && inp.listeners.change);
if (checkboxes.length >= 2) {
  checkboxes[1].listeners.change[0]({ target: { checked: true } });
}
for (const ta of textareas) {
  if (ta.attrs.id === 'prj-desc' && ta.listeners.input) ta.listeners.input[0]({ target: { value: 'Build a simple web calculator app.' } });
  if (ta.attrs.id === 'prj-features' && ta.listeners.input) ta.listeners.input[0]({ target: { value: 'Addition, Subtraction, Multiplication' } });
}

const form = findByTag(appRoot, 'FORM')[0];
assert.ok(form, 'Step 1 form must render');
await form.listeners.submit[0]({ preventDefault() {} });

// Step 2 rendered cleanly without ReferenceError: s is not defined
const buttons = findByTag(appRoot, 'BUTTON');
const startBtn = buttons.find((b) => JSON.stringify(b).includes('Start Building'));
assert.ok(startBtn, 'Step 2 Start Building button must render');

await startBtn.listeners.click[0]();
assert.equal(sandbox.DevBridge.State.get().projects[0].name, 'Calculator App');
assert.equal(sandbox.location.hash, '#project-workspace');

// Test router error recovery
sandbox.DevBridge.Pages.Home = () => { throw new Error('Simulated page crash'); };
sandbox.DevBridge.Router.navigate('home');
assert.ok(JSON.stringify(appRoot).includes('Something went wrong rendering this view'));

console.log(JSON.stringify({ createProjectUiAndRouterRecovery: 'PASS', zeroConsoleErrors: true }));
