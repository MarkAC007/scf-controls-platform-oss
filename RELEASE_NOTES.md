# v1.12.0

.

## Breaking changes

- Bump azure/setup-helm from 4.3.1 to 5.1.0 (PR 1368)
- Bump github/codeql-action/init from 3.39.3 to 4.39.5 (PR 1366)
- Bump actions/download-artifact from 4.3.0 to 8.0.2 (PR 1365)
- Bump github/codeql-action/upload-sarif from 3.37.3 to 4.39.5 (PR 1362)

## What's new

- Assess every evidence file in full, splitting large ones into extracts (PR 1378)
- Bump pymupdf from 2.1 to 2.2 in /backend (PR 1373)
- Bump @astrojs/starlight from 0.42.10 to 0.43.2 in /docs-site (PR 1335)
- Bump @tanstack/react-query from 5.95.2 to 5.108.4 in /webclient (PR 1370)
- Bump resend from 2.4.0 to 2.56.2 in /backend (PR 1371)

## Fixes and improvements

- Assess evidence only against the organisation's in-scope controls (PR 1379)
- Stop counting deleted files' AI verdicts; re-run windows they shaped (PR 1376)
- Insufficient-evidence notice names the evidence, links to it, says why (PR 1377)
- Show the version the document itself carries (1.3, not 4) (PR 1374)
- Bump astro from 7.4.7 to 7.4.13 in /docs-site (PR 1340)
- Stop listing retired evidence objects under in-scope controls (PR 1375)
- Bump @astrojs/markdown-remark from 7.3.6 to 7.3.10 in /docs-site (PR 1336)
- Bump slowapi from 0.1.9 to 0.1.10 in /backend (PR 1372)
- Bump postgres from 15-alpine to 15-alpine (PR 1359)
- Bump @codemirror/state from 6.7.1 to 6.7.6 in /webclient (PR 1364)
- Bump uv from 0.13.9 to 0.13.10 in /.github/requirements (PR 1369)
- Bump nginx from `5bfced7` to `c293b28` (PR 1361)
- Bump anthropics/claude-code-action from 1.0.268 to 1.0.290 (PR 1360)

## Upgrading

- Run `scripts/upgrade.sh v1.12.0` (read `UPGRADING.md` first).
- New environment variables (all optional unless noted):
  - `EVIDENCE_ASSESSMENT_TEXT_BUDGET`
