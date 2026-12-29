# DevBridge AI v1.0 release check

**Decision** — Ready for isolated Windows evaluation. Hold production rollout.

## Source and scope

The uploaded Git archive identifies base commit `86f183d4d26eb5e872537644306ec35d61b6ac4b`. Its SHA-256 is `f2d19ff00a606a78379d2b0dc6d7d8114a535bd80c85015dc9c339d7dfe9fc32`. This is a modified source copy without a new Git commit. No account settings, hosted database, migrations, active plugin, remote repository or wallet were changed. No live generation was requested.

## Changes

- The dispatcher checks the latest project, task, report, attempt, workspace mapping, requirement checks, execution receipt, promoted file hashes and source availability before charging or calling the reviewer. It repeats its evidence and state checks before committing a result. Only the current report can receive a decision.
- Denied authorization and a definitive negative billing result release the review lock. The idempotency key uses a digest so long task IDs cannot truncate away the report ID. Uncertain billing or provider outcomes keep the lock. Investigate the report, provider call and ledger before any retry. A crash can require manual reconciliation. Never delete locks blindly.
- A custom path pointing to the default shared store or an overlapping workspace cannot qualify for the local exception. Use a separate store and workspace. For a relative approved workspace reference in a shared or multi-project store, configure DEVBRIDGE_PROPOSAL_PROJECT_ID for the intended project. A single project in an isolated test store can be inferred. An absolute approved reference must match the actual workspace.
- A non-compact Antigravity get_task response includes proposal_context for its current lease holder when a workspace is configured. It returns the canonical fingerprint and approved target hashes. The skill stops on missing required bindings. Proposals now need approved targets. Executable changes require an approved .test.js or .test.cjs. Documentation-only .md and .txt changes may undergo structural validation and require manual review.
- The extension prepares an IDE command for the selected project. Its draft controls do not stop a running IDE process. The Windows build requires the workflow skill. Installer health checks also require the worker CLI and broker. This release adds a disposable Windows build verifier.

## What remains open

1. The standalone MCP backend in phase2/src/mcp/antigravity-server.ts has no authenticated production owner, budget authorization or debit callback. It explicitly reports AUTHORIZATION_OR_BILLING_REQUIRED when real automatic review cannot start. Ordinary MCP tools remain available. The previous successful automatic review used an isolated unbilled store. The callback tests use doubles.
2. Paid review in phase2/src/bridge/orchestrator.ts uses a separate hosted transaction, commit_task_review_tx, with durable reconciliation. A production integration needs trusted mapping between local and hosted project, task, attempt, owner and report IDs, current consent, and budget checks. The authenticated host must coordinate the review and the existing atomic transaction, then reconcile confirmed results into the local queue. No separate pre-debit or guessed identity was added. Verify this with a disposable ledger and lost-response tests before authorizing a paid rollout.
3. An MCP connection or project ID copied from Edge does not provision a matching project in the local store. Confirm the project and authorized workspace before claiming work. Initiate each new IDE session in chat with /devbridge-run and an approved project ID. Run again if work becomes ready after the bounded loop has stopped. A continuously running unattended CLI remains disabled.
4. Review receipts are local records. File hashes detect changed bytes and cannot independently attest to a compromised local store. The test-code and native enforcement checks still require Windows verification. Use a trusted local profile and protect the store.

## Verification performed here

Node.js 24.24.0 on Linux. TypeScript compiled with dependencies available in the workspace and a matching package lock. The selected offline run passed 85 tests, failed 0 and skipped 8 Windows-specific tests. This includes 12 new tests, compiled stdio MCP role and tool discovery, state transitions, authorization and debit doubles, deduplication, receipt consistency, changed files, recovery and security policy. The release checker passed syntax checking and a separate mock payload comparison that detected a changed file.

The eight conditional skips cover the auto-review Windows loop, sandbox end-to-end workflow, installer safety, three native AppContainer checks, fingerprint promotion and the multi-task sample. Bundled-plugin integration and PGlite cases were excluded separately. The available esbuild binary was Windows-only and PGlite was unavailable. Neither the Windows installer nor live provider behavior was verified here.

To reproduce the selected checks after installing dependencies and compiling, run from phase2 under Bash with a disposable home. No provider credentials are required.

```bash
node --test --test-concurrency=2 --test-skip-pattern='bundled plugins|PGlite' dist/tests/{unit,communication,watcher,resilience,mcp-integration}.test.js scripts/test-{release-review-safety,auto-review-dispatcher,review-evidence-forwarding,execution-policy-v3,restricted-session,proposal-fingerprint-parity,review-commit-reconciliation,installer-safety,brief-identity-and-proposal-pipeline,stale-worker-promotion-guard,recovery-confirmation,execution-screen,v1-sample-task-manager-e2e,native-windows-appcontainer}.mjs
```
