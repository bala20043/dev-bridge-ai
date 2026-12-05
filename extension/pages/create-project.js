(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  let step = 1; // 1 = details, 2 = review
  let formErrors = {};
  let draft = null;

  function ensureDraft() {
    const s = DevBridge.State.get();
    if (!draft) {
      draft = {
        name: '',
        folderRef: '',
        createFolderIfMissing: false,
        folderApproved: false,
        description: '',
        features: '',
        projectType: s.settings?.defaults?.projectType || 'Website',
        languages: '',
        targetDuration: s.settings?.defaults?.duration || 'Let AI recommend',
        customDuration: '90',
        instructions: ''
      };
    }
    return draft;
  }

  function renderStepper() {
    const { el } = DevBridge.UI;
    return el('div', { className: 'wizard-bar', role: 'list', 'aria-label': 'Project creation steps' }, [
      el('div', { className: `wizard-step ${step === 1 ? 'is-current' : 'is-done'}` }, [
        el('span', { className: 'step-num', text: '1' }),
        el('span', { text: 'Project details' })
      ]),
      el('div', { className: `wizard-step ${step === 2 ? 'is-current' : ''}` }, [
        el('span', { className: 'step-num', text: '2' }),
        el('span', { text: 'Review project' })
      ]),
      el('div', { className: 'wizard-step' }, [
        el('span', { className: 'step-num', text: '3' }),
        el('span', { text: 'Project workspace' })
      ])
    ]);
  }

  DevBridge.Pages.CreateProject = function renderCreateProject(navigate) {
    const { el, banner, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const data = ensureDraft();

    const eligibility = DevBridge.ProjectService.checkCreationEligibility();
    if (!eligibility.allowed) {
      if (eligibility.reason === 'TOKEN_LIMIT_REACHED') {
        return DevBridge.Pages.TokenLimit(navigate);
      }
      return DevBridge.Pages.FreeProjectLimit(navigate);
    }

    if (step === 2) {
      return el('div', { className: 'stack' }, [
        el('div', { className: 'page-header' }, [
          el('div', {}, [
            el('h1', { className: 'page-heading', text: 'Review Your Project' }),
            el('p', { className: 'page-description', text: 'Check your project details carefully before opening the workspace.' })
          ])
        ]),
        renderStepper(),
        s.auth && s.auth.status === 'signed_in'
          ? banner(
              'info',
              'Cloud Sync & MCP Planning',
              'Clicking Start Building registers this project in Supabase and queues an MCP planning request for your paired local bridge.'
            )
          : banner(
              'info',
              'Local Demo Workspace',
              'Sign in to register projects in Supabase and run live Codex + Antigravity orchestration.'
            ),
        el('section', { className: 'card stack' }, [
          el('h2', { className: 'card-title', text: data.name }),
          el('div', { className: 'meta-list' }, [
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Project Objective' }),
              el('div', { className: 'meta-value', text: data.description })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Required Features' }),
              el('div', { className: 'meta-value', text: data.features })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Selected Preferences' }),
              el('div', {
                className: 'meta-value',
                text: `${data.projectType} · Languages: ${data.languages.trim() || 'AI may suggest'}`
              })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Target Development Duration (Goal, Not Guarantee)' }),
              el('div', {
                className: 'meta-value',
                text:
                  data.targetDuration === 'Custom duration'
                    ? `${data.customDuration} minutes (Custom target)`
                    : data.targetDuration
              })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Project Folder Reference' }),
              el('div', { className: 'meta-value', text: data.folderRef })
            ]),
            el('div', { className: 'meta-item' }, [
              el('div', { className: 'meta-label', text: 'Additional Instructions' }),
              el('div', { className: 'meta-value', text: data.instructions.trim() || 'None provided' })
            ])
          ]),
          el('div', { className: 'row-between' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-outline',
                onClick: () => {
                  step = 1;
                  DevBridge.Router.rerender();
                }
              },
              'Edit Details'
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-primary btn-lg',
                id: 'btn-confirm-start-building',
                onClick: async () => {
                  const res = await DevBridge.ProjectService.createProject(data);
                  if (!res.ok) {
                    navigate(res.reason === 'TOKEN_LIMIT_REACHED' ? 'token-limit' : 'free-project-limit');
                    return;
                  }
                  draft = null;
                  step = 1;
                  formErrors = {};
                  toast('Project created. Opening workspace...', 'success');
                  navigate('project-workspace');
                }
              },
              'Start Building'
            )
          ])
        ])
      ]);
    }

    const fieldError = (key) =>
      formErrors[key] ? el('div', { className: 'form-error', role: 'alert', text: formErrors[key] }) : null;

    const formEl = el(
      'form',
      {
        className: 'card stack',
        noValidate: true,
        onSubmit: async (e) => {
          e.preventDefault();
          const result = DevBridge.Validation.validateProjectStep1(data);
          if (!result.valid) {
            formErrors = result.errors;
            DevBridge.Router.rerender();
            return;
          }
          if (s.auth && s.auth.status === 'signed_in') {
            if (!data.folderApproved) {
              formErrors = { folderRef: 'Please confirm explicit approval for this local workspace folder.' };
              DevBridge.Router.rerender();
              return;
            }
            if (
              DevBridge.ConnectionService &&
              typeof DevBridge.ConnectionService.validateWorkspaceFolder === 'function'
            ) {
              const valRes = await DevBridge.ConnectionService.validateWorkspaceFolder(data.folderRef, {
                createIfMissing: Boolean(data.createFolderIfMissing),
                approvedByUser: true
              });
              if (!valRes.ok) {
                formErrors = { folderRef: valRes.message || 'Local folder validation failed.' };
                DevBridge.Router.rerender();
                return;
              }
              if (valRes.canonicalPath) {
                data.folderRef = valRes.canonicalPath;
              }
            }
          }
          formErrors = {};
          step = 2;
          DevBridge.Router.rerender();
        }
      },
      [
        Object.keys(formErrors).length
          ? banner('error', 'Please fix the highlighted fields', 'Check the plain-language tips below each box.')
          : null,

        el('div', { className: 'grid grid-2' }, [
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'prj-name' }, [
              'Project Name',
              el('span', { className: 'form-required', text: '*' })
            ]),
            el('input', {
              id: 'prj-name',
              type: 'text',
              className: `input${formErrors.name ? ' is-invalid' : ''}`,
              placeholder: 'e.g., School Homework Tracker',
              value: data.name,
              onInput: (e) => {
                data.name = e.target.value;
              }
            }),
            fieldError('name')
          ]),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'prj-folder' }, [
              'Project Folder Path',
              el('span', { className: 'form-required', text: '*' })
            ]),
            el('div', { className: 'row' }, [
              el('input', {
                id: 'prj-folder',
                type: 'text',
                className: `input${formErrors.folderRef ? ' is-invalid' : ''}`,
                placeholder: 'e.g., C:\\Users\\name\\Projects\\calculator',
                value: data.folderRef,
                onInput: (e) => {
                  data.folderRef = e.target.value;
                }
              }),
              s.auth && s.auth.status === 'signed_in'
                ? el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      onClick: async () => {
                        if (!DevBridge.ConnectionService || typeof DevBridge.ConnectionService.browseWorkspaceFolder !== 'function') {
                          return;
                        }
                        const res = await DevBridge.ConnectionService.browseWorkspaceFolder();
                        if (res.ok && res.selectedPath) {
                          data.folderRef = res.selectedPath;
                          data.folderApproved = true;
                          delete formErrors.folderRef;
                          toast(`Selected folder: ${res.selectedPath}`, 'success');
                          DevBridge.Router.rerender();
                        } else if (!res.cancelled) {
                          formErrors.folderRef = res.message || 'Could not browse folders.';
                          toast(formErrors.folderRef);
                          DevBridge.Router.rerender();
                        }
                      }
                    },
                    'Browse Folder'
                  )
                : null
            ]),
            s.auth && s.auth.status === 'signed_in'
              ? el('div', { className: 'stack-sm mt-2' }, [
                  el('label', { className: 'row text-small' }, [
                    el('input', {
                      type: 'checkbox',
                      checked: Boolean(data.createFolderIfMissing),
                      onChange: (e) => {
                        data.createFolderIfMissing = e.target.checked;
                      }
                    }),
                    el('span', { text: 'Create folder automatically if it does not exist yet' })
                  ]),
                  el('label', { className: 'row text-small' }, [
                    el('input', {
                      type: 'checkbox',
                      checked: Boolean(data.folderApproved),
                      onChange: (e) => {
                        data.folderApproved = e.target.checked;
                      }
                    }),
                    el('span', { text: 'I explicitly approve DevBridge AI to read/write files inside this folder' })
                  ])
                ])
              : el('div', {
                  className: 'form-hint',
                  text: 'Enter an absolute local workspace path (sign in to browse or create folders on disk).'
                }),
            fieldError('folderRef')
          ])
        ]),

        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'prj-desc' }, [
            'Project Description',
            el('span', { className: 'form-required', text: '*' })
          ]),
          el('textarea', {
            id: 'prj-desc',
            className: `textarea${formErrors.description ? ' is-invalid' : ''}`,
            placeholder: 'Explain in everyday words what your app should do and who will use it...',
            value: data.description,
            onInput: (e) => {
              data.description = e.target.value;
            }
          }),
          fieldError('description')
        ]),

        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'prj-features' }, [
            'Required Features',
            el('span', { className: 'form-required', text: '*' })
          ]),
          el('textarea', {
            id: 'prj-features',
            className: `textarea${formErrors.features ? ' is-invalid' : ''}`,
            placeholder: 'Example: Add subjects, mark homework done, search tasks, simple dark/light switch...',
            value: data.features,
            onInput: (e) => {
              data.features = e.target.value;
            }
          }),
          fieldError('features')
        ]),

        el('div', { className: 'grid grid-2' }, [
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'prj-type' }, [
              'Project Type',
              el('span', { className: 'form-required', text: '*' })
            ]),
            el(
              'select',
              {
                id: 'prj-type',
                className: `select${formErrors.projectType ? ' is-invalid' : ''}`,
                value: data.projectType,
                onChange: (e) => {
                  data.projectType = e.target.value;
                }
              },
              DevBridge.Config.PROJECT_TYPES.map((t) =>
                el('option', { value: t, selected: data.projectType === t, text: t })
              )
            ),
            fieldError('projectType')
          ]),
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'prj-langs', text: 'Preferred Programming Languages (optional)' }),
            el('input', {
              id: 'prj-langs',
              type: 'text',
              className: 'input',
              placeholder: 'e.g., HTML, CSS, JavaScript (or leave blank)',
              value: data.languages,
              onInput: (e) => {
                data.languages = e.target.value;
              }
            })
          ])
        ]),

        el('div', { className: 'grid grid-2' }, [
          el('div', { className: 'form-field' }, [
            el('label', { className: 'form-label', for: 'prj-duration', text: 'Target Development Duration (optional)' }),
            el(
              'select',
              {
                id: 'prj-duration',
                className: 'select',
                value: data.targetDuration,
                onChange: (e) => {
                  data.targetDuration = e.target.value;
                  DevBridge.Router.rerender();
                }
              },
              DevBridge.Config.TARGET_DURATIONS.map((d) =>
                el('option', { value: d, selected: data.targetDuration === d, text: d })
              )
            ),
            el('div', {
              className: 'form-hint',
              text: 'This is a target estimate to guide planning, not a guaranteed completion time.'
            })
          ]),
          data.targetDuration === 'Custom duration'
            ? el('div', { className: 'form-field' }, [
                el('label', { className: 'form-label', for: 'prj-custom-duration', text: 'Custom Target (minutes) *' }),
                el('input', {
                  id: 'prj-custom-duration',
                  type: 'number',
                  min: '15',
                  max: '2400',
                  className: `input${formErrors.customDuration ? ' is-invalid' : ''}`,
                  value: data.customDuration,
                  onInput: (e) => {
                    data.customDuration = e.target.value;
                  }
                }),
                fieldError('customDuration')
              ])
            : el('div')
        ]),

        el('div', { className: 'form-field' }, [
          el('label', { className: 'form-label', for: 'prj-instructions', text: 'Additional Instructions (optional)' }),
          el('textarea', {
            id: 'prj-instructions',
            className: 'textarea',
            placeholder: 'Any style notes, colors, or special rules you want followed...',
            value: data.instructions,
            onInput: (e) => {
              data.instructions = e.target.value;
            }
          })
        ]),

        el('div', { className: 'row-between' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline',
              onClick: () => navigate('projects')
            },
            'Cancel'
          ),
          el('button', { type: 'submit', className: 'btn btn-primary btn-lg', id: 'btn-review-project' }, 'Continue to Review')
        ])
      ]
    );

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Create Project' }),
          el('p', { className: 'page-description', text: 'Tell us what you want to build in plain language.' })
        ])
      ]),
      renderStepper(),
      formEl
    ]);
  };
})(window);

