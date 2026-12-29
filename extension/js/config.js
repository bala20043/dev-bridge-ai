(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  DevBridge.Config = {
    APP_NAME: 'DevBridge AI',
    APP_VERSION: '2.1.0',
    PHASE_LABEL: 'Unified Native Backend',
    STORAGE_KEY: 'devbridge_ai_phase1_demo_state_v1',
    SUPABASE: {
      URL: 'https://szupymtumvpuujqzdvaa.supabase.co',
      PUBLISHABLE_KEY: 'sb_publishable_py1EAH_XlYfDfUUAuORDCw_adBXunfj'
    },
    NATIVE_HOST_NAME: 'com.devbridge.ai.host',

    SIDEBAR_NAV: [
      { id: 'home', label: 'Home', icon: 'home' },
      { id: 'projects', label: 'My Projects', icon: 'folder' },
      { id: 'create-project', label: 'Create Project', icon: 'plus' },
      { id: 'tasks', label: 'Tasks', icon: 'check' },
      { id: 'activity-reports', label: 'Activity & Reports', icon: 'activity' },
      { id: 'project-memory', label: 'Project Memory', icon: 'memory' },
      { id: 'approvals', label: 'Approvals', icon: 'shield' },
      { id: 'connections', label: 'Connections', icon: 'link' },
      { id: 'usage', label: 'Usage & Premium', icon: 'gauge' },
      { id: 'settings', label: 'Settings', icon: 'settings' },
      { id: 'help', label: 'Help & Recovery', icon: 'help' }
    ],

    PLANS: {
      free: {
        id: 'free',
        name: 'Free Plan',
        priceLabel: '₹0',
        priceAmount: 0,
        tokens: 100000,
        tokenLabel: '100,000 starting DevBridge credits',
        projectsLimit: null,
        projectAllowanceLabel: 'Create while DevBridge credits remain (500+ credits)',
        activeSessionsLimit: 1,
        autoRefill: false
      },
      premium: {
        id: 'premium',
        name: 'Premium Plan',
        priceLabel: '₹199/month',
        priceAmount: 199,
        tokens: 1000000,
        tokenLabel: '1,000,000 DevBridge credits/month',
        projectsLimit: 10,
        projectAllowanceLabel: 'Up to 10/month',
        activeSessionsLimit: 3,
        durationDays: 30,
        autoRefill: true
      }
    },

    MERCHANT: {
      receiverName: 'DevBridge AI (Owner QR Pending)',
      upiNote: 'Premium Plan — 1 Month (Phase 1 Checkout Preview)',
      supportedApps: ['Google Pay', 'PhonePe', 'Paytm', 'BHIM / Any UPI App']
    },

    PROJECT_TYPES: [
      'Website',
      'Mobile application',
      'Desktop application',
      'AI application',
      'Existing project improvement',
      'Other'
    ],

    TARGET_DURATIONS: [
      '30 minutes',
      '1 hour',
      '2 hours',
      '4 hours',
      '8 hours',
      'Custom duration',
      'Let AI recommend'
    ],

    TASK_STATUSES: [
      'Pending',
      'Planning',
      'Ready',
      'Running',
      'In Progress',
      'Testing',
      'Waiting for Review',
      'Waiting for Approval',
      'Paused',
      'Blocked',
      'Completed',
      'Failed',
      'Cancelled'
    ],

    STATUS_BADGE_MAP: {
      'Pending': 'neutral',
      'Planning': 'primary',
      'Ready': 'primary',
      'Running': 'primary',
      'In Progress': 'primary',
      'Testing': 'warning',
      'Waiting for Review': 'warning',
      'Waiting for Approval': 'warning',
      'Paused': 'neutral',
      'Blocked': 'error',
      'Completed': 'success',
      'Failed': 'error',
      'Cancelled': 'neutral',
      'Not Connected': 'neutral',
      'Unknown': 'neutral',
      'Checking': 'primary',
      'Checking...': 'primary',
      'Connected': 'success',
      'Disconnected': 'error',
      'Setup Required': 'warning',
      'Temporarily Unavailable': 'warning',
      'Authentication Required': 'warning',
      'Auth Required': 'warning',
      'Auth Unverified': 'warning',
      'IDE Not Detected': 'warning',
      'Preview Connected (Demo)': 'warning',
      'Draft': 'neutral',
      'Ready to Start (Phase 1)': 'primary',
      'Paused (Demo)': 'warning',
      'Stopped (Demo)': 'neutral',
      'Archived': 'neutral',
      'Low': 'neutral',
      'Medium': 'warning',
      'High': 'error',
      'Critical': 'error',
      'Approved': 'success',
      'Denied': 'error'
    },

    PIPELINE_STAGES: [
      { id: 'plan', title: 'ChatGPT Planning', subtitle: 'Breaks goals into clear tasks' },
      { id: 'coord', title: 'DevBridge Task Coordination', subtitle: 'Tracks queue, limits & safety' },
      { id: 'dev', title: 'Antigravity Development', subtitle: 'Writes code & updates project DB' },
      { id: 'test', title: 'Testing and Reports', subtitle: 'Collects real test outcomes' },
      { id: 'review', title: 'ChatGPT Review', subtitle: 'Checks quality against goals' },
      { id: 'done', title: 'Corrections or Completion', subtitle: 'Fixes issues or prepares delivery' }
    ],

    HELP_TOPICS: [
      {
        id: 'chatgpt-not-connected',
        title: 'ChatGPT not connected',
        summary: 'Why ChatGPT shows Disconnected or Authentication Required and how to reconnect.',
        steps: [
          'Open the Connections page and check the ChatGPT / Codex card.',
          'Run "codex login" if Authentication Required is shown, and confirm devbridge_chatgpt MCP v0.2.2 is configured.',
          'Click Connect ChatGPT or Check Again after resolving any issue; manual disconnects persist until you click Connect.'
        ]
      },
      {
        id: 'antigravity-not-connected',
        title: 'Antigravity not connected',
        summary: 'How Google Antigravity pairs with DevBridge AI to code and run tests.',
        steps: [
          'Open the Connections page and check the Google Antigravity card.',
          'Ensure the Antigravity MCP v0.2.2 server bundle and CLI (agy) are available on this device.',
          'Authorize your project folder and click Connect or Check Again.'
        ]
      },
      {
        id: 'stopped-unexpectedly',
        title: 'Project stopped unexpectedly',
        summary: 'Recover safely without losing your task list or project memory.',
        steps: [
          'Open Project Workspace and check the Recent Updates box for the last recorded reason.',
          'Review Approvals in case development paused waiting for your permission.',
          'Click Resume or Retry Failed Task after resolving the issue.'
        ]
      },
      {
        id: 'internet-disconnected',
        title: 'Internet disconnected',
        summary: 'What happens if your network drops while planning or reviewing.',
        steps: [
          'Check your device Wi-Fi or Ethernet connection.',
          'DevBridge AI keeps your local demo preferences and task progress safe.',
          'Run the connection check below once internet access returns.'
        ]
      },
      {
        id: 'task-failed',
        title: 'Development task failed',
        summary: 'How to inspect test logs and retry safely.',
        steps: [
          'Open Tasks and select the Failed task to view its error summary.',
          'Open Activity & Reports to read commands executed and failed test details.',
          'Use Retry Failed Task once the underlying problem is addressed.'
        ]
      },
      {
        id: 'token-limit',
        title: 'Token limit reached',
        summary: 'Why development pauses when DevBridge tokens reach zero.',
        steps: [
          'DevBridge AI pauses new work safely when remaining tokens reach 0.',
          'You can still view your existing projects and export reports anytime.',
          'Visit Usage & Premium to review your allowance or upgrade.'
        ]
      },
      {
        id: 'payment-verification',
        title: 'Payment verification problems',
        summary: 'What to do if your UPI payment is pending or needs correction.',
        steps: [
          'Never pay twice before checking whether your first UPI transaction succeeded in your bank app.',
          'Double-check the 12-digit UPI transaction reference (UTR) and payment date.',
          'Re-submit corrected proof details or contact support with your UTR.'
        ]
      },
      {
        id: 'restore-sessions',
        title: 'Restoring previous project sessions',
        summary: 'How Project Memory helps resume where you left off.',
        steps: [
          'Open My Projects and click Open Project or Continue Project.',
          'Review Project Memory to see completed work, pending tasks, and known issues.',
          'In Phase 2, cloud sync will restore sessions across devices automatically.'
        ]
      }
    ]
  };
})(window);

