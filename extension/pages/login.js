(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  let authBusy = false;
  let authTone = 'info';
  let authMessage = '';
  let authTitle = '';
  let authMode = 'signin'; // 'signin' | 'signup' | 'reset'

  function openPolicyModal(kind) {
    const { el, closeModal } = DevBridge.UI;
    const isPrivacy = kind === 'privacy';
    DevBridge.UI.openModal({
      title: isPrivacy ? 'Privacy Policy' : 'Terms of Service',
      body: [
        el('p', {
          text: isPrivacy
            ? 'DevBridge AI authenticates via Supabase Auth (Google OAuth PKCE or email/password). Passwords are never stored in browser extension storage.'
            : 'Free accounts receive 100,000 starting DevBridge credits and can create projects while sufficient DevBridge credits remain. Premium plans (₹199/month) provide 1,000,000 monthly DevBridge credits, up to 10 monthly projects, and 3 active sessions.'
        })
      ],
      footerButtons: [
        el('button', { type: 'button', className: 'btn btn-primary', onClick: closeModal }, 'Close')
      ]
    });
  }

  DevBridge.Pages.Login = function renderLogin(navigate) {
    const { el, banner, toast } = DevBridge.UI;

    const feedback = authMessage ? banner(authTone, authTitle || 'Authentication', authMessage) : null;

    const emailInput = el('input', {
      id: 'login-email',
      type: 'email',
      className: 'input',
      placeholder: 'you@example.com',
      autocomplete: 'email',
      required: true
    });
    const passwordInput = el('input', {
      id: 'login-password',
      type: 'password',
      className: 'input',
      placeholder: 'Minimum 8 characters',
      autocomplete: authMode === 'signup' ? 'new-password' : 'current-password',
      required: authMode !== 'reset'
    });
    const nameInput = el('input', {
      id: 'login-display-name',
      type: 'text',
      className: 'input',
      placeholder: 'Your name (optional)'
    });

    const googleBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-outline btn-lg btn-block',
        disabled: authBusy,
        onClick: async () => {
          authBusy = true;
          authMessage = '';
          DevBridge.Router.rerender();
          const res = await DevBridge.AuthService.initiateGoogleOAuth();
          authBusy = false;
          if (res.ok) {
            toast('Signed in with Google.', 'success');
            navigate('home');
            return;
          }
          authTone = 'error';
          authTitle = 'Google Sign-In';
          authMessage = res.message;
          DevBridge.Router.rerender();
        }
      },
      [el('span', { className: 'badge badge-neutral', text: 'G' }), authBusy ? 'Connecting...' : 'Continue with Google (PKCE)']
    );

    const submitForm = el(
      'form',
      {
        className: 'stack-sm',
        onSubmit: async (e) => {
          e.preventDefault();
          const email = emailInput.value;
          const password = passwordInput.value;
          passwordInput.value = '';
          authBusy = true;
          authMessage = '';
          DevBridge.Router.rerender();

          let res;
          if (authMode === 'signup') {
            res = await DevBridge.AuthService.signUpWithEmail(email, password, nameInput.value);
          } else if (authMode === 'reset') {
            res = await DevBridge.AuthService.sendPasswordReset(email);
          } else {
            res = await DevBridge.AuthService.signInWithEmail(email, password);
          }

          authBusy = false;
          if (res.ok && authMode !== 'reset' && !res.needsEmailVerification) {
            toast('Signed in to DevBridge AI.', 'success');
            navigate('home');
            return;
          }

          authTone = res.ok ? 'success' : 'error';
          authTitle = res.ok ? 'Check Your Email' : 'Authentication Error';
          authMessage = res.message;
          DevBridge.Router.rerender();
        }
      },
      [
        authMode === 'signup'
          ? el('div', { className: 'form-field' }, [
              el('label', { className: 'form-label', htmlFor: 'login-display-name', text: 'Display Name' }),
              nameInput
            ])
          : null,
        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', htmlFor: 'login-email', text: 'Email Address' }),
          emailInput
        ]),
        authMode !== 'reset'
          ? el('div', { className: 'form-field' }, [
              el('label', { className: 'form-label', htmlFor: 'login-password', text: 'Password' }),
              passwordInput
            ])
          : null,
        el(
          'button',
          { type: 'submit', className: 'btn btn-primary btn-lg btn-block', disabled: authBusy },
          authBusy
            ? 'Please wait...'
            : authMode === 'signup'
              ? 'Create Account'
              : authMode === 'reset'
                ? 'Send Password Reset Email'
                : 'Sign In with Email'
        )
      ].filter(Boolean)
    );

    return el('div', { className: 'login-shell' }, [
      el('section', { className: 'login-card', 'aria-labelledby': 'login-title' }, [
        el('div', { className: 'login-brand' }, [
          el('img', {
            src: 'assets/images/devbridge-logo.svg',
            alt: 'DevBridge AI logo',
            className: 'brand-logo'
          }),
          el('div', {}, [
            el('h1', { id: 'login-title', className: 'page-heading', text: 'DevBridge AI 2.0' }),
            el('p', {
              className: 'text-muted text-small',
              text: 'Simple software coordination between ChatGPT and Google Antigravity'
            })
          ])
        ]),

        el('div', { className: 'alert alert-info mt-4' }, [
          el('div', {}, [
            el('div', { className: 'alert-title', text: 'Free Trial Included' }),
            el('div', {
              text: 'Start with 100,000 DevBridge trial tokens and 1 free lifetime project.'
            })
          ])
        ]),

        el('div', { className: 'stack-sm mt-4' }, [
          submitForm,
          el('div', { className: 'row-between text-small' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-ghost btn-sm',
                onClick: () => {
                  authMode = authMode === 'signup' ? 'signin' : 'signup';
                  authMessage = '';
                  DevBridge.Router.rerender();
                }
              },
              authMode === 'signup' ? 'Already have an account? Sign In' : 'Create new account'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-ghost btn-sm',
                onClick: () => {
                  authMode = authMode === 'reset' ? 'signin' : 'reset';
                  authMessage = '';
                  DevBridge.Router.rerender();
                }
              },
              authMode === 'reset' ? 'Back to Sign In' : 'Forgot password?'
            )
          ]),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-ghost btn-sm',
              disabled: authBusy,
              onClick: async () => {
                const res = await DevBridge.AuthService.resendVerificationEmail(emailInput.value);
                authTone = res.ok ? 'success' : 'error';
                authTitle = res.ok ? 'Verification Sent' : 'Resend Failed';
                authMessage = res.message;
                DevBridge.Router.rerender();
              }
            },
            'Resend verification email'
          ),
          el('div', { className: 'divider-text' }, 'Or'),
          googleBtn,
          feedback
        ]),

        el('div', { className: 'row-between text-small mt-4' }, [
          el('button', { type: 'button', className: 'btn btn-ghost btn-sm', onClick: () => openPolicyModal('privacy') }, 'Privacy Policy'),
          el('button', { type: 'button', className: 'btn btn-ghost btn-sm', onClick: () => openPolicyModal('terms') }, 'Terms of Service')
        ])
      ])
    ]);
  };
})(window);
