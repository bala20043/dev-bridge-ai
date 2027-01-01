/**
 * Phase 4H.1 — Trusted Application Communication Broker (Option A).
 *
 * Bridges a short-lived loopback-only HTTP server (127.0.0.1:0, owned by the trusted
 * DevBridge host process) to an isolated Windows AppContainer Node worker executed
 * via devbridge-sandbox.exe with:
 * - CapabilityCount = 0 (ZERO network inside AppContainer — cannot reach external URLs or Alpha X Gateway).
 * - readonlyDirs: [applicationDir] (immutable generated source).
 * - writableDirs: [runtimeDataDir] (dedicated disposable SQLite DB + WAL + temp).
 * - JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE + explicit HANDLE_LIST + ACL revocation on exit.
 *
 * NO admin privileges. NO CheckNetIsolation loopback exemptions. NO firewall changes.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_SANDBOX_EXE = 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation\\installer\\dist\\payload\\devbridge-sandbox.exe';
const MAX_REQ_BYTES = 64 * 1024;
const MAX_RES_BYTES = 256 * 1024;
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

/**
 * Dispatches one validated request into a freshly confined Windows AppContainer worker.
 * Returns { ok, status, headers, body, sandbox }.
 */
export async function invokeAppContainerHandler({
  sandboxExe = DEFAULT_SANDBOX_EXE,
  profileName,
  applicationDir,
  runtimeDataDir,
  workerScriptPath,
  requestPayload,
  timeoutMs = 12000
}) {
  const reqId = crypto.randomUUID();
  const reqFile = path.join(runtimeDataDir, `req-${reqId}.json`);
  const cfgFile = path.join(path.dirname(runtimeDataDir), `cfg-${reqId}.json`);
  const serialized = JSON.stringify(requestPayload);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_REQ_BYTES) {
    return { ok: false, status: 413, body: { error: 'REQUEST_TOO_LARGE' } };
  }

  fs.writeFileSync(reqFile, serialized, 'utf8');
  fs.writeFileSync(cfgFile, JSON.stringify({
    profileName,
    executable: process.execPath,
    args: ['--preserve-symlinks', '--preserve-symlinks-main', workerScriptPath, runtimeDataDir, reqFile],
    cwd: applicationDir,
    writableDirs: [runtimeDataDir],
    readonlyDirs: [applicationDir],
    allowNetwork: false,
    timeoutMs,
    maxActiveProcesses: 2,
    env: {}
  }), 'utf8');

  try {
    const { stdout } = await execFileAsync(sandboxExe, ['exec', '--config', cfgFile], {
      encoding: 'utf8',
      timeout: timeoutMs + 5000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024
    });
    const sb = JSON.parse(stdout);
    if (!sb.ok || sb.enforcementLevel !== 'OS_SANDBOX_ENFORCED' || !sb.cleanupOk) {
      return {
        ok: false,
        status: 503,
        body: { error: 'SANDBOX_EXECUTION_FAILED', detail: sb.error || sb.stderr || 'AppContainer enforcement failed' },
        sandbox: sb
      };
    }
    const marker = 'BROKER_RESPONSE=';
    const line = String(sb.stdout || '').split(/\r?\n/).find((l) => l.startsWith(marker));
    if (!line) {
      return {
        ok: false,
        status: 502,
        body: { error: 'INVALID_WORKER_RESPONSE', stderr: String(sb.stderr || '').slice(0, 600) },
        sandbox: sb
      };
    }
    const rawJson = line.slice(marker.length);
    if (Buffer.byteLength(rawJson, 'utf8') > MAX_RES_BYTES) {
      return { ok: false, status: 502, body: { error: 'RESPONSE_TOO_LARGE' }, sandbox: sb };
    }
    const resp = JSON.parse(rawJson);
    return {
      ok: true,
      status: Number(resp.status || 200),
      headers: resp.headers && typeof resp.headers === 'object' ? resp.headers : { 'Content-Type': 'application/json' },
      body: resp.body,
      sandbox: {
        enforcementLevel: sb.enforcementLevel,
        mechanism: sb.mechanism,
        jobObjectEnforced: sb.jobObjectEnforced,
        networkAllowed: sb.networkAllowed,
        cleanupOk: sb.cleanupOk,
        exitCode: sb.exitCode
      }
    };
  } finally {
    try { fs.unlinkSync(reqFile); } catch {}
    try { fs.unlinkSync(cfgFile); } catch {}
  }
}

