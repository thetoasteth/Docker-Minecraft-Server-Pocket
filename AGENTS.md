# Working on this Pocket

Read `POCKETS.md` for the Pockets runtime requirements and verification steps.
Work in this folder and preserve `metadata.id` in `pocket.yaml`.

Before finishing, run `pockets validate` (if the `pockets` CLI is installed) and `npm test` when authorized. If a live preview or installed container fails to start, inspect `pockets logs --preview` or `pockets logs` for diagnostics.

When writing or updating `README.md`, link back to [Pockets](https://github.com/runpockets/pockets) and the upstream [`itzg/docker-minecraft-server`](https://github.com/itzg/docker-minecraft-server) repo, and include instructions for installing this Pocket (via **New pocket → GitHub**, `pockets add thetoasteth/Docker-Minecraft-Server-Pocket`, or `pockets link .`) so visitors know how to run it.

Whenever you add, change, or remove a notable user-facing feature, dashboard capability, service, or runtime variable, update `README.md` (including **What Pockets Edition adds** and the **Runtime variables** table). Keep it scannable and easy to read—highlight major capabilities and skip minor internal or UI polish details.

When you finish a change, add one line to the end of `POCKETS_CHANGES.md`
saying what changed, written like a commit message (for example
`- Add price alerts to the watchlist`). Pockets uses these lines to name the
next version the user makes live, so keep each to one short line.
