(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});

  function clearNode(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function renderFeedback(container, tone, title, message) {
    clearNode(container);
    const box = document.createElement('div');
    box.className = `alert alert-${tone}`;
    box.setAttribute('role', tone === 'error' ? 'alert' : 'status');

    const titleEl = document.createElement('div');
    titleEl.className = 'alert-title';
    titleEl.textContent = title;

    const msgEl = document.createElement('div');
    msgEl.textContent = message;

    box.appendChild(titleEl);
    box.appendChild(msgEl);
    container.appendChild(box);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('admin-login-form');
    const emailInput = document.getElementById('admin-email');
    const passwordInput = document.getElementById('admin-password');
    const toggleBtn = document.getElementById('btn-toggle-password');
    const signInBtn = document.getElementById('btn-admin-signin');
    const resetBtn = document.getElementById('btn-admin-reset');
    const feedback = document.getElementById('admin-auth-feedback');

    toggleBtn.addEventListener('click', () => {
      const nextType = passwordInput.type === 'password' ? 'text' : 'password';
      passwordInput.type = nextType;
      toggleBtn.textContent = nextType === 'password' ? 'Show' : 'Hide';
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      signInBtn.disabled = true;
      signInBtn.textContent = 'Verifying Credentials...';
      renderFeedback(feedback, 'info', 'Authenticating', 'Verifying Supabase session and administrator role...');

      const email = emailInput.value;
      const attempt = passwordInput.value;
      passwordInput.value = '';

      const res = await DevBridgeAdmin.AuthService.signIn(email, attempt);
      signInBtn.disabled = false;
      signInBtn.textContent = 'Sign In';

      if (res.ok) {
        renderFeedback(feedback, 'success', 'Verified', 'Administrator role confirmed. Redirecting...');
        global.location.href = 'index.html';
        return;
      }

      renderFeedback(feedback, 'error', res.title || 'Access Denied', res.message);
    });

    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        const res = await DevBridgeAdmin.AuthService.sendPasswordReset(emailInput.value);
        renderFeedback(feedback, res.ok ? 'success' : 'error', res.title, res.message);
      });
    }
  });
})(window);
