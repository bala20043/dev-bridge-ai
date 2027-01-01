/**
 * Project-specific UI/UX design specification & deterministic layout quality inspector for Mode 3.
 * Avoids generic templates and catches balanced-grid, oversized-form, chart-height, and accessibility defects.
 */

const DESIGN_PROFILES = Object.freeze({
  finance: {
    designStyle: 'modern-fintech',
    navigation: 'top-bar',
    summaryGrid: 'repeat(3, minmax(0, 1fr))', // Balanced 3x2 for 6 cards (never 5+1!)
    contentLayout: 'chart-left-form-right',
    palette: { primary: '#6366f1', income: '#10b981', expense: '#ef4444', warning: '#f59e0b', bg: '#0f172a', surface: '#1e293b' }
  },
  ecommerce: {
    designStyle: 'clean-storefront',
    navigation: 'top-bar-with-cart',
    summaryGrid: 'repeat(auto-fill, minmax(220px, 1fr))',
    contentLayout: 'filters-left-catalog-right',
    palette: { primary: '#2563eb', income: '#16a34a', expense: '#dc2626', warning: '#d97706', bg: '#ffffff', surface: '#f8fafc' }
  },
  education: {
    designStyle: 'focused-learning',
    navigation: 'sidebar',
    summaryGrid: 'repeat(3, minmax(0, 1fr))',
    contentLayout: 'progress-top-lessons-below',
    palette: { primary: '#0ea5e9', income: '#10b981', expense: '#f43f5e', warning: '#f59e0b', bg: '#0b1220', surface: '#162032' }
  },
  tasks: {
    designStyle: 'minimal-productivity',
    navigation: 'compact-header',
    summaryGrid: 'repeat(3, minmax(0, 1fr))',
    contentLayout: 'quick-add-top-list-below',
    palette: { primary: '#7c3aed', income: '#10b981', expense: '#ef4444', warning: '#f59e0b', bg: '#0f172a', surface: '#1e293b' }
  },
  landing: {
    designStyle: 'editorial-landing',
    navigation: 'top-bar',
    summaryGrid: 'repeat(3, minmax(0, 1fr))',
    contentLayout: 'hero-features-cta',
    palette: { primary: '#4f46e5', income: '#10b981', expense: '#ef4444', warning: '#f59e0b', bg: '#ffffff', surface: '#f1f5f9' }
  },
  portfolio: {
    designStyle: 'minimal-portfolio',
    navigation: 'top-bar',
    summaryGrid: 'repeat(2, minmax(0, 1fr))',
    contentLayout: 'intro-projects-contact',
    palette: { primary: '#06b6d4', income: '#10b981', expense: '#f43f5e', warning: '#f59e0b', bg: '#09090b', surface: '#18181b' }
  },
  admin: {
    designStyle: 'compact-admin',
    navigation: 'sidebar',
    summaryGrid: 'repeat(4, minmax(0, 1fr))',
    contentLayout: 'kpis-table-filters',
    palette: { primary: '#3b82f6', income: '#10b981', expense: '#ef4444', warning: '#f59e0b', bg: '#0f172a', surface: '#1e293b' }
  }
});

export function detectProjectDomain(name, description = '') {
  const text = `${name} ${description}`.toLowerCase();
  if (/budget|expense|finance|money|tracker|wallet|invoice|salary|rupee|inr/.test(text)) return 'finance';
  if (/shop|store|cart|product|commerce|catalog|checkout/.test(text)) return 'ecommerce';
  if (/course|lesson|student|grade|study|quiz|school|education|learn/.test(text)) return 'education';
  if (/portfolio|resume|cv|showcase/.test(text)) return 'portfolio';
  if (/task|todo|kanban|homework|reminder|habit/.test(text)) return 'tasks';
  if (/admin|panel|crm|analytics|backoffice|management/.test(text)) return 'admin';
  return 'landing';
}

export function buildDesignSpec(projectName, description = '') {
  const domain = detectProjectDomain(projectName, description);
  const profile = DESIGN_PROFILES[domain] || DESIGN_PROFILES.landing;
  return {
    domain,
    designStyle: profile.designStyle,
    layout: {
      navigation: profile.navigation,
      dashboardGrid: profile.summaryGrid,
      contentLayout: profile.contentLayout,
      contentWidth: 'bounded (max-width: 1200px)'
    },
    palette: profile.palette,
    typography: {
      body: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
      scale: [12, 14, 16, 20, 24, 32]
    },
    spacing: [4, 8, 12, 16, 24, 32, 48],
    rules: [
      'Avoid orphaned summary cards (use balanced 3x2 or 4+2 grids for 6 cards, never 5+1).',
      'Use compact two-column forms on desktop and single-column on mobile.',
      'Provide visible <label for="..."> elements for every input, select, and textarea.',
      'Give all interactive controls min-height: 40px and visible :focus-visible outline.',
      'Give native chart bars explicit visible height (>= 20px) and accurate empty states.',
      'Respect @media (prefers-reduced-motion: reduce).',
      'Use local/system assets only — zero external CDN dependencies.'
    ]
  };
}

/**
 * Deterministic UI/UX quality inspection classifying mandatory vs optional recommendations.
 */
export function inspectUiQuality({
  html = '',
  css = '',
  cardCount = 0,
  cardsPerRowDesktop = 0,
  formWidthRatioDesktop = 0,
  viewportWidth = 1366,
  overflowPx = 0,
  chartHeights = [],
  unlabeledInputs = []
} = {}) {
  const mandatoryFailures = [];
  const recommendations = [];

  if (overflowPx > 2) {
    mandatoryFailures.push({
      category: 'RESPONSIVE_LAYOUT_FAILURE',
      message: `Horizontal overflow of ${overflowPx}px detected at ${viewportWidth}px viewport.`
    });
  }
  if (Array.isArray(unlabeledInputs) && unlabeledInputs.length > 0) {
    mandatoryFailures.push({
      category: 'MANDATORY_ACCESSIBILITY_FAILURE',
      message: `Missing visible labels for input(s): ${unlabeledInputs.join(', ')}.`
    });
  }
  if (Array.isArray(chartHeights) && chartHeights.some((h) => h <= 0)) {
    mandatoryFailures.push({
      category: 'MANDATORY_FUNCTIONAL_FAILURE',
      message: 'One or more chart elements rendered with zero visible height.'
    });
  }
  if (html && /(?:src|href)=["']https?:\/\//i.test(html)) {
    mandatoryFailures.push({
      category: 'OFFLINE_POLICY_FAILURE',
      message: 'External CDN/network resource detected in offline static web HTML.'
    });
  }
  if (css && !/prefers-reduced-motion/i.test(css)) {
    recommendations.push({
      category: 'OPTIONAL_DESIGN_IMPROVEMENT',
      message: 'Add @media (prefers-reduced-motion: reduce) support.'
    });
  }
  // Catch exact BudgetFlow 5+1 orphaned card layout regression
  if (cardCount === 6 && cardsPerRowDesktop === 5) {
    recommendations.push({
      category: 'OPTIONAL_DESIGN_IMPROVEMENT',
      message: 'Unbalanced 5+1 summary card grid detected on desktop. Prefer 3x2 or 6-column balanced layout.'
    });
  }
  if (viewportWidth >= 1024 && formWidthRatioDesktop > 0.85) {
    recommendations.push({
      category: 'OPTIONAL_DESIGN_IMPROVEMENT',
      message: 'Form consumes nearly full desktop width. Prefer compact two-column or bounded layout.'
    });
  }

  return {
    ok: mandatoryFailures.length === 0,
    mandatoryFailures,
    recommendations
  };
}
