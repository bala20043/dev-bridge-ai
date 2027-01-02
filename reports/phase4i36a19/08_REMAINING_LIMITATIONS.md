# Remaining Limitations

- Four pre-existing failures in the separate external consolidation checkout (`C:\Users\balam\Downloads\devbridge-ai-cli-consolidation\phase2\dist\tests`):
  - `dedicated-worker.test.js:178` (missing optional `devbridge-worker-broker.exe`)
  - `seven-defects-regression.test.js:202` (missing optional `devbridge-worker-broker.exe`)
  - `worker-production-wiring.test.js:80` (missing optional `devbridge-worker-broker.exe`)
  - `seven-defects-regression.test.js:291` (missing bundled `worker-cli.mjs`)
- Step 1B and Step 1C were intentionally NOT started.
