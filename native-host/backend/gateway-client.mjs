import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const GATEWAY_BASE_URL = 'http://127.0.0.1:4000';
export const DEFAULT_GATEWAY_ROOT = 'C:\\Users\\balam\\Downloads\\gateway Api\\alpha-x-ai-gateway';
export const APPROVED_FREE_PROVIDERS = new Set(['cloudflare', 'gemini', 'groq', 'nvidia', 'openrouter', 'zai']);
export const BLOCKED_PROVIDERS = new Set(['sambanova', 'gonka']);

const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_PROPOSAL_BYTES = 150 * 1024;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SENSITIVE_PATH_RE = /^(?:\.env(?:\..*)?|\.git|\.ssh|\.npmrc|\.pypirc|id_rsa|id_ed25519)$|\.(?:pem|key|pfx|p12)$/i;
const SECRET_PATTERN_RE =
  /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----|\b(?:sk-|sb_secret_|AIza|ghp_|github_pat_|gsk_|xai-)[A-Za-z0-9_-]{12,}|\bBearer\s+[A-Za-z0-9._-]{12,}|(?:password|api[_-]?key|secret|access[_-]?token)\s*[:=]\s*['"][^'"]{8,}['"]/i;

function assertPinnedGatewayUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.port !== '4000') {
    throw Object.assign(new Error('INVALID_GATEWAY_ENDPOINT'), { code: 'INVALID_GATEWAY_ENDPOINT' });
  }
  if (u.username || u.password || u.hash) {
    throw Object.assign(new Error('INVALID_GATEWAY_ENDPOINT'), { code: 'INVALID_GATEWAY_ENDPOINT' });
  }
  return u;
}

export function loadDpapiGatewayKey(gatewayRoot = DEFAULT_GATEWAY_ROOT) {
  const py = path.join(gatewayRoot, '.venv', 'Scripts', 'python.exe');
  if (!fs.existsSync(py)) {
    return { ok: false, code: 'CONFIGURATION_ERROR', message: 'Alpha X Gateway Python venv not found.' };
  }
  try {
    // Prefer dedicated scoped DEVBRIDGE_MODE3_GATEWAY_KEY if provisioned; fallback to GATEWAY_API_KEY.
    // Key is read strictly into process memory and NEVER logged, written, or returned to clients.
    const key = execFileSync(
      py,
      [
        '-c',
        "import sys; sys.path.insert(0, sys.argv[1]); from app.security import load_credentials_dpapi; c=load_credentials_dpapi(); print(c.get('DEVBRIDGE_MODE3_GATEWAY_KEY') or c.get('GATEWAY_API_KEY', ''), end='')",
        gatewayRoot
      ],
      { encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
    if (!key) {
      return { ok: false, code: 'AUTHENTICATION_REQUIRED', message: 'GATEWAY_API_KEY is missing in DPAPI storage.' };
    }
    return { ok: true, key };
  } catch {
    return { ok: false, code: 'CONFIGURATION_ERROR', message: 'Unable to read GATEWAY_API_KEY from DPAPI storage.' };
  }
}

async function readBoundedText(resp, maxBytes = MAX_RESPONSE_BYTES) {
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw Object.assign(new Error('RESPONSE_TOO_LARGE'), { code: 'RESPONSE_TOO_LARGE' });
        }
        chunks.push(Buffer.from(value));
      }
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await resp.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw Object.assign(new Error('RESPONSE_TOO_LARGE'), { code: 'RESPONSE_TOO_LARGE' });
  }
  return text;
}

