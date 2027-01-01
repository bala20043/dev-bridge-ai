/**
 * Phase C — Project-Specific UI/UX Design Planning, Shared Design System & Static UI Quality Checks.
 * Lightweight, zero extra AI requests, reusable across HTML/CSS/JS file-by-file generation.
 */

const ARCHETYPE_PATTERNS = [
  { key: 'finance-dashboard', re: /\b(?:budget|expense|income|fintech|finance|ledger|savings|inr|rupee|wallet|accounting|invoice|cashflow)\b/i },
  { key: 'e-commerce', re: /\b(?:e-?commerce|store|shop|product|cart|checkout|catalog|inventory|pricing)\b/i },
  { key: 'education', re: /\b(?:grade|gpa|cgpa|student|course|lesson|study|quiz|flashcard|pomodoro|timer|exam|school|learn)\b/i },
  { key: 'task-management', re: /\b(?:task|todo|kanban|project tracker|checklist|habit|planner|sprint|issue tracker)\b/i },
  { key: 'portfolio', re: /\b(?:portfolio|resume|cv|personal site|developer profile|showcase|case studies)\b/i },
  { key: 'admin-dashboard', re: /\b(?:admin|analytics|metrics|users table|console|management panel|monitoring)\b/i },
  { key: 'landing-page', re: /\b(?:landing page|marketing|waitlist|hero|pricing page|business site|agency|saas)\b/i }
];

export function detectProjectArchetype(name = '', description = '', kind = 'web') {
  if (kind !== 'web') return 'module';
  const combined = `${name} ${description}`;
  for (const item of ARCHETYPE_PATTERNS) {
    if (item.re.test(combined)) return item.key;
  }
  return 'utility-app';
}

/**
 * Recommends a balanced responsive CSS Grid column plan for N summary cards
 * (explicitly prevents awkward 5+1 orphan layouts).
 */
export function recommendCardGridColumns(cardCount) {
  const n = Math.max(1, Number(cardCount) || 1);
  if (n === 6) {
    return {
      desktop: 'repeat(3, minmax(0, 1fr))', // 3x2 balanced — never 5+1!
      tablet: 'repeat(2, minmax(0, 1fr))',  // 2x3 balanced
      mobile: '1fr',
      rationale: '6 summary cards arranged 3x2 on desktop and 2x3 on tablet to avoid a 5+1 orphan card.'
    };
  }
  if (n === 4) {
    return {
      desktop: 'repeat(4, minmax(0, 1fr))',
      tablet: 'repeat(2, minmax(0, 1fr))',
      mobile: '1fr',
      rationale: '4 summary cards in a single row on desktop and 2x2 on tablet.'
    };
  }
  if (n === 3) {
    return {
      desktop: 'repeat(3, minmax(0, 1fr))',
      tablet: 'repeat(3, minmax(0, 1fr))',
      mobile: '1fr',
      rationale: '3 summary cards evenly balanced across desktop and tablet.'
    };
  }
  if (n === 5) {
    return {
      desktop: 'repeat(5, minmax(0, 1fr))',
      tablet: 'repeat(3, minmax(0, 1fr))',
      mobile: '1fr',
      rationale: '5 cards across wide desktop; consider 1 primary + 4 secondary on medium viewports.'
    };
  }
  return {
    desktop: 'repeat(auto-fit, minmax(220px, 1fr))',
    tablet: 'repeat(auto-fit, minmax(180px, 1fr))',
    mobile: '1fr',
    rationale: 'Responsive auto-fit grid with bounded minimum card width.'
  };
}

/**
 * Generates a cohesive, archetype-specific shared design specification.
 * Shared with HTML, CSS, and JS generation prompts (zero additional AI requests).
 */
