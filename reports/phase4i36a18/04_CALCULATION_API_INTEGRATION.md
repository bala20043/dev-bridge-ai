# Calculation API Integration (V15)

- Fixture: dependency-free Node.js CommonJS (`backend/calc.cjs`, `backend/worker.cjs`, `test/calc.test.cjs`).
- Endpoint: `POST /api/sum` via real Windows AppContainer (`devbridge-sandbox.exe`) + Trusted Communication Broker.
- Cases exercised: `10+20=30`, `-5+2=-3`, `0+0=0`, `1.25+2.75=4`, missing input (`400`), invalid string (`400`), malformed/null body (`400`).
- Valid candidate: `ok=true`, `status=PASS`, `enforcementLevel=OS_SANDBOX_ENFORCED`, `backendUnit=PASS`, `apiIntegration=PASS`, `database/authentication/authorization/restartPersistence=NOT_REQUIRED`.
- Mutated candidate (`return a + b + 1;`): `ok=false`, `status=FAIL`, `backendUnit=FAIL`, `apiIntegration=FAIL`.
