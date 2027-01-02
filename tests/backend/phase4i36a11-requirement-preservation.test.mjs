/**
 * Phase 4I.3.6A.11 — Requirement Preservation & Edge-Case Normalization Tests (F01).
 * Tests exact inputs required by the A.11 spec:
 * 100 marks, 0.5 minimum, -1 is invalid, 40.001 must pass, 39.999 must fail,
 * CSV, PDF, RBAC, 2FA, 30 mandatory, 25 optional, optional-only, duplicate IDs,
 * empty requirements, and Unicode / Tamil text.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeRequirements } from '../../native-host/backend/mode1-fullstack-adapters.mjs';

test('F01: preserves leading numbers, decimals, negative numbers, short tokens, and Unicode/Tamil text', () => {
  const res = normalizeRequirements({
    description: [
      '100 marks',
      '0.5 minimum',
      '-1 is invalid',
      '40.001 must pass',
      '39.999 must fail',
      '- CSV',
      '* PDF',
      '• RBAC',
      '1. 2FA',
      'மாணவர் மதிப்பெண் கணக்கீடு'
    ].join('\n')
  });
  const texts = res.requirements.map((r) => r.sourceText);
  assert.deepEqual(texts, [
    '100 marks',
    '0.5 minimum',
    '-1 is invalid',
    '40.001 must pass',
    '39.999 must fail',
    'CSV',
    'PDF',
    'RBAC',
    '2FA',
    'மாணவர் மதிப்பெண் கணக்கீடு'
  ]);
  assert.equal(res.mandatoryIds.length, 10);
  assert.equal(res.optionalIds.length, 0);
});

test('F01: preserves 30 mandatory + 25 optional requirements with zero truncation and zero overlap', () => {
  const reqs = [
    ...Array.from({ length: 30 }, (_, i) => ({ id: `M-${i + 1}`, text: `Mandatory requirement ${i + 1}`, mandatory: true })),
    ...Array.from({ length: 25 }, (_, i) => ({ id: `O-${i + 1}`, text: `Optional requirement ${i + 1}`, mandatory: false }))
  ];
  const res = normalizeRequirements({ requirements: reqs });
  assert.equal(res.requirements.length, 55);
  assert.equal(res.mandatoryIds.length, 30);
  assert.equal(res.optionalIds.length, 25);
  const mSet = new Set(res.mandatoryIds);
  assert.equal(res.optionalIds.some((id) => mSet.has(id)), false, 'mandatoryIds and optionalIds must never overlap');
});

test('F01: optional-only requirements remain optional (never promoted to mandatory)', () => {
  const res = normalizeRequirements({
    requirements: [
      { id: 'OPT-1', text: 'Dark mode', mandatory: false },
      { id: 'OPT-2', text: 'Export PDF', mandatory: false }
    ]
  });
  assert.deepEqual(res.mandatoryIds, []);
  assert.deepEqual(res.optionalIds, ['OPT-1', 'OPT-2']);
});

test('F01: rejects duplicate requirement IDs and handles empty input cleanly', () => {
  assert.throws(
    () => normalizeRequirements({
      requirements: [
        { id: 'REQ-DUP', text: 'First' },
        { id: 'REQ-DUP', text: 'Second' }
      ]
    }),
    (err) => err.code === 'DUPLICATE_REQUIREMENT_ID'
  );
  const empty = normalizeRequirements({ description: '   ' });
  assert.deepEqual(empty.requirements, []);
  assert.deepEqual(empty.mandatoryIds, []);
  assert.deepEqual(empty.optionalIds, []);
});