export function buildProjectDesignSpec({ name = '', description = '', kind = 'web', summaryCardCount = 6 } = {}) {
  const archetype = detectProjectArchetype(name, description, kind);
  const cardGrid = recommendCardGridColumns(summaryCardCount);

  const palettes = {
    'finance-dashboard': {
      style: 'modern-fintech',
      theme: 'dark-navy-with-light-toggle',
      tokens: {
        '--bg': '#0b1220', '--surface': '#121b2e', '--surface-2': '#1a2540',
        '--primary': '#10b981', '--secondary': '#8b5cf6', '--text': '#e2e8f0',
        '--text-muted': '#94a3b8', '--border': '#25324e', '--success': '#10b981',
        '--warning': '#f59e0b', '--danger': '#ef4444', '--radius': '12px'
      },
      navigation: 'compact-header',
      composition: 'Top compact bar (brand, month, theme) -> Balanced 3x2 summary KPIs -> 2-column row (charts left, compact 2-col entry form right) -> Full-width searchable/filterable ledger table.'
    },
    'e-commerce': {
      style: 'clean-retail',
      theme: 'light-with-dark-toggle',
      tokens: {
        '--bg': '#f8fafc', '--surface': '#ffffff', '--surface-2': '#f1f5f9',
        '--primary': '#2563eb', '--secondary': '#0f172a', '--text': '#0f172a',
        '--text-muted': '#475569', '--border': '#e2e8f0', '--success': '#16a34a',
        '--warning': '#d97706', '--danger': '#dc2626', '--radius': '10px'
      },
      navigation: 'top-bar-with-cart',
      composition: 'Search/category bar -> Responsive product grid (3-4 cols desktop, 1-2 cols mobile) -> Accessible slide/side cart summary.'
    },
    education: {
      style: 'calm-academic',
      theme: 'light-with-dark-toggle',
      tokens: {
        '--bg': '#f8fafc', '--surface': '#ffffff', '--surface-2': '#eff6ff',
        '--primary': '#4f46e5', '--secondary': '#0ea5e9', '--text': '#0f172a',
        '--text-muted': '#475569', '--border': '#dbeafe', '--success': '#059669',
        '--warning': '#d97706', '--danger': '#dc2626', '--radius': '12px'
      },
      navigation: 'compact-header',
      composition: 'Clear goal/progress header -> Primary calculator/timer focus card -> Secondary summary/history grid.'
    },
    'task-management': {
      style: 'focused-productivity',
      theme: 'dark-slate-with-light-toggle',
      tokens: {
        '--bg': '#0f172a', '--surface': '#1e293b', '--surface-2': '#273449',
        '--primary': '#3b82f6', '--secondary': '#14b8a6', '--text': '#f1f5f9',
        '--text-muted': '#94a3b8', '--border': '#334155', '--success': '#22c55e',
        '--warning': '#f59e0b', '--danger': '#f43f5e', '--radius': '10px'
      },
      navigation: 'compact-header',
      composition: 'Progress summary row -> Compact quick-add bar -> Filter chips -> Prioritized task list with inline edit/delete.'
    },
    portfolio: {
      style: 'editorial-minimal',
      theme: 'dark-with-light-toggle',
      tokens: {
        '--bg': '#09090b', '--surface': '#18181b', '--surface-2': '#27272a',
        '--primary': '#38bdf8', '--secondary': '#a78bfa', '--text': '#fafafa',
        '--text-muted': '#a1a1aa', '--border': '#27272a', '--success': '#34d399',
        '--warning': '#fbbf24', '--danger': '#fb7185', '--radius': '14px'
      },
      navigation: 'sticky-top-nav',
      composition: 'Strong hero identity -> 2-3 col project showcase grid -> Skills & experience -> Contact section.'
    },
    'admin-dashboard': {
      style: 'crisp-enterprise',
      theme: 'dark-slate-with-light-toggle',
      tokens: {
        '--bg': '#0f172a', '--surface': '#1e293b', '--surface-2': '#273449',
        '--primary': '#3b82f6', '--secondary': '#10b981', '--text': '#f1f5f9',
        '--text-muted': '#94a3b8', '--border': '#334155', '--success': '#22c55e',
        '--warning': '#f59e0b', '--danger': '#ef4444', '--radius': '10px'
      },
      navigation: 'sidebar',
      composition: 'Sidebar nav -> Compact header -> Balanced KPI strip -> Filterable data table with status badges.'
    },
    'landing-page': {
      style: 'modern-saas',
      theme: 'light-with-dark-toggle',
      tokens: {
        '--bg': '#ffffff', '--surface': '#f8fafc', '--surface-2': '#f1f5f9',
        '--primary': '#2563eb', '--secondary': '#7c3aed', '--text': '#0f172a',
        '--text-muted': '#475569', '--border': '#e2e8f0', '--success': '#16a34a',
        '--warning': '#d97706', '--danger': '#dc2626', '--radius': '12px'
      },
      navigation: 'sticky-top-nav',
      composition: 'Hero with single primary CTA -> 3-col feature grid -> Social proof/details -> Compact contact/action footer.'
    },
    'utility-app': {
      style: 'clean-modern',
      theme: 'dark-with-light-toggle',
      tokens: {
        '--bg': '#0f172a', '--surface': '#1e293b', '--surface-2': '#273449',
        '--primary': '#3b82f6', '--secondary': '#10b981', '--text': '#f8fafc',
        '--text-muted': '#94a3b8', '--border': '#334155', '--success': '#22c55e',
        '--warning': '#f59e0b', '--danger': '#ef4444', '--radius': '10px'
      },
      navigation: 'compact-header',
      composition: 'Compact header -> Bounded primary workspace card -> Secondary results/history panel.'
    }
  };

  const preset = palettes[archetype] || palettes['utility-app'];
  return {
    archetype,
    designStyle: preset.style,
    theme: preset.theme,
    layout: {
      navigation: preset.navigation,
      dashboardGrid: 'responsive',
      contentWidth: 'bounded (max-width: 1280px)',
      summaryCardGrid: cardGrid,
      formLayout: 'compact two-column on desktop (>= 768px), single-column on mobile',
      composition: preset.composition
    },
    typography: {
      body: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
      scale: [12, 14, 16, 20, 24, 32]
    },
    spacing: [4, 8, 12, 16, 24, 32, 48],
    tokens: preset.tokens,
    components: {
      cards: 'consistent padding (16px-20px), rounded corners, 1px subtle border',
      forms: 'associated visible <label for="...">, min-height 40px controls, grouped fields',
      buttons: 'distinct primary/secondary/danger states, visible :focus-visible outline',
      charts: 'native CSS/SVG/Canvas with explicit min-height >= 20px bars, aria-label, empty state'
    },
    accessibility: {
      minTouchTargetPx: 40,
      requireVisibleLabels: true,
      requireFocusVisible: true,
      respectReducedMotion: true,
      emptyAndErrorStates: true
    }
  };
}

