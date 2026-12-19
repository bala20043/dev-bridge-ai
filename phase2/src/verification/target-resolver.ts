import fs from 'node:fs';
import path from 'node:path';

export interface TargetResolutionResult {
  expandedFiles: string[];
  literalFiles: string[];
  globMatches: Record<string, string[]>;
  unmatchedPatterns: string[];
  missingLiteralFiles: string[];
  emptyLiteralFiles: string[];
  rejectedUnsafePaths: string[];
}

export interface BackendLayoutReconciliationResult {
  ok: boolean;
  mode: 'matched' | 'reconciled_mismatch' | 'missing_runnable_handler' | 'unsafe_target';
  matchedEntrypoints: string[];
  expectedPaths: string[];
  actualPaths: string[];
  reason: string;
  recommendedAction: string;
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'coverage',
  '.devbridge'
]);

const RUNNABLE_BACKEND_HANDLER_RE =
  /\b(?:createServer|listen|http|https|express|fastify|hono|koa|DatabaseSync|better-sqlite3|sqlite|createPool|pg|mysql2?|router|routes?)\b/i;

const TEST_FILE_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i;

export function isGlobPattern(rawPath: string): boolean {
  return /[*?]/.test(rawPath);
}

function normalizeRelativePattern(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/');
}

export function isUnsafeTargetPath(raw: string): boolean {
  const value = String(raw ?? '').trim();
  if (!value || value.includes('\0')) return true;
  if (path.isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.startsWith('\\')) return true;
  const parts = value.replace(/\\/g, '/').split('/');
  return parts.some((p) => p === '..');
}

function getStaticPrefixSegments(normalizedPattern: string): string[] {
  const parts = normalizedPattern.split('/').filter(Boolean);
  const prefix: string[] = [];
  for (const part of parts) {
    if (isGlobPattern(part)) break;
    prefix.push(part);
  }
  return prefix;
}

function getExplicitLiteralExtension(normalizedPattern: string): string | null {
  const parts = normalizedPattern.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1];
  if (last === '**' || last === '*' || last.endsWith('*') || last.endsWith('?')) return null;
  const dotIdx = last.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === last.length - 1) return null;
  const ext = last.slice(dotIdx);
  return isGlobPattern(ext) ? null : ext;
}

/**
 * Conservative target-pattern overlap check for parallel task scheduling.
 * Handles Windows/POSIX separators, case-insensitivity, literal files, directories,
 * and nested globs (e.g. "backend/src/**" overlaps "backend/src/server.js" and
 * "backend\src\**\*.ts"). Returns true when overlap cannot be safely ruled out.
 */
