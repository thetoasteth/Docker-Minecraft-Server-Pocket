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

- **Built-in web dashboard:** View live server status, MOTD, and online players (with skin avatars) on the same port Minecraft clients connect to.
- **Browser world management:** Create new worlds (with type and seed), import `.zip` worlds, and switch or delete worlds without touching files—with `level.dat` version detection to guard against accidental downgrades.
- **Multi-version switching:** Configure a comma-separated `VERSION` list (for example `latest,1.21.5`) and switch versions from the dashboard with a graceful restart.
- **Easy LAN & external access:** Copy your local LAN address straight from the dashboard on the same port as the UI, or enable the built-in `playit.gg` tunnel to let friends outside your network join without router port forwarding (with a pause/resume toggle right on the dashboard).
- **Ready-to-share defaults:** Guided first-run EULA setup, public status with password-protected controls (`DASHBOARD_PASSWORD`), `OPS`/`WHITELIST` merging on restart, and automatic pre-update snapshots via Pockets.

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
3. Click **Build & start**. You can start immediately without configuring any variables first — the Pockets Edition dashboard opens with a guided initial setup checklist.
4. Open **Runtime variables**, set `EULA` to `TRUE` (plus any optional Minecraft or `playit.gg` settings), and click **Restart** / **Update**. First boot downloads the Minecraft server JAR and generates the world (usually 30–90 seconds).

## Connecting from Minecraft Java Edition

Open the Pocket dashboard to view live server status, MOTD, online players, and copyable **Local** (`<host>:<port>` for LAN/same-network play) and **`playit.gg`** (external) addresses. Paste the address into Minecraft Java Edition under **Multiplayer → Add Server**.

> Note: The companion `web` entrypoint multiplexes both HTTP (for the dashboard and Pockets healthcheck) and raw Minecraft Java Edition TCP traffic on the same port. If you view the dashboard over a Tailscale HTTPS reverse proxy, connect Minecraft game clients using your local IP or Tailscale IP with the Pocket's assigned TCP port instead of the HTTPS proxy URL.

## Creating, switching, and importing worlds

1. Open this Pocket's web dashboard, scroll to **Worlds & Import**, and unlock it with `DASHBOARD_PASSWORD` (found in Pockets **Runtime variables**).
2. **Create a new world:** Under the **New World** tab, enter a world name, choose a world type (`Default`, `Superflat`, `Large Biomes`, or `Amplified`), optionally enter a seed, and click **Create & Restart**. Your existing worlds stay saved so you can switch back anytime.
3. **Import an existing world:** Zip a Minecraft Java Edition world folder (on Windows, located in `%appdata%\.minecraft\saves\<WorldName>`), open the **Import .zip** tab, drop or choose the archive, give it a world name, and click **Import World**.
4. **Switch worlds:** Click **Switch** next to any inactive world in the list to save the current world and restart onto it right from the dashboard (no need to edit `LEVEL` in Pockets). Each world shows its detected Minecraft version from `level.dat`, warns if a world is newer than the active server, and offers to switch to a matching version automatically if it is listed in `VERSION`.

*(You can still set `LEVEL` or a `WORLD` `.zip` URL in Pockets **Runtime variables** if you prefer configuring worlds there.)*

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
| `VERSION` | `plain` | No | `LATEST` | Minecraft Java Edition version, or a comma-separated list to switch between on the dashboard (for example `latest,1.21.5`) |
| `MEMORY` | `plain` | No | `2G` | JVM heap size (keep at least 1 GiB below `mc`'s `4g` `mem_limit`) |
| `MOTD` | `plain` | No | `A Minecraft Server powered by Pockets` | Message of the Day shown in the server list |
| `DIFFICULTY` | `plain` | No | `normal` | World difficulty (`peaceful`, `easy`, `normal`, `hard`) |
| `MODE` | `plain` | No | `survival` | Default game mode (`survival`, `creative`, `adventure`, `spectator`) |
| `MAX_PLAYERS` | `plain` | No | `20` | Maximum concurrent players |
| `LEVEL` | `plain` | No | `world` | Active world folder name inside `/data` (change to switch worlds) |
| `WORLD` | `plain` | No | *(empty)* | Optional direct URL to a world `.zip` archive to auto-import into `LEVEL` |
| `OPS` | `plain` | No | *(empty)* | Comma-separated usernames granted operator permissions (merged on restart) |
| `WHITELIST` | `plain` | No | *(empty)* | Comma-separated usernames allowed to join (merged on restart) |
| `RCON_PASSWORD` | `secret` | Auto-generated | *(auto)* | Internal RCON password generated automatically by Pockets |
| `PLAYIT_SECRET_KEY` | `secret` | No | *(empty)* | Optional playit.gg agent secret key for external access without port forwarding |
| `PLAYIT_ADDRESS` | `plain` | No | *(empty)* | Optional public playit.gg address displayed on the dashboard |
| `DASHBOARD_PASSWORD` | `secret` | No | *(auto-generated)* | Password required to create, switch, import, or delete worlds and switch versions from the dashboard; server status stays viewable without it |

## Upstream project

This Pocket wraps the official [`itzg/docker-minecraft-server`](https://github.com/itzg/docker-minecraft-server) container image (`itzg/minecraft-server:latest`). For advanced server configuration—such as additional server properties, modpack providers, plugins, or Bedrock compatibility—see the [upstream documentation](https://docker-minecraft-server.readthedocs.io/).

## Local verification

```sh
pockets validate
node --test pocket/web/server.test.js
```
