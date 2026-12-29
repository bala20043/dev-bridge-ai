import fs from 'node:fs';
import path from 'node:path';
import { DevBridgeDomainError } from '../communication/schemas.js';

export interface WorkspaceGuardOptions {
  allowedRoots?: readonly string[];
}

const SENSITIVE_DIR_NAMES = new Set(['.ssh', '.gemini', '.aws', '.gnupg', '.devbridge-ai']);

function isSensitiveSystemPath(canonicalPath: string): boolean {
  const normalized = canonicalPath.replace(/\\/g, '/').toLowerCase();
  const blockedPrefixes = [
    'c:/windows',
    'c:/program files',
    'c:/program files (x86)',
    '/etc',
    '/usr',
    '/bin',
    '/sbin',
    '/system',
    '/private/etc'
  ];
  for (const prefix of blockedPrefixes) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  const parts = normalized.split('/').filter(Boolean);
  return parts.some((seg) => SENSITIVE_DIR_NAMES.has(seg));
}

function assertNoSymlinkOrJunctionInChain(targetPath: string): void {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  const rel = resolved.slice(parsed.root.length);
  const segments = rel.split(path.sep).filter(Boolean);

  let current = parsed.root;
  for (const segment of segments) {
    current = path.join(current, segment);
    if (!fs.existsSync(current)) {
      throw new DevBridgeDomainError(
        'WORKSPACE_NOT_FOUND',
        'Approved workspace directory does not exist.'
      );
    }
    const lst = fs.lstatSync(current);
    if (lst.isSymbolicLink()) {
      throw new DevBridgeDomainError(
        'SYMLINK_OR_JUNCTION_FORBIDDEN',
        'Symlinks and NTFS junctions are not allowed in approved workspace paths.'
      );
    }
  }
}

export function validateAndAuthorizeWorkspacePath(
  rawPath: string,
  options: WorkspaceGuardOptions = {}
): string {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed || /[\x00-\x1f]/.test(trimmed) || trimmed.includes('..')) {
    throw new DevBridgeDomainError(
      'INVALID_WORKSPACE_REF',
      'Workspace path must be a clean absolute path without traversal.'
    );
  }
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new DevBridgeDomainError(
      'UNC_PATH_FORBIDDEN',
      'Network UNC paths are not allowed for local workspace authorization.'
    );
  }
  if (!path.isAbsolute(trimmed)) {
    throw new DevBridgeDomainError(
      'RELATIVE_PATH_FORBIDDEN',
      'Workspace path must be an absolute local directory path.'
    );
  }

  const resolved = path.resolve(trimmed);
  assertNoSymlinkOrJunctionInChain(resolved);

  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new DevBridgeDomainError(
      'WORKSPACE_NOT_DIRECTORY',
      'Approved workspace path must be an existing directory.'
    );
  }

  const canonical = fs.realpathSync(resolved);
  const compareA = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const compareB = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  if (compareA !== compareB) {
    throw new DevBridgeDomainError(
      'SYMLINK_OR_JUNCTION_FORBIDDEN',
      'Workspace path resolved through an alias, symlink, or junction.'
    );
  }

  if (isSensitiveSystemPath(canonical)) {
    throw new DevBridgeDomainError(
      'SENSITIVE_PATH_FORBIDDEN',
      'System and credential directories cannot be authorized as workspaces.'
    );
  }

  if (options.allowedRoots && options.allowedRoots.length > 0) {
    let contained = false;
    for (const root of options.allowedRoots) {
      const canonicalRoot = fs.realpathSync(path.resolve(root));
      const cPath = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
      const cRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
      if (cPath === cRoot || cPath.startsWith(`${cRoot}${path.sep}`)) {
        contained = true;
        break;
      }
    }
    if (!contained) {
      throw new DevBridgeDomainError(
        'OUTSIDE_ALLOWED_ROOT',
        'Workspace path is outside the allowed local workspace roots.'
      );
    }
  }

  return canonical;
}

export function validateOrCreateWorkspacePath(
  rawPath: string,
  options: WorkspaceGuardOptions & { createIfMissing?: boolean } = {}
): { canonicalPath: string; created: boolean } {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed || /[\x00-\x1f]/.test(trimmed) || trimmed.includes('..')) {
    throw new DevBridgeDomainError(
      'INVALID_WORKSPACE_REF',
      'Workspace path must be a clean absolute path without traversal.'
    );
  }
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new DevBridgeDomainError(
      'UNC_PATH_FORBIDDEN',
      'Network UNC paths are not allowed for local workspace authorization.'
    );
  }
  if (!path.isAbsolute(trimmed)) {
    throw new DevBridgeDomainError(
      'RELATIVE_PATH_FORBIDDEN',
      'Workspace path must be an absolute local directory path.'
    );
  }

  const resolved = path.resolve(trimmed);
  if (fs.existsSync(resolved)) {
    return {
      canonicalPath: validateAndAuthorizeWorkspacePath(resolved, options),
      created: false
    };
  }

  if (!options.createIfMissing) {
    throw new DevBridgeDomainError(
      'WORKSPACE_NOT_FOUND',
      'Approved workspace directory does not exist.'
    );
  }

  if (isSensitiveSystemPath(resolved)) {
    throw new DevBridgeDomainError(
      'SENSITIVE_PATH_FORBIDDEN',
      'System and credential directories cannot be created as workspaces.'
    );
  }

  // Verify existing ancestor chain has no symlinks/junctions before creating
  let cursor = path.dirname(resolved);
  while (cursor && !fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (cursor && fs.existsSync(cursor)) {
    assertNoSymlinkOrJunctionInChain(cursor);
  }

  if (options.allowedRoots && options.allowedRoots.length > 0) {
    let withinRoot = false;
    const normTarget = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    for (const root of options.allowedRoots) {
      const canonicalRoot = fs.realpathSync(path.resolve(root));
      const cRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
      if (normTarget === cRoot || normTarget.startsWith(`${cRoot}${path.sep}`)) {
        withinRoot = true;
        break;
      }
    }
    if (!withinRoot) {
      throw new DevBridgeDomainError(
        'OUTSIDE_ALLOWED_ROOT',
        'Workspace path is outside the allowed local workspace roots.'
      );
    }
  }

  fs.mkdirSync(resolved, { recursive: true });
  return {
    canonicalPath: validateAndAuthorizeWorkspacePath(resolved, options),
    created: true
  };
}

