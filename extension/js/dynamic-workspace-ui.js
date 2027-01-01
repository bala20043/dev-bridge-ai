(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  const STATUS_ICON = Object.freeze({
    PLANNED: '○',
    PENDING: '○',
    BLOCKED: '⊘',
    GENERATING: '◐',
    GENERATED: '◑',
    VALIDATING: '◒',
    VERIFIED: '●',
    CORRECTION_REQUIRED: '△',
    CORRECTING: '↻',
    FAILED: '✕',
    COMPLETED: '✓'
  });

  function node(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  /**
   * Honest multi-stage progress calculator.
   * Reserves 100% strictly for genuinely completed, reviewed, and delivered projects.
   */
  function calculateProjectProgress({
    planReady = false,
    totalFiles = 0,
    generatedFiles = 0,
    verifiedFiles = 0,
    testsPassed = false,
    reviewAccepted = false,
    delivered = false
  } = {}) {
    if (delivered && reviewAccepted && testsPassed && totalFiles > 0 && verifiedFiles >= totalFiles) {
      return { percent: 100, label: 'Delivered & Verified' };
    }
    const total = Math.max(1, Number(totalFiles) || 1);
    let score = 0;
    if (planReady) score += 10;
    score += Math.round((Math.min(generatedFiles, total) / total) * 35);
    score += Math.round((Math.min(verifiedFiles, total) / total) * 25);
    if (testsPassed) score += 15;
    if (reviewAccepted) score += 10;
    return {
      percent: Math.min(99, score),
      label: reviewAccepted ? 'Ready for Delivery' : testsPassed ? 'Pending Review' : generatedFiles > 0 ? 'In Verification' : planReady ? 'Planned' : 'Pending'
    };
  }

  /** Builds a nested folder tree structure from flat manifest files. */
  function buildFolderTree(files) {
    const root = { name: '', path: '', children: new Map(), files: [] };
    for (const f of Array.isArray(files) ? files : []) {
      const rel = String(f.relativePath || f.path || '').replace(/\\/g, '/');
      if (!rel) continue;
      const parts = rel.split('/');
      let cur = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        const nextPath = cur.path ? `${cur.path}/${seg}` : seg;
        if (!cur.children.has(seg)) {
          cur.children.set(seg, { name: seg, path: nextPath, children: new Map(), files: [] });
        }
        cur = cur.children.get(seg);
      }
      cur.files.push({ ...f, relativePath: rel, fileName: parts[parts.length - 1] });
    }
    return root;
  }

  function countTreeFiles(folder) {
    let total = folder.files.length;
    let verified = folder.files.filter((f) => f.verificationStatus === 'VERIFIED' || f.status === 'VERIFIED').length;
    for (const child of folder.children.values()) {
      const c = countTreeFiles(child);
      total += c.total;
      verified += c.verified;
    }
    return { total, verified };
  }

  /**
   * Renders an accessible, strict-CSP Interactive Project File Tree.
   * Zero innerHTML, zero inline styles, zero inline event handlers.
   */
  function renderFileTreePanel({ files = [], onSelectFile = null } = {}) {
    const wrap = node('section', 'card stack');
    wrap.setAttribute('aria-label', 'Project Files Tree');

    const header = node('div', 'row db-justify-between db-align-center');
    header.appendChild(node('h3', 'card-title', `Project Files (${files.length})`));

    const controls = node('div', 'row db-gap-2');
    const searchInput = node('input', 'input');
    searchInput.type = 'search';
    searchInput.placeholder = 'Search files...';
    searchInput.setAttribute('aria-label', 'Search project files');

    const statusSelect = node('select', 'input');
    statusSelect.setAttribute('aria-label', 'Filter files by status');
    for (const optVal of ['ALL', 'PENDING', 'GENERATING', 'GENERATED', 'VALIDATING', 'VERIFIED', 'CORRECTION_REQUIRED', 'CORRECTING', 'FAILED', 'BLOCKED']) {
      const opt = node('option', '', optVal === 'ALL' ? 'All statuses' : optVal);
      opt.value = optVal;
      statusSelect.appendChild(opt);
    }

    const expandAllBtn = node('button', 'btn btn-secondary btn-sm', 'Expand all');
    expandAllBtn.type = 'button';
    const collapseAllBtn = node('button', 'btn btn-secondary btn-sm', 'Collapse all');
    collapseAllBtn.type = 'button';
    controls.append(searchInput, statusSelect, expandAllBtn, collapseAllBtn);
    header.appendChild(controls);
    wrap.appendChild(header);

    const treeContainer = node('div', 'stack');
    treeContainer.setAttribute('role', 'tree');
    const detailPanel = node('div', 'card stack');
    detailPanel.setAttribute('aria-live', 'polite');
    detailPanel.appendChild(node('p', 'text-small text-muted', 'Select a file to inspect details and dependencies.'));

    const expanded = new Set();
    const allFolderPaths = new Set();
    const collectPaths = (folder) => {
      if (folder.path) allFolderPaths.add(folder.path);
      for (const ch of folder.children.values()) collectPaths(ch);
    };
    collectPaths(buildFolderTree(files));
    allFolderPaths.forEach((p) => expanded.add(p));

    const showDetails = (file) => {
      detailPanel.textContent = '';
      detailPanel.appendChild(node('strong', '', file.relativePath));
      const st = file.verificationStatus || file.generationStatus || file.status || 'PENDING';
      detailPanel.appendChild(node('div', 'text-small', `Status: ${STATUS_ICON[st] || '○'} ${st} · Type: ${file.fileType || 'file'}`));
      if (file.purpose) detailPanel.appendChild(node('div', 'text-small text-muted', `Purpose: ${file.purpose}`));
      if (file.assignedTaskId) detailPanel.appendChild(node('div', 'text-small', `Task: ${file.assignedTaskId}`));
      if (Array.isArray(file.dependencies) && file.dependencies.length > 0) {
        detailPanel.appendChild(node('div', 'text-small', `Dependencies: ${file.dependencies.join(', ')}`));
      }
      if (typeof onSelectFile === 'function') onSelectFile(file, detailPanel);
    };

    const draw = () => {
      treeContainer.textContent = '';
      const q = searchInput.value.trim().toLowerCase();
      const sf = statusSelect.value;
      const filtered = files.filter((f) => {
        const rel = String(f.relativePath || f.path || '').toLowerCase();
        const st = String(f.verificationStatus || f.generationStatus || f.status || 'PENDING');
        if (q && !rel.includes(q)) return false;
        if (sf !== 'ALL' && st !== sf) return false;
        return true;
      });
      if (filtered.length === 0) {
        treeContainer.appendChild(node('p', 'text-small text-muted', 'No files match the current filter.'));
        return;
      }

      const root = buildFolderTree(filtered);
      const renderFolder = (folder, depth) => {
        const ul = node('ul', 'stack');
        ul.setAttribute('role', depth === 0 ? 'group' : 'group');

        for (const ch of [...folder.children.values()].sort((a, b) => a.name.localeCompare(b.name))) {
          const li = node('li', '');
          li.setAttribute('role', 'treeitem');
          const isOpen = expanded.has(ch.path);
          li.setAttribute('aria-expanded', String(isOpen));
          const stats = countTreeFiles(ch);
          const btn = node('button', 'btn btn-ghost btn-sm', `${isOpen ? '▾' : '▸'} ${ch.name}/ (${stats.verified}/${stats.total} verified)`);
          btn.type = 'button';
          btn.addEventListener('click', () => {
            if (expanded.has(ch.path)) expanded.delete(ch.path);
            else expanded.add(ch.path);
            draw();
          });
          li.appendChild(btn);
          if (isOpen) li.appendChild(renderFolder(ch, depth + 1));
          ul.appendChild(li);
        }

        for (const f of [...folder.files].sort((a, b) => a.fileName.localeCompare(b.fileName))) {
          const li = node('li', '');
          li.setAttribute('role', 'treeitem');
          const st = String(f.verificationStatus || f.generationStatus || f.status || 'PENDING');
          const btn = node('button', 'btn btn-ghost btn-sm', `${STATUS_ICON[st] || '○'} ${f.fileName} — ${st}`);
          btn.type = 'button';
          btn.addEventListener('click', () => showDetails(f));
          li.appendChild(btn);
          ul.appendChild(li);
        }
        return ul;
      };
      treeContainer.appendChild(renderFolder(root, 0));
    };

    searchInput.addEventListener('input', draw);
    statusSelect.addEventListener('change', draw);
    expandAllBtn.addEventListener('click', () => { allFolderPaths.forEach((p) => expanded.add(p)); draw(); });
    collapseAllBtn.addEventListener('click', () => { expanded.clear(); draw(); });

    draw();
    wrap.append(treeContainer, detailPanel);
    return wrap;
  }

  /**
   * Renders a lightweight, strict-CSP Visual Task Dependency Graph with accessible list fallback.
   */
  function renderTaskGraphPanel({ tasks = [], waves = [] } = {}) {
    const wrap = node('section', 'card stack');
    wrap.setAttribute('aria-label', 'Development Task Dependency Graph');
    wrap.appendChild(node('h3', 'card-title', `Development Tasks (${tasks.length})`));
    if (!Array.isArray(tasks) || tasks.length === 0) {
      wrap.appendChild(node('p', 'text-small text-muted', 'Architecture and task graph will appear after authorized planning.'));
      return wrap;
    }

    const byId = new Map(tasks.map((t) => [t.taskId, t]));
    const resolvedWaves = Array.isArray(waves) && waves.length > 0 ? waves : [tasks.map((t) => t.taskId)];

    const board = node('div', 'stack');
    resolvedWaves.forEach((waveIds, idx) => {
      const waveBox = node('div', 'card stack');
      waveBox.appendChild(node('div', 'text-small text-muted', `Wave ${idx + 1}`));
      const row = node('div', 'row db-gap-2');
      for (const id of waveIds) {
        const t = byId.get(id);
        if (!t) continue;
        const st = String(t.status || 'PENDING');
        const card = node('div', 'card stack');
        card.setAttribute('data-task-id', id);
        card.appendChild(node('strong', '', `${STATUS_ICON[st] || '○'} ${t.title || id}`));
        card.appendChild(node('div', 'text-small text-muted', `Status: ${st}`));
        if (Array.isArray(t.targetFiles) && t.targetFiles.length > 0) {
          card.appendChild(node('div', 'text-small', `Files: ${t.targetFiles.join(', ')}`));
        }
        if (Array.isArray(t.dependsOn) && t.dependsOn.length > 0) {
          card.appendChild(node('div', 'text-small text-muted', `Depends on: ${t.dependsOn.join(', ')}`));
        }
        row.appendChild(card);
      }
      waveBox.appendChild(row);
      board.appendChild(waveBox);
    });

    wrap.appendChild(board);
    return wrap;
  }

  DevBridge.DynamicWorkspaceUI = {
    STATUS_ICON,
    calculateProjectProgress,
    buildFolderTree,
    renderFileTreePanel,
    renderTaskGraphPanel
  };
})(typeof window !== 'undefined' ? window : globalThis);
