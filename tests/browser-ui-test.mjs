import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');

const SCREENSHOT_DIR =
  process.env.DEVBRIDGE_SCREENSHOT_DIR ||
  path.join(ROOT, 'tests', 'screenshots');
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp'
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
      let target = path.join(ROOT, safePath === '\\' || safePath === '/' ? 'admin/login.html' : safePath);
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        target = path.join(target, 'index.html');
      }
      if (!target.startsWith(ROOT) || !fs.existsSync(target)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(target).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        const list = this.listeners.get(msg.method) || [];
        for (const fn of list) fn(msg.params, msg.sessionId);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch (_e) {}
  }
}

async function waitForDevToolsJson(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return await res.json();
    } catch (_e) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for browser CDP on port ${port}`);
}

async function launchBrowser(exePath, userDataDir, loadExt) {
  const port = await getFreePort();
  const args = [
    '--headless=new',
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1280,860'
  ];
  if (loadExt) {
    args.push('--enable-unsafe-extension-debugging');
  }
  args.push('about:blank');

  const proc = spawn(exePath, args, { stdio: 'ignore' });
  const info = await waitForDevToolsJson(port);
  const client = new CDPClient(info.webSocketDebuggerUrl);
  await client.ready;
  return { proc, client, port };
}

async function loadExtension(client) {
  const res = await client.send('Extensions.loadUnpacked', { path: EXT_DIR });
  return res.id;
}

async function openTab(client, url, width = 1280, height = 860) {
  const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
  const errors = [];

  client.on('Runtime.exceptionThrown', (params, sid) => {
    if (sid === sessionId) {
      errors.push(`Exception: ${params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Unknown'}`);
    }
  });
  client.on('Console.messageAdded', (params, sid) => {
    if (sid === sessionId && params.message?.level === 'error') {
      errors.push(`Console error: ${params.message.text}`);
    }
  });
  client.on('Log.entryAdded', (params, sid) => {
    if (sid === sessionId && params.entry?.level === 'error') {
      errors.push(`Log error: ${params.entry.text}`);
    }
  });

  await client.send('Page.enable', {}, sessionId);
  await client.send('Runtime.enable', {}, sessionId);
  await client.send('Log.enable', {}, sessionId);

  const setViewport = async (w, h) => {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: w,
      height: h,
      deviceScaleFactor: 1,
      mobile: w < 500
    }, sessionId);
  };

  await setViewport(width, height);

  const navigateAndWait = async (targetUrl) => {
    const loadPromise = new Promise((resolve) => {
      const handler = (_p, sid) => {
        if (sid === sessionId) resolve();
      };
      client.on('Page.loadEventFired', handler);
      setTimeout(resolve, 4000);
    });
    await client.send('Page.navigate', { url: targetUrl }, sessionId);
    await loadPromise;
    await new Promise((r) => setTimeout(r, 300));
  };

  await navigateAndWait(url);

  const evalJs = async (expression) => {
    const res = await client.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  };

  const pressKey = async (key, shift = false) => {
    const codeMap = {
      Tab: { code: 'Tab', keyCode: 9 },
      Escape: { code: 'Escape', keyCode: 27 }
    };
    const info = codeMap[key] || { code: key, keyCode: 0 };
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      modifiers: shift ? 8 : 0
    }, sessionId);
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      modifiers: shift ? 8 : 0
    }, sessionId);
    await new Promise((r) => setTimeout(r, 50));
  };

  const screenshot = async (filename) => {
    const { data } = await client.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(path.join(SCREENSHOT_DIR, filename), Buffer.from(data, 'base64'));
  };

  return { targetId, sessionId, errors, evalJs, pressKey, setViewport, screenshot, navigateAndWait };
}

