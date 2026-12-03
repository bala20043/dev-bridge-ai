(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  DevBridge.ProjectService = {
    checkCreationEligibility() {
      const s = DevBridge.State.get();
      const remainingTokens = Math.max(0, (s.tokens.allocated || 0) - (s.tokens.used || 0));
      if (remainingTokens <= 0) {
        return { allowed: false, reason: 'TOKEN_LIMIT_REACHED' };
      }
      const planCfg = DevBridge.Config.PLANS[s.plan] || DevBridge.Config.PLANS.free;
      if (s.plan === 'free' && s.lifetimeProjectsCreated >= planCfg.projectsLimit) {
        return { allowed: false, reason: 'FREE_PROJECT_LIMIT_REACHED' };
      }
      if (s.plan === 'premium' && (s.monthlyProjectsCreated || 0) >= planCfg.projectsLimit) {
        return { allowed: false, reason: 'MONTHLY_PROJECT_LIMIT_REACHED' };
      }
      return { allowed: true, reason: null };
    },

    async createProject(details) {
      const eligibility = this.checkCreationEligibility();
      if (!eligibility.allowed) {
        return { ok: false, reason: eligibility.reason };
      }

      const now = new Date().toISOString();
      const id = `PRJ-${Date.now().toString(36).toUpperCase()}`;
      const durationLabel =
        details.targetDuration === 'Custom duration'
          ? `${details.customDuration} minutes (Custom target)`
          : details.targetDuration || 'Let AI recommend';

      const project = {
        id,
        name: details.name.trim(),
        folderRef: details.folderRef.trim(),
        description: details.description.trim(),
        features: details.features.trim(),
        projectType: details.projectType,
        languages: (details.languages || '').trim() || 'Not specified (AI may suggest)',
        targetDuration: durationLabel,
        instructions: (details.instructions || '').trim() || 'None provided',
        status: 'Ready to Start (Phase 1)',
        progress: 0,
        completedTasks: 0,
        totalTasks: 0,
        elapsedMinutes: 0,
        tokensUsed: 0,
        currentStageIndex: 0,
        createdAt: now,
        updatedAt: now,
        archived: false
      };

      await DevBridge.State.update((draft) => {
        draft.projects.unshift(project);
        draft.activeProjectId = id;
        // Both lifetime and monthly creation counters are monotonic and never reset on delete/archive
        draft.lifetimeProjectsCreated += 1;
        draft.monthlyProjectsCreated = (draft.monthlyProjectsCreated || 0) + 1;
        draft.createDraft = null;
        draft.memoryByProject[id] = {
          originalRequirements: `${project.description}\n\nRequired features: ${project.features}`,
          architectureDecisions: 'Pending Phase 2 ChatGPT planning session.',
          selectedTechnologies: project.languages,
          completedWork: 'Project specification created in Phase 1 frontend.',
          pendingWork: 'Connect ChatGPT & Google Antigravity in Phase 2 to generate tasks and start coding.',
          importantDecisions: `Project type: ${project.projectType}. Target duration (estimate only): ${project.targetDuration}.`,
          knownProblems: 'AI execution engines are not connected yet in Phase 1.',
          testingSummaries: 'No tests executed yet.',
          previousReviewSummaries: 'No reviews yet.'
        };
        draft.activities.unshift({
          id: `ACT-${Date.now()}`,
          projectId: id,
          category: 'Project Creation',
          tone: 'info',
          actor: 'User (Demo)',
          message: `Created project "${project.name}" (Phase 1 frontend specification).`,
          timestamp: now
        });
      });

      return { ok: true, project };
    },

    async importProject(data) {
      const eligibility = this.checkCreationEligibility();
      if (!eligibility.allowed) {
        return { ok: false, reason: eligibility.reason };
      }

      const now = new Date().toISOString();
      const id = `PRJ-${Date.now().toString(36).toUpperCase()}`;
      const project = {
        id,
        name: data.name.trim(),
        folderRef: data.folderRef.trim(),
        description: (data.description || 'Imported existing project reference for Phase 1 UI preview.').trim(),
        features: 'Existing repository improvement and review',
        projectType: 'Existing project improvement',
        languages: (data.languages || '').trim() || 'Detected in Phase 2',
        targetDuration: 'Let AI recommend',
        instructions: 'Imported project reference.',
        status: 'Ready to Start (Phase 1)',
        progress: 0,
        completedTasks: 0,
        totalTasks: 0,
        elapsedMinutes: 0,
        tokensUsed: 0,
        currentStageIndex: 0,
        createdAt: now,
        updatedAt: now,
        archived: false
      };

      await DevBridge.State.update((draft) => {
        draft.projects.unshift(project);
        draft.activeProjectId = id;
        draft.lifetimeProjectsCreated += 1;
        draft.monthlyProjectsCreated = (draft.monthlyProjectsCreated || 0) + 1;
        draft.memoryByProject[id] = {
          originalRequirements: project.description,
          architectureDecisions: 'Existing folder reference attached for future local authorization.',
          selectedTechnologies: project.languages,
          completedWork: 'Project imported to demo workspace.',
          pendingWork: 'Connect Antigravity local integration in Phase 2 to inspect actual files.',
          importantDecisions: 'Extension does not read local disk folders directly in Phase 1.',
          knownProblems: 'None recorded.',
          testingSummaries: 'Not yet analyzed.',
          previousReviewSummaries: 'None yet.'
        };
        draft.activities.unshift({
          id: `ACT-${Date.now()}`,
          projectId: id,
          category: 'Project Creation',
          tone: 'info',
          actor: 'User (Demo)',
          message: `Imported project reference "${project.name}" (${project.folderRef}).`,
          timestamp: now
        });
      });

      return { ok: true, project };
    },

    async setActiveProject(projectId) {
      await DevBridge.State.update((draft) => {
        draft.activeProjectId = projectId;
      });
    },

    async updateProjectStatus(projectId, nextStatus, activityNote) {
      const now = new Date().toISOString();
      await DevBridge.State.update((draft) => {
        const prj = draft.projects.find((p) => p.id === projectId);
        if (!prj) return;
        prj.status = nextStatus;
        prj.updatedAt = now;
        if (activityNote) {
          draft.activities.unshift({
            id: `ACT-${Date.now()}`,
            projectId,
            category: 'Status Change',
            tone: 'info',
            actor: 'User (Demo)',
            message: activityNote,
            timestamp: now
          });
        }
      });
    },

    async updateProject(projectId, details) {
      const now = new Date().toISOString();
      const durationLabel =
        details.targetDuration === 'Custom duration'
          ? `${details.customDuration} minutes (Custom target)`
          : details.targetDuration || 'Let AI recommend';

      let updatedProject = null;
      await DevBridge.State.update((draft) => {
        const prj = draft.projects.find((p) => p.id === projectId);
        if (!prj) return;
        prj.name = details.name.trim();
        prj.folderRef = details.folderRef.trim();
        prj.description = details.description.trim();
        prj.features = details.features.trim();
        prj.projectType = details.projectType;
        prj.languages = (details.languages || '').trim() || 'Not specified (AI may suggest)';
        prj.targetDuration = durationLabel;
        prj.instructions = (details.instructions || '').trim() || 'None provided';
        prj.updatedAt = now;
        updatedProject = prj;

        const existingMem = draft.memoryByProject[projectId] || {};
        draft.memoryByProject[projectId] = Object.assign(existingMem, {
          originalRequirements: `${prj.description}\n\nRequired features: ${prj.features}`,
          selectedTechnologies: prj.languages,
          importantDecisions: `Project type: ${prj.projectType}. Target duration (estimate only): ${prj.targetDuration}.`
        });

        draft.activities.unshift({
          id: `ACT-${Date.now()}`,
          projectId,
          category: 'Project Updated',
          tone: 'info',
          actor: 'User (Demo)',
          message: `Updated details for "${prj.name}" (Phase 1 demo workspace).`,
          timestamp: now
        });
      });

      return { ok: Boolean(updatedProject), project: updatedProject };
    },

    async toggleArchive(projectId) {
      // Intentionally does NOT restore lifetimeProjectsCreated or monthlyProjectsCreated
      const now = new Date().toISOString();
      await DevBridge.State.update((draft) => {
        const prj = draft.projects.find((p) => p.id === projectId);
        if (!prj) return;
        prj.archived = !prj.archived;
        prj.status = prj.archived ? 'Archived' : 'Paused (Demo)';
        prj.updatedAt = now;
      });
    },

    async deleteProject(projectId) {
      // Intentionally preserves lifetimeProjectsCreated, monthlyProjectsCreated, and tokens.used
      await DevBridge.State.update((draft) => {
        draft.projects = draft.projects.filter((p) => p.id !== projectId);
        draft.tasks = draft.tasks.filter((t) => t.projectId !== projectId);
        draft.activities = draft.activities.filter((a) => a.projectId !== projectId);
        draft.reports = draft.reports.filter((r) => r.projectId !== projectId);
        draft.approvals = draft.approvals.filter((ap) => ap.projectId !== projectId);
        draft.tokenHistory = draft.tokenHistory.filter((th) => th.projectId !== projectId);
        delete draft.memoryByProject[projectId];
        if (draft.activeProjectId === projectId) {
          draft.activeProjectId = draft.projects[0] ? draft.projects[0].id : null;
        }
      });
    }
  };
})(window);

