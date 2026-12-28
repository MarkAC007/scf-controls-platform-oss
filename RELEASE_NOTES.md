# v1.19.0

.

## What's new

- Import and export risks, suppliers and control owners as spreadsheets (PR 1499)
- Let a viewer hand in files on their own evidence, and list files awaiting review (PR 1502)
- List claims with nothing behind them and count them in the board report (PR 1504)

## Fixes and improvements

- Say only what the records support (empty axis, framework list, integrity, review counts) (PR 1495)
- Keep the history of file reviews and risk-profile changes; a closed engagement refuses card moves (PR 1492)
- A sample assessment sets no real rating; assessment changes are logged with old values (PR 1494)
- Let an admin switch the reviewer-independence rule on (PR 1491)
- No member cap on a self-hosted install (PR 1490)
- Move domutils and es-toolkit in docs-site off three high advisories (PR 1493)

## Upgrading

- Run `scripts/upgrade.sh v1.19.0` (read `UPGRADING.md` first).
