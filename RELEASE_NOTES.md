# v1.10.0

.

## Breaking changes

- Bump actions/setup-node from 6.5.0 to 7.1.0 (PR 1324)
- Bump docker/metadata-action from 5.10.0 to 6.2.0 (PR 1330)
- Bump actions/deploy-pages from 4.0.5 to 5.0.1 (PR 1326)
- Bump softprops/action-gh-release from 2.6.2 to 3.0.4 (PR 1329)

## What's new

- Bump email-validator from 2.1.0 to 2.4.0 in /backend (PR 1339)
- Bump fastapi from 0.162.0 to 0.165.0 in /backend (PR 1337)
- Bump zizmor from 1.32.0 to 1.33.1 in /.github/requirements (PR 1343)
- Bump @codemirror/language from 6.12.4 to 6.13.1 in /webclient (PR 1333)
- Bump alembic from 1.13.1 to 1.20.1 in /backend (PR 1338)
- Bump actions/attest-build-provenance from 4.1.1 to 4.2.2 (PR 1331)
- Emailed-link sign-in for external auditors (PR 1344)

## Fixes and improvements

- Bump uv from 0.13.7 to 0.13.9 in /.github/requirements (PR 1342)
- Bump @testing-library/user-event from 14.6.1 to 14.6.13 in /webclient (PR 1332)
- Move ws to 8.23.0 in the webclient lockfile (GHSA-37g9-w4hg-h9qr) (PR 1348)
- Bump dompurify from 3.4.17 to 3.5.0 in /webclient (PR 1327)
- Bump keycloak/keycloak from 26.8 to 26.8 (PR 1325)
- Bump node from 20-alpine to 25-alpine (PR 1323)
- Bump redis from 7-alpine to 8-alpine (PR 1328)
- Nginx guard ignores the OpenSSL run-time note in `nginx -V` (PR 1347)
- MET-07 accepts posture snapshots taken after November 2026 (PR 1346)

## Upgrading

- Run `scripts/upgrade.sh v1.10.0` (read `UPGRADING.md` first).