/**
 * Starts a short-lived, session-bound Trusted Communication Broker serving:
 * - Approved immutable static frontend files directly from applicationDir/frontend (or applicationDir).
 * - Approved /api/* routes dispatched sequentially into the Windows AppContainer worker.
 */
export async function startTrustedCommunicationBroker({
  sandboxExe = DEFAULT_SANDBOX_EXE,
  projectId,
  sessionId = crypto.randomUUID(),
  applicationDir,
  frontendDir = applicationDir,
  runtimeDataDir,
  workerScriptPath,
  approvedStaticFiles = [],
  approvedApiPrefixes = ['/api/'],
  timeoutMs = 12000
}) {
  const staticSet = new Set(approvedStaticFiles.map((f) => String(f).replace(/\\/g, '/').toLowerCase()));
  const profileName = `DevBridge.Broker.${String(sessionId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 20)}`;
  let queue = Promise.resolve();
  let requestsServed = 0;
  let lastSandbox = null;
  const receipts = [];

  const server = http.createServer((req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    // 1. Static approved frontend asset serving (immutable, read-only)
    if (method === 'GET' && !approvedApiPrefixes.some((p) => pathname.startsWith(p))) {
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      if (rel.includes('..') || rel.includes('\\') || !staticSet.has(rel.toLowerCase())) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'ASSET_NOT_APPROVED' }));
        return;
      }
      const abs = path.resolve(frontendDir, rel);
      if (!abs.startsWith(path.resolve(frontendDir)) || !fs.existsSync(abs)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'ASSET_NOT_FOUND' }));
        return;
      }
      const ext = path.extname(abs).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream' });
      fs.createReadStream(abs).pipe(res);
      return;
    }

    // 2. Approved API route dispatch into AppContainer worker (serialized for 6 GB RAM!)
    if (!ALLOWED_METHODS.has(method) || !approvedApiPrefixes.some((p) => pathname.startsWith(p))) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'BROKER_POLICY_REJECTED' }));
      return;
    }

    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.byteLength;
      if (total <= MAX_REQ_BYTES) chunks.push(c);
    });
    req.on('end', () => {
      if (total > MAX_REQ_BYTES) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'REQUEST_TOO_LARGE' }));
        return;
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody = null;
      if (rawBody.trim()) {
        try { parsedBody = JSON.parse(rawBody); } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'INVALID_JSON_BODY' }));
          return;
        }
      }
      const payload = {
        protocolVersion: 1,
        sessionId,
        projectId,
        method,
        path: pathname,
        query: Object.fromEntries(urlObj.searchParams.entries()),
        headers: {
          authorization: req.headers.authorization || '',
          'content-type': req.headers['content-type'] || ''
        },
        body: parsedBody
      };

      queue = queue.then(async () => {
        try {
          const out = await invokeAppContainerHandler({
            sandboxExe,
            profileName,
            applicationDir,
            runtimeDataDir,
            workerScriptPath,
            requestPayload: payload,
            timeoutMs
          });
          requestsServed++;
          if (out.sandbox) {
            lastSandbox = out.sandbox;
            receipts.push(out.sandbox);
          }
          res.writeHead(out.status, { 'Content-Type': 'application/json', ...(out.headers || {}) });
          res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body ?? {}));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'BROKER_INTERNAL_ERROR', detail: err.message }));
        }
      });
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  return {
    sessionId,
    projectId,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    host: '127.0.0.1',
    port: addr.port,
    profileName,
    getStats: () => ({ requestsServed, lastSandbox, receipts: receipts.slice() }),
    async close() {
      await queue.catch(() => {});
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    }
  };
}
