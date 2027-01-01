import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProjectDesignSpec,
  detectProjectArchetype,
  inspectStaticUiQuality,
  recommendCardGridColumns,
  renderDesignSystemPromptContext
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/design-system.mjs';

test('Project-specific design planning adapts to all 6 representative archetypes', () => {
  assert.equal(detectProjectArchetype('BudgetFlow', 'Personal budget tracker with INR savings', 'web'), 'finance-dashboard');
  assert.equal(detectProjectArchetype('GradeCalc', 'Student GPA and grade calculator', 'web'), 'education');
  assert.equal(detectProjectArchetype('FocusTimer', 'Pomodoro study timer for students', 'web'), 'education');
  assert.equal(detectProjectArchetype('TaskFlow', 'Kanban task management checklist', 'web'), 'task-management');
  assert.equal(detectProjectArchetype('ShopMini', 'Product listing catalog and cart', 'web'), 'e-commerce');
  assert.equal(detectProjectArchetype('DevSite', 'Personal developer portfolio and resume', 'web'), 'portfolio');

  const fin = buildProjectDesignSpec({ name: 'BudgetFlow', description: 'INR budget tracker', kind: 'web', summaryCardCount: 6 });
  assert.equal(fin.designStyle, 'modern-fintech');
  assert.equal(fin.layout.summaryCardGrid.desktop, 'repeat(3, minmax(0, 1fr))');
  assert.ok(renderDesignSystemPromptContext(fin).includes('repeat(3, minmax(0, 1fr))'));

  const grid6 = recommendCardGridColumns(6);
  assert.equal(grid6.desktop, 'repeat(3, minmax(0, 1fr))');
  assert.equal(grid6.tablet, 'repeat(2, minmax(0, 1fr))');
});

test('Regression fixture: BudgetFlow 5+1 orphan summary card layout is flagged as optional design improvement', () => {
  const html = `
    <!doctype html><html><head><title>BudgetFlow</title><link rel="stylesheet" href="./style.css"></head>
    <body>
      <div class="summary-grid">
        <div class="summary-card">1</div><div class="summary-card">2</div>
        <div class="summary-card">3</div><div class="summary-card">4</div>
        <div class="summary-card">5</div><div class="summary-card">6</div>
      </div>
      <form id="transactionForm"><label for="amount">Amount</label><input id="amount" /></form>
      <div id="chartIncomeExpense" role="img" aria-label="Income vs Expenses"></div>
    </body></html>
  `;
  const css = `
    .summary-grid { display: grid; grid-template-columns: repeat(5, 1fr); }
    .form-section { width: 100%; }
    button:focus-visible { outline: 2px solid #10b981; }
    @media (max-width: 768px) { .summary-grid { grid-template-columns: 1fr; } }
    @media (prefers-reduced-motion: reduce) { * { transition: none; } }
  `;
  const spec = buildProjectDesignSpec({ name: 'BudgetFlow', description: 'Personal budget INR', kind: 'web' });
  const res = inspectStaticUiQuality({ 'index.html': html, 'style.css': css, 'app.js': '' }, spec);
  assert.equal(res.ok, true, '5+1 orphan grid is an optional design improvement, not a mandatory failure');
  assert.ok(res.findings.some((f) => f.code === 'ORPHAN_GRID_5_PLUS_1' && f.severity === 'OPTIONAL_DESIGN_IMPROVEMENT'));
  assert.ok(res.findings.some((f) => f.code === 'UNBOUNDED_FORM_WIDTH' && f.severity === 'OPTIONAL_DESIGN_IMPROVEMENT'));
});

test('Static UI inspector detects missing labels, missing reduced-motion, missing focus rings, and external CDNs', () => {
  const bad = {
    'index.html': '<!doctype html><html><head><link href="https://cdn.example.com/a.css" rel="stylesheet"></head><body><input id="amt" /></body></html>',
    'style.css': 'body { color: #fff; }',
    'app.js': ''
  };
  const res = inspectStaticUiQuality(bad);
  assert.equal(res.ok, false);
  const codes = new Set(res.findings.map((f) => f.code));
  assert.ok(codes.has('EXTERNAL_NETWORK_RESOURCE'));
  assert.ok(codes.has('MISSING_LABEL'));
  assert.ok(codes.has('MISSING_REDUCED_MOTION'));
  assert.ok(codes.has('MISSING_FOCUS_STYLE'));
  assert.ok(codes.has('MISSING_MEDIA_QUERY'));
});
