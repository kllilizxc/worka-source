# Official edition fork

Forked from the existing standalone Feature Tracker implementation on 2026-09-13. The official edition is maintained in this Worka repository, under `plugins/feature-tracker` and `templates/feature-progress`.

The fork retains feature records, PR registration, archival, background lifecycle, and the GitHub Actions/Deployments integration. Only generic GitHub providers are included.

There is no runtime dependency, automatic directory synchronization, or user-data migration between editions. Upstream changes must be ported deliberately and verified with the official edition's focused tests.

The server exposes GitHub CI/CD fields. Snapshot caches can be rebuilt on refresh; feature documents and mappings remain in place. Worka explicitly sets each note’s data directory.
