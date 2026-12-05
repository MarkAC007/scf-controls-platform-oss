# v1.11.0

.

## What's new

- Checklist steps on a task (PR 1357)
- A task may name the person doing it (PR 1356)
- Short task ids, TSK-0142 (stage 3, item 2 of 4) (PR 1355)
- A task's history in its Activity (stage 3, item 1 of 4) (PR 1354)
- Board, grouped list with bulk changes, and the task page layout (stage 2 of the redesign) (PR 1353)
- Make Task Management usable (stage 1 of the redesign) (PR 1351)

## Fixes and improvements

- Bump dompurify in docs-site and terser in webclient (clears the OSV Scan block) (PR 1352)

## Migrations

- `tasknum001` — Short task numbers (TSK-0142), unique inside an organisation.
- `taskcheck001` — Checklist steps on a task.

`scripts/upgrade.sh` runs these after its backup. A plain `docker compose up -d` refuses to migrate an existing database until `SCF_MIGRATE_ACK` is set, so read `UPGRADING.md` before upgrading a deployment you cannot restore.

## Upgrading

- Run `scripts/upgrade.sh v1.11.0` (read `UPGRADING.md` first).