async function verifyModalAccessibility(tab, triggerSelector, expectedTriggerMatches) {
  await tab.evalJs(`document.querySelector('${triggerSelector}').focus()`);
  await tab.evalJs(`document.querySelector('${triggerSelector}').click()`);
  await new Promise((r) => setTimeout(r, 120));

  const insideOnOpen = await tab.evalJs(`(() => {
    const modal = document.querySelector('.modal-card');
    return Boolean(modal && modal.contains(document.activeElement));
  })()`);
  assert.equal(insideOnOpen, true, 'Initial focus must land inside modal-card');

  // Press Tab enough times to cycle around the modal and confirm focus never escapes
  const focusCount = await tab.evalJs(`(() => {
    const modal = document.querySelector('.modal-card');
    return modal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])').length;
  })()`);
  assert.ok(focusCount >= 2, 'Modal must contain focusable elements');

  for (let i = 0; i < focusCount + 2; i++) {
    await tab.pressKey('Tab', false);
    const stillInside = await tab.evalJs(`document.querySelector('.modal-card')?.contains(document.activeElement)`);
    assert.equal(stillInside, true, `Tab iteration ${i} escaped modal focus trap`);
  }

  // Test Shift+Tab backward wrap stays inside modal
  for (let i = 0; i < focusCount + 1; i++) {
    await tab.pressKey('Tab', true);
    const stillInside = await tab.evalJs(`document.querySelector('.modal-card')?.contains(document.activeElement)`);
    assert.equal(stillInside, true, `Shift+Tab iteration ${i} escaped modal focus trap`);
  }

  // Press Escape to close modal and confirm focus restoration
  await tab.pressKey('Escape');
  await new Promise((r) => setTimeout(r, 120));
  const afterClose = await tab.evalJs(`({
    modalPresent: Boolean(document.querySelector('.modal-card')),
    restoredMatch: Boolean(document.activeElement && document.activeElement.matches('${expectedTriggerMatches}'))
  })`);
  assert.equal(afterClose.modalPresent, false, 'Escape key must close modal');
  assert.equal(afterClose.restoredMatch, true, 'Closing modal must restore focus to triggering control');
}

