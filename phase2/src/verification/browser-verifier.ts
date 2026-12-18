import { ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface BrowserVerificationOptions {
  url: string;
  viewport?: { width: number; height: number };
  reducedMotion?: boolean;
  evaluateExpression?: string;
  timeoutMs?: number;
}

export interface BrowserVerificationResult {
  passed: boolean;
  executionMode: 'real-browser' | 'unknown';
  unsupportedEnvironment: boolean;
  browserPath?: string;
  title?: string;
  consoleErrors: string[];
  pageErrors: string[];
  evaluatedResult?: unknown;
  reason: string;
}

export function findLocalChromiumExecutable(): string | null {
  const candidates = [
    process.env.DEVBRIDGE_BROWSER_EXECUTABLE,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function allocateFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Port allocation failed')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

class SimpleCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  public readonly consoleErrors: string[] = [];
  public readonly pageErrors: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const data = JSON.parse(String(event.data));
      if (data.id && this.pending.has(data.id)) {
        const handler = this.pending.get(data.id)!;
        this.pending.delete(data.id);
        if (data.error) {
          handler.reject(new Error(data.error.message || 'CDP error'));
        } else {
          handler.resolve(data.result);
        }
        return;
      }
      if (data.method === 'Runtime.exceptionThrown') {
        const msg = data.params?.exceptionDetails?.text || 'Uncaught exception';
        this.pageErrors.push(msg);
      } else if (data.method === 'Runtime.consoleAPICalled' && data.params?.type === 'error') {
        const args = Array.isArray(data.params?.args)
          ? data.params.args.map((a: any) => a.value ?? a.description ?? '').join(' ')
          : '';
        this.consoleErrors.push(args || 'Console error');
      }
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket connection failed')), { once: true });
    });
    return new SimpleCdpClient(ws);
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return await new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Verifies a web page or SPA inside an actual local headless Chromium/Edge instance via CDP.
 * If no Chromium/Edge binary exists or headless startup is unavailable, returns unsupportedEnvironment: true
 * cleanly instead of faking browser verification.
 */
export async function verifyInRealBrowser(
  options: BrowserVerificationOptions
): Promise<BrowserVerificationResult> {
  const browserPath = findLocalChromiumExecutable();
  if (!browserPath) {
    return {
      passed: false,
      executionMode: 'unknown',
      unsupportedEnvironment: true,
      consoleErrors: [],
      pageErrors: [],
      reason: 'No local Chrome or Edge binary found for headless real-browser verification.'
    };
  }

  const port = await allocateFreePort();
  const profileDir = mkdtempSync(join(tmpdir(), 'devbridge-browser-'));
  let proc: ChildProcess | null = null;
  let client: SimpleCdpClient | null = null;
  const timeoutMs = options.timeoutMs ?? 15_000;

  try {
    const child = spawn(
      browserPath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        'about:blank'
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    proc = child;

    const deadline = Date.now() + timeoutMs;
    let targetWsUrl: string | null = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (pageTarget?.webSocketDebuggerUrl) {
            targetWsUrl = pageTarget.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {
        // Wait for DevTools JSON
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    if (!targetWsUrl) {
      return {
        passed: false,
        executionMode: 'unknown',
        unsupportedEnvironment: true,
        browserPath,
        consoleErrors: [],
        pageErrors: [],
        reason: 'Headless browser started but DevTools target was unavailable in this environment.'
      };
    }

    client = await SimpleCdpClient.connect(targetWsUrl);
    await client.send('Page.enable');
    await client.send('Runtime.enable');

    if (options.viewport) {
      await client.send('Emulation.setDeviceMetricsOverride', {
        width: options.viewport.width,
        height: options.viewport.height,
        deviceScaleFactor: 1,
        mobile: options.viewport.width < 600
      });
    }

    if (options.reducedMotion) {
      await client.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
      });
    }

    await client.send('Page.navigate', { url: options.url });
    // Wait until document readyState === 'complete'
    const loadDeadline = Date.now() + timeoutMs;
    while (Date.now() < loadDeadline) {
      const readyEval = await client.send('Runtime.evaluate', {
        expression: 'document.readyState',
        returnByValue: true
      });
      if (readyEval?.result?.value === 'complete') break;
      await new Promise((r) => setTimeout(r, 60));
    }

    const titleEval = await client.send('Runtime.evaluate', {
      expression: 'document.title',
      returnByValue: true
    });
    const title = String(titleEval?.result?.value ?? '');

    let evaluatedResult: unknown = undefined;
    if (options.evaluateExpression) {
      const evalRes = await client.send('Runtime.evaluate', {
        expression: options.evaluateExpression,
        awaitPromise: true,
        returnByValue: true
      });
      if (evalRes?.exceptionDetails) {
        return {
          passed: false,
          executionMode: 'real-browser',
          unsupportedEnvironment: false,
          browserPath,
          title,
          consoleErrors: client.consoleErrors,
          pageErrors: [...client.pageErrors, evalRes.exceptionDetails.text || 'Evaluation threw exception'],
          reason: 'Browser evaluation script threw an exception.'
        };
      }
      evaluatedResult = evalRes?.result?.value;
    }

    const hasErrors = client.pageErrors.length > 0 || client.consoleErrors.length > 0;
    const evalFailed =
      evaluatedResult &&
      typeof evaluatedResult === 'object' &&
      (evaluatedResult as Record<string, unknown>).ok === false;

    return {
      passed: !hasErrors && !evalFailed,
      executionMode: 'real-browser',
      unsupportedEnvironment: false,
      browserPath,
      title,
      consoleErrors: client.consoleErrors,
      pageErrors: client.pageErrors,
      evaluatedResult,
      reason:
        !hasErrors && !evalFailed
          ? `Real headless browser check passed (${title || options.url}).`
          : `Real browser check detected errors: ${[...client.pageErrors, ...client.consoleErrors].join('; ') || JSON.stringify(evaluatedResult)}`
    };
  } finally {
    client?.close();
    if (proc && proc.exitCode === null) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
