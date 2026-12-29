import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');
const ADMIN_DIR = path.join(ROOT, 'admin');

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

function createExtensionRuntimeContext() {
  const store = {};
  const ctx = {
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Set,
    Map,
    Promise,
    setTimeout,
    clearTimeout,
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => {
        store[k] = String(v);
      },
      removeItem: (k) => {
        delete store[k];
      }
    }
  };
  ctx.window = ctx;

  for (const rel of [
    'js/config.js',
    'js/storage.js',
    'demo/demo-data.js',
    'js/validation.js',
    'js/state.js',
    'js/services/project-service.js',
    'js/services/payment-service.js',
    'js/services/token-service.js'
  ]) {
    vm.runInNewContext(fs.readFileSync(path.join(EXT_DIR, rel), 'utf8'), ctx);
  }
  return ctx;
}

test('Extension manifest follows Manifest V3 with minimal permissions and strict CSP', () => {
  const manifestPath = path.join(EXT_DIR, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['storage', 'identity', 'nativeMessaging']);
  assert.equal(manifest.background?.service_worker, 'js/service-worker.js');
  assert.equal(manifest.host_permissions, undefined);

  const csp = manifest.content_security_policy?.extension_pages || '';
  assert.ok(csp.includes("default-src 'self'"), 'CSP must restrict default-src');
  assert.ok(csp.includes("script-src 'self'"), 'CSP must restrict script-src');
  assert.ok(csp.includes("style-src 'self'"), 'CSP must restrict style-src');
  assert.ok(csp.includes("connect-src 'self' https://szupymtumvpuujqzdvaa.supabase.co"), 'CSP must restrict connect-src to Supabase');
  assert.ok(!csp.includes('43117'), 'CSP must not allow legacy localhost port 43117');
  assert.ok(!csp.includes('127.0.0.1'), 'CSP must not allow legacy 127.0.0.1 bridge origin');
  assert.ok(!csp.includes('unsafe-inline'), 'CSP must not allow unsafe-inline');
  assert.ok(!csp.includes('unsafe-eval'), 'CSP must not allow unsafe-eval');

  for (const relIcon of Object.values(manifest.icons)) {
    assert.ok(fs.existsSync(path.join(EXT_DIR, relIcon)), `Missing icon: ${relIcon}`);
  }
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.action.default_popup)));
});

