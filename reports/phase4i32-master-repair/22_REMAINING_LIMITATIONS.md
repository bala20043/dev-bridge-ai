# Remaining Limitations & Manual Next Steps

1. **No live AI-generated full-stack pilot executed yet.** All full-stack, adapter, broker, and recovery runs used deterministic offline AI fixtures.
2. **Existing projects preserved untouched:**
   - CampusFlow: `RECOVERY_READY_AWAITING_APPROVAL`, historical `6/7`, `2` reviews (`dc7fe959...`, `3be0459a...`).
   - DevBridge Live Smoke Test: `3` + `2` = `5` historical attempts (`9b9d371a...`, `834188ef...`).
   - GradeFlow (delivered): unmodified; stale-result invalidation improvement documented for future generated apps.
3. **Follow-up UI polish items (`S02`, `S03`, `S08`, `S16`, `S18–S21`):** cross-mode search/archive filtering in `projects.js` and strict origin-based UUID routing for local `PRJ-` imports remain documented for targeted follow-up.
4. **Manual steps:** Reload **DevBridge AI** in `edge://extensions`, click **Test Full-Stack Readiness**, and explicitly authorize **6** or **8** requests before starting any future live CampusFlow recovery.
