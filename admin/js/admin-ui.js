(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs && typeof attrs === 'object') {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') node.className = v;
        else if (k === 'text') node.textContent = String(v);
        else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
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
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function badge(label, variant) {
    const map = {
      Active: 'success',
      Approved: 'success',
      Success: 'success',
      'Success (Demo)': 'success',
      Premium: 'primary',
      Free: 'neutral',
      Pending: 'warning',
      'Correction Requested': 'warning',
      Suspended: 'error',
      Rejected: 'error'
    };
    const v = variant || map[label] || 'neutral';
    return el('span', { className: `badge badge-${v}`, text: label });
  }

  function formatNumber(n) {
    return Number(n || 0).toLocaleString('en-US');
  }

  function formatDate(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    return Number.isNaN(d.getTime())
      ? String(iso)
      : d.toLocaleString('en-IN', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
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
    const root = document.getElementById('admin-modal-root');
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
    const root = document.getElementById('admin-modal-root');
    if (!root) return;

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
      'aria-labelledby': 'admin-modal-title',
      tabindex: '-1'
    }, [
      el('div', { className: 'modal-header' }, [
        el('h2', { id: 'admin-modal-title', className: 'card-title', text: title }),
        el('button', { type: 'button', className: 'btn btn-ghost btn-sm', 'aria-label': 'Close dialog', onClick: closeModal }, 'Close')
      ]),
      el('div', { className: 'stack-sm' }, body),
      footerButtons ? el('div', { className: 'modal-footer' }, footerButtons) : null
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
    (focusables[0] || card).focus();
  }

  function toast(message) {
    const root = document.getElementById('admin-toast-root');
    if (!root) return;
    const item = el('div', { className: 'toast', text: message });
    root.appendChild(item);
    global.setTimeout(() => item.remove(), 4000);
  }

  function downloadTextFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    global.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  DevBridgeAdmin.UI = {
    el,
    clear,
    badge,
    formatNumber,
    formatDate,
    openModal,
    closeModal,
    toast,
    downloadTextFile
  };
})(window);