/**
 * Formats the shared design specification concisely for HTML/CSS/JS generation prompts.
 */
export function renderDesignSystemPromptContext(designSpec) {
  if (!designSpec || designSpec.archetype === 'module') return '';
  return [
    `Shared Design System (${designSpec.archetype} / ${designSpec.designStyle}):`,
    `- Composition: ${designSpec.layout.composition}`,
    `- Summary grid: desktop=${designSpec.layout.summaryCardGrid.desktop}, tablet=${designSpec.layout.summaryCardGrid.tablet}, mobile=${designSpec.layout.summaryCardGrid.mobile}`,
    `- Forms: ${designSpec.layout.formLayout}`,
    `- Content width: ${designSpec.layout.contentWidth}`,
    `- Font: ${designSpec.typography.body}; scale=${designSpec.typography.scale.join('/')}px; spacing=${designSpec.spacing.join('/')}px`,
    `- CSS tokens: ${Object.entries(designSpec.tokens).map(([k, v]) => `${k}:${v}`).join('; ')}`,
    '- Mandatory polish: visible <label for="..."> on every input/select, role="img" + aria-label on charts, explicit bar height >= 20px, min-height 40px controls, :focus-visible rings, @media (prefers-reduced-motion: reduce), balanced grid (no 5+1 orphan card), clear empty states.'
  ].join('\n');
}

/**
 * Deterministic static UI/UX quality audit run offline on HTML/CSS/JS before/alongside browser QA.
 * Separates mandatory failures from optional design recommendations.
 */