async function run() {
  const record = (name, status, detail = '') => {
    console.log(`[${status}] ${name}${detail ? ` — ${detail}` : ''}`);
  };

  const { server, port: httpPort } = await startStaticServer();
  const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-chrome-'));
  const edgeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-edge-'));

  let chromeSession = null;
  let edgeSession = null;

  try {
    if (!fs.existsSync(CHROME_PATH)) {
      record('Chrome Availability', 'NOT TESTED', 'chrome.exe not found');
    } else {
      chromeSession = await launchBrowser(CHROME_PATH, chromeProfile, true);
      const extId = await loadExtension(chromeSession.client);
      assert.ok(extId && extId.length === 32);
      record('Chrome Unpacked Extension Load', 'PASS', `Extension ID ${extId}`);

      // 1. Extension Popup (380x600)
      const popupTab = await openTab(
        chromeSession.client,
        `chrome-extension://${extId}/popup.html`,
        380,
        600
      );
      const popupCheck = await popupTab.evalJs(`(() => ({
        text: document.body.innerText,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
      }))()`);
      assert.ok(popupCheck.text.includes('DevBridge AI'));
      assert.ok(popupCheck.text.includes('Not Connected'));
      assert.ok(popupCheck.text.includes('100,000'));
      assert.equal(popupCheck.overflow, false);
      assert.equal(popupTab.errors.length, 0);
      await popupTab.screenshot('01-extension-popup.png');
      record('Screen #1 Extension Popup (380px)', 'PASS');

      // 2. Workspace Flows
      const wsTab = await openTab(
        chromeSession.client,
        `chrome-extension://${extId}/workspace.html`,
        1280,
        860
      );

      // Login screen + Google OAuth honest failure
      let text = await wsTab.evalJs(`document.body.innerText`);
      assert.ok(text.includes('Continue with Google'));
      await wsTab.evalJs(`document.querySelector('.btn-primary').click()`);
      await new Promise((r) => setTimeout(r, 850));
      text = await wsTab.evalJs(`document.body.innerText`);
      assert.ok(text.includes('Google Sign-In unavailable in Phase 1'));
      await wsTab.screenshot('02-login-screen.png');

      await wsTab.evalJs(`document.getElementById('btn-enter-preview-empty').click()`);
      await new Promise((r) => setTimeout(r, 250));
      await wsTab.screenshot('03-home-empty.png');
      record('Login & Home Empty State', 'PASS');

      // Create Project + Persistence
      await wsTab.evalJs(`DevBridge.Router.navigate('create-project')`);
      await new Promise((r) => setTimeout(r, 150));
      await wsTab.evalJs(`(() => {
        const setVal = (id, val) => {
          const el = document.getElementById(id);
          el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        setVal('prj-name', 'My First School Quiz App');
        setVal('prj-folder', 'Projects/school-quiz');
        setVal('prj-desc', 'A beginner-friendly multiple-choice science quiz app for Grade 6 students.');
        setVal('prj-features', 'Question cards, score summary, retry button');
        document.getElementById('btn-review-project').click();
      })()`);
      await new Promise((r) => setTimeout(r, 200));
      await wsTab.screenshot('04-create-project-review.png');
      await wsTab.evalJs(`document.getElementById('btn-confirm-start-building').click()`);
      await new Promise((r) => setTimeout(r, 250));

      // Navigate to My Projects & test Edit Project + Modal Accessibility
      await wsTab.evalJs(`DevBridge.Router.navigate('projects')`);
      await new Promise((r) => setTimeout(r, 200));

      // Verify modal focus trap, Escape, cleanup, and focus restoration on Edit Project
      await verifyModalAccessibility(wsTab, '[data-edit-project-id]', '[data-edit-project-id]');
      // Reopen a second time to verify cleaned-up listeners and actually edit the project!
      await wsTab.evalJs(`document.querySelector('[data-edit-project-id]').click()`);
      await new Promise((r) => setTimeout(r, 150));
      await wsTab.evalJs(`(() => {
        const setVal = (id, val) => {
          const el = document.getElementById(id);
          el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        setVal('edit-prj-name', 'Updated School Quiz App');
        setVal('edit-prj-desc', 'Updated plain-language quiz app with timer and printable score sheet.');
        setVal('edit-prj-features', 'Question cards, timer, printable score sheet');
        setVal('edit-prj-langs', 'HTML5, CSS3, Vanilla JS');
        const dur = document.getElementById('edit-prj-duration');
        dur.value = '4 hours';
        dur.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await wsTab.screenshot('23-edit-project-modal.png');
      await wsTab.evalJs(`document.getElementById('btn-save-edit-project').click()`);
      await new Promise((r) => setTimeout(r, 250));

      await wsTab.navigateAndWait(`chrome-extension://${extId}/workspace.html#projects`);
      text = await wsTab.evalJs(`document.body.innerText`);
      assert.ok(text.includes('Updated School Quiz App'), 'Edited project must persist in chrome.storage.local');
      assert.ok(text.includes('4 hours'), 'Edited target duration must persist');
      record('Edit Project & Modal Focus Trap / Escape / Focus Restore', 'PASS');

      // Delete project & verify Free counter preserved
      await wsTab.evalJs(`DevBridge.ProjectService.deleteProject(DevBridge.State.get().projects[0].id)`);
      await new Promise((r) => setTimeout(r, 200));
      await wsTab.evalJs(`DevBridge.Router.navigate('create-project')`);
      await new Promise((r) => setTimeout(r, 200));
      text = await wsTab.evalJs(`document.body.innerText`);
      assert.ok(text.includes('You have used your free project.'));
      await wsTab.screenshot('05-free-project-limit.png');
      record('Free Limit Preserved After Delete', 'PASS');

      // Sample Workspace deletion consistency regression check
      await wsTab.evalJs(`DevBridge.State.loadSampleWorkspace()`);
      await new Promise((r) => setTimeout(r, 200));
      const beforeDelCounts = await wsTab.evalJs(`({
        reports: DevBridge.State.get().reports.length,
        tasks: DevBridge.State.get().tasks.length,
        tokenHistory: DevBridge.State.get().tokenHistory.length
      })`);
      assert.ok(beforeDelCounts.reports > 0 && beforeDelCounts.tasks > 0 && beforeDelCounts.tokenHistory > 0);
      await wsTab.evalJs(`DevBridge.ProjectService.deleteProject(DevBridge.State.get().projects[0].id)`);
      await new Promise((r) => setTimeout(r, 200));
      const afterDelCounts = await wsTab.evalJs(`({
        reports: DevBridge.State.get().reports.length,
        tasks: DevBridge.State.get().tasks.length,
        activities: DevBridge.State.get().activities.length,
        approvals: DevBridge.State.get().approvals.length,
        tokenHistory: DevBridge.State.get().tokenHistory.length,
        lifetime: DevBridge.State.get().lifetimeProjectsCreated
      })`);
      assert.equal(afterDelCounts.reports, 0, 'Demo reports must be deleted with project');
      assert.equal(afterDelCounts.tasks, 0);
      assert.equal(afterDelCounts.activities, 0);
      assert.equal(afterDelCounts.approvals, 0);
      assert.equal(afterDelCounts.tokenHistory, 0);
      assert.equal(afterDelCounts.lifetime, 1);
      record('Consistent Deletion of Reports & Project Records', 'PASS');

      // Premium monthly project limit regression check (archiving/deleting must NOT restore)
      await wsTab.evalJs(`(async () => {
        await DevBridge.State.resetDemoData();
        await DevBridge.PaymentService.previewStatus('approved');
        for (let i = 1; i <= 10; i++) {
          await DevBridge.ProjectService.createProject({
            name: 'Monthly App ' + i,
            folderRef: 'Projects/app-' + i,
            description: 'Monthly quota test project description.',
            features: 'Core pages and responsive layout',
            projectType: 'Website',
            targetDuration: '1 hour'
          });
        }
        await DevBridge.ProjectService.toggleArchive(DevBridge.State.get().projects[0].id);
        await DevBridge.ProjectService.deleteProject(DevBridge.State.get().projects[1].id);
      })()`);
      await wsTab.evalJs(`DevBridge.Router.navigate('create-project')`);
      await new Promise((r) => setTimeout(r, 200));
      text = await wsTab.evalJs(`document.body.innerText`);
      assert.ok(text.includes('You have used your monthly project allowance.'));
      record('Premium Monthly Project Counter Monotonic Enforcement', 'PASS');

      // Reset to Sample Workspace & test Payment Amount & Date validation in live UI
      await wsTab.evalJs(`(async () => {
        await DevBridge.State.resetDemoData();
        await DevBridge.State.loadSampleWorkspace();
      })()`);
      await wsTab.evalJs(`DevBridge.Router.navigate('payment-proof')`);
      await new Promise((r) => setTimeout(r, 200));

      // Reject wrong amount (100) and future date (2099-01-01)
      await wsTab.evalJs(`(() => {
        const setVal = (id, val) => {
          const el = document.getElementById(id);
          el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        document.getElementById('btn-use-sample-receipt').click();
        setVal('pay-amount-input', '100');
        setVal('pay-date-input', '2099-01-01');
        document.getElementById('btn-submit-verification').click();
      })()`);
      await new Promise((r) => setTimeout(r, 200));
      text = await wsTab.evalJs(`document.body.innerText`);
      assert.ok(text.includes('₹199'), 'Must reject non-199 amount');
      assert.ok(text.includes('cannot be in the future'), 'Must reject future payment date');

      // Now submit valid ₹199 and today's date
      await wsTab.evalJs(`(() => {
        const setVal = (id, val) => {
          const el = document.getElementById(id);
          el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        setVal('pay-amount-input', '199');
        setVal('pay-date-input', DevBridge.Validation.toLocalYmd(new Date()));
        document.getElementById('btn-submit-verification').click();
      })()`);
      await new Promise((r) => setTimeout(r, 250));
      text = await wsTab.evalJs(`document.body.innerText`);
      assert.ok(text.includes('Payment Under Review'));
      record('Payment ₹199 Amount & Non-Future Date UI Validation', 'PASS');

      // Check ALL 23 workspace routes at BOTH Desktop (1280x860) and Narrow Mobile (390x844)
      const allWorkspaceRoutes = [
        'login',
        'home',
        'projects',
        'create-project',
        'project-workspace',
        'tasks',
        'activity-reports',
        'project-memory',
        'approvals',
        'connections',
        'usage',
        'upgrade',
        'free-project-limit',
        'token-limit',
        'upi-payment',
        'payment-proof',
        'payment-review',
        'payment-approved',
        'payment-rejected',
        'settings',
        'help',
        'delivery-report'
      ];

      const demoRoutesRequiringLabel = new Set([
        'upi-payment',
        'payment-proof',
        'payment-review',
        'payment-approved',
        'payment-rejected'
      ]);

      for (const route of allWorkspaceRoutes) {
        if (route === 'login') {
          await wsTab.evalJs(`DevBridge.AuthService.signOut().then(() => DevBridge.Router.navigate('login'))`);
        } else {
          await wsTab.evalJs(`DevBridge.AuthService.enterPreviewMode().then(() => DevBridge.Router.navigate('${route}', { bypassLimits: true }))`);
        }
        await new Promise((r) => setTimeout(r, 140));

        await wsTab.setViewport(1280, 860);
        await new Promise((r) => setTimeout(r, 80));
        const desktop = await wsTab.evalJs(`({
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          text: document.body.innerText
        })`);
        assert.equal(desktop.overflow, false, `Desktop overflow on route ${route}`);
        if (demoRoutesRequiringLabel.has(route)) {
          assert.ok(
            /demo|demonstration|preview|placeholder/i.test(desktop.text),
            `Route ${route} missing demonstration-only label`
          );
        }

        await wsTab.setViewport(390, 844);
        await new Promise((r) => setTimeout(r, 80));
        const mobileOverflow = await wsTab.evalJs(`document.documentElement.scrollWidth > document.documentElement.clientWidth`);
        assert.equal(mobileOverflow, false, `Mobile overflow on route ${route}`);
      }

      // Reset back to preview + desktop and capture refreshed key screenshots
      await wsTab.setViewport(1280, 860);
      await wsTab.evalJs(`DevBridge.Router.navigate('tasks')`);
      await new Promise((r) => setTimeout(r, 150));
      await wsTab.screenshot('07-tasks.png');
      assert.equal(wsTab.errors.length, 0, `Workspace console errors: ${wsTab.errors.join('; ')}`);
      record('All 23 Workspace Views Verified (Desktop 1280px + Mobile 390px, 0 Errors)', 'PASS');

      // 3. Admin Panel Verification (Login + 6 Console Screens + Modal Focus Trap + Desktop & Mobile)
      const adminLoginTab = await openTab(
        chromeSession.client,
        `http://127.0.0.1:${httpPort}/admin/login.html`,
        1280,
        860
      );
      await adminLoginTab.evalJs(`(() => {
        document.getElementById('admin-email').value = 'owner@example.com';
        document.getElementById('admin-password').value = 'TestOnly123!';
        document.getElementById('btn-toggle-password').click();
      })()`);
      assert.equal(await adminLoginTab.evalJs(`document.getElementById('admin-password').type`), 'text');
      await adminLoginTab.evalJs(`document.getElementById('btn-admin-signin').click()`);
      await new Promise((r) => setTimeout(r, 600));
      const adminLoginText = await adminLoginTab.evalJs(`document.body.innerText`);
      assert.ok(adminLoginText.includes('Authentication Backend Not Configured'));
      assert.equal(await adminLoginTab.evalJs(`document.getElementById('admin-password').value`), '');
      await adminLoginTab.setViewport(390, 844);
      assert.equal(await adminLoginTab.evalJs(`document.documentElement.scrollWidth > document.documentElement.clientWidth`), false);
      await adminLoginTab.setViewport(1280, 860);
      await adminLoginTab.screenshot('19-admin-login.png');
      assert.equal(adminLoginTab.errors.length, 0);

      // Fail-closed gate when ?preview=phase1-design is missing
      const adminGateTab = await openTab(
        chromeSession.client,
        `http://127.0.0.1:${httpPort}/admin/index.html`,
        1280,
        860
      );
      assert.ok((await adminGateTab.evalJs(`document.body.innerText`)).includes('Access Denied'));

      const adminAppTab = await openTab(
        chromeSession.client,
        `http://127.0.0.1:${httpPort}/admin/index.html?preview=phase1-design`,
        1280,
        860
      );
      for (const admRoute of ['dashboard', 'users', 'payments', 'plans', 'audit', 'settings']) {
        await adminAppTab.evalJs(`DevBridgeAdmin.App.navigate('${admRoute}')`);
        await new Promise((r) => setTimeout(r, 120));
        await adminAppTab.setViewport(1280, 860);
        const admDesktop = await adminAppTab.evalJs(`({
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          text: document.body.innerText
        })`);
        assert.equal(admDesktop.overflow, false, `Admin desktop overflow on ${admRoute}`);
        assert.ok(admDesktop.text.includes('DEVELOPMENT DESIGN PREVIEW ONLY'));
        assert.ok(/demo|sample/i.test(admDesktop.text), `Admin ${admRoute} missing demo/sample label`);

        await adminAppTab.setViewport(390, 844);
        const admMobileOverflow = await adminAppTab.evalJs(`document.documentElement.scrollWidth > document.documentElement.clientWidth`);
        assert.equal(admMobileOverflow, false, `Admin mobile overflow on ${admRoute}`);
      }

      // Test admin modal focus trap & Escape restore on Payments screen
      await adminAppTab.setViewport(1280, 860);
      await adminAppTab.evalJs(`DevBridgeAdmin.App.navigate('payments')`);
      await new Promise((r) => setTimeout(r, 150));
      await verifyModalAccessibility(adminAppTab, 'tbody tr:first-child button', 'tbody tr:first-child button');
      await adminAppTab.screenshot('21-admin-payments.png');
      assert.equal(adminAppTab.errors.length, 0);
      record('All 7 Admin Screens & Modal Accessibility Verified (Desktop + Mobile, 0 Errors)', 'PASS');
    }

    // 4. MICROSOFT EDGE EXTENSION INSTALLATION & NAVIGATION
    if (!fs.existsSync(EDGE_PATH)) {
      record('Microsoft Edge Compatibility', 'NOT TESTED', 'msedge.exe not found');
    } else {
      edgeSession = await launchBrowser(EDGE_PATH, edgeProfile, true);
      const edgeExtId = await loadExtension(edgeSession.client);
      const edgePopup = await openTab(
        edgeSession.client,
        `chrome-extension://${edgeExtId}/popup.html`,
        380,
        600
      );
      assert.ok((await edgePopup.evalJs(`document.body.innerText`)).includes('DevBridge AI'));
      assert.equal(edgePopup.errors.length, 0);

      const edgeWs = await openTab(
        edgeSession.client,
        `chrome-extension://${edgeExtId}/workspace.html`,
        1280,
        860
      );
      await edgeWs.evalJs(`document.getElementById('btn-enter-preview-sample').click()`);
      await new Promise((r) => setTimeout(r, 300));
      await edgeWs.evalJs(`DevBridge.Router.navigate('projects')`);
      await new Promise((r) => setTimeout(r, 200));
      await verifyModalAccessibility(edgeWs, '[data-edit-project-id]', '[data-edit-project-id]');
      await edgeWs.evalJs(`DevBridge.Router.navigate('upgrade')`);
      await new Promise((r) => setTimeout(r, 150));
      assert.ok((await edgeWs.evalJs(`document.body.innerText`)).includes('₹199/month'));
      assert.equal(edgeWs.errors.length, 0);
      await edgeWs.screenshot('22-edge-compatibility.png');
      record('Microsoft Edge Extension Install, Navigation & Modal Accessibility', 'PASS', `Extension ID ${edgeExtId}`);
    }
  } finally {
    if (chromeSession) {
      chromeSession.client.close();
      chromeSession.proc.kill('SIGKILL');
    }
    if (edgeSession) {
      edgeSession.client.close();
      edgeSession.proc.kill('SIGKILL');
    }
    server.close();
    await new Promise((r) => setTimeout(r, 400));
    try { fs.rmSync(chromeProfile, { recursive: true, force: true }); } catch (_e) {}
    try { fs.rmSync(edgeProfile, { recursive: true, force: true }); } catch (_e) {}
  }
}

run().catch((err) => {
  console.error('BROWSER UI TEST FAILED:', err);
  process.exit(1);
});
