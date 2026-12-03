(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  let googleAuthState = 'idle'; // 'idle' | 'loading' | 'error'
  let googleAuthError = '';

  function openPolicyModal(kind) {
    const { el, closeModal } = DevBridge.UI;
    const isPrivacy = kind === 'privacy';
    DevBridge.UI.openModal({
      title: isPrivacy ? 'Privacy Policy (Phase 1 Summary)' : 'Terms of Service (Phase 1 Summary)',
      body: [
        el('p', {
          text: isPrivacy
            ? 'DevBridge AI Phase 1 runs locally in your browser. It stores only non-sensitive demo preferences and sample projects using browser storage. No passwords, API keys, or real payment screenshots are collected or sent to any server.'
            : 'DevBridge AI 2.0 is currently in Phase 1 Frontend Preview. Live AI coding, real Google sign-in, and real Premium billing are not active yet. Premium upgrades require manual verification once backend services launch in Phase 2.'
        }),
        el('p', {
          className: 'text-muted',
          text: isPrivacy
            ? 'In Phase 2, Supabase Google OAuth will be used for authentication without collecting your Google password.'
            : 'Free trial accounts include 100,000 trial DevBridge tokens and 1 lifetime project. Third-party AI subscriptions (ChatGPT and Google Antigravity) remain separate.'
        })
      ],
      footerButtons: [
        el('button', { type: 'button', className: 'btn btn-primary', onClick: closeModal }, 'Close')
      ]
    });
  }

  DevBridge.Pages.Login = function renderLogin(navigate) {
    const { el, banner, toast } = DevBridge.UI;

    const googleIcon = el('span', { className: 'badge badge-neutral', text: 'G' });

    const authFeedback =
      googleAuthState === 'error'
        ? banner('error', 'Google Sign-In unavailable in Phase 1', googleAuthError)
        : null;

    const googleBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-primary btn-lg btn-block',
        disabled: googleAuthState === 'loading',
        onClick: async () => {
          googleAuthState = 'loading';
          googleAuthError = '';
          DevBridge.Router.rerender();

          const res = await DevBridge.AuthService.initiateGoogleOAuth();
          googleAuthState = res.ok ? 'idle' : 'error';
          googleAuthError = res.message;
          DevBridge.Router.rerender();
        }
      },
      [
        googleIcon,
        googleAuthState === 'loading' ? 'Connecting to Google...' : 'Continue with Google'
      ]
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

        el('p', {
          className: 'text-muted',
          text: 'Describe what app you want to build. DevBridge helps ChatGPT plan the steps and Google Antigravity build and test your project clearly.'
        }),

        el('div', { className: 'alert alert-info mt-4' }, [
          el('div', {}, [
            el('div', { className: 'alert-title', text: 'Free Trial Included' }),
            el('div', {
              text: 'Start with 100,000 DevBridge trial tokens and 1 free lifetime project. No credit card required.'
            })
          ])
        ]),

        el('div', { className: 'stack-sm mt-4' }, [
          googleBtn,
          el('p', {
            className: 'text-small text-muted',
            text: 'DevBridge never asks for or collects your Google password. Real Google OAuth connects in Phase 2.'
          }),
          authFeedback
        ]),

        el('div', { className: 'divider-text' }, 'Phase 1 Testing Option'),

        el('div', { className: 'card card-compact subtle-card' }, [
          el('div', { className: 'stack-sm' }, [
            el('div', { className: 'row-between' }, [
              el('strong', { text: 'Preview Mode (Demo UI)' }),
              el('span', { className: 'badge badge-warning', text: 'Phase 1 Demo' })
            ]),
            el('p', {
              className: 'text-small text-muted',
              text: 'Explore every workspace screen safely using local browser storage without real sign-in or live AI execution.'
            }),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-secondary btn-block',
                id: 'btn-enter-preview-empty',
                onClick: async () => {
                  await DevBridge.AuthService.enterPreviewMode();
                  toast('Entered Phase 1 Preview Mode.', 'success');
                  navigate('home');
                }
              },
              'Enter Preview Mode'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-outline btn-sm btn-block',
                id: 'btn-enter-preview-sample',
                onClick: async () => {
                  await DevBridge.State.loadSampleWorkspace();
                  toast('Loaded Preview Mode with sample project.', 'success');
                  navigate('home');
                }
              },
              'Enter Preview Mode with Sample Project'
            )
          ])
        ]),

        el('div', { className: 'row-between text-small mt-4' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-ghost btn-sm',
              onClick: () => openPolicyModal('privacy')
            },
            'Privacy Policy'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-ghost btn-sm',
              onClick: () => openPolicyModal('terms')
            },
            'Terms of Service'
          )
        ])
      ])
    ]);
  };
})(window);
