# v1.14.0

.

## What's new

- Sign-off with separation of duties; published copy stays live while drafting (`#1404`, `#1405`) (PR 1434)
- Compact reader and steps as a numbered list (`#1401`, `#1403`) (PR 1433)
- List, test sheet and findings board (board kit 6 of 6) (PR 1397)
- Deficiencies on the board kit (board kit 5 of 6) (PR 1396)
- DetailSheet and ActivityFeed; tasks open in a slide-over (board kit 4 of 6) (PR 1395)

## Fixes and improvements

- Hide the Side panel toggle on a phone so the task bar stays on one line (PR 1435)
- Align the QA suite with the board kit; add suite 36 (PR 1431)
- Refuse heading lines in section bodies; rebuild from the generated layer (PR 1432)
- Deficiency row actions, board hidden count, owning team in the slide-over (PR 1430)
- WorkList, WorkViewSwitch, FilterBar, StatStrip (board kit 3 of 6) (PR 1394)
- WorkBoard, WorkCard, MoveMenu, useBoardDrag (board kit 2 of 6) (PR 1393)

## Migrations

- `docsignoff001` — Document sign-off with separation of duties, and live publications.

`scripts/upgrade.sh` runs these after its backup. A plain `docker compose up -d` refuses to migrate an existing database until `SCF_MIGRATE_ACK` is set, so read `UPGRADING.md` before upgrading a deployment you cannot restore.

## Upgrading

- Run `scripts/upgrade.sh v1.14.0` (read `UPGRADING.md` first).