async function fetchJsonSafe(url, { method = 'GET', headers = {}, body = undefined, timeoutMs = 4500, signal = undefined, fetchImpl = fetch } = {}) {
  assertPinnedGatewayUrl(url);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) throw Object.assign(new Error('STOPPED'), { code: 'STOPPED' });
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(url, {
      method,
      headers,
      body,
      redirect: 'error',
      signal: controller.signal
    });
    const text = await readBoundedText(resp);
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: resp.ok, status: resp.status, headers: resp.headers, json, rawText: text };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export function normalizeApprovedProviders(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return [...APPROVED_FREE_PROVIDERS];
  }
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const p = String(item || '').trim().toLowerCase();
    if (!p || BLOCKED_PROVIDERS.has(p) || !APPROVED_FREE_PROVIDERS.has(p) || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

export function providerOfModel(modelId) {
  const s = String(modelId || '').trim();
  const idx = s.indexOf('/');
  if (idx <= 0) return '';
  return s.slice(0, idx).toLowerCase();
}

function modelCodingScore(modelId) {
  const id = String(modelId || '').toLowerCase();
  if (id.includes('gpt-oss-120b')) return 100;
  if (id.includes('qwen3.8-27b') || id.includes('qwen3') || id.includes('coder')) return 95;
  if (id.includes('gemini-3.5-flash') && !id.includes('lite')) return 92;
  if (id.includes('gemini-3.6-flash') && !id.includes('lite')) return 90;
  if (id.includes('gemini-3-flash')) return 88;
  if (id.includes('gpt-oss-20b')) return 84;
  if (id.includes('gemini-3.5-flash-lite') || id.includes('gemini-3.1-flash-lite')) return 78;
  if (id.includes('gemma-4')) return 74;
  if (id.includes('flash-lite-latest')) return 70;
  if (id.includes('allam')) return 40;
  return 60;
}

export function rankApprovedCodingModels(modelIds, approvedProviders) {
  const allowed = new Set(normalizeApprovedProviders(approvedProviders));
  const candidates = [];
  const seen = new Set();
  for (const raw of Array.isArray(modelIds) ? modelIds : []) {
    const id = typeof raw === 'string' ? raw : raw?.id;
    if (!id || id === 'alpha-ai' || seen.has(id)) continue;
    const provider = providerOfModel(id);
    if (!provider || BLOCKED_PROVIDERS.has(provider) || !allowed.has(provider)) continue;
    seen.add(id);
    candidates.push({ id, provider, score: modelCodingScore(id) });
  }
  candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return candidates;
}

export function validateProposalPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, code: 'INVALID_PATH', reason: 'Empty file path.' };
  }
  if (rawPath.includes('\0') || rawPath.startsWith('/') || rawPath.startsWith('\\') || /^[a-zA-Z]:/.test(rawPath)) {
    return { ok: false, code: 'INVALID_PATH', reason: `Absolute or invalid path rejected: ${rawPath}` };
  }
  if (/%2e|%2f|%5c/i.test(rawPath)) {
    return { ok: false, code: 'INVALID_PATH', reason: `Encoded traversal rejected: ${rawPath}` };
  }
  if (rawPath.includes(':')) {
    return { ok: false, code: 'INVALID_PATH', reason: `Alternate data stream rejected: ${rawPath}` };
  }
  const normalized = rawPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || normalized.endsWith('/') || normalized.includes('//')) {
    return { ok: false, code: 'INVALID_PATH', reason: `Malformed relative path: ${rawPath}` };
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      return { ok: false, code: 'INVALID_PATH', reason: `Directory traversal rejected: ${rawPath}` };
    }
    if (WINDOWS_RESERVED_RE.test(part)) {
      return { ok: false, code: 'INVALID_PATH', reason: `Windows reserved device name rejected: ${rawPath}` };
    }
    if (SENSITIVE_PATH_RE.test(part)) {
      return { ok: false, code: 'INVALID_PATH', reason: `Sensitive file path rejected: ${rawPath}` };
    }
  }
  return { ok: true, path: normalized };
}

export function stripMarkdownJsonFence(raw) {
  const s = String(raw || '').trim();
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (m) return m[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) return s.slice(first, last + 1);
  return s;
}

