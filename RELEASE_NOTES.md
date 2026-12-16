# v1.18.0

.

## What's new

- Canvas view of the Control Library with saved views (PR 1464)

## Migrations

- `libraryviews001` — Saved views for the Control Library canvas.

`scripts/upgrade.sh` runs these after its backup. A plain `docker compose up -d` refuses to migrate an existing database until `SCF_MIGRATE_ACK` is set, so read `UPGRADING.md` before upgrading a deployment you cannot restore.

## Upgrading

- Run `scripts/upgrade.sh v1.18.0` (read `UPGRADING.md` first).
