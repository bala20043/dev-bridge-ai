(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  DevBridge.DemoData = {
    createEmptyState() {
      return {
        schemaVersion: 1,
        isDemoMode: true,
        auth: {
          status: 'signed_out', // 'signed_out' | 'preview'
          displayName: 'Preview User',
          email: 'preview-demo@devbridge.local',
          signedInAt: null
        },
        plan: 'free',
        subscriptionValidity: 'Credit-based (Free tier: active while DevBridge credits remain)',
        lifetimeProjectsCreated: 0,
        monthlyProjectsCreated: 0,
        tokens: {
          allocated: 100000,
          used: 0
        },
        connections: {
          bridge: {
            status: 'Unknown',
            lastVerified: null,
            error: 'Not checked yet.',
            verifiedUserId: null
          },
          chatgpt: {
            status: 'Unknown',
            version: 'Not checked yet',
            lastVerified: null,
            error: 'Not checked yet.',
            technicalDetails: '',
            checks: null,
            manuallyDisconnected: false,
            verifiedUserId: null,
            previewConnected: false
          },
          antigravity: {
            status: 'Unknown',
            version: 'Not checked yet',
            lastVerified: null,
            error: 'Not checked yet.',
            technicalDetails: '',
            checks: null,
            manuallyDisconnected: false,
            verifiedUserId: null,
            previewConnected: false
          }
        },
        activeProjectId: null,
        createDraft: null,
        projects: [],
        tasks: [],
        activities: [],
        reports: [],
        memoryByProject: {},
        approvals: [],
        tokenHistory: [],
        payment: {
          status: 'none', // 'none' | 'under_review' | 'approved' | 'needs_correction'
          selectedPlan: 'premium',
          amount: 199,
          utr: '',
          paymentDate: '',
          fileName: '',
          submittedAt: null,
          correctionReason: ''
        },
        settings: {
          profileName: 'Preview User',
          roleLabel: 'Beginner Builder (Demo)',
          notifications: {
            taskAlerts: true,
            approvalAlerts: true,
            tokenWarnings: true
          },
          appearance: {
            compactCards: false,
            reducedMotion: false
          },
          defaults: {
            projectType: 'Website',
            duration: 'Let AI recommend'
          },
          privacy: {
            localOnlyDemo: true,
            savePromptHistory: false
          }
        }
      };
    },

    createSampleWorkspaceData() {
      const projectId = 'PRJ-DEMO-101';
      return {
        activeProjectId: projectId,
        lifetimeProjectsCreated: 1,
        monthlyProjectsCreated: 1,
        tokens: {
          allocated: 100000,
          used: 18450
        },
        projects: [
          {
            id: projectId,
            name: 'Student Study Planner (Sample Demo)',
            folderRef: 'Projects/study-planner-demo',
            description: 'A clean web app where students add homework subjects, set study timers, and view weekly completion progress.',
            features: 'Subject list, homework checklist, 25-minute focus timer, weekly summary view.',
            projectType: 'Website',
            languages: 'HTML, CSS, Vanilla JavaScript',
            targetDuration: '2 hours',
            instructions: 'Keep buttons large and instructions easy for school students.',
            status: 'Paused (Demo)',
            progress: 50,
            completedTasks: 3,
            totalTasks: 6,
            elapsedMinutes: 42,
            tokensUsed: 18450,
            currentStageIndex: 3,
            createdAt: '2026-12-01T10:15:00Z',
            updatedAt: '2026-12-03T13:40:00Z',
            archived: false
          }
        ],
        tasks: [
          {
            id: 'TSK-001',
            projectId,
            title: 'Create project plan and screen checklist',
            description: 'Break the Study Planner idea into simple step-by-step build tasks.',
            assignedAi: 'ChatGPT',
            priority: 'High',
            dependencies: 'None',
            status: 'Completed',
            createdAt: '2026-12-01T10:16:00Z',
            completedAt: '2026-12-01T10:22:00Z',
            testResult: 'Plan structure verified in demo fixture.'
          },
          {
            id: 'TSK-002',
            projectId,
            title: 'Build subject list and homework form UI',
            description: 'Create accessible form inputs for adding subjects and due dates.',
            assignedAi: 'Google Antigravity',
            priority: 'High',
            dependencies: 'TSK-001',
            status: 'Completed',
            createdAt: '2026-12-01T10:25:00Z',
            completedAt: '2026-12-01T10:48:00Z',
            testResult: 'Passed (Sample UI layout check).'
          },
          {
            id: 'TSK-003',
            projectId,
            title: 'Add 25-minute focus timer component',
            description: 'Implement Start, Pause, and Reset timer buttons with clear status text.',
            assignedAi: 'Google Antigravity',
            priority: 'Medium',
            dependencies: 'TSK-002',
            status: 'Completed',
            createdAt: '2026-12-01T11:00:00Z',
            completedAt: '2026-12-01T11:24:00Z',
            testResult: 'Passed (Sample unit check).'
          },
          {
            id: 'TSK-004',
            projectId,
            title: 'Verify mobile keyboard focus and form errors',
            description: 'Check empty-title validation and keyboard tab order across small screens.',
            assignedAi: 'Google Antigravity',
            priority: 'High',
            dependencies: 'TSK-003',
            status: 'Failed',
            createdAt: '2026-12-02T09:10:00Z',
            completedAt: null,
            testResult: 'Failed (Sample): Missing error message announcement on empty subject name.'
          },
          {
            id: 'TSK-005',
            projectId,
            title: 'Update shared configuration file for local port',
            description: 'Requests approval before editing environment configuration.',
            assignedAi: 'Google Antigravity',
            priority: 'High',
            dependencies: 'TSK-004',
            status: 'Waiting for Approval',
            createdAt: '2026-12-03T13:15:00Z',
            completedAt: null,
            testResult: 'Paused pending user permission.'
          },
          {
            id: 'TSK-006',
            projectId,
            title: 'Final ChatGPT review and delivery summary',
            description: 'Compare implemented features with original requirements.',
            assignedAi: 'ChatGPT',
            priority: 'Medium',
            dependencies: 'TSK-005',
            status: 'Pending',
            createdAt: '2026-12-03T13:20:00Z',
            completedAt: null,
            testResult: 'Not run yet.'
          }
        ],
        activities: [
          {
            id: 'ACT-01',
            projectId,
            category: 'Project Creation',
            tone: 'info',
            actor: 'User (Demo)',
            message: 'Created sample project "Student Study Planner (Sample Demo)".',
            timestamp: '2026-12-01T10:15:00Z'
          },
          {
            id: 'ACT-02',
            projectId,
            category: 'Plan Received',
            tone: 'success',
            actor: 'ChatGPT (Sample)',
            message: 'Structured 6 clear tasks for UI, timer, validation, and final review.',
            timestamp: '2026-12-01T10:22:00Z'
          },
          {
            id: 'ACT-03',
            projectId,
            category: 'Files Modified',
            tone: 'info',
            actor: 'Antigravity (Sample)',
            message: 'Sample reference: index.html, planner.css, timer.js created in demo fixture.',
            timestamp: '2026-12-01T11:24:00Z'
          },
          {
            id: 'ACT-04',
            projectId,
            category: 'Test Results',
            tone: 'error',
            actor: 'Test Runner (Sample)',
            message: 'Sample test run finished: 3 passed, 1 failed (missing empty-field announcement).',
            timestamp: '2026-12-02T09:15:00Z'
          },
          {
            id: 'ACT-05',
            projectId,
            category: 'Approval Request',
            tone: 'warning',
            actor: 'Antigravity (Sample)',
            message: 'Requested permission to modify configuration file (.env.example).',
            timestamp: '2026-12-03T13:15:00Z'
          }
        ],
        reports: [
          {
            id: 'RPT-DEMO-01',
            projectId,
            title: 'Sample Progress & Test Report (Phase 1 Fixture)',
            createdAt: '2026-12-03T13:30:00Z',
            summary: 'Sample UI demonstration report showing mixed pass/fail test evidence. No real code was executed.',
            modifiedFiles: ['index.html (sample)', 'styles/planner.css (sample)', 'scripts/timer.js (sample)'],
            commandsExecuted: ['demo-check: validate-html (sample)', 'demo-check: timer-unit-test (sample)'],
            passedTests: 3,
            failedTests: 1,
            testEvidence: '3 UI & timer checks passed in sample fixture; 1 form accessibility check failed and requires fix before completion.',
            knownIssues: ['Empty subject name does not announce validation hint to screen readers (TSK-004).', 'AI execution bridges are not connected in Phase 1.'],
            nextSteps: ['Approve or deny pending config permission in Approvals.', 'Fix TSK-004 validation announcement and retry failed task.']
          }
        ],
        memoryByProject: {
          [projectId]: {
            originalRequirements: 'Build a simple Student Study Planner web app with subject list, homework checklist, 25-minute timer, and weekly summary.',
            architectureDecisions: 'Keep everything lightweight with plain HTML5, CSS3, and modular JavaScript files suitable for 4 GB RAM laptops.',
            selectedTechnologies: 'HTML5, CSS3, Vanilla JavaScript (Sample Demo)',
            completedWork: 'Project plan structured (TSK-001), Subject list & homework form UI (TSK-002), 25-minute focus timer (TSK-003).',
            pendingWork: 'Fix validation accessibility issue (TSK-004), resolve pending config approval (TSK-005), run final review (TSK-006).',
            importantDecisions: 'Use clear plain-English labels instead of complex developer jargon.',
            knownProblems: 'Validation message on empty subject field failed sample check (TSK-004).',
            testingSummaries: 'Latest sample run: 3 passed, 1 failed. Final completion blocked until all checks pass.',
            previousReviewSummaries: 'Initial sample review confirmed clean layout and readable colors.'
          }
        },
        approvals: [
          {
            id: 'APR-DEMO-1',
            projectId,
            projectName: 'Student Study Planner (Sample Demo)',
            operation: 'Modify sensitive configuration (.env.local)',
            requestingAi: 'Google Antigravity (Sample)',
            reason: 'Add local preview port setting so the sample web app can open on a consistent port.',
            affectedResource: 'Projects/study-planner-demo/.env.local',
            consequences: 'Changes local port configuration. Could overwrite existing environment settings if already customized.',
            riskLevel: 'Medium',
            requestedAt: '2026-12-03T13:15:00Z',
            status: 'Pending',
            decidedAt: null,
            decisionNote: ''
          },
          {
            id: 'APR-DEMO-2',
            projectId,
            projectName: 'Student Study Planner (Sample Demo)',
            operation: 'Delete files in backup folder',
            requestingAi: 'Google Antigravity (Sample)',
            reason: 'Remove outdated draft files to tidy up the workspace.',
            affectedResource: 'Projects/study-planner-demo/backup-old/',
            consequences: 'Permanently removes old draft files that cannot be recovered automatically.',
            riskLevel: 'High',
            requestedAt: '2026-12-01T11:35:00Z',
            status: 'Denied',
            decidedAt: '2026-12-01T11:38:00Z',
            decisionNote: 'Sample historical decision: User kept backup folder.'
          }
        ],
        tokenHistory: [
          {
            id: 'TOK-01',
            projectId,
            projectName: 'Student Study Planner (Sample Demo)',
            operation: 'ChatGPT Task Planning (Sample)',
            tokensUsed: 6200,
            timestamp: '2026-12-01T10:22:00Z'
          },
          {
            id: 'TOK-02',
            projectId,
            projectName: 'Student Study Planner (Sample Demo)',
            operation: 'Antigravity UI Build Coordination (Sample)',
            tokensUsed: 8950,
            timestamp: '2026-12-01T11:24:00Z'
          },
          {
            id: 'TOK-03',
            projectId,
            projectName: 'Student Study Planner (Sample Demo)',
            operation: 'Test Summary Coordination (Sample)',
            tokensUsed: 3300,
            timestamp: '2026-12-02T09:15:00Z'
          }
        ]
      };
    }
  };
})(window);