export function parseStructuredProposal(rawText, approvedTargets, finishReason = 'stop') {
  if (typeof finishReason === 'string' && finishReason.toLowerCase() === 'length') {
    return { ok: false, code: 'TRUNCATED_RESPONSE', reason: 'Model response was truncated (finish_reason=length).' };
  }
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, code: 'EMPTY_RESPONSE', reason: 'Gateway returned an empty response.' };
  }
  let parsed;
  try {
    parsed = JSON.parse(stripMarkdownJsonFence(rawText));
  } catch {
    return { ok: false, code: 'MALFORMED_JSON', reason: 'Gateway response was not valid structured JSON.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'INVALID_SCHEMA', reason: 'Proposal root must be a JSON object.' };
  }
  if (parsed.schemaVersion !== 1) {
    return { ok: false, code: 'UNSUPPORTED_SCHEMA_VERSION', reason: 'Proposal schemaVersion must be 1.' };
  }
  if (!Array.isArray(parsed.files) || parsed.files.length === 0) {
    return { ok: false, code: 'INVALID_SCHEMA', reason: 'Proposal files array is missing or empty.' };
  }

  const required = Array.isArray(approvedTargets) ? approvedTargets.map((t) => String(t).replace(/\\/g, '/')) : [];
  const requiredSet = new Set(required);
  const seenLower = new Set();
  const files = [];
  let totalBytes = 0;

  for (const item of parsed.files) {
    if (!item || typeof item !== 'object') {
      return { ok: false, code: 'INVALID_SCHEMA', reason: 'Each file entry must be an object.' };
    }
    const check = validateProposalPath(item.path);
    if (!check.ok) return check;
    const lower = check.path.toLowerCase();
    if (seenLower.has(lower)) {
      return { ok: false, code: 'DUPLICATE_FILE_PATH', reason: `Duplicate or case-colliding file path: ${check.path}` };
    }
    seenLower.add(lower);
    if (requiredSet.size > 0 && !requiredSet.has(check.path)) {
      return { ok: false, code: 'UNEXPECTED_FILE_PATH', reason: `Unauthorized target file: ${check.path}` };
    }
    if (typeof item.content !== 'string' || !item.content.trim()) {
      return { ok: false, code: 'EMPTY_FILE_CONTENT', reason: `File content is empty for ${check.path}` };
    }
    if (SECRET_PATTERN_RE.test(item.content)) {
      return { ok: false, code: 'POSSIBLE_SECRET', reason: `Potential secret detected in ${check.path}` };
    }
    totalBytes += Buffer.byteLength(item.content, 'utf8');
    if (totalBytes > MAX_PROPOSAL_BYTES) {
      return { ok: false, code: 'PROPOSAL_TOO_LARGE', reason: 'Proposed files exceed 150 KiB limit.' };
    }
    files.push({ path: check.path, operation: 'write', content: item.content });
  }

  for (const reqPath of requiredSet) {
    if (!files.some((f) => f.path === reqPath)) {
      return { ok: false, code: 'MISSING_REQUIRED_FILE', reason: `Missing required file: ${reqPath}` };
    }
  }

  return {
    ok: true,
    proposal: {
      implementationSummary: String(parsed.summary || 'Generated via Alpha X AI Gateway').slice(0, 1000),
      proposedFiles: files
    }
  };
}

/**
 * Real non-generative probe of Alpha X AI Gateway.
 * Never returns API keys, raw headers, or secrets. Never invokes AI generation.
 */
