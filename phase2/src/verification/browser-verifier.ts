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
  caseInsensitive?: boolean;
  requirementText?: string;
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
        } else if (flow.kind === 'search') {
          const setupRes = await client.send('Runtime.evaluate', {
            expression: `(() => {
              const isVisible = (el) => {
                if (!el || !el.isConnected) return false;
                if (el.hidden) return false;
                const s = getComputedStyle(el);
                if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
                return el.getClientRects().length > 0;
              };
              const normalize = (t) => String(t || '').replace(/\\s+/g, ' ').trim();
              const selectors = [
                'input[type="search"]',
                'input[aria-label*="search" i]',
                'input[placeholder*="search" i]',
                'input[name*="search" i]',
                'input[id*="search" i]',
                'input[type="text"]',
                'input:not([type])'
              ];
              let searchInput = null;
              for (const sel of selectors) {
                const candidate = Array.from(document.querySelectorAll(sel)).find((el) => isVisible(el) && !el.disabled);
                if (candidate) { searchInput = candidate; break; }
              }
              if (!searchInput) return { ok: false, reason: 'Rendered UI lacks a visible interactive search input.' };
              searchInput.setAttribute('data-db-search-input', '1');

              // Collect candidate catalog item nodes cleanly without fixture-specific selectors.
              const getItemNodes = () => {
                const preferred = Array.from(
                  document.querySelectorAll(
                    'ul li, ol li, tbody tr, article, [data-product], [data-item], [data-testid*="product" i], [data-testid*="item" i], [data-testid*="card" i], [class*="product" i], [class*="card" i], [class*="item" i]'
                  )
                ).filter((el) => el !== searchInput && !el.contains(searchInput));
                const leafPreferred = preferred.filter((el) => !preferred.some((other) => other !== el && el.contains(other)));
                if (leafPreferred.length >= 2) return leafPreferred;

                const containers = Array.from(
                  document.querySelectorAll('[id*="list" i], [id*="catalog" i], [id*="product" i], [id*="grid" i], [id*="result" i], ul, ol, tbody, main, section')
                );
                for (const c of containers) {
                  const children = Array.from(c.children).filter(
                    (el) => el !== searchInput && !el.contains(searchInput) && normalize(el.innerText || el.textContent).length > 0
                  );
                  if (children.length >= 2) return children;
                }
                return leafPreferred;
              };

              const nodes = getItemNodes();
              nodes.forEach((el, idx) => el.setAttribute('data-db-search-item', String(idx)));
              const initialItems = nodes
                .map((el, idx) => ({ idx, text: normalize(el.innerText || el.textContent), visible: isVisible(el) }))
                .filter((x) => x.visible && x.text.length > 0 && x.text.length < 240);

              if (initialItems.length < 2) {
                return { ok: false, reason: 'Search UI requires at least 2 visible catalog/list items to verify filtering behavior.' };
              }

              // Derive a distinguishing search term from an initial visible item that excludes at least one other item.
              let query = '';
              let expectedMatchCount = 0;
              let expectedHideCount = 0;
              const stopTokens = new Set(['add', 'cart', 'buy', 'view', 'item', 'items', 'price', 'details', 'remove', 'edit']);
              outer: for (const item of initialItems) {
                const rawTokens = item.text.split(/[^A-Za-z0-9_-]+/).filter((t) => t.length >= 2 && !stopTokens.has(t.toLowerCase()));
                for (const tok of rawTokens) {
                  const low = tok.toLowerCase();
                  const matches = initialItems.filter((it) => it.text.toLowerCase().includes(low));
                  const nonMatches = initialItems.filter((it) => !it.text.toLowerCase().includes(low));
                  if (matches.length >= 1 && nonMatches.length >= 1) {
                    const flipped = tok.split('').map((c, idx) => (idx % 2 === 0 ? c.toUpperCase() : c.toLowerCase())).join('');
                    const diffCase = flipped !== tok ? flipped : tok.toLowerCase() !== tok ? tok.toLowerCase() : tok.toUpperCase();
                    query = ${flow.caseInsensitive ? 'diffCase' : 'tok'};
                    expectedMatchCount = matches.length;
                    expectedHideCount = nonMatches.length;
                    break outer;
                  }
                }
              }
              if (!query) {
                return { ok: false, reason: 'Could not derive a distinguishing query across visible search items.' };
              }
              searchInput.focus();
              return {
                ok: true,
                query,
                initialCount: initialItems.length,
                initialTexts: initialItems.map((i) => i.text),
                expectedMatchCount,
                expectedHideCount
              };
            })()`,
            returnByValue: true
          });

          const setup = setupRes?.result?.value as {
            ok: boolean;
            reason?: string;
            query?: string;
            initialCount?: number;
            expectedMatchCount?: number;
            expectedHideCount?: number;
          };
          if (!setup?.ok || !setup.query) {
            const detail = setup?.reason || 'Rendered UI could not establish searchable items for behavior verification.';
            builtInGaps.push(detail);
            behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_search_filter', passed: false, detail });
          } else {
            const setSearchValue = async (val: string) => {
              await client!.send('Runtime.evaluate', {
                expression: `(() => {
                  const input = document.querySelector('[data-db-search-input="1"]');
                  if (!input) return false;
                  const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
                  if (desc && desc.set) desc.set.call(input, ${JSON.stringify(val)});
                  else input.value = ${JSON.stringify(val)};
                  input.dispatchEvent(new Event('input', { bubbles: true }));
                  input.dispatchEvent(new Event('change', { bubbles: true }));
                  return true;
                })()`,
                returnByValue: true
              });
              await dispatchKey('Enter');
              await new Promise((r) => setTimeout(r, 80));
              const stateRes = await client!.send('Runtime.evaluate', {
                expression: `(() => {
                  const isVisible = (el) => {
                    if (!el || !el.isConnected) return false;
                    if (el.hidden) return false;
                    const s = getComputedStyle(el);
                    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
                    return el.getClientRects().length > 0;
                  };
                  const q = ${JSON.stringify(val.toLowerCase())};
                  const items = Array.from(document.querySelectorAll('[data-db-search-item]'));
                  // Also check live items in container in case DOM re-renders nodes cleanly.
                  let visibleTexts = items.filter(isVisible).map((el) => String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
                  if (items.length > 0 && items.every((el) => !el.isConnected)) {
                    const live = Array.from(document.querySelectorAll('ul li, ol li, tbody tr, article, [class*="product" i], [class*="card" i], [class*="item" i]'));
                    const leaves = live.filter((el) => !live.some((o) => o !== el && el.contains(o)));
                    visibleTexts = leaves.filter(isVisible).map((el) => String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
                  }
                  const matchingVisible = q ? visibleTexts.filter((t) => t.toLowerCase().includes(q)) : visibleTexts;
                  const nonMatchingVisible = q ? visibleTexts.filter((t) => !t.toLowerCase().includes(q)) : [];
                  return { visibleCount: visibleTexts.length, matchingVisible, nonMatchingVisible };
                })()`,
                returnByValue: true
              });
              return stateRes?.result?.value as {
                visibleCount: number;
                matchingVisible: string[];
                nonMatchingVisible: string[];
              };
            };

            const matchState = await setSearchValue(setup.query);
            const noMatchQuery = '__devbridge_no_match_probe_991__';
            const noMatchState = await setSearchValue(noMatchQuery);
            const clearedState = await setSearchValue('');

            const filterOk =
              matchState &&
              matchState.matchingVisible.length >= 1 &&
              matchState.nonMatchingVisible.length === 0 &&
              matchState.visibleCount < (setup.initialCount ?? 0);
            const noMatchOk =
              noMatchState &&
              noMatchState.visibleCount < (setup.initialCount ?? 0) &&
              noMatchState.matchingVisible.length === 0;
            const clearOk =
              clearedState &&
              clearedState.visibleCount >= (setup.initialCount ?? 0);

            if (!filterOk) {
              const detail = `Search query "${setup.query}" failed to keep matching item(s) visible while hiding non-matching item(s) (visible=${matchState?.visibleCount ?? 0}/${setup.initialCount ?? 0}, nonMatchingVisible=${matchState?.nonMatchingVisible?.length ?? 0}).`;
              builtInGaps.push(detail);
              behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_search_filter', passed: false, detail });
            } else if (!noMatchOk) {
              const detail = `Non-matching search query "${noMatchQuery}" did not hide catalog items (visible=${noMatchState?.visibleCount ?? 0}).`;
              builtInGaps.push(detail);
              behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_search_filter', passed: false, detail });
            } else {
              behavioralCases.push({
                requirementId: flow.requirementId,
                id: 'browser_search_filter',
                passed: true,
                detail: `Verified browser search filtering with query "${setup.query}" (matched=${matchState.matchingVisible.length}, hid non-matches, excluded unknown query).`
              });
            }

            if (!clearOk) {
              const detail = `Clearing search input did not restore initial visible items (restored=${clearedState?.visibleCount ?? 0}, expected>=${setup.initialCount ?? 0}).`;
              builtInGaps.push(detail);
              behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_search_clear', passed: false, detail });
            } else {
              behavioralCases.push({
                requirementId: flow.requirementId,
                id: 'browser_search_clear',
                passed: true,
                detail: `Verified clearing search input restored all ${clearedState.visibleCount} visible items.`
              });
            }
          }
        } else if (flow.kind === 'cart') {
          const reqTxt = String(flow.requirementText ?? (flow.keywords ?? []).join(' '));
          const fromToMatch = /\bfrom\s+(\d+)\s+to\s+(\d+)\b/i.exec(reqTxt);
          const toOnlyMatch = !fromToMatch
            ? /\b(?:increase[sd]?|increment[sd]?|change[sd]?|update[sd]?|set[s]?)\b[^.;]{0,40}\bto\s+(\d+)\b/i.exec(reqTxt)
            : null;
          const byDeltaMatch = !fromToMatch && !toOnlyMatch
            ? /\b(?:increase[sd]?|increment[sd]?|add)\b[^.;]{0,30}\bby\s+(\d+)\b/i.exec(reqTxt)
            : null;
          const expectedFrom = fromToMatch ? Number(fromToMatch[1]) : null;
          const expectedTo = fromToMatch ? Number(fromToMatch[2]) : toOnlyMatch ? Number(toOnlyMatch[1]) : null;
          const expectedDelta = fromToMatch
            ? Number(fromToMatch[2]) - Number(fromToMatch[1])
            : byDeltaMatch
              ? Number(byDeltaMatch[1])
              : null;
          const itemPhraseMatch = /\badd\s+([A-Za-z0-9][A-Za-z0-9 _-]{0,32}?)\s+to\s+(?:the\s+)?(?:cart|bag|basket)\b/i.exec(reqTxt);
          const rawTargetItem = itemPhraseMatch ? itemPhraseMatch[1].trim() : '';
          const genericItemStop = new Set(['a', 'an', 'the', 'one', 'it', 'item', 'items', 'product', 'products', 'this', 'that']);
          const targetItemLabel =
            rawTargetItem && !genericItemStop.has(rawTargetItem.toLowerCase()) ? rawTargetItem : '';

          const cartBeforeRes = await client.send('Runtime.evaluate', {
            expression: `(() => {
              const targetItemLabel = ${JSON.stringify(targetItemLabel)};
              const isVisible = (el) => {
                if (!el || !el.isConnected) return false;
                if (el.hidden) return false;
                const s = getComputedStyle(el);
                if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
                return el.getClientRects().length > 0;
              };
              const normalize = (t) => String(t || '').replace(/\\s+/g, ' ').trim();
              const IGNORED_SELECTOR = '[role="alert"], [role="status"], [aria-live], .error, .alert, .status, .notice, .warning, .toast, .message, [data-error], [data-status], [id*="status" i], [id*="error" i], [id*="alert" i], [id*="toast" i], [id*="timer" i], [id*="countdown" i], [class*="error" i], [class*="alert" i], [class*="status" i], [class*="timer" i], [class*="countdown" i], [class*="retry" i], [id*="price" i], [class*="price" i], [id*="total" i], [class*="total" i], [id*="subtotal" i], [class*="subtotal" i], [id*="shipping" i], [class*="shipping" i], [id*="tax" i], [class*="tax" i], [id*="discount" i], [class*="discount" i]';
              const isIgnoredEl = (el) => {
                if (!el || el.nodeType !== 1) return true;
                const tag = el.tagName.toLowerCase();
                if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return true;
                if (el.matches(IGNORED_SELECTOR) || el.closest(IGNORED_SELECTOR)) return true;
                return false;
              };
              const hasNonQtyText = (text) => {
                if (!text) return false;
                if (/[\\$£€₹]|\\b\\d+\\.\\d{2}\\b/.test(text)) return true;
                if (/\\b(?:price|cost|total|subtotal|tax|shipping|discount|fee|savings|amount|usd|inr|eur)\\b/i.test(text)) return true;
                if (/\\b\\d+\\s*(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\\b/i.test(text)) return true;
                if (/\\b(?:cannot|failed|error|unable|try\\s+again|retry|wait|invalid|out\\s+of\\s+stock|sold\\s+out)\\b/i.test(text)) return true;
                return false;
              };
              const parseExplicitQtyFromText = (rawText) => {
                const t = normalize(rawText);
                if (!t || hasNonQtyText(t)) return null;
                let m = /^(\\d{1,5})$/.exec(t);
                if (m) return Number(m[1]);
                m = /^(?:cart\\s*)?(?:quantity|qty|count|items?(?:\\s+in\\s+cart)?)\\s*[:=#-]?\\s*(\\d{1,5})$/i.exec(t);
                if (m) return Number(m[1]);
                m = /^(\\d{1,5})\\s+items?(?:\\s+in\\s+(?:cart|bag|basket))?$/i.exec(t);
                if (m) return Number(m[1]);
                return null;
              };
              const parsePerItemQty = (rawText, rowEl) => {
                const numInput = rowEl.querySelector('input[type="number"]');
                if (numInput && /^\\d+$/.test(String(numInput.value || ''))) {
                  return Number(numInput.value);
                }
                const t = normalize(rawText);
                const qtyLabel = /\\b(?:qty|quantity)\\s*[:=#-]?\\s*(\\d{1,5})\\b/i.exec(t);
                if (qtyLabel) return Number(qtyLabel[1]);
                const xMult = /(?:\\bx\\s*(\\d{1,5})\\b|\\b(\\d{1,5})\\s*[×x]\\s*(?=[A-Za-z]))/i.exec(t);
                if (xMult) return Number(xMult[1] || xMult[2]);
                return 1;
              };

              const addButtons = Array.from(document.querySelectorAll('button, [role="button"], a[href]')).filter((el) => {
                if (!isVisible(el) || el.disabled) return false;
                const label = normalize((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || ''));
                if (/view\\s+cart|go\\s+to\\s+cart|checkout|remove|delete|clear/i.test(label)) return false;
                return /\\b(?:add(?:\\s+to\\s+(?:cart|bag|basket))?|buy\\s+now)\\b|\\+\\s*cart|^add$/i.test(label);
              });
              if (addButtons.length === 0) {
                return { ok: false, unverified: false, reason: 'Rendered UI lacks an accessible Add-to-cart button.' };
              }
              let targetBtn = addButtons[0];
              if (targetItemLabel) {
                const lowTarget = targetItemLabel.toLowerCase();
                const matchingBtns = addButtons.filter((btn) => {
                  const lbl = normalize((btn.textContent || '') + ' ' + (btn.getAttribute('aria-label') || '')).toLowerCase();
                  const card = btn.closest('li, tr, article, [class*="product" i], [class*="card" i], [class*="item" i]');
                  const cardTxt = card ? normalize(card.textContent || '').toLowerCase() : '';
                  return lbl.includes(lowTarget) || cardTxt.includes(lowTarget);
                });
                if (matchingBtns.length === 1) {
                  targetBtn = matchingBtns[0];
                } else if (matchingBtns.length > 1) {
                  return { ok: false, unverified: true, reason: 'UNVERIFIED: Multiple Add controls matched target item "' + targetItemLabel + '".' };
                } else if (addButtons.length > 1) {
                  return { ok: false, unverified: true, reason: 'UNVERIFIED: Could not uniquely identify Add control for "' + targetItemLabel + '".' };
                }
              } else if (addButtons.length > 1) {
                targetBtn = addButtons[0];
              }
              targetBtn.setAttribute('data-db-cart-add', '1');

              const readCartSnapshot = () => {
                const statusNodes = Array.from(document.querySelectorAll('[role="alert"], [role="status"], [aria-live]')).filter(isVisible);
                const statusText = normalize(statusNodes.map((n) => n.innerText || n.textContent || '').join(' | '));
                const btnDisabled = Boolean(targetBtn.disabled || targetBtn.getAttribute('aria-busy') === 'true' || targetBtn.getAttribute('aria-disabled') === 'true');
                const pendingStatus = /\\b(?:adding|loading|pending|saving|updating|processing)\\b/i.test(statusText);

                // Tier 1: Explicit single cart quantity/count/badge leaf elements (no parent+child double count).
                const qtyCandidates = Array.from(
                  document.querySelectorAll(
                    '[id="qty"], [id="cart-qty"], [id="cart-count"], [id="cartCount"], [id="quantity"], [data-testid*="cart-count" i], [data-testid*="cart-qty" i], [data-testid*="qty" i], [data-cart-count], [data-cart-qty], [aria-label*="cart quantity" i], [aria-label*="cart count" i], [aria-label*="items in cart" i], [id*="qty" i], [class*="qty" i], [id*="quantity" i], [class*="quantity" i], [id*="cart-count" i], [class*="cart-count" i], [id*="cart-badge" i], [class*="cart-badge" i], [class*="badge" i]'
                  )
                ).filter((el) => isVisible(el) && el !== targetBtn && !el.contains(targetBtn) && !isIgnoredEl(el));
                const leafQtyCandidates = qtyCandidates.filter((el) => !qtyCandidates.some((other) => other !== el && el.contains(other)));

                const explicitValues = [];
                for (const el of leafQtyCandidates) {
                  const isBadge = /badge|count/i.test((el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : ''));
                  const inCartContext = isBadge || Boolean(el.closest('[id*="cart" i], [class*="cart" i], [id*="bag" i], [class*="bag" i], [id*="basket" i], [class*="basket" i], [data-testid*="cart" i], [aria-label*="cart" i]')) || /(?:cart|qty|quantity|count)/i.test((el.id || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.textContent || ''));
                  if (!inCartContext) continue;
                  const ariaVal = parseExplicitQtyFromText(el.getAttribute('aria-label') || '');
                  const textVal = parseExplicitQtyFromText(el.innerText || el.textContent || '');
                  const val = textVal !== null ? textVal : ariaVal;
                  if (val !== null) explicitValues.push({ val, text: normalize(el.innerText || el.textContent || ''), isCartScoped: Boolean(el.closest('[id*="cart" i], [class*="cart" i]')) });
                }

                // Tier 2: Structured cart line items strictly inside the outermost cart container.
                const allCartContainers = Array.from(
                  document.querySelectorAll('[id*="cart" i], [class*="cart" i], [data-testid*="cart" i], [aria-label*="cart" i], [id*="bag" i], [id*="basket" i]')
                ).filter((el) => isVisible(el) && el !== targetBtn && !el.contains(targetBtn) && !isIgnoredEl(el));
                const outerCartContainers = allCartContainers.filter((el) => !allCartContainers.some((other) => other !== el && other.contains(el)));

                const structuredItems = [];
                for (const container of outerCartContainers) {
                  const rows = Array.from(container.querySelectorAll('li, tbody tr, [data-cart-item], [data-testid*="cart-item" i], [class*="cart-item" i]'))
                    .filter((el) => isVisible(el) && !isIgnoredEl(el));
                  const leafRows = rows.filter((el) => !rows.some((other) => other !== el && el.contains(other)));
                  for (const row of leafRows) {
                    const rt = normalize(row.innerText || row.textContent || '');
                    if (!rt || /^(?:subtotal|total|tax|shipping|discount|empty|no items)\\b/i.test(rt)) continue;
                    structuredItems.push({ text: rt, qty: parsePerItemQty(rt, row) });
                  }
                }

                // Target-item quantity from structured cart rows when a specific item is named.
                if (targetItemLabel && structuredItems.length > 0) {
                  const lowTarget = targetItemLabel.toLowerCase();
                  const matchingItems = structuredItems.filter((it) => it.text.toLowerCase().includes(lowTarget));
                  const targetQty = matchingItems.reduce((sum, it) => sum + it.qty, 0);
                  return {
                    metricKind: 'item_qty',
                    value: targetQty,
                    uniqueItemCount: structuredItems.length,
                    totalItemQty: structuredItems.reduce((sum, it) => sum + it.qty, 0),
                    source: 'cart_item_row',
                    ambiguous: false,
                    statusText,
                    pending: btnDisabled || pendingStatus
                  };
                }

                if (explicitValues.length > 0) {
                  const distinct = Array.from(new Set(explicitValues.map((e) => e.val)));
                  if (distinct.length === 1) {
                    return {
                      metricKind: 'count',
                      value: distinct[0],
                      uniqueItemCount: structuredItems.length,
                      totalItemQty: structuredItems.reduce((sum, it) => sum + it.qty, 0),
                      source: 'explicit_qty_element',
                      ambiguous: false,
                      statusText,
                      pending: btnDisabled || pendingStatus
                    };
                  }
                  return {
                    metricKind: 'ambiguous',
                    value: null,
                    uniqueItemCount: structuredItems.length,
                    totalItemQty: structuredItems.reduce((sum, it) => sum + it.qty, 0),
                    source: 'explicit_qty_element',
                    ambiguous: true,
                    reason: 'Multiple conflicting cart quantity elements found: ' + distinct.join(', '),
                    statusText,
                    pending: btnDisabled || pendingStatus
                  };
                }

                if (structuredItems.length > 0) {
                  const totalQty = structuredItems.reduce((sum, it) => sum + it.qty, 0);
                  return {
                    metricKind: 'item_qty',
                    value: totalQty,
                    uniqueItemCount: structuredItems.length,
                    totalItemQty: totalQty,
                    source: 'cart_items',
                    ambiguous: false,
                    statusText,
                    pending: btnDisabled || pendingStatus
                  };
                }

                // Tier 3: Leaf visible phrase explicitly naming cart quantity/count (excluding status/error/price/timer).
                const phraseValues = [];
                const textLeaves = Array.from(document.querySelectorAll('p, span, div, strong, b, output, small, h2, h3, h4'))
                  .filter((el) => isVisible(el) && el !== targetBtn && !el.contains(targetBtn) && !isIgnoredEl(el) && el.children.length === 0);
                for (const el of textLeaves) {
                  const txt = normalize(el.innerText || el.textContent || '');
                  if (!txt || hasNonQtyText(txt)) continue;
                  const pm = /^(?:cart\\s*(?:quantity|qty|count|items?)|items?\\s+in\\s+(?:cart|bag|basket))\\s*[:=#-]?\\s*(\\d{1,5})$/i.exec(txt);
                  if (pm) phraseValues.push(Number(pm[1]));
                }
                const distinctPhrases = Array.from(new Set(phraseValues));
                if (distinctPhrases.length === 1) {
                  return {
                    metricKind: 'count',
                    value: distinctPhrases[0],
                    uniqueItemCount: 0,
                    totalItemQty: 0,
                    source: 'explicit_qty_phrase',
                    ambiguous: false,
                    statusText,
                    pending: btnDisabled || pendingStatus
                  };
                }
                if (distinctPhrases.length > 1) {
                  return {
                    metricKind: 'ambiguous',
                    value: null,
                    uniqueItemCount: 0,
                    totalItemQty: 0,
                    source: 'explicit_qty_phrase',
                    ambiguous: true,
                    reason: 'Multiple conflicting cart quantity phrases found: ' + distinctPhrases.join(', '),
                    statusText,
                    pending: btnDisabled || pendingStatus
                  };
                }

                return {
                  metricKind: 'none',
                  value: null,
                  uniqueItemCount: 0,
                  totalItemQty: 0,
                  source: 'none',
                  ambiguous: false,
                  reason: 'No unambiguous cart quantity badge, label, or cart item row found.',
                  statusText,
                  pending: btnDisabled || pendingStatus
                };
              };

              const before = readCartSnapshot();
              window.__dbReadCartSnapshot = readCartSnapshot;
              targetBtn.focus();
              return { ok: true, before };
            })()`,
            returnByValue: true
          });

          type CartSnapshot = {
            metricKind: 'count' | 'item_qty' | 'ambiguous' | 'none';
            value: number | null;
            uniqueItemCount: number;
            totalItemQty: number;
            source: string;
            ambiguous: boolean;
            reason?: string;
            statusText: string;
            pending: boolean;
          };

          const beforeState = cartBeforeRes?.result?.value as {
            ok: boolean;
            unverified?: boolean;
            reason?: string;
            before?: CartSnapshot;
          };
          if (!beforeState?.ok || !beforeState.before) {
            const detail = beforeState?.reason || 'Rendered UI lacks an interactive Add-to-cart control.';
            builtInGaps.push(detail);
            behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_cart_add', passed: false, detail });
          } else {
            const before = beforeState.before;
            // Activate the intended Add control ONCE (never send a second click while async updates may be pending).
            await dispatchKey('Enter');

            const readSnapshot = async (): Promise<CartSnapshot | null> => {
              const res = await client!.send('Runtime.evaluate', {
                expression: `window.__dbReadCartSnapshot ? window.__dbReadCartSnapshot() : null`,
                returnByValue: true
              });
              return (res?.result?.value ?? null) as CartSnapshot | null;
            };

            const maxWaitMs = Math.min(2500, Math.max(800, Math.floor((options.timeoutMs ?? 6000) / 4)));
            const pollIntervalMs = 60;
            const deadline = Date.now() + maxWaitMs;
            let after: CartSnapshot | null = null;
            // Observe the full bounded interval. A first update may be optimistic.
            const errorStatusRe = /\b(?:cannot|failed|error|unable|try\s+again|retry|invalid|out\s+of\s+stock|sold\s+out)\b/i;
            let rejection = '';
            let stableSince = 0;
            let previousState = '';
            while (true) {
              const remaining = deadline - Date.now();
              if (remaining > 0) await new Promise((r) => setTimeout(r, Math.min(remaining, pollIntervalMs)));
              after = await readSnapshot();
              if (!after) break;
              if (after.statusText !== before.statusText && errorStatusRe.test(after.statusText)) {
                rejection = after.statusText;
                break;
              }
              const state = JSON.stringify([after.metricKind, after.value, after.uniqueItemCount, after.pending, after.ambiguous]);
              if (state !== previousState) stableSince = Date.now();
              previousState = state;
              if (Date.now() >= deadline) break;
            }

            if (rejection) {
              const detail = 'Cart reported an error after Add: ' + rejection.slice(0, 240);
              builtInGaps.push(detail);
              behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_cart_add', passed: false, detail });
            } else if (after && !after.pending && !after.ambiguous && Date.now() - stableSince < 2 * pollIntervalMs) {
              const detail = 'UNVERIFIED: Cart state changed too close to the observation deadline.';
              builtInGaps.push(detail);
              behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_cart_add', passed: false, detail });
            } else if (!after || before.ambiguous || after.ambiguous) {
              const detail = `UNVERIFIED: ${after?.reason || before.reason || 'Could not read unambiguous cart state after activating Add control.'}`;
              builtInGaps.push(detail);
              behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_cart_add', passed: false, detail });
            } else if (after.metricKind === 'none' && !(before.metricKind === 'none' && after.uniqueItemCount > 0)) {
              const detail = `UNVERIFIED: ${after.reason || 'Could not determine an unambiguous cart quantity or item count.'}`;
              builtInGaps.push(detail);
              behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_cart_add', passed: false, detail });
            } else {
              const beforeVal = before.value ?? (before.metricKind === 'none' && after.metricKind === 'item_qty' ? 0 : null);
              const afterVal = after.value;
              const statusNote = after.statusText ? ` (status: "${after.statusText}")` : '';

              if (beforeVal === null || afterVal === null) {
                // Wait: transition from empty non-structured cart to single structured row with no prior qty element is handled above;
                // otherwise outcome cannot be determined reliably.
                const detail = `UNVERIFIED: Cart state lacked a comparable before/after quantity (before=${before.metricKind}:${String(before.value)}, after=${after.metricKind}:${String(after.value)})${statusNote}.`;
                builtInGaps.push(detail);
                behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_cart_add', passed: false, detail });
              } else if (after.pending) {
                const detail = `UNVERIFIED: Cart update remained pending after ${maxWaitMs}ms (before=${beforeVal}, after=${afterVal})${statusNote}.`;
                builtInGaps.push(detail);
                behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_cart_add', passed: false, detail });
              } else if (expectedFrom !== null && beforeVal !== expectedFrom) {
                const detail = `Cart starting quantity mismatch: expected ${expectedFrom}, observed ${beforeVal} -> ${afterVal}${statusNote}.`;
                builtInGaps.push(detail);
                behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_cart_add', passed: false, detail });
              } else if (expectedTo !== null && afterVal !== expectedTo) {
                const detail = `Cart quantity mismatch after single Add activation: expected ${expectedFrom ?? beforeVal} -> ${expectedTo}, observed ${beforeVal} -> ${afterVal}${statusNote}.`;
                builtInGaps.push(detail);
                behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_cart_add', passed: false, detail });
              } else if (expectedDelta !== null && afterVal !== beforeVal + expectedDelta) {
                const detail = `Cart quantity delta mismatch after single Add activation: expected +${expectedDelta} (${beforeVal} -> ${beforeVal + expectedDelta}), observed ${beforeVal} -> ${afterVal}${statusNote}.`;
                builtInGaps.push(detail);
                behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_cart_add', passed: false, detail });
              } else if (afterVal <= beforeVal) {
                const detail = `Activating Add control did not increase cart quantity (${beforeVal} -> ${afterVal})${statusNote}.`;
                builtInGaps.push(detail);
                behavioralCases.push({ requirementId: flow.requirementId, id: 'browser_cart_add', passed: false, detail });
              } else {
                behavioralCases.push({
                  requirementId: flow.requirementId,
                  id: 'browser_cart_add',
                  passed: true,
                  detail: `Verified Add control updated cart state (${after.source}: ${beforeVal} -> ${afterVal}${targetItemLabel ? ` for "${targetItemLabel}"` : ''}, cartItems ${before.uniqueItemCount} -> ${after.uniqueItemCount}).`
                });
              }
            }
          }
        } else {
          // General UI flow: validate requested behavior semantically; never pass on unrelated text/DOM mutations or static presence.
          const kws = (flow.keywords ?? []).map((k) => k.toLowerCase());
          const reqDesc = `${flow.requirementText ?? ''} ${kws.join(' ')}`.trim();
          const isThemeFlow = /\b(dark\s*mode|light\s*mode|theme\s*toggle|toggle\s*theme|color[\s-]*scheme|dark\s*theme|light\s*theme)\b/i.test(reqDesc)
            || kws.some((k) => k === 'theme' || k === 'dark mode' || k === 'light mode' || k === 'dark theme');

          if (isThemeFlow) {
            const themeSnapExpr = `(() => {
              const parseRgba = (raw) => {
                const m = String(raw || '').match(/rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)(?:\\s*,\\s*(\\d+(?:\\.\\d+)?))?\\s*\\)/i);
                if (!m) return null;
                return {
                  r: Math.max(0, Math.min(255, Number(m[1]))),
                  g: Math.max(0, Math.min(255, Number(m[2]))),
                  b: Math.max(0, Math.min(255, Number(m[3]))),
                  a: m[4] === undefined ? 1 : Math.max(0, Math.min(1, Number(m[4])))
                };
              };
              const blend = (top, bottom) => {
                const a = top.a + bottom.a * (1 - top.a);
                if (a <= 0) return { r: 255, g: 255, b: 255, a: 1 };
                return {
                  r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
                  g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
                  b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
                  a
                };
              };
              const lum = (c) => {
                const ch = (v) => {
                  const s = v / 255;
                  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
                };
                return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
              };
              const contrast = (c1, c2) => {
                const l1 = lum(c1);
                const l2 = lum(c2);
                return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
              };
              const isVisible = (el) => {
                if (!el || !el.isConnected || el.hidden) return false;
                const s = getComputedStyle(el);
                if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
                return el.getClientRects().length > 0;
              };
              const root = document.documentElement;
              const body = document.body;
              const rs = getComputedStyle(root);
              const bs = body ? getComputedStyle(body) : rs;
              const rootBgRaw = parseRgba(rs.backgroundColor) || { r: 0, g: 0, b: 0, a: 0 };
              const bodyBgRaw = parseRgba(bs.backgroundColor) || { r: 0, g: 0, b: 0, a: 0 };
              // Browser default canvas is white when root/body are transparent
              const effRootBg = blend(rootBgRaw, { r: 255, g: 255, b: 255, a: 1 });
              const effBg = blend(bodyBgRaw, effRootBg);
              const bodyFgRaw = parseRgba(bs.color) || { r: 0, g: 0, b: 0, a: 1 };
              const effFg = blend(bodyFgRaw, effBg);

              const contentCandidates = Array.from(document.querySelectorAll('h1,h2,h3,p,main,article,span,a,button')).filter((el) => {
                if (!isVisible(el)) return false;
                return String(el.innerText || el.textContent || '').trim().length > 0;
              });
              let worstContentContrast = contrast(effFg, effBg);
              let visibleContentCount = contentCandidates.length;
              for (const el of contentCandidates.slice(0, 12)) {
                const es = getComputedStyle(el);
                const elFgRaw = parseRgba(es.color);
                const elBgRaw = parseRgba(es.backgroundColor);
                const elBg = elBgRaw && elBgRaw.a > 0.05 ? blend(elBgRaw, effBg) : effBg;
                const elFg = elFgRaw ? blend(elFgRaw, elBg) : effFg;
                const cr = contrast(elFg, elBg);
                if (cr < worstContentContrast) worstContentContrast = cr;
              }
              return {
                effBg: { r: Math.round(effBg.r), g: Math.round(effBg.g), b: Math.round(effBg.b) },
                effFg: { r: Math.round(effFg.r), g: Math.round(effFg.g), b: Math.round(effFg.b) },
                bgLum: Number(lum(effBg).toFixed(4)),
                fgLum: Number(lum(effFg).toFixed(4)),
                bodyContrast: Number(contrast(effFg, effBg).toFixed(2)),
                worstContentContrast: Number(worstContentContrast.toFixed(2)),
                visibleContentCount,
                colorScheme: rs.colorScheme || bs.colorScheme || '',
                bodyBgRaw: bs.backgroundColor,
                rootBgRaw: rs.backgroundColor,
                bodyColorRaw: bs.color
              };
            })()`;

            const findThemeCtlRes = await client.send('Runtime.evaluate', {
              expression: `(() => {
                const isVisible = (el) => {
                  if (!el || !el.isConnected || el.hidden) return false;
                  const s = getComputedStyle(el);
                  if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
                  return el.getClientRects().length > 0;
                };
                const normalize = (t) => String(t || '').replace(/\\s+/g, ' ').trim();
                const themeKws = ['dark mode', 'light mode', 'dark theme', 'light theme', 'theme', 'dark', 'light'];
                const interactive = Array.from(document.querySelectorAll('button, [role="button"], input[type="checkbox"], [aria-pressed]')).filter(isVisible);
                const ctl = interactive.find((el) => {
                  const lbl = normalize((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).toLowerCase();
                  return themeKws.some((k) => lbl.includes(k));
                }) || null;
                if (ctl) {
                  ctl.setAttribute('data-db-theme-ctl', '1');
                  ctl.focus();
                }
                return { hasControl: Boolean(ctl) };
              })()`,
              returnByValue: true
            });

            const hasControl = Boolean((findThemeCtlRes?.result?.value as { hasControl?: boolean })?.hasControl);
            if (!hasControl) {
              const detail = 'UNVERIFIED: No visible theme/dark-mode toggle control found matching the requested theme behavior.';
              builtInGaps.push(detail);
              behavioralCases.push({ requirementId: flow.requirementId, id: 'ui_theme_toggle', passed: false, detail });
            } else {
              type ThemeSnapshot = {
                effBg: { r: number; g: number; b: number };
                effFg: { r: number; g: number; b: number };
                bgLum: number;
                fgLum: number;
                bodyContrast: number;
                worstContentContrast: number;
                visibleContentCount: number;
                colorScheme: string;
                bodyBgRaw: string;
                rootBgRaw: string;
                bodyColorRaw: string;
              };
              const cdp = client;
              const beforeSnap = (await cdp.send('Runtime.evaluate', { expression: themeSnapExpr, returnByValue: true }))?.result?.value as ThemeSnapshot;
              const clickThemeCtl = async () => {
                await cdp.send('Runtime.evaluate', {
                  expression: `(() => {
                    const ctl = document.querySelector('[data-db-theme-ctl="1"]');
                    if (ctl && typeof ctl.click === 'function') ctl.click();
                  })()`
                });
                await new Promise((r) => setTimeout(r, 150));
                return (await cdp.send('Runtime.evaluate', { expression: themeSnapExpr, returnByValue: true }))?.result?.value as ThemeSnapshot;
              };

              const afterSnap = await clickThemeCtl();
              const restoredSnap = await clickThemeCtl();

              const wantsLightToDark = /\b(light\s+to\s+dark|switch\s+to\s+dark|enable\s+dark|dark\s*mode|dark\s*theme)\b/i.test(reqDesc)
                && !/\b(dark\s+to\s+light|switch\s+to\s+light|enable\s+light)\b/i.test(reqDesc);
              const wantsDarkToLight = /\b(dark\s+to\s+light|switch\s+to\s+light|enable\s+light)\b/i.test(reqDesc);

              const rgbFmt = (c: { r: number; g: number; b: number }) => `rgb(${c.r}, ${c.g}, ${c.b})`;
              const rgbDist = (a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }) =>
                Math.max(Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b));

              const bgShifted = rgbDist(beforeSnap.effBg, afterSnap.effBg) > 2;
              const fgShifted = rgbDist(beforeSnap.effFg, afterSnap.effFg) > 2;
              const lumDelta = beforeSnap.bgLum - afterSnap.bgLum;
              const restoredBg = rgbDist(beforeSnap.effBg, restoredSnap.effBg) <= 4 && Math.abs(beforeSnap.bgLum - restoredSnap.bgLum) <= 0.04;
              const restoredFg = rgbDist(beforeSnap.effFg, restoredSnap.effFg) <= 4 && Math.abs(beforeSnap.fgLum - restoredSnap.fgLum) <= 0.04;

              let failReason: string | null = null;
              if (!bgShifted && !fgShifted) {
                failReason = `Theme toggle produced no rendered background or foreground color change (effective bg remained ${rgbFmt(afterSnap.effBg)}, fg remained ${rgbFmt(afterSnap.effFg)}). CSS classes or attributes alone do not prove theme behavior.`;
              } else if (wantsLightToDark) {
                if (beforeSnap.bgLum < 0.5) {
                  failReason = `UNVERIFIED: Initial rendered background (${rgbFmt(beforeSnap.effBg)}, L=${beforeSnap.bgLum}) was not light, so light-to-dark transition could not be confirmed.`;
                } else if (afterSnap.bgLum >= 0.25 || lumDelta < 0.35) {
                  failReason = `Theme toggle did not transition page from light to dark mode (effective bg ${rgbFmt(beforeSnap.effBg)} [L=${beforeSnap.bgLum}] -> ${rgbFmt(afterSnap.effBg)} [L=${afterSnap.bgLum}]).`;
                } else if (afterSnap.fgLum <= afterSnap.bgLum || afterSnap.bodyContrast < 4.5) {
                  failReason = `Dark mode foreground/background contrast is insufficient for readable content (fg ${rgbFmt(afterSnap.effFg)} [L=${afterSnap.fgLum}] on bg ${rgbFmt(afterSnap.effBg)} [L=${afterSnap.bgLum}], contrast=${afterSnap.bodyContrast}).`;
                } else if (afterSnap.visibleContentCount === 0 || afterSnap.worstContentContrast < 3.0) {
                  failReason = `Visible page content failed readability/visibility check in dark mode (visible=${afterSnap.visibleContentCount}, minContrast=${afterSnap.worstContentContrast}).`;
                }
              } else if (wantsDarkToLight) {
                if (beforeSnap.bgLum >= 0.25) {
                  failReason = `UNVERIFIED: Initial rendered background (${rgbFmt(beforeSnap.effBg)}, L=${beforeSnap.bgLum}) was not dark, so dark-to-light transition could not be confirmed.`;
                } else if (afterSnap.bgLum < 0.6 || (afterSnap.bgLum - beforeSnap.bgLum) < 0.35) {
                  failReason = `Theme toggle did not transition page from dark to light mode (effective bg ${rgbFmt(beforeSnap.effBg)} [L=${beforeSnap.bgLum}] -> ${rgbFmt(afterSnap.effBg)} [L=${afterSnap.bgLum}]).`;
                } else if (afterSnap.fgLum >= afterSnap.bgLum || afterSnap.bodyContrast < 4.5) {
                  failReason = `Light mode foreground/background contrast is insufficient (fg ${rgbFmt(afterSnap.effFg)} on bg ${rgbFmt(afterSnap.effBg)}, contrast=${afterSnap.bodyContrast}).`;
                }
              } else {
                const flippedToDark = beforeSnap.bgLum >= 0.5 && afterSnap.bgLum < 0.25 && afterSnap.fgLum > afterSnap.bgLum;
                const flippedToLight = beforeSnap.bgLum < 0.25 && afterSnap.bgLum >= 0.6 && afterSnap.fgLum < afterSnap.bgLum;
                if ((!flippedToDark && !flippedToLight) || afterSnap.bodyContrast < 4.5) {
                  failReason = `UNVERIFIED: Theme toggle did not produce a valid high-contrast light/dark polarity shift (bg ${rgbFmt(beforeSnap.effBg)} [L=${beforeSnap.bgLum}] -> ${rgbFmt(afterSnap.effBg)} [L=${afterSnap.bgLum}], contrast=${afterSnap.bodyContrast}).`;
                }
              }

              if (!failReason && (!restoredBg || !restoredFg)) {
                failReason = `Theme toggle did not restore original rendered colors when toggled again (before bg=${rgbFmt(beforeSnap.effBg)} fg=${rgbFmt(beforeSnap.effFg)}, restored bg=${rgbFmt(restoredSnap.effBg)} fg=${rgbFmt(restoredSnap.effFg)}).`;
              }

              if (failReason) {
                builtInGaps.push(failReason);
                behavioralCases.push({ requirementId: flow.requirementId, id: 'ui_theme_toggle', passed: false, detail: failReason });
              } else {
                behavioralCases.push({
                  requirementId: flow.requirementId,
                  id: 'ui_theme_toggle',
                  passed: true,
                  detail: `Verified theme toggle polarity, contrast, visible content, and restore (bg ${rgbFmt(beforeSnap.effBg)} [L=${beforeSnap.bgLum}] -> ${rgbFmt(afterSnap.effBg)} [L=${afterSnap.bgLum}] -> ${rgbFmt(restoredSnap.effBg)}, fg ${rgbFmt(beforeSnap.effFg)} -> ${rgbFmt(afterSnap.effFg)} -> ${rgbFmt(restoredSnap.effFg)}, contrast=${afterSnap.bodyContrast}).`
                });
              }
            }
          } else {
            const label = flow.requirementText || kws.slice(0, 4).join(', ') || flow.kind;
            const detail = `UNVERIFIED: No automated behavioral verifier supports general UI flow "${label}". Refusing to pass on unrelated DOM/text mutations or static content presence.`;
            builtInGaps.push(detail);
            behavioralCases.push({ requirementId: flow.requirementId, id: `ui_${flow.kind}_check`, passed: false, detail });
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