export function inspectStaticUiQuality(fileContents, designSpec = null) {
  const html = String(fileContents?.['index.html'] || '');
  const css = String(fileContents?.['style.css'] || '');
  const js = String(fileContents?.['app.js'] || '');
  const findings = [];

  if (!html.trim()) return { ok: true, findings, summary: { mandatory: 0, accessibility: 0, responsive: 0, optional: 0 } };

  // 1. Check associated visible <label for="..."> for inputs/selects
  const labelFors = new Set([...html.matchAll(/<label[^>]*\bfor=["']([^"']+)["']/gi)].map((m) => m[1]));
  const controlMatches = [...html.matchAll(/<(input|select|textarea)\b([^>]*)>/gi)];
  for (const m of controlMatches) {
    const attrs = m[2] || '';
    if (/\btype=["']hidden["']/i.test(attrs)) continue;
    const idM = /\bid=["']([^"']+)["']/i.exec(attrs);
    const ariaM = /\baria-label=["']([^"']+)["']/i.exec(attrs);
    if (idM && !labelFors.has(idM[1]) && !ariaM) {
      findings.push({
        severity: 'MANDATORY_ACCESSIBILITY_FAILURE',
        code: 'MISSING_LABEL',
        target: `#${idM[1]}`,
        file: 'index.html',
        message: `Control #${idM[1]} lacks an associated <label for="${idM[1]}"> or aria-label.`
      });
    }
  }

  // 2. Check reduced-motion support
  if (css.trim() && !/prefers-reduced-motion/i.test(css)) {
    findings.push({
      severity: 'MANDATORY_ACCESSIBILITY_FAILURE',
      code: 'MISSING_REDUCED_MOTION',
      target: 'style.css',
      file: 'style.css',
      message: 'CSS does not include @media (prefers-reduced-motion: reduce).'
    });
  }

  // 3. Check focus-visible styling
  if (css.trim() && !/:focus-visible|:focus\b/i.test(css)) {
    findings.push({
      severity: 'MANDATORY_ACCESSIBILITY_FAILURE',
      code: 'MISSING_FOCUS_STYLE',
      target: 'style.css',
      file: 'style.css',
      message: 'CSS does not define visible :focus or :focus-visible rings.'
    });
  }

  // 4. Check responsive media queries
  if (css.trim() && !/@media\s*\(/i.test(css)) {
    findings.push({
      severity: 'RESPONSIVE_LAYOUT_FAILURE',
      code: 'MISSING_MEDIA_QUERY',
      target: 'style.css',
      file: 'style.css',
      message: 'CSS contains no responsive @media breakpoints.'
    });
  }

  // 5. Check chart bar dimensions when chart containers exist
  if (/chart/i.test(html) && css.trim()) {
    const hasBarRule = /\.(?:chart-bar|bar-fill|bar)\b[^}]*height\s*:\s*(?:[1-9]\d*(?:\.\d+)?px|[\d.]+rem)/is.test(css);
    const hasSvgCanvas = /<(?:svg|canvas)\b/i.test(html + js);
    if (!hasBarRule && !hasSvgCanvas) {
      findings.push({
        severity: 'OPTIONAL_DESIGN_IMPROVEMENT',
        code: 'CHART_HEIGHT_UNVERIFIED',
        target: 'style.css',
        file: 'style.css',
        message: 'Chart containers detected without an explicit CSS bar height rule or SVG/Canvas element.'
      });
    }
  }

  // 6. Detect external network resources
  if (/(?:src|href)=["']https?:\/\//i.test(html)) {
    findings.push({
      severity: 'MANDATORY_FUNCTIONAL_FAILURE',
      code: 'EXTERNAL_NETWORK_RESOURCE',
      target: 'index.html',
      file: 'index.html',
      message: 'index.html references external HTTP/HTTPS resources (breaks offline requirement).'
    });
  }

  // 7. Detect 5+1 unbalanced summary card grid hint in CSS (e.g., repeat(5, ...) or minmax causing 5+1)
  const cardCountMatch = html.match(/class=["'][^"']*(?:summary-card|metric-card|kpi-card|stat-card)[^"']*["']/gi) || [];
  if (cardCountMatch.length === 6 && /grid-template-columns\s*:\s*repeat\(\s*5\b/i.test(css)) {
    findings.push({
      severity: 'OPTIONAL_DESIGN_IMPROVEMENT',
      code: 'ORPHAN_GRID_5_PLUS_1',
      target: 'style.css',
      file: 'style.css',
      message: '6 summary cards paired with a 5-column grid creates an unbalanced 5+1 layout; prefer repeat(3, minmax(0, 1fr)).'
    });
  }

  // 8. Detect full-width desktop form recommendation (ignore @media max-width queries)
  if (/\.form-section|\.transaction-form|#transactionForm/i.test(css + html)) {
    const cssWithoutMedia = css.replace(/@media\s*\([^)]*\)\s*\{[^}]*\}/gi, '');
    const bounded = /(?:form[^{]*\{[^}]*(?:max-width|grid-template-columns\s*:\s*repeat\(\s*2|1fr\s+1fr|auto\s+1fr))/is.test(cssWithoutMedia);
    if (!bounded && designSpec?.archetype === 'finance-dashboard') {
      findings.push({
        severity: 'OPTIONAL_DESIGN_IMPROVEMENT',
        code: 'UNBOUNDED_FORM_WIDTH',
        target: 'style.css',
        file: 'style.css',
        message: 'Consider bounding or using a compact 2-column desktop layout for the transaction form.'
      });
    }
  }

  const summary = {
    mandatory: findings.filter((f) => f.severity === 'MANDATORY_FUNCTIONAL_FAILURE').length,
    accessibility: findings.filter((f) => f.severity === 'MANDATORY_ACCESSIBILITY_FAILURE').length,
    responsive: findings.filter((f) => f.severity === 'RESPONSIVE_LAYOUT_FAILURE').length,
    optional: findings.filter((f) => f.severity === 'OPTIONAL_DESIGN_IMPROVEMENT').length
  };
  return {
    ok: summary.mandatory === 0 && summary.accessibility === 0 && summary.responsive === 0,
    findings,
    summary
  };
}
