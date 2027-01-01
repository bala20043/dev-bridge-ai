# DevBridge AI — Phase 4H.1 Trusted Communication Broker Architecture

**Date:** 2026-12-31  
**Selected Approach:** **Option A — Trusted Application Communication Broker over Request/Response AppContainer Invocations**  
**Zero Admin Privileges · Zero Firewall Changes · Zero Permanent Loopback Exemptions**

## Architecture
```
Disposable Edge Browser (CDP)
   │ HTTP GET/POST/PUT/DELETE (127.0.0.1:0, session-bound)
   ▼
Trusted Communication Broker (backend/fullstack-communication-broker.mjs)
   ├── Serves ONLY approved immutable frontend files (read-only)
   ├── Enforces method allowlist, path allowlist, JSON & size caps (64 KiB req / 256 KiB res)
   └── Dispatches /api/* sequentially via devbridge-sandbox.exe exec --config
         ▼
Windows AppContainer Worker (CapabilityCount = 0, ZERO network)
   ├── readonlyDirs: [applicationDir]
   ├── writableDirs: [runtimeDataDir] (SQLite DB + WAL + temp only)
   ├── JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE + maxActiveProcesses: 2 + explicit HANDLE_LIST
   └── --preserve-symlinks --preserve-symlinks-main (avoids Node lstat('C:\') EPERM)
```
When each request exits, `devbridge-sandbox.exe` kills any child processes, revokes every added ACE, and deletes the temporary AppContainer profile (`cleanupOk: true`).
