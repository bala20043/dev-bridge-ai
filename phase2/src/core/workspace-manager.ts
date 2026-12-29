import { execFileSync } from 'node:child_process';
import { DevBridgeDomainError } from '../communication/schemas.js';
import {
  validateAndAuthorizeWorkspacePath,
  validateOrCreateWorkspacePath,
  type WorkspaceGuardOptions
} from '../bridge/workspace-guard.js';
import type { EventManager } from './event-manager.js';
import type { StateManager } from './state-manager.js';
import type { CoreResponse } from './types.js';

export class WorkspaceManager {
  public readonly workspaceGuard: WorkspaceGuardOptions;
  private readonly stateManager: StateManager;
  private readonly eventManager: EventManager;
  private readonly browseFolderOverride?: () => string | null;

  public constructor(
    workspaceGuard: WorkspaceGuardOptions,
    stateManager: StateManager,
    eventManager: EventManager,
    browseFolderOverride?: () => string | null
  ) {
    this.workspaceGuard = workspaceGuard;
    this.stateManager = stateManager;
    this.eventManager = eventManager;
    this.browseFolderOverride = browseFolderOverride;
  }

  public validateWorkspace(params: {
    workspacePath: string;
    createIfMissing?: boolean;
    approvedByUser?: boolean;
  }): CoreResponse {
    if (params.approvedByUser !== true) {
      throw new DevBridgeDomainError(
        'EXPLICIT_APPROVAL_REQUIRED',
        'Explicit user approval (approvedByUser=true) is required.'
      );
    }
    const result = validateOrCreateWorkspacePath(String(params.workspacePath ?? ''), {
      ...this.workspaceGuard,
      createIfMissing: params.createIfMissing === true
    });
    return {
      ok: true,
      status: 200,
      body: { ok: true, valid: true, canonicalPath: result.canonicalPath, created: result.created }
    };
  }

