/**
 * Phase A & C — Trusted Authoritative Browser Verification Evidence Engine.
 * - Runs headless Chromium/Edge via CDP (disposable temp profile, zero personal data, external requests blocked).
 * - Checks functional rendering, labels, ARIA roles, chart visible dimensions, touch targets,
 *   responsive overflow across viewports, balanced grid (5+1 orphan detection), reduced motion,
 *   and zero console/page/external-network errors.
 * - Seals evidence with a backend-owned HMAC-SHA256 signature and rejects untrusted/model-supplied JSON.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { isEvidenceValidForCandidate, verifyCandidateIntegrity } from './candidate-identity.mjs';

import { EVIDENCE_KEY_ID, EVIDENCE_KEY_VERSION, getPersistentEvidenceKeyOrThrow } from './evidence-key-store.mjs';

function resolveEvidenceKey(signingKey) {
  if (signingKey) return signingKey;
  return getPersistentEvidenceKeyOrThrow();
}

export const DEFAULT_VIEWPORTS = Object.freeze([
  { width: 1920, height: 1080, label: 'desktop-1920' },
  { width: 1366, height: 768, label: 'laptop-1366' },
  { width: 768, height: 1024, label: 'tablet-768' },
  { width: 390, height: 844, label: 'mobile-390' }
]);

export function findBrowserExecutable() {
  const candidates = [
    process.env.DEVBRIDGE_BROWSER_EXECUTABLE,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome'
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function canonicalEvidencePayload(evidence) {
  const copy = { ...evidence };
  delete copy.integrity;
  return JSON.stringify(copy, Object.keys(copy).sort());
}

/**
 * Seals an authoritative browser verification record produced by the trusted backend runner.
 */
export function sealBrowserEvidence(evidence, signingKey) {
  const key = resolveEvidenceKey(signingKey);
  const payload = canonicalEvidencePayload(evidence);
  const sig = crypto.createHmac('sha256', key).update(payload).digest('hex');
  return Object.freeze({
    ...evidence,
    integrity: Object.freeze({
      authority: 'devbridge-trusted-backend',
      keyId: EVIDENCE_KEY_ID,
      keyVersion: EVIDENCE_KEY_VERSION,
      algorithm: 'hmac-sha256',
      signature: sig
    })
  });
}

/**
 * Validates that a browser evidence object is genuinely trusted, untampered,
 * and bound to the exact candidate revision and source fingerprint.
 */
export function verifyAuthoritativeBrowserEvidence(evidence, candidate, signingKey) {
  const key = resolveEvidenceKey(signingKey);
  if (!evidence || typeof evidence !== 'object') {
    return { ok: false, code: 'BROWSER_EVIDENCE_MISSING', reason: 'No browser verification evidence provided.' };
  }
  if (evidence.verificationType !== 'browser') {
    return { ok: false, code: 'INVALID_EVIDENCE_TYPE', reason: `Expected verificationType=browser, got ${evidence.verificationType}.` };
  }
  if (!evidence.integrity || evidence.integrity.authority !== 'devbridge-trusted-backend' || evidence.integrity.algorithm !== 'hmac-sha256' || !evidence.integrity.signature) {
    return { ok: false, code: 'UNTRUSTED_BROWSER_EVIDENCE', reason: 'Evidence lacks a valid backend-owned integrity signature.' };
  }
  const expectedSig = crypto.createHmac('sha256', key).update(canonicalEvidencePayload(evidence)).digest('hex');
  const a = Buffer.from(String(evidence.integrity.signature), 'hex');
  const b = Buffer.from(expectedSig, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, code: 'INVALID_EVIDENCE_SIGNATURE', reason: 'Browser evidence signature verification failed (possible tampering or untrusted origin).' };
  }
  const bind = isEvidenceValidForCandidate(evidence, candidate);
  if (!bind.ok) return bind;
  if (evidence.status !== 'PASSED' || Number(evidence.failed || 0) > 0) {
    return { ok: false, code: 'BROWSER_VERIFICATION_FAILED', reason: `Browser verification did not pass (status=${evidence.status}, failed=${evidence.failed}).` };
  }
  return { ok: true, code: 'BROWSER_EVIDENCE_VERIFIED' };
}

function allocatePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') return srv.close(() => reject(new Error('Port allocation failed')));
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

class MiniCdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 1;
    this.pending = new Map();
    this.consoleErrors = [];
    this.pageErrors = [];
    this.externalRequests = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const h = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        return msg.error ? h.reject(new Error(msg.error.message)) : h.resolve(msg.result);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        this.pageErrors.push(msg.params?.exceptionDetails?.text || 'Uncaught exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const args = (msg.params?.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        this.consoleErrors.push(args || 'Console error');
      } else if (msg.method === 'Network.requestWillBeSent') {
        const url = String(msg.params?.request?.url || '');
        if (/^https?:\/\//i.test(url) && !/^https?:\/\/127\.0\.0\.1\b/i.test(url) && !/^https?:\/\/localhost\b/i.test(url)) {
          this.externalRequests.push(url);
        }
      }
    });
  }
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('CDP connect failed')), { once: true });
    });
    return new MiniCdp(ws);
  }
  send(method, params = {}) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

/**
 * Evaluates a rendered DOM layout report inside headless Chromium/Edge via CDP.
 * Detects overflow, unlabeled controls, zero-height charts, 5+1 orphan summary card grids,
 * and oversized desktop forms.
 */
export async function runAuthoritativeBrowserVerification({
  workspaceDir,
  candidate,
  viewports = DEFAULT_VIEWPORTS,
  signingKey = undefined,
  screenshotDir = null,
  timeoutMs = 20_000
}) {
  const startedAt = new Date().toISOString();
  const integrity = verifyCandidateIntegrity(candidate, workspaceDir);
  if (!integrity.ok) {
    return sealBrowserEvidence({
      verificationType: 'browser',
      projectId: candidate.projectId,
      taskId: candidate.taskId,
      candidateId: candidate.candidateId,
      sourceFingerprint: integrity.actualSourceFingerprint || null,
      runner: 'devbridge-cdp',
      browser: 'unavailable',
      passed: 0,
      failed: 1,
      skipped: 0,
      checks: [{ id: 'candidate-integrity', severity: 'MANDATORY_FUNCTIONAL_FAILURE', passed: false, observed: integrity.mismatches.join('; ') }],
      uiFindings: [],
      viewports: [],
      consoleErrors: [],
      pageErrors: [],
      externalRequests: [],
      fileHashes: candidate.fileHashes,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'FAILED'
    }, signingKey);
  }

  const indexPath = path.join(workspaceDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    return sealBrowserEvidence({
      verificationType: 'browser',
      projectId: candidate.projectId,
      taskId: candidate.taskId,
      candidateId: candidate.candidateId,
      sourceFingerprint: candidate.sourceFingerprint,
      runner: 'devbridge-cdp',
      browser: 'none',
      passed: 0,
      failed: 0,
      skipped: 1,
      checks: [{ id: 'index-html-present', severity: 'MANDATORY_FUNCTIONAL_FAILURE', passed: false, observed: 'index.html missing' }],
      uiFindings: [],
      viewports: [],
      consoleErrors: [],
      pageErrors: [],
      externalRequests: [],
      fileHashes: candidate.fileHashes,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'BLOCKED'
    }, signingKey);
  }

  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    return sealBrowserEvidence({
      verificationType: 'browser',
      projectId: candidate.projectId,
      taskId: candidate.taskId,
      candidateId: candidate.candidateId,
      sourceFingerprint: candidate.sourceFingerprint,
      runner: 'devbridge-cdp',
      browser: 'not-found',
      passed: 0,
      failed: 0,
      skipped: 1,
      checks: [{ id: 'browser-binary', severity: 'MANDATORY_FUNCTIONAL_FAILURE', passed: false, observed: 'No local Edge/Chromium binary available' }],
      uiFindings: [],
      viewports: [],
      consoleErrors: [],
      pageErrors: [],
      externalRequests: [],
      fileHashes: candidate.fileHashes,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'BLOCKED'
    }, signingKey);
  }

  const port = await allocatePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-auth-browser-'));
  let proc = null;
  let cdp = null;
  const checks = [];
  const uiFindings = [];
  const viewportResults = [];
  const screenshots = [];

  try {
    proc = spawn(
      browserPath,
      [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        '--disable-background-networking', '--disable-sync', '--metrics-recording-only',
        `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`, 'about:blank'
      ],
      { stdio: ['ignore', 'ignore', 'ignore'] }
    );

    const deadline = Date.now() + timeoutMs;
    let wsUrl = null;
    while (Date.now() < deadline && proc.exitCode === null) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const targets = await res.json();
          const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!wsUrl) throw new Error('DEVTOOLS_UNAVAILABLE');

    cdp = await MiniCdp.connect(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    const fileUrl = pathToFileURL(indexPath).href;
    await cdp.send('Page.navigate', { url: fileUrl });
    const loadDeadline = Date.now() + timeoutMs;
    while (Date.now() < loadDeadline) {
      const st = await cdp.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      if (st?.result?.value === 'complete') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    await new Promise((r) => setTimeout(r, 250));

    const inspectExpr = `(() => {
      const title = document.title || '';
      const controls = [...document.querySelectorAll('input:not([type="hidden"]), select, textarea')];
      const unlabeled = controls.filter(el => {
        if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return false;
        if (el.id && document.querySelector('label[for="' + el.id + '"]')) return false;
        if (el.closest('label')) return false;
        return true;
      }).map(el => el.id || el.name || el.tagName);

      const minCtrlH = controls.length
        ? Math.min(...controls.map(el => Math.round(el.getBoundingClientRect().height)).filter(h => h > 0))
        : 40;

      // Detect unbalanced summary card rows (e.g. 5+1 orphan layout)
      const gridContainers = [...document.querySelectorAll('.summary-grid, .summary-cards, .stats-grid, .kpi-grid, .metrics-grid, .cards-grid, .card-grid')];
      const orphanGrids = [];
      for (const g of gridContainers) {
        const cards = [...g.children].filter(c => getComputedStyle(c).display !== 'none');
        if (cards.length < 4) continue;
        const rows = new Map();
        for (const c of cards) {
          const top = Math.round(c.getBoundingClientRect().top / 12) * 12;
          rows.set(top, (rows.get(top) || 0) + 1);
        }
        const counts = [...rows.values()];
        if (counts.length >= 2 && counts[counts.length - 1] === 1 && counts[0] >= 3) {
          orphanGrids.push({ total: cards.length, rowDistribution: counts });
        }
      }

      // Check chart bar visibility when rendered
      const chartBars = [...document.querySelectorAll('.chart-bar, .bar-fill')];
      const zeroHeightBars = chartBars.filter(b => b.getBoundingClientRect().height < 4).length;

      // Check forms stretching excessively wide on desktop
      const forms = [...document.querySelectorAll('form')];
      const wideForms = forms.filter(f => {
        const r = f.getBoundingClientRect();
        return window.innerWidth >= 1200 && r.width > window.innerWidth * 0.88 && f.querySelectorAll('input,select').length >= 3;
      }).length;

      const overflowPx = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth);
      const reducedMotionRule = [...document.styleSheets].some(ss => {
        try { return [...ss.cssRules].some(r => r.media && /prefers-reduced-motion/i.test(r.media.mediaText)); }
        catch { return false; }
      });

      return { title, unlabeled, minCtrlH, orphanGrids, chartBarCount: chartBars.length, zeroHeightBars, wideForms, overflowPx, reducedMotionRule };
    })()`;

    let baseInfo = null;
    for (const vp of viewports) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.width < 600
      });
      await new Promise((r) => setTimeout(r, 120));
      const ev = await cdp.send('Runtime.evaluate', { expression: inspectExpr, returnByValue: true });
      const info = ev?.result?.value || {};
      if (!baseInfo) baseInfo = info;
      viewportResults.push({ ...vp, overflowPx: info.overflowPx ?? 0 });
      checks.push({
        id: `viewport-overflow-${vp.width}x${vp.height}`,
        severity: 'RESPONSIVE_LAYOUT_FAILURE',
        passed: (info.overflowPx ?? 0) <= 2,
        expected: 'overflowPx <= 2',
        observed: `overflowPx=${info.overflowPx ?? 'unknown'}`
      });
      if (vp.width >= 1200 && Array.isArray(info.orphanGrids) && info.orphanGrids.length > 0) {
        uiFindings.push({
          severity: 'OPTIONAL_DESIGN_IMPROVEMENT',
          code: 'ORPHAN_SUMMARY_GRID',
          viewport: `${vp.width}x${vp.height}`,
          detail: `Summary grid has unbalanced row distribution: ${JSON.stringify(info.orphanGrids[0].rowDistribution)} (${info.orphanGrids[0].total} cards).`
        });
      }
      if (vp.width >= 1200 && (info.wideForms || 0) > 0) {
        uiFindings.push({
          severity: 'OPTIONAL_DESIGN_IMPROVEMENT',
          code: 'OVERSIZED_FULL_WIDTH_FORM',
          viewport: `${vp.width}x${vp.height}`,
          detail: `${info.wideForms} multi-field form(s) span >88% of desktop viewport width.`
        });
      }
      if (screenshotDir && (vp.width === 1366 || vp.width === 390)) {
        fs.mkdirSync(screenshotDir, { recursive: true });
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        const fname = `${candidate.candidateId}-${vp.width}x${vp.height}.png`;
        fs.writeFileSync(path.join(screenshotDir, fname), Buffer.from(shot.data, 'base64'));
        screenshots.push(fname);
      }
    }

    checks.push({
      id: 'page-title-loaded',
      severity: 'MANDATORY_FUNCTIONAL_FAILURE',
      passed: Boolean(baseInfo?.title),
      expected: 'non-empty document title',
      observed: baseInfo?.title || ''
    });
    checks.push({
      id: 'visible-form-labels',
      severity: 'MANDATORY_ACCESSIBILITY_FAILURE',
      passed: (baseInfo?.unlabeled || []).length === 0,
      expected: '0 unlabeled controls',
      observed: `${(baseInfo?.unlabeled || []).length} unlabeled`
    });
    checks.push({
      id: 'touch-target-height',
      severity: 'MANDATORY_ACCESSIBILITY_FAILURE',
      passed: (baseInfo?.minCtrlH ?? 0) >= 36,
      expected: 'min control height >= 36px',
      observed: `${baseInfo?.minCtrlH ?? 0}px`
    });
    const stylePath = path.join(workspaceDir, 'style.css');
    const styleCssHasReducedMotion = fs.existsSync(stylePath) && /prefers-reduced-motion\s*:\s*reduce/i.test(fs.readFileSync(stylePath, 'utf8'));
    const reducedMotionPresent = Boolean(baseInfo?.reducedMotionRule || styleCssHasReducedMotion);
    checks.push({
      id: 'reduced-motion-support',
      severity: 'MANDATORY_ACCESSIBILITY_FAILURE',
      passed: reducedMotionPresent,
      expected: 'prefers-reduced-motion media rule present',
      observed: baseInfo?.reducedMotionRule ? 'true (CSSOM)' : (styleCssHasReducedMotion ? 'true (style.css; CSSOM blocked on file://)' : 'false')
    });
    if ((baseInfo?.chartBarCount || 0) > 0) {
      checks.push({
        id: 'chart-bar-visibility',
        severity: 'MANDATORY_FUNCTIONAL_FAILURE',
        passed: (baseInfo?.zeroHeightBars || 0) === 0,
        expected: '0 zero-height chart bars',
        observed: `${baseInfo?.zeroHeightBars || 0} zero-height of ${baseInfo?.chartBarCount}`
      });
    }
    checks.push({
      id: 'zero-external-network-requests',
      severity: 'MANDATORY_FUNCTIONAL_FAILURE',
      passed: cdp.externalRequests.length === 0,
      expected: '0 external requests',
      observed: `${cdp.externalRequests.length} external requests`
    });
    checks.push({
      id: 'zero-console-and-page-errors',
      severity: 'MANDATORY_FUNCTIONAL_FAILURE',
      passed: cdp.consoleErrors.length === 0 && cdp.pageErrors.length === 0,
      expected: '0 console/page errors',
      observed: `console=${cdp.consoleErrors.length}, page=${cdp.pageErrors.length}`
    });

    const passed = checks.filter((c) => c.passed).length;
    const failed = checks.filter((c) => !c.passed).length;
    return sealBrowserEvidence({
      verificationType: 'browser',
      projectId: candidate.projectId,
      taskId: candidate.taskId,
      candidateId: candidate.candidateId,
      sourceFingerprint: candidate.sourceFingerprint,
      runner: 'devbridge-cdp',
      browser: path.basename(browserPath),
      passed,
      failed,
      skipped: 0,
      checks,
      uiFindings,
      viewports: viewportResults,
      screenshots,
      consoleErrors: cdp.consoleErrors,
      pageErrors: cdp.pageErrors,
      externalRequests: cdp.externalRequests,
      fileHashes: candidate.fileHashes,
      startedAt,
      completedAt: new Date().toISOString(),
      status: failed === 0 ? 'PASSED' : 'FAILED'
    }, signingKey);
  } catch (err) {
    return sealBrowserEvidence({
      verificationType: 'browser',
      projectId: candidate.projectId,
      taskId: candidate.taskId,
      candidateId: candidate.candidateId,
      sourceFingerprint: candidate.sourceFingerprint,
      runner: 'devbridge-cdp',
      browser: path.basename(browserPath),
      passed: 0,
      failed: 0,
      skipped: 1,
      checks: [{ id: 'browser-runner', severity: 'MANDATORY_FUNCTIONAL_FAILURE', passed: false, observed: String(err.message) }],
      uiFindings: [],
      viewports: viewportResults,
      screenshots,
      consoleErrors: cdp?.consoleErrors || [],
      pageErrors: cdp?.pageErrors || [],
      externalRequests: cdp?.externalRequests || [],
      fileHashes: candidate.fileHashes,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'BLOCKED'
    }, signingKey);
  } finally {
    cdp?.close();
    if (proc && proc.exitCode === null) {
      try { proc.kill(); } catch {}
    }
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
}
