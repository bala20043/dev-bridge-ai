import { ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface BrowserInteractionFlow {
  requirementId: string;
  kind: 'wishlist' | 'cart' | 'search' | 'general';
  keywords?: string[];
  requireRemove?: boolean;
}

export interface BrowserBehavioralCase {
  requirementId: string;
  id: string;
  passed: boolean;
  detail: string;
  observedOutput?: string;
}

export interface BrowserVerificationOptions {
  url: string;
  viewport?: { width: number; height: number };
  responsiveViewports?: Array<{ width: number; height: number }>;
  reducedMotion?: boolean;
  checkKeyboardAccessibility?: boolean;
  requiredTextPatterns?: string[];
  interactionFlows?: BrowserInteractionFlow[];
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
  behavioralCases?: BrowserBehavioralCase[];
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

    const builtInGaps: string[] = [];
    if (options.responsiveViewports && options.responsiveViewports.length > 0) {
      for (const vp of options.responsiveViewports) {
        await client.send('Emulation.setDeviceMetricsOverride', {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: 1,
          mobile: vp.width < 600
        });
        const vpEval = await client.send('Runtime.evaluate', {
          expression: `(() => ({ overflowX: document.documentElement.scrollWidth > window.innerWidth, textLen: (document.body?.innerText || '').trim().length }))()`,
          returnByValue: true
        });
        const val = vpEval?.result?.value as { overflowX?: boolean; textLen?: number } | undefined;
        if (!val || val.textLen === 0) {
          builtInGaps.push(`Empty rendered UI body at ${vp.width}x${vp.height}`);
        } else if (val.overflowX) {
          builtInGaps.push(`Horizontal overflow detected at ${vp.width}x${vp.height}`);
        }
      }
    }

    if (options.checkKeyboardAccessibility) {
      const a11yEval = await client.send('Runtime.evaluate', {
        expression: `(() => {
          const focusables = Array.from(document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])'))
            .filter(el => !el.disabled && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden');
          const unlabelledInteractive = Array.from(document.querySelectorAll('button,a[href]')).filter(el => {
            const label = (el.textContent || '').trim() || el.getAttribute('aria-label') || el.getAttribute('title') || '';
            return label.length === 0;
          }).length;
          let focusWorked = false;
          if (focusables.length > 0 && typeof focusables[0].focus === 'function') {
            focusables[0].focus();
            focusWorked = document.activeElement === focusables[0];
          }
          let reducedMotionCss = false;
          try {
            for (const sheet of Array.from(document.styleSheets)) {
              for (const rule of Array.from(sheet.cssRules || [])) {
                if (rule.media && /prefers-reduced-motion/i.test(rule.media.mediaText || '')) {
                  reducedMotionCss = true;
                }
              }
            }
          } catch {}
          return {
            focusableCount: focusables.length,
            unlabelledInteractive,
            focusWorked,
            reducedMotionCss
          };
        })()`,
        returnByValue: true
      });
      const a11yVal = a11yEval?.result?.value as
        | { focusableCount: number; unlabelledInteractive: number; focusWorked: boolean; reducedMotionCss: boolean }
        | undefined;
      if (!a11yVal || a11yVal.focusableCount === 0 || !a11yVal.focusWorked) {
        builtInGaps.push('No keyboard-focusable interactive controls responded to focus() in DOM.');
      }
      if (a11yVal && a11yVal.unlabelledInteractive > 0) {
        builtInGaps.push(`${a11yVal.unlabelledInteractive} interactive button/link(s) missing accessible text/aria-label.`);
      }
      if (options.reducedMotion && a11yVal && !a11yVal.reducedMotionCss) {
        const emulCheck = await client.send('Runtime.evaluate', {
          expression: `window.matchMedia('(prefers-reduced-motion: reduce)').matches`,
          returnByValue: true
        });
        if (!emulCheck?.result?.value) {
          builtInGaps.push('Reduced-motion media query/emulation check failed.');
        }
      }
    }

    if (options.requiredTextPatterns && options.requiredTextPatterns.length > 0) {
      const bodyTextRes = await client.send('Runtime.evaluate', {
        expression: `(document.body?.innerText || '') + '\\n' + (document.body?.innerHTML || '')`,
        returnByValue: true
      });
      const hay = String(bodyTextRes?.result?.value ?? '');
      for (const pat of options.requiredTextPatterns) {
        const re = new RegExp(pat, 'i');
        if (!re.test(hay)) {
          builtInGaps.push(`Rendered DOM did not match expected pattern: ${pat}`);
        }
      }
    }

    const dispatchKey = async (keyName: 'Enter' | 'Space' | 'Tab') => {
      const codeMap = {
        Enter: { code: 'Enter', key: 'Enter', keyCode: 13, text: '\r' },
        Space: { code: 'Space', key: ' ', keyCode: 32, text: ' ' },
        Tab: { code: 'Tab', key: 'Tab', keyCode: 9, text: '' }
      } as const;
      const spec = codeMap[keyName];
      await client!.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
        ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {})
      });
      await client!.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode
      });
      await new Promise((r) => setTimeout(r, 90));
    };

    const behavioralCases: BrowserBehavioralCase[] = [];
    if (options.interactionFlows && options.interactionFlows.length > 0) {
      for (const flow of options.interactionFlows) {
        if (flow.kind === 'wishlist') {
          const locateRes = await client.send('Runtime.evaluate', {
            expression: `(() => {
              const interactive = Array.from(document.querySelectorAll('button,[role="button"],a[href],input[type="button"],input[type="submit"]'))
                .filter(el => !el.disabled && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden');
              const labels = interactive.map(el => ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).trim());
              const saveIdx = interactive.findIndex(el => {
                const hay = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('data-action') || '') + ' ' + (el.id || '') + ' ' + (el.className || '')).toLowerCase();
                return /(wishlist|favorite|fav|save)/i.test(hay) && !/(remove|delete|clear)/i.test(hay);
              });
              if (saveIdx === -1) {
                return { ok: false, labels };
              }
              const target = interactive[saveIdx];
              target.setAttribute('data-devbridge-target', 'wishlist-save');
              target.focus();
              const focused = document.activeElement === target;
              const container = document.querySelector('[data-wishlist],#wishlist,.wishlist,[aria-label*="wishlist" i],[aria-label*="favorite" i],[data-favorites],#favorites,.favorites');
              const beforeDom = document.body ? document.body.innerText.trim() : '';
              const beforeList = container ? container.innerText.trim() : '';
              const beforeStore = JSON.stringify(localStorage);
              return { ok: true, focused, label: labels[saveIdx] || '', beforeDom, beforeList, beforeStore, hasContainer: Boolean(container) };
            })()`,
            returnByValue: true
          });
          const locVal = locateRes?.result?.value as any;
          if (!locVal || !locVal.ok) {
            const detail = `No wishlist/favorite save control found on page (visible controls: ${(locVal?.labels || []).join(', ') || 'none'}).`;
            builtInGaps.push(detail);
            behavioralCases.push({ requirementId: flow.requirementId, id: 'keyboard_wishlist_save', passed: false, detail });
            continue;
          }
          if (!locVal.focused) {
            const detail = 'Wishlist save control is not keyboard-focusable.';
            builtInGaps.push(detail);
            behavioralCases.push({ requirementId: flow.requirementId, id: 'keyboard_wishlist_save', passed: false, detail });
            continue;
          }

          await dispatchKey('Enter');
          let afterSaveEval = await client.send('Runtime.evaluate', {
            expression: `(() => {
              const container = document.querySelector('[data-wishlist],#wishlist,.wishlist,[aria-label*="wishlist" i],[aria-label*="favorite" i],[data-favorites],#favorites,.favorites');
              const target = document.querySelector('[data-devbridge-target="wishlist-save"]');
              const afterDom = document.body ? document.body.innerText.trim() : '';
              const afterList = container ? container.innerText.trim() : '';
              const afterPressed = target ? target.getAttribute('aria-pressed') : null;
              const afterLabel = target ? ((target.textContent || '') + ' ' + (target.getAttribute('aria-label') || '')).trim() : '';
              const afterStore = JSON.stringify(localStorage);
              return { afterDom, afterList, afterPressed, afterLabel, afterStore, childCount: container ? container.children.length : 0 };
            })()`,
            returnByValue: true
          });
          let savedState = afterSaveEval?.result?.value as any;
          let changedOnSave =
            savedState &&
            (savedState.afterDom !== locVal.beforeDom ||
              savedState.afterList !== locVal.beforeList ||
              savedState.afterPressed === 'true' ||
              savedState.afterLabel !== locVal.label ||
              savedState.afterStore !== locVal.beforeStore);
          if (!changedOnSave) {
            await dispatchKey('Space');
            afterSaveEval = await client.send('Runtime.evaluate', {
              expression: `(() => {
                const container = document.querySelector('[data-wishlist],#wishlist,.wishlist,[aria-label*="wishlist" i],[aria-label*="favorite" i],[data-favorites],#favorites,.favorites');
                const target = document.querySelector('[data-devbridge-target="wishlist-save"]');
                const afterDom = document.body ? document.body.innerText.trim() : '';
                const afterList = container ? container.innerText.trim() : '';
                const afterPressed = target ? target.getAttribute('aria-pressed') : null;
                const afterLabel = target ? ((target.textContent || '') + ' ' + (target.getAttribute('aria-label') || '')).trim() : '';
                const afterStore = JSON.stringify(localStorage);
                return { afterDom, afterList, afterPressed, afterLabel, afterStore, childCount: container ? container.children.length : 0 };
              })()`,
              returnByValue: true
            });
            savedState = afterSaveEval?.result?.value as any;
            changedOnSave =
              savedState &&
              (savedState.afterDom !== locVal.beforeDom ||
                savedState.afterList !== locVal.beforeList ||
                savedState.afterPressed === 'true' ||
                savedState.afterLabel !== locVal.label ||
                savedState.afterStore !== locVal.beforeStore);
          }

          if (!changedOnSave) {
            const detail = 'Activating wishlist control with keyboard produced no visible favorite/state change.';
            builtInGaps.push(detail);
            behavioralCases.push({ requirementId: flow.requirementId, id: 'keyboard_wishlist_save', passed: false, detail });
            continue;
          }
          behavioralCases.push({
            requirementId: flow.requirementId,
            id: 'keyboard_wishlist_save',
            passed: true,
            detail: `Keyboard activation on "${locVal.label}" saved favorite and updated visible UI.`,
            observedOutput: savedState.afterList || savedState.afterDom.slice(0, 120)
          });

          if (flow.requireRemove) {
            const removeLocate = await client.send('Runtime.evaluate', {
              expression: `(() => {
                const interactive = Array.from(document.querySelectorAll('button,[role="button"],a[href]'))
                  .filter(el => !el.disabled && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden');
                const remBtn = interactive.find(el => {
                  const hay = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('data-action') || '')).toLowerCase();
                  return /(remove|unsave|delete|unfavorite)/i.test(hay);
                }) || document.querySelector('[data-devbridge-target="wishlist-save"]');
                if (!remBtn) return { ok: false };
                remBtn.focus();
                return { ok: document.activeElement === remBtn, label: (remBtn.textContent || remBtn.getAttribute('aria-label') || '').trim() };
              })()`,
              returnByValue: true
            });
            const remLocVal = removeLocate?.result?.value as any;
            if (!remLocVal || !remLocVal.ok) {
              const detail = 'No keyboard-focusable control found to remove saved wishlist favorite.';
              builtInGaps.push(detail);
              behavioralCases.push({ requirementId: flow.requirementId, id: 'keyboard_wishlist_remove', passed: false, detail });
              continue;
            }
            await dispatchKey('Enter');
            const afterRemEval = await client.send('Runtime.evaluate', {
              expression: `(() => {
                const container = document.querySelector('[data-wishlist],#wishlist,.wishlist,[aria-label*="wishlist" i],[aria-label*="favorite" i],[data-favorites],#favorites,.favorites');
                const target = document.querySelector('[data-devbridge-target="wishlist-save"]');
                return {
                  afterDom: document.body ? document.body.innerText.trim() : '',
                  afterList: container ? container.innerText.trim() : '',
                  afterPressed: target ? target.getAttribute('aria-pressed') : null,
                  afterStore: JSON.stringify(localStorage)
                };
              })()`,
              returnByValue: true
            });
            const remState = afterRemEval?.result?.value as any;
            const changedOnRemove =
              remState &&
              (remState.afterDom !== savedState.afterDom ||
                remState.afterList !== savedState.afterList ||
                (savedState.afterPressed === 'true' && remState.afterPressed !== 'true') ||
                remState.afterStore !== savedState.afterStore);
            if (!changedOnRemove) {
              const detail = 'Keyboard removal of saved favorite produced no visible DOM removal.';
              builtInGaps.push(detail);
              behavioralCases.push({ requirementId: flow.requirementId, id: 'keyboard_wishlist_remove', passed: false, detail });
              continue;
            }
            behavioralCases.push({
              requirementId: flow.requirementId,
              id: 'keyboard_wishlist_remove',
              passed: true,
              detail: `Keyboard removal on "${remLocVal.label}" removed saved favorite from UI.`,
              observedOutput: remState.afterList || remState.afterDom.slice(0, 120)
            });
          }
        } else {
          // Search, Cart, or General UI flow: require page DOM/controls relevant to requested flow keywords
          const kws = (flow.keywords ?? []).map((k) => k.toLowerCase());
          const domMatchRes = await client.send('Runtime.evaluate', {
            expression: `(() => {
              const text = ((document.body?.innerText || '') + ' ' + Array.from(document.querySelectorAll('button,a,input,label,[aria-label]')).map(e => (e.textContent||'')+' '+(e.getAttribute('aria-label')||'')+' '+(e.getAttribute('placeholder')||'')).join(' ')).toLowerCase();
              return { text };
            })()`,
            returnByValue: true
          });
          const hay = String(domMatchRes?.result?.value?.text ?? '');
          const matchedKws = kws.filter((k) => hay.includes(k));
          if (kws.length > 0 && matchedKws.length === 0) {
            const detail = `Rendered UI lacks controls or visible content matching requested behavior (${kws.slice(0, 4).join(', ')}).`;
            builtInGaps.push(detail);
            behavioralCases.push({ requirementId: flow.requirementId, id: `ui_${flow.kind}_check`, passed: false, detail });
          } else {
            behavioralCases.push({
              requirementId: flow.requirementId,
              id: `ui_${flow.kind}_check`,
              passed: true,
              detail: `Verified rendered UI controls for ${flow.kind} (${matchedKws.join(', ') || 'interactive controls'}).`
            });
          }
        }
      }
    }

    const hasErrors = client.pageErrors.length > 0 || client.consoleErrors.length > 0;
    const evalFailed =
      evaluatedResult &&
      typeof evaluatedResult === 'object' &&
      (evaluatedResult as Record<string, unknown>).ok === false;
    const allFailedReasons = [
      ...client.pageErrors,
      ...client.consoleErrors,
      ...builtInGaps,
      ...(evalFailed ? [JSON.stringify(evaluatedResult)] : [])
    ];

    return {
      passed: !hasErrors && !evalFailed && builtInGaps.length === 0,
      executionMode: 'real-browser',
      unsupportedEnvironment: false,
      browserPath,
      title,
      consoleErrors: client.consoleErrors,
      pageErrors: client.pageErrors,
      evaluatedResult,
      behavioralCases,
      reason:
        allFailedReasons.length === 0
          ? `Real headless browser check passed (${title || options.url}).`
          : `Real browser check failed: ${allFailedReasons.join('; ')}`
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
