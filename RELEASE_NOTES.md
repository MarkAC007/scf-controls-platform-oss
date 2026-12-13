# v1.17.0

.

## Breaking changes

- Document generation needs no licence acknowledgement and is on by default (PR 1445)

## Fixes and improvements

- Remove the remaining in-app prompts to switch AI on (PR 1444)

## Migrations

- `docgenondefault001` — Document generation is on by default and needs no acknowledgement.

`scripts/upgrade.sh` runs these after its backup. A plain `docker compose up -d` refuses to migrate an existing database until `SCF_MIGRATE_ACK` is set, so read `UPGRADING.md` before upgrading a deployment you cannot restore.

## Upgrading

- Run `scripts/upgrade.sh v1.17.0` (read `UPGRADING.md` first).