  public browseWorkspace(params: { approvedByUser?: boolean }): CoreResponse {
    if (params.approvedByUser !== true) {
      throw new DevBridgeDomainError(
        'EXPLICIT_APPROVAL_REQUIRED',
        'Explicit user approval (approvedByUser=true) is required.'
      );
    }
    let chosen = '';
    if (this.browseFolderOverride) {
      chosen = String(this.browseFolderOverride() ?? '').trim();
    } else {
      if (process.platform !== 'win32') {
        throw new DevBridgeDomainError(
          'BROWSE_UNSUPPORTED',
          'Native folder picker is only supported on Windows hosts; enter an absolute path.'
        );
      }
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
        "$d.Description = 'Select DevBridge Project Workspace Folder';",
        '$d.ShowNewFolderButton = $true;',
        'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }'
      ].join(' ');
      chosen = execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: false
      }).trim();
    }
    if (!chosen) {
      return { ok: false, status: 200, body: { ok: false, cancelled: true } };
    }
    const canonical = validateAndAuthorizeWorkspacePath(chosen, this.workspaceGuard);
    return { ok: true, status: 200, body: { ok: true, selectedPath: canonical } };
  }

  public authorizeWorkspace(
    userId: string,
    params: { projectId: string; workspacePath: string; approvedByUser?: boolean }
  ): CoreResponse {
    if (params.approvedByUser !== true) {
      throw new DevBridgeDomainError(
        'EXPLICIT_APPROVAL_REQUIRED',
        'Explicit user approval (approvedByUser=true) is required.'
      );
    }
    const projectId = String(params.projectId ?? '').trim();
    const rawWorkspace = String(params.workspacePath ?? '');
    if (!projectId) {
      throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
    }
    const canonical = validateAndAuthorizeWorkspacePath(rawWorkspace, this.workspaceGuard);
    this.stateManager.writeUserWorkspace(userId, projectId, canonical);
    this.eventManager.appendProjectLog(userId, projectId, {
      eventType: 'WORKSPACE_AUTHORIZED',
      summary: 'Authorized local workspace folder.',
      metadata: { authorizedPath: canonical }
    });
    return { ok: true, status: 200, body: { ok: true, projectId, authorizedPath: canonical } };
  }

  public requireAuthorizedWorkspace(userId: string, projectId: string): string {
    const entry = this.stateManager.readUserWorkspaces(userId)[projectId];
    if (!entry || !String(entry.workspacePath ?? '').trim()) {
      throw new DevBridgeDomainError(
        'WORKSPACE_NOT_AUTHORIZED',
        'Local workspace folder must be explicitly authorized before starting execution.'
      );
    }
    return validateAndAuthorizeWorkspacePath(entry.workspacePath, this.workspaceGuard);
  }

  public verifyAuthorizedRecoveryWorkspace(
    userId: string,
    projectId: string,
    project: Record<string, unknown>,
    bodyWorkspacePath: unknown
  ): { ok: true; canonicalPath: string } | { ok: false; response: CoreResponse } {
    const authorizedEntry = this.stateManager.readUserWorkspaces(userId)[projectId];
    if (!authorizedEntry || !String(authorizedEntry.workspacePath ?? '').trim()) {
      return {
        ok: false,
        response: {
          ok: false,
          status: 403,
          body: {
            ok: false,
            code: 'WORKSPACE_NOT_AUTHORIZED',
            message:
              'Local workspace folder must be explicitly authorized for this signed-in account and project before recovery.'
          }
        }
      };
    }

    let authorizedCanonical: string;
    try {
      authorizedCanonical = validateAndAuthorizeWorkspacePath(
        authorizedEntry.workspacePath,
        this.workspaceGuard
      );
    } catch (err) {
      const code = err instanceof DevBridgeDomainError ? err.code : 'WORKSPACE_NOT_FOUND';
      const msg = err instanceof Error ? err.message : 'Authorized workspace directory is invalid or missing.';
      return { ok: false, response: { ok: false, status: 403, body: { ok: false, code, message: msg } } };
    }

    const normCmp = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const dbRefs = [project.approved_workspace_ref, project.workspace_path, project.folder_ref]
      .map((r) => String(r ?? '').trim())
      .filter(Boolean);
    for (const ref of dbRefs) {
      let refCanonical: string;
      try {
        refCanonical = validateAndAuthorizeWorkspacePath(ref, this.workspaceGuard);
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'Project approved workspace reference is invalid or inaccessible.';
        return {
          ok: false,
          response: { ok: false, status: 409, body: { ok: false, code: 'WORKSPACE_BINDING_MISMATCH', message: msg } }
        };
      }
      if (normCmp(refCanonical) !== normCmp(authorizedCanonical)) {
        return {
          ok: false,
          response: {
            ok: false,
            status: 409,
            body: {
              ok: false,
              code: 'WORKSPACE_BINDING_MISMATCH',
              message:
                'Paired authorized workspace directory does not match the project approved workspace reference.'
            }
          }
        };
      }
    }

    const bodyWs = String(bodyWorkspacePath ?? '').trim();
    if (bodyWs) {
      let bodyCanonical: string;
      try {
        bodyCanonical = validateAndAuthorizeWorkspacePath(bodyWs, this.workspaceGuard);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Selected workspace folderRef is invalid or inaccessible.';
        return {
          ok: false,
          response: { ok: false, status: 409, body: { ok: false, code: 'WORKSPACE_BINDING_MISMATCH', message: msg } }
        };
      }
      if (normCmp(bodyCanonical) !== normCmp(authorizedCanonical)) {
        return {
          ok: false,
          response: {
            ok: false,
            status: 409,
            body: {
              ok: false,
              code: 'WORKSPACE_BINDING_MISMATCH',
              message: 'Selected folderRef does not match the paired authorized workspace directory.'
            }
          }
        };
      }
    }

    return { ok: true, canonicalPath: authorizedCanonical };
  }
}