export function targetPatternsOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeRelativePattern(rawA).toLowerCase().replace(/\/+$/, '');
  const b = normalizeRelativePattern(rawB).toLowerCase().replace(/\/+$/, '');
  if (!a || !b) return true;
  if (a === b) return true;

  const aHasGlob = isGlobPattern(a);
  const bHasGlob = isGlobPattern(b);
  if (!aHasGlob && !bHasGlob) {
    // Handle bare directory vs contained file path (e.g. "backend/src" vs "backend/src/server.js").
    return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }

  // Fast check: explicit literal extensions on disjoint globs (e.g. src/**/*.ts vs src/**/*.css)
  const extA = getExplicitLiteralExtension(a);
  const extB = getExplicitLiteralExtension(b);
  if (extA && extB && extA !== extB) {
    return false;
  }

  const prefA = getStaticPrefixSegments(a);
  const prefB = getStaticPrefixSegments(b);
  const minLen = Math.min(prefA.length, prefB.length);
  for (let i = 0; i < minLen; i += 1) {
    if (prefA[i] !== prefB[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Converts a workspace-relative glob pattern (supporting **, *, ?) into a safe anchored RegExp.
 */
export function globPatternToRegExp(rawPattern: string): RegExp {
  const normalized = normalizeRelativePattern(rawPattern);
  let regex = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          // Match zero or more directories cleanly (e.g. src/**/*.ts matches src/a.ts and src/b/c.ts)
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '$';
  return new RegExp(regex, 'i');
}

function walkWorkspaceContainedFiles(canonicalRoot: string): { files: string[]; rejectedSymlinks: string[] } {
  const files: string[] = [];
  const rejectedSymlinks: string[] = [];

  const walk = (absDir: string, relDir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const absChild = path.join(absDir, entry.name);
      const relChild = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        try {
          const resolved = fs.realpathSync(absChild);
          if (resolved !== canonicalRoot && !resolved.startsWith(canonicalRoot + path.sep)) {
            rejectedSymlinks.push(relChild);
            continue;
          }
          const st = fs.statSync(resolved);
          if (st.isDirectory()) {
            walk(resolved, relChild);
          } else if (st.isFile()) {
            files.push(relChild.replace(/\\/g, '/'));
          }
        } catch {
          rejectedSymlinks.push(relChild);
        }
        continue;
      }
      if (entry.isDirectory()) {
        walk(absChild, relChild);
      } else if (entry.isFile()) {
        files.push(relChild.replace(/\\/g, '/'));
      }
    }
  };

  walk(canonicalRoot, '');
  return { files, rejectedSymlinks };
}

/**
 * Resolves literal and wildcard target patterns (e.g. backend/src/**, database/**, src glob .ts)
 * strictly inside the canonical workspace root. Rejects traversal and external symlinks.
 */
export function resolveSafeTargetPatterns(
  workspacePath: string,
  patterns: readonly string[],
  knownFiles?: readonly string[]
): TargetResolutionResult {
  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(workspacePath);
  } catch {
    return {
      expandedFiles: [],
      literalFiles: [],
      globMatches: {},
      unmatchedPatterns: patterns.map(normalizeRelativePattern).filter(Boolean),
      missingLiteralFiles: [],
      emptyLiteralFiles: [],
      rejectedUnsafePaths: []
    };
  }

  const walked = walkWorkspaceContainedFiles(canonicalRoot);
  const candidateFiles = Array.from(
    new Set([
      ...walked.files,
      ...(knownFiles ?? [])
        .map(normalizeRelativePattern)
        .filter((f) => f && !isUnsafeTargetPath(f) && !isGlobPattern(f))
    ])
  ).sort();

  const expandedSet = new Set<string>();
  const literalFiles: string[] = [];
  const globMatches: Record<string, string[]> = {};
  const unmatchedPatterns: string[] = [];
  const missingLiteralFiles: string[] = [];
  const emptyLiteralFiles: string[] = [];
  const rejectedUnsafePaths = [...walked.rejectedSymlinks];

  for (const rawPattern of patterns) {
    const trimmed = String(rawPattern ?? '').trim();
    if (!trimmed) continue;
    if (isUnsafeTargetPath(trimmed)) {
      rejectedUnsafePaths.push(trimmed);
      continue;
    }

    const norm = normalizeRelativePattern(trimmed);
    if (isGlobPattern(norm)) {
      const re = globPatternToRegExp(norm);
      const matches = candidateFiles.filter((f) => re.test(f));
      globMatches[norm] = matches;
      if (matches.length === 0) {
        unmatchedPatterns.push(norm);
      } else {
        for (const m of matches) {
          expandedSet.add(m);
        }
      }
      continue;
    }

    literalFiles.push(norm);
    const absTarget = path.resolve(canonicalRoot, norm);
    if (absTarget !== canonicalRoot && !absTarget.startsWith(canonicalRoot + path.sep)) {
      rejectedUnsafePaths.push(norm);
      continue;
    }
    try {
      const realTarget = fs.realpathSync(absTarget);
      if (realTarget !== canonicalRoot && !realTarget.startsWith(canonicalRoot + path.sep)) {
        rejectedUnsafePaths.push(norm);
        continue;
      }
      const st = fs.statSync(realTarget);
      if (st.isDirectory()) {
        // Treat a bare directory target as a directory prefix match cleanly.
        const dirPrefix = norm.endsWith('/') ? norm : `${norm}/`;
        const matches = candidateFiles.filter((f) => f.toLowerCase().startsWith(dirPrefix.toLowerCase()));
        globMatches[norm] = matches;
        if (matches.length === 0) {
          unmatchedPatterns.push(norm);
        } else {
          for (const m of matches) expandedSet.add(m);
        }
      } else if (st.isFile()) {
        const content = fs.readFileSync(realTarget, 'utf8').trim();
        if (!content) {
          emptyLiteralFiles.push(norm);
        }
        expandedSet.add(norm);
      } else {
        missingLiteralFiles.push(norm);
      }
    } catch {
      missingLiteralFiles.push(norm);
    }
  }

  return {
    expandedFiles: Array.from(expandedSet).sort(),
    literalFiles,
    globMatches,
    unmatchedPatterns,
    missingLiteralFiles,
    emptyLiteralFiles,
    rejectedUnsafePaths: Array.from(new Set(rejectedUnsafePaths))
  };
}

export function isSubstantiveBackendEntryFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 40) return false;
    const body = fs.readFileSync(filePath, 'utf8').trim();
    if (body.length < 40) return false;
    return RUNNABLE_BACKEND_HANDLER_RE.test(body);
  } catch {
    return false;
  }
}

/**
 * Validates backend targets at the application/directory level instead of demanding
 * that every helper file inside a backend directory independently implement an HTTP server.
 * Also detects architecture mismatches (e.g. planned backend/src/** vs actual src/server.js).
 */
