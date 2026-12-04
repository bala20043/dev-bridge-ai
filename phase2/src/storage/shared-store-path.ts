import os from 'node:os';
import path from 'node:path';

export interface StoreLocationInfo {
  storeRoot: string;
  storeScope: 'user-home-shared-store' | 'custom-test-store';
}

const WINDOWS_HOME_FALLBACK_LABEL = '[USER_HOME]';
const PATH_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/;

/**
 * Resolves the canonical shared-storage root outside plugin install directories
 * and AppData\Local (avoiding MSIX Virtual File System redirection on Windows).
 */
export function resolveSharedStoreLocation(
  env: Record<string, string | undefined> = process.env
): StoreLocationInfo {
  const custom = env.DEVBRIDGE_STORE_DIR?.trim();
  if (custom) {
    if (custom.includes('\0')) {
      throw new Error('Invalid DEVBRIDGE_STORE_DIR: null byte not allowed.');
    }
    return {
      storeRoot: path.resolve(custom),
      storeScope: 'custom-test-store'
    };
  }

  const home = os.homedir();
  if (!home || !path.isAbsolute(home)) {
    throw new Error('Unable to resolve user home directory for canonical shared store.');
  }

  return {
    storeRoot: path.join(home, '.devbridge-ai', 'shared-store'),
    storeScope: 'user-home-shared-store'
  };
}

/**
 * Resolves a safe relative segment chain strictly contained inside storeRoot.
 */
export function resolveSafeStorePath(storeRoot: string, ...segments: string[]): string {
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !PATH_SEGMENT_PATTERN.test(seg)) {
      throw new Error(`Invalid storage path segment "${seg}".`);
    }
  }
  const target = path.resolve(storeRoot, ...segments);
  const normalizedRoot = path.resolve(storeRoot);
  if (
    target !== normalizedRoot &&
    !target.startsWith(`${normalizedRoot}${path.sep}`)
  ) {
    throw new Error('Resolved storage path escaped store root.');
  }
  return target;
}

/**
 * Redacts user home and drive paths from error messages before returning diagnostics.
 */
export function sanitizeDiagnosticMessage(message: string): string {
  const home = os.homedir();
  let clean = message;
  if (home) {
    clean = clean.split(home).join(WINDOWS_HOME_FALLBACK_LABEL);
    clean = clean.split(home.replace(/\\/g, '/')).join(WINDOWS_HOME_FALLBACK_LABEL);
  }
  return clean.replace(/[A-Za-z]:\\[^\s'"]+/g, '[PATH]').slice(0, 300);
}