test('Extension package contains zero admin files, routes, secrets, or inline code execution', () => {
  const extFiles = walkFiles(EXT_DIR);
  let totalBytes = 0;

  for (const file of extFiles) {
    totalBytes += fs.statSync(file).size;
    const rel = path.relative(EXT_DIR, file).replace(/\\/g, '/');
    assert.ok(!rel.toLowerCase().includes('admin'), `Admin file leaked into extension: ${rel}`);

    if (/\.(html|js|css)$/i.test(file)) {
      const content = fs.readFileSync(file, 'utf8');
      assert.ok(!/\beval\s*\(/.test(content), `eval() found in ${rel}`);
      assert.ok(!/\bnew\s+Function\s*\(/.test(content), `new Function() found in ${rel}`);
      assert.ok(!/\bon(click|load|change|submit|input)\s*=/i.test(content), `Inline event handler in ${rel}`);
      assert.ok(!/service_role/i.test(content), `Forbidden service_role reference in ${rel}`);
      assert.ok(!/admin\/(index|login)\.html/i.test(content), `Admin link found in extension file ${rel}`);
      assert.ok(!/https?:\/\/[^\s'"]*fonts\.(googleapis|gstatic)/i.test(content), `External font dependency in ${rel}`);
    }
  }

  assert.ok(totalBytes < 1024 * 1024, `Extension size ${totalBytes} bytes exceeds 1 MB target`);
});

test('Typography uses consistent documented system font stack across extension and admin', () => {
  const extVars = fs.readFileSync(path.join(EXT_DIR, 'css', 'variables.css'), 'utf8');
  const admVars = fs.readFileSync(path.join(ADMIN_DIR, 'css', 'variables.css'), 'utf8');
  const fontDoc = fs.readFileSync(path.join(EXT_DIR, 'assets', 'fonts', 'README.md'), 'utf8');

  const expectedStack = "--font-sans: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;";
  assert.ok(extVars.includes(expectedStack), 'Extension variables.css must define documented system UI font stack');
  assert.ok(admVars.includes(expectedStack), 'Admin variables.css must match extension system UI font stack');
  assert.ok(!extVars.includes('@font-face') && !admVars.includes('@font-face'), 'Avoid broken/unlicensed @font-face declarations');
  assert.ok(fontDoc.includes('System UI Font Stack'));
});

test('All HTML asset references in extension and admin resolve to existing local files', () => {
  const htmlFiles = [
    path.join(EXT_DIR, 'popup.html'),
    path.join(EXT_DIR, 'workspace.html'),
    path.join(ADMIN_DIR, 'login.html'),
    path.join(ADMIN_DIR, 'index.html')
  ];

  for (const htmlFile of htmlFiles) {
    const baseDir = path.dirname(htmlFile);
    const html = fs.readFileSync(htmlFile, 'utf8');
    const matches = [...html.matchAll(/(?:src|href)=["']([^"'#?]+)["']/g)];
    for (const m of matches) {
      const ref = m[1];
      if (/^(https?:|mailto:|data:)/i.test(ref)) continue;
      assert.ok(fs.existsSync(path.join(baseDir, ref)), `Broken reference "${ref}" in ${path.relative(ROOT, htmlFile)}`);
    }
  }
});

test('Validation module enforces project fields, exact ₹199 payment amount, and non-future valid payment dates', () => {
  const ctx = { window: {} };
  ctx.window = ctx;
  vm.runInNewContext(fs.readFileSync(path.join(EXT_DIR, 'js', 'validation.js'), 'utf8'), ctx);
  const V = ctx.DevBridge.Validation;

  const badProj = V.validateProjectStep1({
    name: 'ab',
    folderRef: '',
    description: 'short',
    features: 'x',
    projectType: ''
  });
  assert.equal(badProj.valid, false);
  assert.ok(badProj.errors.name);
  assert.ok(badProj.errors.folderRef);
  assert.ok(badProj.errors.description);
  assert.ok(badProj.errors.features);

  const okProj = V.validateProjectStep1({
    name: 'Study App',
    folderRef: 'Projects/study-app',
    description: 'Build a clear study planner for students.',
    features: 'Subject list, focus timer, checklist',
    projectType: 'Website',
    targetDuration: '1 hour'
  });
  assert.equal(okProj.valid, true);

  // Rejects non-199 amounts
  for (const badAmt of [0, -199, 1, 198, 199.5, 200, '', 'abc']) {
    const res = V.validatePaymentProof(
      { utr: '431988102938', amount: badAmt, paymentDate: '2026-12-03', fileName: 'sample.png' },
      { type: 'image/png', size: 1000, name: 'sample.png' },
      { expectedAmount: 199, todayYmd: '2026-12-03' }
    );
    assert.equal(res.valid, false, `Amount ${badAmt} should be rejected`);
    assert.ok(res.errors.amount, `Expected amount error for ${badAmt}`);
  }

  // Rejects malformed & future dates
  for (const badDate of ['', 'not-a-date', '03-12-2026', '2026-02-30', '2026-13-01', '2019-01-01', '2026-12-04', '2099-05-01']) {
    const res = V.validatePaymentProof(
      { utr: '431988102938', amount: 199, paymentDate: badDate, fileName: 'sample.png' },
      { type: 'image/png', size: 1000, name: 'sample.png' },
      { expectedAmount: 199, todayYmd: '2026-12-03' }
    );
    assert.equal(res.valid, false, `Date "${badDate}" should be rejected`);
    assert.ok(res.errors.paymentDate, `Expected date error for "${badDate}"`);
  }

  // Rejects invalid file type and oversized file
  const badFileType = V.validatePaymentProof(
    { utr: '431988102938', amount: 199, paymentDate: '2026-12-03' },
    { type: 'application/pdf', size: 1024, name: 'fake.pdf' },
    { expectedAmount: 199, todayYmd: '2026-12-03' }
  );
  assert.equal(badFileType.valid, false);
  assert.ok(badFileType.errors.file);

  const bigFile = V.validatePaymentProof(
    { utr: '431988102938', amount: 199, paymentDate: '2026-12-03' },
    { type: 'image/png', size: 6 * 1024 * 1024, name: 'huge.png' },
    { expectedAmount: 199, todayYmd: '2026-12-03' }
  );
  assert.equal(bigFile.valid, false);
  assert.ok(bigFile.errors.file);

  // Accepts valid exact ₹199 payment on today's or past valid date
  const okProof = V.validatePaymentProof(
    { utr: '431988102938', amount: 199, paymentDate: '2026-12-03' },
    { type: 'image/png', size: 120000, name: 'receipt.png' },
    { expectedAmount: 199, todayYmd: '2026-12-03' }
  );
  assert.equal(okProof.valid, true);
});

test('ProjectService supports Edit Project, consistent deletion cleanup, and monotonic Premium monthly counter', async () => {
  const ctx = createExtensionRuntimeContext();
  await ctx.DevBridge.State.init();

  // 1. Load sample project and edit it
  await ctx.DevBridge.State.loadSampleWorkspace();
  const samplePrjId = ctx.DevBridge.State.get().projects[0].id;

  const editRes = await ctx.DevBridge.ProjectService.updateProject(samplePrjId, {
    name: 'Updated Study Planner App',
    folderRef: 'Projects/updated-study-planner',
    description: 'Updated description explaining homework reminders and simple study progress.',
    features: 'Subject list, focus timer, weekly chart, dark header',
    projectType: 'AI application',
    languages: 'HTML, CSS, Vanilla JS',
    targetDuration: 'Custom duration',
    customDuration: '150',
    instructions: 'Keep fonts extra clear'
  });
  assert.equal(editRes.ok, true);
  const edited = ctx.DevBridge.State.get().projects.find((p) => p.id === samplePrjId);
  assert.equal(edited.name, 'Updated Study Planner App');
  assert.equal(edited.projectType, 'AI application');
  assert.equal(edited.targetDuration, '150 minutes (Custom target)');
  assert.equal(edited.instructions, 'Keep fonts extra clear');
  assert.ok(ctx.DevBridge.State.get().memoryByProject[samplePrjId].originalRequirements.includes('Updated description'));

  // 2. Delete project and verify reports & all project-specific records are removed while counters stay intact
  await ctx.DevBridge.ProjectService.deleteProject(samplePrjId);
  const afterDel = ctx.DevBridge.State.get();
  assert.equal(afterDel.projects.length, 0);
  assert.equal(afterDel.tasks.length, 0);
  assert.equal(afterDel.activities.length, 0);
  assert.equal(afterDel.reports.length, 0, 'Associated demo reports must be removed on project deletion');
  assert.equal(afterDel.approvals.length, 0);
  assert.equal(afterDel.tokenHistory.length, 0, 'Project-specific token history entries must be removed on deletion');
  assert.equal(afterDel.memoryByProject[samplePrjId], undefined);
  assert.equal(afterDel.lifetimeProjectsCreated, 1, 'Lifetime counter must be preserved');
  assert.equal(afterDel.monthlyProjectsCreated, 1, 'Monthly counter must be preserved');
  assert.equal(afterDel.tokens.used, 18450, 'Used token balance must not be refunded on deletion');

  // 3. Switch to Premium demo and verify monthly project counter cannot be restored by archiving or deleting
  await ctx.DevBridge.PaymentService.previewStatus('approved');
  for (let i = 2; i <= 10; i++) {
    const res = await ctx.DevBridge.ProjectService.createProject({
      name: `Premium Project ${i}`,
      folderRef: `Projects/prem-${i}`,
      description: 'Valid description for testing monthly creation quota.',
      features: 'Feature one, feature two',
      projectType: 'Website',
      targetDuration: '1 hour'
    });
    assert.equal(res.ok, true, `Project #${i} should be allowed`);
  }
  assert.equal(ctx.DevBridge.State.get().monthlyProjectsCreated, 10);

  // Archive one and delete another
  const firstId = ctx.DevBridge.State.get().projects[0].id;
  const secondId = ctx.DevBridge.State.get().projects[1].id;
  await ctx.DevBridge.ProjectService.toggleArchive(firstId);
  await ctx.DevBridge.ProjectService.deleteProject(secondId);

  const blocked = ctx.DevBridge.ProjectService.checkCreationEligibility();
  assert.equal(blocked.allowed, false, 'Archiving or deleting must NOT restore Premium monthly project allowance');
  assert.equal(blocked.reason, 'MONTHLY_PROJECT_LIMIT_REACHED');
});

test('Admin auth service fails closed with Supabase Auth, stores no hardcoded credentials, and removes preview bypass', async () => {
  const adminFiles = walkFiles(ADMIN_DIR);
  for (const file of adminFiles) {
    if (!/\.(html|js)$/i.test(file)) continue;
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(!/service_role/i.test(content), `Forbidden service_role in ${file}`);
    assert.ok(!/\bpassword(?:Attempt)?\s*===|adminPassword\s*===/i.test(content), `Client-side password comparison in ${file}`);
    assert.ok(!content.includes('isDesignPreviewEnabled'), `Demo bypass isDesignPreviewEnabled found in ${file}`);
  }

  const ctx = {
    setTimeout,
    URLSearchParams,
    location: { search: '' },
    fetch: async () => new Response(JSON.stringify({ error_code: 'invalid_credentials', msg: 'Invalid login credentials' }), { status: 400 }),
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  };
  ctx.window = ctx;
  vm.runInNewContext(fs.readFileSync(path.join(ADMIN_DIR, 'js', 'admin-auth-service.js'), 'utf8'), ctx);

  const res = await ctx.DevBridgeAdmin.AuthService.signIn('admin@devbridge.local', 'AnyPassword123!');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'invalid_credentials');
  assert.equal(ctx.DevBridgeAdmin.AuthService.isDesignPreviewEnabled, undefined);
});