export async function probeGateway(options = {}) {
  const gatewayRoot = options.gatewayRoot || DEFAULT_GATEWAY_ROOT;
  const fetchImpl = options.fetchImpl || fetch;
  const keyLoader = options.keyLoader || (() => loadDpapiGatewayKey(gatewayRoot));
  const approvedProviders = normalizeApprovedProviders(options.approvedProviders);
  const checkedAt = new Date().toISOString();

  let health;
  try {
    health = await fetchJsonSafe(`${GATEWAY_BASE_URL}/health`, { timeoutMs: 4500, fetchImpl });
  } catch {
    return {
      ready: false,
      status: 'GATEWAY_OFFLINE',
      nativeHostConnected: true,
      gatewayOnline: false,
      authenticated: false,
      freeOnly: true,
      allowPaidModels: false,
      activeProviders: [],
      configuredProviderCount: 0,
      registeredModels: 0,
      eligibleModels: 0,
      eligibleApprovedModels: [],
      quotaStatus: 'UNAVAILABLE',
      reason: 'Alpha X AI Gateway is not reachable on http://127.0.0.1:4000.',
      checkedAt
    };
  }

  if (!health.ok || !health.json || health.json.status !== 'ok' || health.json.gateway !== 'Alpha X AI Gateway') {
    return {
      ready: false,
      status: 'INVALID_GATEWAY_RESPONSE',
      nativeHostConnected: true,
      gatewayOnline: false,
      authenticated: false,
      freeOnly: false,
      allowPaidModels: false,
      activeProviders: [],
      configuredProviderCount: 0,
      registeredModels: 0,
      eligibleModels: 0,
      eligibleApprovedModels: [],
      quotaStatus: 'UNAVAILABLE',
      reason: `Unexpected response from http://127.0.0.1:4000/health (HTTP ${health.status}).`,
      checkedAt
    };
  }

  const h = health.json;
  const activeProviders = Array.isArray(h.active_providers)
    ? h.active_providers.filter((p) => APPROVED_FREE_PROVIDERS.has(String(p).toLowerCase()))
    : [];
  const configuredProviderCount = Array.isArray(h.configured_providers) ? h.configured_providers.length : activeProviders.length;
  const eligibleModels = Number(h.verified_available_models || 0);
  const freeOnly = h.free_only === true;
  const allowPaidModels = h.allow_paid_models === true;

  if (!freeOnly || allowPaidModels) {
    return {
      ready: false,
      status: 'PAID_MODEL_BLOCKED',
      nativeHostConnected: true,
      gatewayOnline: true,
      authenticated: false,
      freeOnly,
      allowPaidModels,
      phase: h.phase ?? null,
      version: h.version ?? null,
      activeProviders,
      configuredProviderCount,
      registeredModels: 0,
      eligibleModels,
      eligibleApprovedModels: [],
      quotaStatus: 'UNAVAILABLE',
      reason: 'Free-only policy violation: FREE_ONLY=true and ALLOW_PAID_MODELS=false are required.',
      checkedAt
    };
  }

  const keyRes = keyLoader();
  if (!keyRes.ok) {
    return {
      ready: false,
      status: keyRes.code,
      nativeHostConnected: true,
      gatewayOnline: true,
      authenticated: false,
      freeOnly: true,
      allowPaidModels: false,
      phase: h.phase ?? null,
      version: h.version ?? null,
      activeProviders,
      configuredProviderCount,
      registeredModels: 0,
      eligibleModels,
      eligibleApprovedModels: [],
      quotaStatus: 'UNKNOWN',
      reason: keyRes.message,
      checkedAt
    };
  }

  let modelsResp;
  try {
    modelsResp = await fetchJsonSafe(`${GATEWAY_BASE_URL}/v1/models`, {
      headers: { Authorization: `Bearer ${keyRes.key}` },
      timeoutMs: 4500,
      fetchImpl
    });
  } catch {
    return {
      ready: false,
      status: 'GATEWAY_OFFLINE',
      nativeHostConnected: true,
      gatewayOnline: false,
      authenticated: false,
      freeOnly: true,
      allowPaidModels: false,
      activeProviders,
      configuredProviderCount,
      registeredModels: 0,
      eligibleModels,
      eligibleApprovedModels: [],
      quotaStatus: 'UNAVAILABLE',
      reason: 'Failed to reach authenticated /v1/models endpoint.',
      checkedAt
    };
  }

  if (modelsResp.status === 401) {
    return {
      ready: false,
      status: 'AUTHENTICATION_REQUIRED',
      nativeHostConnected: true,
      gatewayOnline: true,
      authenticated: false,
      freeOnly: true,
      allowPaidModels: false,
      phase: h.phase ?? null,
      version: h.version ?? null,
      activeProviders,
      configuredProviderCount,
      registeredModels: 0,
      eligibleModels,
      eligibleApprovedModels: [],
      quotaStatus: 'UNKNOWN',
      reason: 'Alpha X Gateway rejected GATEWAY_API_KEY (HTTP 401).',
      checkedAt
    };
  }
  if (modelsResp.status === 403) {
    return {
      ready: false,
      status: 'PERMISSION_DENIED',
      nativeHostConnected: true,
      gatewayOnline: true,
      authenticated: false,
      freeOnly: true,
      allowPaidModels: false,
      phase: h.phase ?? null,
      version: h.version ?? null,
      activeProviders,
      configuredProviderCount,
      registeredModels: 0,
      eligibleModels,
      eligibleApprovedModels: [],
      quotaStatus: 'UNKNOWN',
      reason: 'Alpha X Gateway denied access (HTTP 403).',
      checkedAt
    };
  }
  if (!modelsResp.ok || !modelsResp.json || !Array.isArray(modelsResp.json.data)) {
    return {
      ready: false,
      status: 'INVALID_GATEWAY_RESPONSE',
      nativeHostConnected: true,
      gatewayOnline: true,
      authenticated: false,
      freeOnly: true,
      allowPaidModels: false,
      phase: h.phase ?? null,
      version: h.version ?? null,
      activeProviders,
      configuredProviderCount,
      registeredModels: 0,
      eligibleModels,
      eligibleApprovedModels: [],
      quotaStatus: 'UNKNOWN',
      reason: `Unexpected /v1/models response (HTTP ${modelsResp.status}).`,
      checkedAt
    };
  }

  const registeredModels = modelsResp.json.data.length;
  const eligibleApprovedModels = rankApprovedCodingModels(modelsResp.json.data, approvedProviders);

  let quotaStatus = 'UNKNOWN';
  try {
    const qResp = await fetchJsonSafe(`${GATEWAY_BASE_URL}/v1/quota/providers`, {
      headers: { Authorization: `Bearer ${keyRes.key}` },
      timeoutMs: 4500,
      fetchImpl
    });
    if (qResp.ok && qResp.json) {
      quotaStatus = 'OK';
    }
  } catch {
    quotaStatus = 'UNKNOWN';
  }

  // 4. Non-generative Mode 3 timeout profile readiness check
  let timeoutProfile = { profile: 'devbridge_mode3', supported: false, authorized: false, status: 'RESTART_REQUIRED' };
  try {
    const tpResp = await fetchJsonSafe(`${GATEWAY_BASE_URL}/v1/timeout-profiles`, {
      headers: { Authorization: `Bearer ${keyRes.key}` },
      timeoutMs: 4500,
      fetchImpl
    });
    if (tpResp.ok && tpResp.json && tpResp.json.profile === 'devbridge_mode3') {
      timeoutProfile = {
        ...tpResp.json,
        status: tpResp.json.supported ? (tpResp.json.authorized ? 'ACTIVE' : 'UNAUTHORIZED') : 'UNSUPPORTED'
      };
    }
  } catch {
    timeoutProfile = { profile: 'devbridge_mode3', supported: false, authorized: false, status: 'RESTART_REQUIRED' };
  }

  if (activeProviders.length === 0 || eligibleModels <= 0 || eligibleApprovedModels.length === 0) {
    return {
      ready: false,
      status: 'NO_ELIGIBLE_MODELS',
      nativeHostConnected: true,
      gatewayOnline: true,
      authenticated: true,
      freeOnly: true,
      allowPaidModels: false,
      phase: h.phase ?? null,
      version: h.version ?? null,
      activeProviders,
      configuredProviderCount,
      registeredModels,
      eligibleModels,
      eligibleApprovedModels,
      quotaStatus,
      reason: 'No approved free coding models are currently available.',
      checkedAt
    };
  }

  return {
    ready: true,
    status: quotaStatus === 'OK' ? 'READY' : 'QUOTA_UNKNOWN',
    nativeHostConnected: true,
    gatewayOnline: true,
    authenticated: true,
    freeOnly: true,
    allowPaidModels: false,
    phase: h.phase ?? null,
    version: h.version ?? null,
    routingMode: h.routing_mode ?? null,
    defaultModelAlias: h.default_model_alias ?? 'alpha-ai',
    activeProviders,
    configuredProviderCount,
    registeredModels,
    eligibleModels,
    eligibleApprovedModels,
    quotaStatus,
    timeoutProfile,
    reason: `Alpha X Gateway Phase ${h.phase ?? '?'} connected and authenticated (${activeProviders.length} active providers, ${eligibleModels} verified-free models, ${registeredModels} registered).`,
    checkedAt
  };
}

