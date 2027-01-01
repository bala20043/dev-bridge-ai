/**
 * Phase 4I.3.6A.7 — Strict Generation-Group Validation & Identity Fallback Removal Tests.
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { calculateBudgetPreflight, validateGenerationGroups } from '../../native-host/backend/dynamic-task-graph.mjs';

test('F04: validateGenerationGroups and calculateBudgetPreflight reject empty, duplicate, unknown, and incomplete groups', () => {
  const manifest = {
    executionMode: 'codex',
    files: [{ relativePath: 'src/a.js' }, { relativePath: 'src/b.js' }],
    tasks: [{}, {}]
  };

  // Empty group
  const emptyGrp = calculateBudgetPreflight(manifest, { codexBudget: 8, generationGroups: [['src/a.js'], [], ['src/b.js']] });
  assert.equal(emptyGrp.ok, false);
  assert.equal(emptyGrp.code, 'EMPTY_GENERATION_GROUP');

  // Duplicate target
  const dup = calculateBudgetPreflight(manifest, { codexBudget: 8, generationGroups: [['src/a.js'], ['src/a.js', 'src/b.js']] });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'DUPLICATE_GENERATION_TARGET');

  // Unknown manifest file
  const unk = calculateBudgetPreflight(manifest, { codexBudget: 8, generationGroups: [['src/unknown.js']] });
  assert.equal(unk.ok, false);
  assert.equal(unk.code, 'UNKNOWN_MANIFEST_FILE');

  // Incomplete coverage
  const inc = calculateBudgetPreflight(manifest, { codexBudget: 8, generationGroups: [['src/a.js']] });
  assert.equal(inc.ok, false);
  assert.equal(inc.code, 'INCOMPLETE_GENERATION_COVERAGE');

  // Valid complete groups -> PASS
  const valid = validateGenerationGroups([['src/a.js'], ['src/b.js']], manifest);
  assert.equal(valid.ok, true);
  assert.equal(valid.groupCount, 2);
  assert.equal(valid.targetCount, 2);

  const bOk = calculateBudgetPreflight(manifest, { codexBudget: 4, generationGroups: [['src/a.js'], ['src/b.js']] });
  assert.equal(bOk.ok, true);
  assert.equal(bOk.minimumRequired, 4);
  assert.equal(bOk.optionalCorrectionReserve, 0);

  // Empty manifest MUST fail
  const emptyManifest = validateGenerationGroups([['x']], { files: [] });
  assert.equal(emptyManifest.ok, false);
  assert.equal(emptyManifest.code, 'EMPTY_MANIFEST');

  // Invalid dependency ordering (b depends on a, but b scheduled before a) MUST fail
  const badOrder = validateGenerationGroups(
    [['b'], ['a']],
    { files: [{ relativePath: 'a' }, { relativePath: 'b', dependencies: ['a'] }] }
  );
  assert.equal(badOrder.ok, false);
  assert.equal(badOrder.code, 'INVALID_GROUP_DEPENDENCY_ORDER');

  // Missing declared dependency MUST fail
  const missingDep = validateGenerationGroups(
    [['a']],
    { files: [{ relativePath: 'a', dependencies: ['missing'] }] }
  );
  assert.equal(missingDep.ok, false);
  assert.equal(missingDep.code, 'MISSING_MANIFEST_DEPENDENCY');

  // Duplicate manifest file MUST fail
  const dupManifest = validateGenerationGroups(
    [['a']],
    { files: [{ relativePath: 'a' }, { relativePath: 'a' }] }
  );
  assert.equal(dupManifest.ok, false);
  assert.equal(dupManifest.code, 'DUPLICATE_MANIFEST_FILE');

  // Self dependency MUST fail
  const selfDep = validateGenerationGroups(
    [['a']],
    { files: [{ relativePath: 'a', dependencies: ['a'] }] }
  );
  assert.equal(selfDep.ok, false);
  assert.equal(selfDep.code, 'SELF_DEPENDENCY');

  // 2-file same-group circular dependency MUST fail
  const cycle2 = validateGenerationGroups(
    [['a', 'b']],
    {
      files: [
        { relativePath: 'a', dependencies: ['b'] },
        { relativePath: 'b', dependencies: ['a'] }
      ]
    }
  );
  assert.equal(cycle2.ok, false);
  assert.equal(cycle2.code, 'CIRCULAR_MANIFEST_DEPENDENCY');

  // 3-file circular dependency MUST fail
  const cycle3 = validateGenerationGroups(
    [['a', 'b', 'c']],
    {
      files: [
        { relativePath: 'a', dependencies: ['b'] },
        { relativePath: 'b', dependencies: ['c'] },
        { relativePath: 'c', dependencies: ['a'] }
      ]
    }
  );
  assert.equal(cycle3.ok, false);
  assert.equal(cycle3.code, 'CIRCULAR_MANIFEST_DEPENDENCY');

  // Legitimate same-group acyclic files MUST pass
  const sameGroupAcyclic = validateGenerationGroups(
    [['a', 'b']],
    {
      files: [
        { relativePath: 'a', dependencies: [] },
        { relativePath: 'b', dependencies: ['a'] }
      ]
    }
  );
  assert.equal(sameGroupAcyclic.ok, true);
});
