export interface TestCaseIdentity {
  file: string;
  suite: string;
  test: string;
  paramCase?: string;
  status: 'PASS' | 'FAIL' | 'SKIP' | 'UNAVAILABLE';
  executionMode?: 'real-browser' | 'node-test' | 'http-integration' | 'jsdom' | 'mock' | 'static-check' | 'unknown';
  durationMs?: number;
}

export interface TestRunSummary {
  runId: string;
  taskId: string;
  attemptNumber: number;
  sourceFingerprint?: string;
  submittedAtMs?: number;
  passedCount: number;
  failedCount: number;
  skippedCount: number;
  testCases: TestCaseIdentity[];
}

export interface DeduplicatedTestSummary {
  uniqueFinalTests: number | null;
  uniqueFinalPassed: number | null;
  uniqueFinalFailed: number | null;
  uniqueFinalSkipped: number | null;
  testIdentitiesKnown: boolean;
  historicalTestPasses: number;
  historicalRunCount: number;
  note: string;
  cases: TestCaseIdentity[];
}

export function buildTestCaseKey(tc: Pick<TestCaseIdentity, 'file' | 'suite' | 'test' | 'paramCase'>): string {
  return [
    String(tc.file ?? '').trim().replace(/\\/g, '/').toLowerCase(),
    String(tc.suite ?? '').trim().toLowerCase(),
    String(tc.test ?? '').trim().toLowerCase(),
    String(tc.paramCase ?? '').trim().toLowerCase()
  ].join('::');
}

/**
 * Separates distinct verified test cases in the final build (matching current sourceFingerprint when available)
 * from raw historical pass sums across prior task runs.
 * Sorts applicable runs chronologically ascending by (attemptNumber, submittedAtMs, index) so newer runs
 * always supersede older runs regardless of database query sort order, and refuses to claim known distinct
 * counts when any non-empty applicable run omits test identities.
 */
export function summarizeDeduplicatedTests(
  runs: readonly TestRunSummary[],
  currentSourceFingerprint?: string
): DeduplicatedTestSummary {
  let historicalTestPasses = 0;
  for (const run of runs) {
    historicalTestPasses += Math.max(0, Number(run.passedCount || 0));
  }

  const applicableRuns = runs
    .map((run, originalIdx) => ({ run, originalIdx }))
    .filter(
      ({ run }) =>
        !currentSourceFingerprint ||
        !run.sourceFingerprint ||
        run.sourceFingerprint === currentSourceFingerprint
    )
    .sort((a, b) => {
      const attDiff = Number(a.run.attemptNumber ?? 0) - Number(b.run.attemptNumber ?? 0);
      if (attDiff !== 0) return attDiff;
      const timeDiff = Number(a.run.submittedAtMs ?? 0) - Number(b.run.submittedAtMs ?? 0);
      if (timeDiff !== 0) return timeDiff;
      return a.originalIdx - b.originalIdx;
    })
    .map(({ run }) => run);

  const nonEmptyRuns = applicableRuns.filter(
    (run) =>
      Math.max(0, Number(run.passedCount || 0)) +
        Math.max(0, Number(run.failedCount || 0)) +
        Math.max(0, Number(run.skippedCount || 0)) >
        0 || (Array.isArray(run.testCases) && run.testCases.length > 0)
  );

  const allRunsIdentifyTests =
    nonEmptyRuns.length > 0 &&
    nonEmptyRuns.every((run) => Array.isArray(run.testCases) && run.testCases.length > 0);

  const uniqueMap = new Map<string, TestCaseIdentity>();
  if (allRunsIdentifyTests) {
    for (const run of nonEmptyRuns) {
      for (const tc of run.testCases) {
        if (!tc.file || !tc.test) continue;
        uniqueMap.set(buildTestCaseKey(tc), tc);
      }
    }
  }

  if (!allRunsIdentifyTests || uniqueMap.size === 0) {
    return {
      uniqueFinalTests: null,
      uniqueFinalPassed: null,
      uniqueFinalFailed: null,
      uniqueFinalSkipped: null,
      testIdentitiesKnown: false,
      historicalTestPasses,
      historicalRunCount: runs.length,
      note:
        runs.length > 0
          ? `Distinct unique test count is unknown (test identities missing or incomplete; ${historicalTestPasses} historical passes recorded across ${runs.length} run(s)).`
          : 'No test executions recorded.',
      cases: []
    };
  }

  const cases = Array.from(uniqueMap.values());
  const uniqueFinalPassed = cases.filter((c) => c.status === 'PASS').length;
  const uniqueFinalFailed = cases.filter((c) => c.status === 'FAIL').length;
  const uniqueFinalSkipped = cases.filter((c) => c.status === 'SKIP' || c.status === 'UNAVAILABLE').length;

  return {
    uniqueFinalTests: cases.length,
    uniqueFinalPassed,
    uniqueFinalFailed,
    uniqueFinalSkipped,
    testIdentitiesKnown: true,
    historicalTestPasses,
    historicalRunCount: runs.length,
    note: `${cases.length} unique test case(s) in final build (${historicalTestPasses} historical pass(es) across ${runs.length} run(s)).`,
    cases
  };
}
