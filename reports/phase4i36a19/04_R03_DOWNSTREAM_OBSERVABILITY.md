# R03 — Real Downstream Observability

- **Negative (V14 & V24):** `runBackendVerification()` and `runFullStackWorkflow()` block invalid inputs before downstream operations. All 9 observed counters equal `0` (`applicationWorkerLaunches`, `candidateRuntimeSetups`, `databaseInitializations`, `candidateBrokerStarts`, `apiOperations`, `authenticationOperations`, `reviewDispatches`, `deliveryAttempts`, `liveAiRequests`).
- **Positive-Control (V25):** Real Windows AppContainer + Broker Calculation API genuinely increments `candidateRuntimeSetups=1`, `applicationWorkerLaunches=1`, `candidateBrokerStarts=1`, `apiOperations=2`, while `liveAiRequests=0` and `ORPHAN_SANDBOX=0`.
