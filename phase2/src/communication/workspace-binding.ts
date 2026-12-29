import fs from 'node:fs';
import path from 'node:path';
import { resolveSharedStoreLocation } from '../storage/shared-store-path.js';
import { DEFAULT_PROJECT_ID, type ProjectRecord } from './schemas.js';

type Env = Record<string, string | undefined>;

function overlaps(a: string, b: string): boolean {
  const contains = (root: string, child: string) => {
    const rel = path.relative(root, child);
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
  };
  return contains(a,b) || contains(b,a);
}

// A string override alone is insufficient proof of an isolated store.
export function isolatedTestPair(env: Env, workspace: string): boolean {
  try {
    const loc = resolveSharedStoreLocation(env);
    if (!path.isAbsolute(env.DEVBRIDGE_STORE_DIR?.trim() ?? '') ||
        loc.storeScope !== 'custom-test-store' || !path.isAbsolute(workspace)) return false;
    const real = (p: string): string => {
      if (fs.existsSync(p)) return fs.realpathSync.native(p);
      const parent = path.dirname(p);
      if (parent === p) throw new Error('Unresolved volume');
      return path.join(real(parent), path.basename(p));
    };
    const store = real(loc.storeRoot);
    const ws = real(workspace);
    const homeStore = real(resolveSharedStoreLocation({}).storeRoot);
    return !overlaps(store,homeStore) && !overlaps(ws,homeStore) && !overlaps(store,ws)
      && !path.relative(loc.storeRoot,store) && !path.relative(workspace,ws);
  } catch { return false; }
}

export function workspaceMatchesProject(env: Env, workspace: string, project: ProjectRecord,
  projects: readonly ProjectRecord[]): boolean {
  try {
    if (!path.isAbsolute(workspace) || !fs.statSync(workspace).isDirectory()) return false;
    const pinned = env.DEVBRIDGE_PROPOSAL_PROJECT_ID?.trim();
    if (pinned && pinned !== project.project_id) return false;
    const ws = fs.realpathSync.native(workspace);
    const store = fs.realpathSync.native(resolveSharedStoreLocation(env).storeRoot);
    if (overlaps(ws,store) || path.relative(workspace,ws)) return false;
    if (path.isAbsolute(project.approved_workspace_ref)) {
      return !path.relative(ws, fs.realpathSync.native(project.approved_workspace_ref));
    }
    // Legacy isolated fixtures register a logical relative workspace reference.
    // Only infer that binding for a single non-seed project in a disposable store.
    if (pinned) return true;
    const own = projects.filter(p => p.project_id !== DEFAULT_PROJECT_ID);
    return isolatedTestPair(env,workspace) &&
      (own.length === 0 ? project.project_id === DEFAULT_PROJECT_ID :
       own.length === 1 && own[0].project_id === project.project_id);
  } catch { return false; }
}
