(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  const SVG_NS = 'http://www.w3.org/2000/svg';

  const ICON_PATHS = {
    home: 'M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1v-9.5z',
    folder: 'M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z',
    plus: 'M12 5v14M5 12h14',
    check: 'M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11',
    activity: 'M3 12h4l3-7 4 14 3-7h4',
    memory: 'M4 5h16v14H4zM8 9h8M8 13h5',
    shield: 'M12 3l8 3v6c0 5-3.4 8.7-8 10-4.6-1.3-8-5-8-10V6l8-3z',
    link: 'M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.5 1.5M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7L13 18',
    gauge: 'M12 14l4-4M4.9 19a9 9 0 1 1 14.2 0',
    settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .66.39 1.26 1 1.51.31.14.66.2 1 .2H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
    help: 'M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z',
    menu: 'M4 6h16M4 12h16M4 18h16',
    close: 'M6 6l12 12M18 6L6 18'
  };

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs && typeof attrs === 'object') {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') {
          node.className = v;
        } else if (k === 'text') {
          node.textContent = String(v);
        } else if (k === 'value') {
          if (node.tagName === 'TEXTAREA') {
            node.textContent = String(v);
          }
          node.value = String(v);
        } else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k === 'dataset' && typeof v === 'object') {
          for (const [dk, dv] of Object.entries(v)) {
            node.dataset[dk] = String(dv);
          }
        } else if (v === true) {
          node.setAttribute(k, '');
        } else {
          node.setAttribute(k, String(v));
        }
      }
    }
    if (children !== undefined && children !== null) {
      const appendChildren = (item) => {
        if (item === undefined || item === null || item === false) return;
        if (Array.isArray(item)) {
          for (const sub of item) appendChildren(sub);
        } else if (typeof item === 'string' || typeof item === 'number') {
          node.appendChild(document.createTextNode(String(item)));
        } else {
          node.appendChild(item);
        }
      };
      appendChildren(children);
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function icon(name, className) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (className) svg.setAttribute('class', className);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICON_PATHS[name] || ICON_PATHS.folder);
    svg.appendChild(path);
    return svg;
  }

  function statusBadge(label, explicitVariant) {
    const variant = explicitVariant || DevBridge.Config.STATUS_BADGE_MAP[label] || 'neutral';
    return el('span', { className: `badge badge-${variant}` }, [
      el('span', { className: 'status-dot', 'aria-hidden': 'true' }),
      label
    ]);
  }

  function progressBar(percent, variant) {
    const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
    const step = Math.round(clamped / 5) * 5;
    const fill = el('div', {
      className: `progress-fill w-pct-${step}${variant ? ` is-${variant}` : ''}`
    });
    return el('div', {
      className: 'progress-track',
      role: 'progressbar',
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': String(clamped)
    }, fill);
  }

  function banner(tone, title, message, actions, technicalDetails) {
    const detailsText = typeof technicalDetails === 'string' ? technicalDetails.trim() : '';
    return el('div', { className: `alert alert-${tone}`, role: tone === 'error' ? 'alert' : 'status' }, [
      el('div', {}, [
        title ? el('div', { className: 'alert-title', text: title }) : null,
        el('div', { text: message }),
        detailsText
          ? el('details', { className: 'mt-2 text-small' }, [
              el('summary', { text: 'Technical Details' }),
              el('div', { className: 'mono text-muted mt-1', text: detailsText })
            ])
          : null
      ]),
      actions ? el('div', { className: 'row' }, actions) : null
    ]);
  }

  function staleBanner(syncStatus) {
    if (!syncStatus || !syncStatus.stale) return null;
    const when = syncStatus.lastSuccessAt ? ` Last synced ${formatDate(syncStatus.lastSuccessAt)}.` : '';
    const err = syncStatus.lastError ? ` Reason: ${syncStatus.lastError}.` : '';
    return banner(
      'warning',
      'Showing Cached Data (Refresh Failed)',
      `Could not refresh latest cloud state; displaying last known saved records.${when}${err}`
    );
  }

  function emptyState(title, description, actionNodes) {
    return el('div', { className: 'empty-state' }, [
      el('img', {
        src: 'assets/images/empty-projects.svg',
        alt: '',
        className: 'empty-state-img'
      }),
      el('h2', { className: 'empty-state-title', text: title }),
      el('p', { className: 'empty-state-desc', text: description }),
      actionNodes ? el('div', { className: 'row' }, actionNodes) : null
    ]);
  }

  function formatNumber(n) {
    return Number(n || 0).toLocaleString('en-US');
  }

  function formatDate(iso) {
    if (!iso) return 'Not yet';
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      return d.toLocaleString('en-IN', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch (_err) {
      return String(iso);
    }
  }

  function toast(message, tone) {
    const root = document.getElementById('toast-root');
    if (!root) return;
    const item = el('div', { className: `toast${tone ? ` is-${tone}` : ''}` }, [
      el('span', { text: message }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm toast-close',
        'aria-label': 'Dismiss notification',
        onClick: () => item.remove()
      }, '×')
    ]);
    root.appendChild(item);
    global.setTimeout(() => {
      if (item.parentNode) item.remove();
    }, 4500);
  }

  let activeModalKeydown = null;
  let previousFocusElement = null;

  function getFocusableIn(container) {
    if (!container) return [];
    const selector =
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    return [...container.querySelectorAll(selector)].filter(
      (node) => node.getClientRects().length > 0 || node === document.activeElement
    );
  }

  function removeModalListener() {
    if (activeModalKeydown) {
      document.removeEventListener('keydown', activeModalKeydown);
      activeModalKeydown = null;
    }
  }

  function closeModal() {
    removeModalListener();
    const root = document.getElementById('modal-root');
    if (root) clear(root);
    const restoreTarget = previousFocusElement;
    previousFocusElement = null;
    if (
      restoreTarget &&
      typeof restoreTarget.focus === 'function' &&
      document.contains(restoreTarget)
    ) {
      restoreTarget.focus();
    }
  }

  function openModal({ title, body, footerButtons }) {
    const root = document.getElementById('modal-root');
    if (!root) return;

    // Preserve original trigger focus when transitioning modal-to-modal
    if (!activeModalKeydown) {
      previousFocusElement =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    removeModalListener();
    clear(root);

    const card = el('div', {
      className: 'modal-card',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'active-modal-title',
      tabindex: '-1'
    }, [
      el('div', { className: 'modal-header' }, [
        el('h2', { id: 'active-modal-title', className: 'modal-title', text: title }),
        el('button', {
          type: 'button',
          className: 'btn btn-ghost btn-sm',
          'aria-label': 'Close dialog',
          onClick: closeModal
        }, icon('close', 'nav-icon'))
      ]),
      el('div', { className: 'stack-sm' }, body),
      footerButtons && footerButtons.length
        ? el('div', { className: 'modal-footer' }, footerButtons)
        : null
    ]);

    const backdrop = el('div', {
      className: 'modal-backdrop',
      onClick: (e) => {
        if (e.target === backdrop) closeModal();
      }
    }, card);

    root.appendChild(backdrop);

    activeModalKeydown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal();
        return;
      }
      if (e.key === 'Tab') {
        const focusables = getFocusableIn(card);
        if (focusables.length === 0) {
          e.preventDefault();
          card.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!card.contains(document.activeElement)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
          return;
        }
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', activeModalKeydown);

    const focusables = getFocusableIn(card);
    const focusTarget = focusables[0] || card;
    focusTarget.focus();
  }

  function confirmDialog({ title, message, confirmLabel, confirmVariant, onConfirm }) {
    openModal({
      title,
      body: [el('p', { text: message })],
      footerButtons: [
        el('button', { type: 'button', className: 'btn btn-outline', onClick: closeModal }, 'Cancel'),
        el('button', {
          type: 'button',
          className: `btn btn-${confirmVariant || 'primary'}`,
          onClick: async () => {
            closeModal();
            if (onConfirm) await onConfirm();
          }
        }, confirmLabel || 'Confirm')
      ]
    });
  }

  function downloadTextFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    global.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  DevBridge.UI = {
    el,
    clear,
    icon,
    statusBadge,
    progressBar,
    banner,
    staleBanner,
    emptyState,
    formatNumber,
    formatDate,
    toast,
    openModal,
    closeModal,
    confirmDialog,
    downloadTextFile
  };
})(window);