export function reconcileBackendTargetLayout(
  workspacePath: string,
  targetPatterns: readonly string[],
  allWorkspaceFiles?: readonly string[]
): BackendLayoutReconciliationResult {
  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(workspacePath);
  } catch {
    return {
      ok: false,
      mode: 'missing_runnable_handler',
      matchedEntrypoints: [],
      expectedPaths: targetPatterns.map(normalizeRelativePattern).filter(Boolean),
      actualPaths: [],
      reason: 'Workspace directory does not exist or is unreadable.',
      recommendedAction: 'Verify the project workspace folder exists and re-run verification.'
    };
  }

  const resolved = resolveSafeTargetPatterns(canonicalRoot, targetPatterns, allWorkspaceFiles);
  if (resolved.rejectedUnsafePaths.length > 0) {
    return {
      ok: false,
      mode: 'unsafe_target',
      matchedEntrypoints: [],
      expectedPaths: targetPatterns.map(normalizeRelativePattern).filter(Boolean),
      actualPaths: resolved.rejectedUnsafePaths,
      reason: `Unsafe target path(s) rejected (traversal or external symlink): ${resolved.rejectedUnsafePaths.join(', ')}`,
      recommendedAction: 'Replace unsafe target paths or external symlinks with workspace-relative paths.'
    };
  }

  const backendMatchedFiles = resolved.expandedFiles.filter(
    (f) =>
      !TEST_FILE_RE.test(f) &&
      (/(?:^|\/)(?:backend|server|api|app|db|database|store|services?|repositories|src)\//i.test(f) ||
        /(?:server|app|index|database|db|api)\.(?:[cm]?js|[cm]?ts)$/i.test(f))
  );
  const candidateCheckFiles = backendMatchedFiles.length > 0 ? backendMatchedFiles : resolved.expandedFiles.filter((f) => !TEST_FILE_RE.test(f));

  const matchedEntrypoints = candidateCheckFiles.filter((rel) =>
    isSubstantiveBackendEntryFile(path.resolve(canonicalRoot, rel))
  );

  if (matchedEntrypoints.length > 0) {
    return {
      ok: true,
      mode: 'matched',
      matchedEntrypoints,
      expectedPaths: targetPatterns.map(normalizeRelativePattern).filter(Boolean),
      actualPaths: matchedEntrypoints,
      reason: `Verified runnable backend handler(s) in: ${matchedEntrypoints.slice(0, 6).join(', ')}`,
      recommendedAction: 'None required.'
    };
  }

  // Scan the rest of the workspace to detect architecture path mismatch (e.g., src/server.js vs planned backend/src/**).
  const walked = walkWorkspaceContainedFiles(canonicalRoot);
  const fallbackEntrypoints = walked.files
    .filter((f) => !TEST_FILE_RE.test(f) && /\.(?:[cm]?js|[cm]?ts)$/i.test(f))
    .filter((rel) => isSubstantiveBackendEntryFile(path.resolve(canonicalRoot, rel)));

  if (fallbackEntrypoints.length > 0) {
    return {
      ok: false,
      mode: 'reconciled_mismatch',
      matchedEntrypoints: fallbackEntrypoints,
      expectedPaths: targetPatterns.map(normalizeRelativePattern).filter(Boolean),
      actualPaths: fallbackEntrypoints.slice(0, 12),
      reason: `Planned backend targets (${targetPatterns.join(', ')}) do not contain runnable HTTP/DB handlers, but runnable implementation exists at: ${fallbackEntrypoints.slice(0, 6).join(', ')}.`,
      recommendedAction:
        'Reconcile planned target_files with the actual working directory layout (or wire backend entrypoint wrappers) without rewriting working files.'
    };
  }

  return {
    ok: false,
    mode: 'missing_runnable_handler',
    matchedEntrypoints: [],
    expectedPaths: targetPatterns.map(normalizeRelativePattern).filter(Boolean),
    actualPaths: resolved.expandedFiles.slice(0, 12),
    reason: `Backend target(s) (${targetPatterns.join(', ')}) lack runnable HTTP/DB handler logic.`,
    recommendedAction: 'Implement a runnable HTTP server and/or database handler module inside the approved backend targets and cover it with integration tests.'
  };
}

export interface TargetValidationResult {
  ok: boolean;
  normalized: string[];
  rejected: Array<{ pattern: string; reason: string }>;
}

/**
 * Validates user- or auto-proposed target_files patterns strictly:
 * rejects empty values, traversal, absolute/drive paths, external symlinks, and runtime data/** dirs.
 */
