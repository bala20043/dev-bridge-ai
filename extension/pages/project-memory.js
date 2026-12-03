(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  DevBridge.Pages = DevBridge.Pages || {};

  const expandedSections = new Set([
    'originalRequirements',
    'completedWork',
    'pendingWork',
    'knownProblems'
  ]);

  const MEMORY_FIELDS = [
    { key: 'originalRequirements', label: 'Original Requirements' },
    { key: 'architectureDecisions', label: 'Architecture Decisions' },
    { key: 'selectedTechnologies', label: 'Selected Technologies' },
    { key: 'completedWork', label: 'Completed Work' },
    { key: 'pendingWork', label: 'Pending Work' },
    { key: 'importantDecisions', label: 'Important Decisions' },
    { key: 'knownProblems', label: 'Known Problems' },
    { key: 'testingSummaries', label: 'Testing Summaries' },
    { key: 'previousReviewSummaries', label: 'Previous Review Summaries' }
  ];

  DevBridge.Pages.ProjectMemory = function renderProjectMemory(navigate) {
    const { el, banner, emptyState, toast } = DevBridge.UI;
    const s = DevBridge.State.get();
    const project = s.projects.find((p) => p.id === s.activeProjectId) || s.projects[0] || null;

    if (!project) {
      return el('div', { className: 'stack' }, [
        el('div', { className: 'page-header' }, [
          el('div', {}, [
            el('h1', { className: 'page-heading', text: 'Project Memory' }),
            el('p', { className: 'page-description', text: 'Structured notes so neither you nor your AI helpers lose context.' })
          ])
        ]),
        emptyState(
          'No project memory stored yet',
          'Create a project or load the sample project to inspect structured requirements, decisions, and review history.',
          [
            el('button', { type: 'button', className: 'btn btn-primary', onClick: () => navigate('create-project') }, 'Create Project'),
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-outline',
                onClick: async () => {
                  await DevBridge.State.loadSampleWorkspace();
                  toast('Sample project memory loaded.', 'success');
                }
              },
              'Load Sample Project'
            )
          ]
        )
      ]);
    }

    const mem = s.memoryByProject[project.id] || {};

    return el('div', { className: 'stack' }, [
      el('div', { className: 'page-header' }, [
        el('div', {}, [
          el('h1', { className: 'page-heading', text: 'Project Memory' }),
          el('p', { className: 'page-description', text: `Structured context for "${project.name}"` })
        ]),
        el('div', { className: 'page-actions' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline btn-sm',
              onClick: () => {
                MEMORY_FIELDS.forEach((f) => expandedSections.add(f.key));
                DevBridge.Router.rerender();
              }
            },
            'Expand All'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-outline btn-sm',
              onClick: () => {
                expandedSections.clear();
                DevBridge.Router.rerender();
              }
            },
            'Collapse All'
          )
        ])
      ]),
      banner(
        'info',
        'Cloud Sync Status: Local Demo Storage Only',
        'Memory entries are saved locally in your browser during Phase 1. Automatic cloud synchronization across devices via Supabase connects in Phase 2.'
      ),
      el(
        'div',
        { className: 'stack-sm' },
        MEMORY_FIELDS.map((field) => {
          const isOpen = expandedSections.has(field.key);
          return el('section', { className: 'accordion-item' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'accordion-trigger',
                'aria-expanded': isOpen ? 'true' : 'false',
                onClick: () => {
                  if (isOpen) expandedSections.delete(field.key);
                  else expandedSections.add(field.key);
                  DevBridge.Router.rerender();
                }
              },
              [
                el('span', { text: field.label }),
                el('span', { className: 'badge badge-neutral', text: isOpen ? 'Hide' : 'Show' })
              ]
            ),
            isOpen
              ? el('div', { className: 'accordion-body' }, [
                  el('p', {
                    className: 'text-muted',
                    text: mem[field.key] || 'Nothing recorded for this section yet.'
                  })
                ])
              : null
          ]);
        })
      )
    ]);
  };
})(window);

