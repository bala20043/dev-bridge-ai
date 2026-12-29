# DevBridge AI worker safety patch

Based on source archive 476ce79. This is a source-only development build. Keep your installed version and existing Windows accounts unchanged.

## Changes

- A failed or malformed account lookup blocks setup and makes rollback report failure. Setup refuses to overwrite an existing rollback record. Removal targets the verified SID.
- The configured worker path checks provider connections for the current user and avoids the duplicate host Antigravity handshake. Host sign-in does not establish worker sign-in. Unverified security evidence blocks automatic execution.
- A cancellation before dispatch prevents generation. A cancelled request cannot submit its late response to proposal validation. Successful pipe responses must match the request ID.
- The broker separates test-only identity overrides from the production binary, requires a matching worker identity, rejects duplicate active jobs, and drains provider output concurrently with input.
- Worker setup is preview-only. The normal application installer remains separate. The previous worker setup elevated a Node executable and JavaScript selected from a user-controlled installation directory. The worker login and repair actions previously reported success without completing the actions. Worker mutation controls are disabled pending a trusted provisioning helper. The broker check is diagnostic only.
- Never deploy worker-test-only.exe. It is produced outside the installer payload solely for native fixture tests.

## Verification

TypeScript compiled. The selected Linux Node tests reported 66 passes, 6 explicit Windows skips and 0 failures. They cover unit, communication, MCP integration, watcher, resilience, worker tests, root security, restricted session, proposal identity and stale promotion. Offline dependencies and two generated MCP test bundles were reused from the earlier uploaded working tree. Those two test bundles were not rebuilt or added to this source ZIP.

Before release on Windows, rebuild all MCP bundles and the installer from source. Run the Windows-only tests and verify cancellation, child termination, blocked stdin, and installer behavior in a disposable environment. The C# files have not been compiled or executed here. No live provider generation, Windows provisioning or hosted database checks were performed.

## Remaining limits

The production broker rejects proposal generation while worker credential isolation is unverified. The source lacks a trusted elevated provisioning and rollback service, an authenticated worker startup and sign-in flow, and independently verified worker file and credential protection. Do not change readiness flags to force a pass. Keep interactive coding available while these limits remain.