/**
 * Single authenticated non-streaming generation call to Alpha X AI Gateway.
 * Enforces:
 * - Pinned http://127.0.0.1:4000/v1/chat/completions, redirect: 'error'
 * - Explicit approved provider/model check (no samba/gonka/unapproved providers)
 * - allow_fallback: false (exact 1:1 upstream attempt accounting)
 * - cache_bypass: true, private: true
 * - Bounded response size, timeout, cancellation
 * - Distinguishes deterministic failures from uncertain outcomes (outcomeUnknown)
 */
export async function generateViaGateway({
  model,
  messages,
  task = 'code_generation',
  clientProfile = 'devbridge_mode3',
  taskType = undefined,
  maxTokens = 4096,
  temperature = 0.2,
  timeoutMs = 220000,
  signal = undefined,
  approvedProviders = undefined,
  gatewayRoot = DEFAULT_GATEWAY_ROOT,
  fetchImpl = fetch,
  keyLoader = () => loadDpapiGatewayKey(gatewayRoot)
}) {
  const provider = providerOfModel(model);
  const allowed = new Set(normalizeApprovedProviders(approvedProviders));
  if (!model || model === 'alpha-ai' || !provider || BLOCKED_PROVIDERS.has(provider) || !allowed.has(provider)) {
    return {
      ok: false,
      status: 403,
      provider,
      model,
      upstreamAttempts: 0,
      fallbackEligible: false,
      outcomeUnknown: false,
      errorCode: 'PROVIDER_NOT_ALLOWED',
      errorMessage: `Model ${model || '(empty)'} is outside the approved free provider allowlist.`
    };
  }

  const keyRes = keyLoader();
  if (!keyRes.ok) {
    return {
      ok: false,
      status: 401,
      provider,
      model,
      upstreamAttempts: 0,
      fallbackEligible: false,
      outcomeUnknown: false,
      errorCode: keyRes.code,
      errorMessage: keyRes.message
    };
  }

  const body = JSON.stringify({
    model,
    messages,
    task,
    temperature,
    max_tokens: maxTokens,
    stream: false,
    allow_fallback: false,
    cache_bypass: true,
    private: true,
    ...(clientProfile ? { client_profile: clientProfile } : {}),
    ...(taskType ? { task_type: taskType } : {})
  });

  if (Buffer.byteLength(body, 'utf8') > 256 * 1024) {
    return {
      ok: false,
      status: 413,
      provider,
      model,
      upstreamAttempts: 0,
      fallbackEligible: false,
      outcomeUnknown: false,
      errorCode: 'REQUEST_TOO_LARGE',
      errorMessage: 'Generation request exceeds 256 KiB limit.'
    };
  }

  let resp;
  const startedMs = Date.now();
  try {
    resp = await fetchJsonSafe(`${GATEWAY_BASE_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${keyRes.key}`
      },
      body,
      timeoutMs,
      signal,
      fetchImpl
    });
  } catch (err) {
    const elapsedMs = Date.now() - startedMs;
    const code = err?.code || (err?.name === 'AbortError' ? 'TIMEOUT_OR_ABORT' : 'NETWORK_ERROR');
    if (code === 'STOPPED') {
      return {
        ok: false,
        status: 0,
        provider,
        model,
        upstreamAttempts: 1,
        elapsedMs,
        requestedMaxTokens: maxTokens,
        failureLayer: 'client_cancel',
        fallbackEligible: false,
        outcomeUnknown: true,
        errorCode: 'STOPPED',
        errorMessage: 'Generation cancelled.'
      };
    }
    const errCode =
      code === 'RESPONSE_TOO_LARGE'
        ? 'RESPONSE_SIZE_LIMIT'
        : code === 'TIMEOUT_OR_ABORT'
          ? 'GATEWAY_TIMEOUT'
          : 'OUTCOME_UNKNOWN';
    return {
      ok: false,
      status: 0,
      provider,
      model,
      upstreamAttempts: 1,
      elapsedMs,
      requestedMaxTokens: maxTokens,
      failureLayer: code === 'RESPONSE_TOO_LARGE' ? 'response_size_limit' : 'network_timeout',
      fallbackEligible: false,
      outcomeUnknown: true,
      errorCode: errCode,
      errorMessage: `Transport interrupted before complete response (${code}).`
    };
  }
  const elapsedMs = Date.now() - startedMs;
  const responseBytes = Buffer.byteLength(resp.rawText || '', 'utf8');

  const getHeader = (name) => {
    try {
      if (resp.headers && typeof resp.headers.get === 'function') return resp.headers.get(name);
      return null;
    } catch { return null; }
  };

  const selectedModel = getHeader('X-Alpha-Selected-Model') || model;
  const requestId = getHeader('X-Alpha-Request-Id') || null;
  const taskCategory = getHeader('X-Alpha-Task-Category') || task;
  const attemptsHeader = getHeader('X-Alpha-Attempts');
  const upstreamAttempts = attemptsHeader !== null && /^\d+$/.test(attemptsHeader) ? Number(attemptsHeader) : 1;

  if (!resp.ok) {
    const errObj = resp.json?.error || {};
    const rawCode = String(errObj.code || `HTTP_${resp.status}`);
    const errMsg = String(errObj.message || `Gateway HTTP ${resp.status}`).slice(0, 300);
    const retryAfterHeader = getHeader('Retry-After');
    const retryAfterSeconds =
      Number.isFinite(errObj.retry_after)
        ? Number(errObj.retry_after)
        : retryAfterHeader && /^\d+(?:\.\d+)?$/.test(retryAfterHeader)
          ? Number(retryAfterHeader)
          : null;
    if (resp.status === 402 || /PAYMENT_REQUIRED|INSUFFICIENT_CREDITS|FREE_ELIGIBILITY/i.test(rawCode)) {
      return {
        ok: false,
        status: resp.status,
        requestId,
        provider,
        model: selectedModel,
        taskCategory,
        upstreamAttempts,
        elapsedMs,
        responseBytes,
        requestedMaxTokens: maxTokens,
        retryAfterSeconds,
        failureLayer: 'billing_policy',
        fallbackEligible: false,
        outcomeUnknown: false,
        errorCode: 'PAID_MODEL_BLOCKED',
        errorMessage: errMsg
      };
    }
    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        status: resp.status,
        requestId,
        provider,
        model: selectedModel,
        taskCategory,
        upstreamAttempts,
        elapsedMs,
        responseBytes,
        requestedMaxTokens: maxTokens,
        retryAfterSeconds,
        failureLayer: 'gateway_auth',
        fallbackEligible: false,
        outcomeUnknown: false,
        errorCode: resp.status === 401 ? 'AUTHENTICATION_REQUIRED' : 'PERMISSION_DENIED',
        errorMessage: errMsg
      };
    }
    const errCode =
      resp.status === 504
        ? 'PROVIDER_TIMEOUT'
        : /CONTEXT.*LIMIT|TOO_LONG/i.test(rawCode + ' ' + errMsg)
          ? 'CONTEXT_LIMIT_EXCEEDED'
          : rawCode;
    const fallbackEligible =
      (resp.status === 429 || resp.status === 408 || resp.status === 502 || resp.status === 503 || resp.status === 504) &&
      errObj.fallback_eligible !== false;
    return {
      ok: false,
      status: resp.status,
      requestId,
      provider,
      model: selectedModel,
      taskCategory,
      upstreamAttempts,
      elapsedMs,
      responseBytes,
      requestedMaxTokens: maxTokens,
      retryAfterSeconds,
      failureLayer: resp.status === 504 || resp.status === 408 ? 'provider_timeout' : 'provider_upstream',
      fallbackEligible,
      outcomeUnknown: false,
      errorCode: errCode,
      errorMessage: errMsg
    };
  }

  const choice = resp.json?.choices?.[0];
  const content = choice?.message?.content;
  const finishReason = choice?.finish_reason || 'stop';
  const usageRaw = resp.json?.usage;
  const usage =
    usageRaw && Number.isFinite(usageRaw.total_tokens)
      ? {
          inputTokens: Number.isFinite(usageRaw.prompt_tokens) ? usageRaw.prompt_tokens : null,
          outputTokens: Number.isFinite(usageRaw.completion_tokens) ? usageRaw.completion_tokens : null,
          totalTokens: usageRaw.total_tokens
        }
      : null;

  if (typeof content !== 'string' || !content.trim()) {
    return {
      ok: false,
      status: resp.status,
      requestId,
      provider: providerOfModel(selectedModel) || provider,
      model: selectedModel,
      taskCategory,
      upstreamAttempts,
      fallbackEligible: false,
      outcomeUnknown: false,
      errorCode: 'INVALID_GATEWAY_RESPONSE',
      errorMessage: 'Gateway completion returned empty or non-text content.',
      usage
    };
  }

  return {
    ok: true,
    status: resp.status,
    requestId,
    provider: providerOfModel(selectedModel) || provider,
    model: selectedModel,
    taskCategory,
    upstreamAttempts,
    elapsedMs,
    responseBytes,
    requestedMaxTokens: maxTokens,
    content,
    finishReason,
    usage,
    fallbackEligible: false,
    outcomeUnknown: false
  };
}