export function validateProposedTargetFiles(
  workspacePath: string | null | undefined,
  patterns: readonly string[]
): TargetValidationResult {
  const normalized: string[] = [];
  const rejected: Array<{ pattern: string; reason: string }> = [];
  const seen = new Set<string>();

  for (const raw of patterns) {
    const cleaned = String(raw ?? '').trim();
    if (!cleaned) continue;
    const slashNorm = normalizeRelativePattern(cleaned);
    if (isUnsafeTargetPath(cleaned) || /[[:cntrl:]]|[\u0000-\u001f]/.test(cleaned)) {
      rejected.push({ pattern: cleaned, reason: 'Unsafe target path (traversal, absolute path, or control char).' });
      continue;
    }
    if (/^(?:\.\/)?data(?:\/|$)/i.test(slashNorm)) {
      rejected.push({ pattern: cleaned, reason: 'Runtime data/** paths cannot be added to source target_files.' });
      continue;
    }
    if (!seen.has(slashNorm)) {
      seen.add(slashNorm);
      normalized.push(slashNorm);
    }
  }

  if (workspacePath && normalized.length > 0 && fs.existsSync(workspacePath)) {
    const resolved = resolveSafeTargetPatterns(workspacePath, normalized);
    for (const unsafe of resolved.rejectedUnsafePaths) {
      rejected.push({ pattern: unsafe, reason: 'External symlink or path escaping canonical workspace.' });
    }
  }

  return {
    ok: rejected.length === 0 && normalized.length > 0,
    normalized,
    rejected
  };
}

/**
 * Suggests concrete workspace-relative target_files when planned targets missed the actual
 * working layout (reconciled_mismatch), dynamically derived from on-disk source/script/test folders
 * while excluding runtime data/** and empty planned directories.
 */
export function suggestReconciledTargetFiles(
  workspacePath: string,
  currentTargets: readonly string[],
  layoutCheck: BackendLayoutReconciliationResult | null
): string[] {
  if (
    !layoutCheck ||
    layoutCheck.ok ||
    layoutCheck.mode !== 'reconciled_mismatch' ||
    layoutCheck.matchedEntrypoints.length === 0
  ) {
    return currentTargets.map(normalizeRelativePattern).filter(Boolean);
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(workspacePath);
  } catch {
    return currentTargets.map(normalizeRelativePattern).filter(Boolean);
  }

  const walked = walkWorkspaceContainedFiles(canonicalRoot);
  const nonDataFiles = walked.files.filter((f) => !/^(?:\.\/)?data(?:\/|$)/i.test(f));
  const suggestions: string[] = [];
  const addSuggestion = (pat: string) => {
    const norm = normalizeRelativePattern(pat);
    if (!norm || /^(?:\.\/)?data(?:\/|$)/i.test(norm)) return;
    if (!suggestions.includes(norm)) suggestions.push(norm);
  };

  // Preserve valid existing literal root files (e.g., package.json, tsconfig.json) and non-empty planned globs.
  const currentNorm = currentTargets.map(normalizeRelativePattern).filter(Boolean);
  if (nonDataFiles.includes('package.json')) {
    addSuggestion('package.json');
  }
  for (const pat of currentNorm) {
    if (!isGlobPattern(pat) && nonDataFiles.includes(pat)) {
      addSuggestion(pat);
    }
  }

  // Add scripts/** (or single script file) and non-empty matched entrypoint top directories (e.g. src/**).
  const scriptFiles = nonDataFiles.filter((f) => /^scripts\//i.test(f));
  if (scriptFiles.length === 1) {
    addSuggestion(scriptFiles[0]);
  } else if (scriptFiles.length > 1) {
    addSuggestion('scripts/**');
  }

  for (const entry of layoutCheck.matchedEntrypoints) {
    const normEntry = normalizeRelativePattern(entry);
    const parts = normEntry.split('/').filter(Boolean);
    if (parts.length > 1) {
      addSuggestion(`${parts[0]}/**`);
    } else if (parts[0]) {
      addSuggestion(parts[0]);
    }
  }

  // Keep any non-empty planned directory globs (e.g., backend/src/** if wrapper/helpers exist on disk).
  for (const pat of currentNorm) {
    if (isGlobPattern(pat)) {
      const re = globPatternToRegExp(pat);
      if (nonDataFiles.some((f) => re.test(f))) {
        addSuggestion(pat);
      }
    }
  }

  // Include existing test/tests folders if tests exist on disk.
  for (const dir of ['test', 'tests', 'spec']) {
    if (nonDataFiles.some((f) => f.toLowerCase().startsWith(`${dir}/`))) {
      addSuggestion(`${dir}/**`);
    }
  }

  const validated = validateProposedTargetFiles(canonicalRoot, suggestions);
  return validated.ok && validated.normalized.length > 0
    ? validated.normalized
    : currentNorm;
}
