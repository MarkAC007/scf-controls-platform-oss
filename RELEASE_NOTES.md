# v1.13.0

.

## What's new

- Assess linked documents as evidence files (PR 1390)
- Suggest document links from the controls a document was written from (PR 1389)
- One status palette, StatusPill and Avatar (board kit 1 of 6) (PR 1391)
- DEF- short ids, history and comments (board kit 5a) (PR 1392)
- Link generated documents to evidence; retire the control procedure link (PR 1388)

## Fixes and improvements

- Give the Link documents button its own class (PR 1399)

## Migrations

- `defnum001` — Short deficiency numbers (DEF-0031), unique inside an organisation.
- `evdoclinks001` — Link managed documents to evidence; retire the control's procedure link.
- `evfilesrcdoc001` — Record which generated document an evidence file was written from.

`scripts/upgrade.sh` runs these after its backup. A plain `docker compose up -d` refuses to migrate an existing database until `SCF_MIGRATE_ACK` is set, so read `UPGRADING.md` before upgrading a deployment you cannot restore.

## Upgrading

- Run `scripts/upgrade.sh v1.13.0` (read `UPGRADING.md` first).
