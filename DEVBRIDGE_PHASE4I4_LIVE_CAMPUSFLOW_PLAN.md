# DevBridge AI — Phase 4I.4 Live CampusFlow Recovery Plan

**Not started. Zero live requests authorized in Phase 4I.3.**

## Prerequisites Before Live Run
1. Reload the DevBridge AI extension in `edge://extensions`.
2. Open **Connections → Full-Stack Runtime Readiness** and click **Test Full-Stack Readiness**.
   - Confirm `Overall: READY`, `Runtime: v24.11.1`, `Mode 1 Full-Stack Integration: READY`, `Review Engine: 2.1.0`, `Live Pilot: NOT_YET_RUN`.
3. Explicitly authorize **8 additional Codex requests** for CampusFlow recovery (`1` planning + up to `4` grouped generation + up to `2` targeted correction + `1` reserved independent review).
4. Review the architecture preview (`Full-Stack Web Application`, roles `admin` and `teacher`, `database/schema.sql`, `backend/server.js`, `frontend/index.html`, `SQLite (node:sqlite)`).
5. Ensure free RAM is above 512 MB before starting.
