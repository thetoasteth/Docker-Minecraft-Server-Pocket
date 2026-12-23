<p>
  <a href="https://github.com/runpockets/pockets">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="pocket/web/brand/pockets-edition-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="pocket/web/brand/pockets-edition-light.svg">
      <img alt="Pockets Edition" src="pocket/web/brand/pockets-edition-dark.svg" height="28">
    </picture>
  </a>
</p>

# Docker Minecraft Server — Pockets Edition

A self-hosted Minecraft Java Edition server built on [`itzg/docker-minecraft-server`](https://github.com/itzg/docker-minecraft-server), packaged as a `pockets.dev/v1alpha2` Compose Pocket for [Pockets](https://github.com/runpockets/pockets).

## What Pockets Edition adds

On top of the upstream [`itzg/docker-minecraft-server`](https://github.com/itzg/docker-minecraft-server) image, this Pocket adds:

- **Dashboard** shows live server status, join addresses, startup progress, and server settings (reflecting in-game changes and letting unlocked admins change difficulty, default game mode, whitelist, and operators live without restarting). If the server can't start, it says so and suggests what to fix. Visitors see the server's name (from `MOTD`), how to join and who's online. **Manage** unlocks everything else.
- **Who's online:** Players with skin avatars, operator badges, and how long they've been on. Unlocked admins can whitelist anyone online with one click. When the server is empty, it shows who was last seen and when (remembered across restarts).
- **Worlds & versions** lets you switch worlds and Minecraft versions together. Auto matches saves to configured versions. Compatible worlds appear under **Ready to play**, with upgrades in a separate, collapsed section.
- **World management** includes creating seeded worlds, importing Java Edition ZIP files (drag one onto **Saved worlds**), downloading any world as a `.zip` (even while it's being played), deleting inactive saves, and reviewing one-way upgrades with a backup enabled by default.
- **Easy LAN & external access:** Copy your same-device address or save your Pockets LAN address straight in the dashboard (no restart needed) for Wi-Fi play, or enable the built-in `playit.gg` tunnel to let friends outside your network join without router port forwarding (with pause and resume on the dashboard, and a one-click whitelist when public access is open to anyone).
- **Ready-to-share defaults:** Three-step first-run EULA setup, public status with password-protected controls (`DASHBOARD_PASSWORD`), `OPS`/`WHITELIST` merging on restart, and automatic pre-update snapshots via Pockets.

## What's included

- **`mc` (`itzg/minecraft-server:latest`)**: Minecraft Java Edition server with `mem_limit: 4g`, `stop_grace_period: 30s`, `mc-health` healthcheck, and the narrow Linux capabilities (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`, `SETUID`) required under Pockets' `--cap-drop=ALL` hardening.
- **`web` (`pocket/web/`)**: Lightweight, dependency-free Node.js companion service (`mem_limit: 384m`) serving the dashboard, world/version controls, and `/health` check while multiplexing HTTP and Minecraft Java TCP traffic on one port.
- **`playit` (`pocket/playit/`)**: Optional [playit.gg](https://playit.gg) tunnel agent (`mem_limit: 128m`) built on `ghcr.io/playit-cloud/playit-agent:latest`. Stays idle when `PLAYIT_SECRET_KEY` is unset; when configured, forwards `127.0.0.1:25565 -> mc:25565` inside the container with dashboard pause/resume support.
- **Persistent storage**: Named volume `data` (`/data`) configured as `type: managed` with `backupPolicy: auto` for world saves, `server.properties`, ops/whitelist files, and server binaries.

## Run in Pockets

1. Install [Pockets](https://github.com/runpockets/pockets).
2. Add this Pocket:
   - **From GitHub:** open **New pocket → GitHub** in Pockets, or run `pockets add thetoasteth/Docker-Minecraft-Server-Pocket`.
   - **From a local clone:** run `pockets link .` (or choose **New pocket → Local folder → Link folder** in Pockets).
3. Click **Build & start**. You can start immediately without configuring any variables first — the Pockets Edition dashboard shows the three setup steps.
4. Open **Runtime variables**, set `EULA` to `TRUE` (plus any optional Minecraft or `playit.gg` settings), and click **Restart** / **Update**. First boot downloads the Minecraft server JAR and generates the world (usually 30–90 seconds).

## Connecting from Minecraft Java Edition

Copy an address from the dashboard header or **Join server** and paste it into Minecraft Java Edition under **Multiplayer → Add Server**.

- **This device** works only on the computer running Pockets. When the server is empty and there's no shareable address, **Set up sharing** opens the connection controls.
- **Home Wi-Fi** lets you save the LAN address from Pockets. If prompted, unlock the dashboard to return to the address field.
- **Public** uses the configured `playit.gg` tunnel. Pausing hides public copy controls until you choose **Resume**. If you have a LAN address, you can still invite players on your home network.

> Note: The companion `web` entrypoint multiplexes both HTTP (for the dashboard and Pockets healthcheck) and raw Minecraft Java Edition TCP traffic on the same port. If you view the dashboard over a Tailscale HTTPS reverse proxy, connect Minecraft game clients using your local IP or Tailscale IP with the Pocket's assigned TCP port instead of the HTTPS proxy URL.

## Switching worlds and versions

Open **Worlds & versions** from the world link at the top of the dashboard. Choose **Manage** at the top and unlock with `DASHBOARD_PASSWORD` from Pockets **Runtime variables**. If your browser blocks sign-in inside the Pockets preview, open the dashboard in its own tab.

- **Switch worlds** — Leave **Play on** set to **Auto** and choose a saved world. Auto matches its `level.dat` version to your `VERSION` list when possible. Review the current and next world and version before confirming. A restart disconnects players.
- **Choose a version first** — Set `VERSION` to a list such as `latest,1.21.5` to enable the picker. Selecting a version shows matching worlds first without restarting. Open **Check compatibility** for saves with unknown versions. Newer saves are listed under **Requires a newer version**.
- **Create a world** — Open **New world** to use the version you picked, choose a world type, and optionally enter a seed. Existing worlds stay saved.
- **Import a world** — In **Import .zip**, choose or drop a zipped Java Edition world folder and give it a name. On Windows, find saves in `%appdata%\.minecraft\saves`. Files can be up to 2 GB. Importing adds the world to **Saved worlds** without restarting.
- **Download a world** — Choose the download button on any world. For the world being played, the server saves it and makes a temporary copy first, so you need free disk space about the size of that world. The `.zip` can be imported again if it is within the 2 GB limit.
- **Upgrade a world** — Pick the newer version and expand **Requires upgrade**. An active world stays under **Current world**: choose **Pause to upgrade** there and wait for the save to finish. Choose **Upgrade** to review the one-way conversion. Leave the backup checked to keep a playable copy on the original version.

## Letting friends outside your network join (playit.gg)

1. Create a free account at [playit.gg](https://playit.gg) and create a **Docker agent** under **Agents** to get your `SECRET_KEY`.
2. Add a **Minecraft Java** tunnel on that agent and leave the local target at **`127.0.0.1`** port **`25565`** (the `playit` service forwards `127.0.0.1:25565` to `mc:25565` automatically — no `network_mode: host` or static IPs needed).
3. In Pockets **Runtime variables**:
   - Set `PLAYIT_SECRET_KEY` to your playit.gg agent secret key.
   - Optionally set `PLAYIT_ADDRESS` to your tunnel's public address (for example `example.joinmc.link`) so it appears on the Pocket dashboard with a copy button.
   - Strongly recommended: set `WHITELIST` to a comma-separated list of allowed Minecraft usernames so random scanners cannot join.
4. Click **Update** / **Start** in Pockets. Share your playit.gg address with friends, and pause or resume external access anytime from the dashboard.

## Runtime variables

| Variable | Kind | Required | Default | Purpose |
| --- | --- | --- | --- | --- |
| `EULA` | `plain` | Setup step | *(none)* | Set to `TRUE` to accept the Minecraft EULA and start the server |
| `TYPE` | `plain` | No | `VANILLA` | Server flavor (`VANILLA`, `PAPER`, `FABRIC`, `FORGE`, `NEOFORGE`, `PURPUR`, etc.) |
| `VERSION` | `plain` | No | `LATEST` | Minecraft version or comma-separated list (e.g. `latest,1.21.5`) for matching saves and previewing which worlds are ready to play or require an upgrade |
| `MEMORY` | `plain` | No | `2G` | JVM heap size (keep at least 1 GiB below `mc`'s `4g` `mem_limit`) |
| `MOTD` | `plain` | No | `A Minecraft Server powered by Pockets` | Message of the Day shown in the server list. The first line is also the dashboard title |
| `DIFFICULTY` | `plain` | No | `normal` | World difficulty (`peaceful`, `easy`, `normal`, `hard`) |
| `MODE` | `plain` | No | `survival` | Default game mode (`survival`, `creative`, `adventure`, `spectator`) |
| `MAX_PLAYERS` | `plain` | No | `20` | Maximum concurrent players |
| `LEVEL` | `plain` | No | `world` | Default world folder in `/data`. Dashboard selections override it until you change `LEVEL` |
| `WORLD` | `plain` | No | *(empty)* | Optional direct URL to a world `.zip` archive to auto-import into `LEVEL` |
| `OPS` | `plain` | No | *(empty)* | Comma-separated usernames granted operator permissions (merged on restart) |
| `WHITELIST` | `plain` | No | *(empty)* | Comma-separated usernames allowed to join (merged on restart) |
| `RCON_PASSWORD` | `secret` | Auto-generated | *(auto)* | Internal RCON password generated automatically by Pockets |
| `PLAYIT_SECRET_KEY` | `secret` | No | *(empty)* | Optional playit.gg agent secret key for external access without port forwarding |
| `PLAYIT_ADDRESS` | `plain` | No | *(empty)* | Public playit.gg address to offer for invites while the tunnel is enabled |
| `DASHBOARD_PASSWORD` | `secret` | No | *(auto-generated)* | Unlocks world and version controls, LAN address editing and tunnel management. Server status, the current world and online players stay public |

## Upstream project

This Pocket wraps the official [`itzg/docker-minecraft-server`](https://github.com/itzg/docker-minecraft-server) container image (`itzg/minecraft-server:latest`). For advanced server configuration—such as additional server properties, modpack providers, plugins, or Bedrock compatibility—see the [upstream documentation](https://docker-minecraft-server.readthedocs.io/).

## Local verification

```sh
pockets validate
node --test pocket/web/server.test.js
```
