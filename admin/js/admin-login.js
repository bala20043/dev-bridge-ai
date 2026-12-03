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
      renderFeedback(feedback, 'info', 'Checking Authentication Service', 'Contacting administrator auth service...');

      const email = emailInput.value;
      const attempt = passwordInput.value;
      // Clear password input immediately; never retain or compare passwords client-side
      passwordInput.value = '';

      const res = await DevBridgeAdmin.AuthService.signIn(email, attempt);
      signInBtn.disabled = false;
      signInBtn.textContent = 'Sign In';

      renderFeedback(feedback, 'error', res.title, res.message);
    });

    document.getElementById('btn-preview-invalid').addEventListener('click', () => {
      renderFeedback(
        feedback,
        'error',
        'Invalid Credentials (UI State Preview)',
        'The email address or password did not match an authorized administrator account.'
      );
    });

    document.getElementById('btn-preview-denied').addEventListener('click', () => {
      renderFeedback(
        feedback,
        'error',
        'Access Denied (UI State Preview)',
        'Your account does not hold the server-verified Administrator role required to open DevBridge Admin.'
      );
    });

    document.getElementById('btn-preview-expired').addEventListener('click', () => {
      renderFeedback(
        feedback,
        'warning',
        'Session Expired (UI State Preview)',
        'Your administrator session has expired for security. Please sign in again to continue.'
      );
    });

    document.getElementById('btn-preview-loading').addEventListener('click', () => {
      signInBtn.disabled = true;
      signInBtn.textContent = 'Signing In...';
      renderFeedback(feedback, 'info', 'Loading State (UI State Preview)', 'Validating administrator session and role...');
      global.setTimeout(() => {
        signInBtn.disabled = false;
        signInBtn.textContent = 'Sign In';
      }, 1000);
    });
  });
})(window);

