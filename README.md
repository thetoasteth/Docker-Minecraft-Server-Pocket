<p>
  <a href="https://github.com/runpockets/pockets">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="pocket/web/brand/pockets-edition-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="pocket/web/brand/pockets-edition-light.svg">
      <img alt="Pockets Edition" src="pocket/web/brand/pockets-edition-dark.svg" height="28">
    </picture>
  </a>
</p>

# Docker Minecraft Server - Pockets Edition

A self-hosted Minecraft Java Edition server built on [`itzg/docker-minecraft-server`](https://github.com/itzg/docker-minecraft-server) and packaged as a `pockets.dev/v1alpha2` Compose Pocket for [Pockets](https://github.com/runpockets/pockets).

Includes a local web dashboard for monitoring server status, managing worlds and Minecraft versions, updating live server settings, and configuring external Minecraft access through [playit.gg](https://playit.gg) without router port forwarding.

![Unlocked Docker Minecraft Server Pockets Edition dashboard showing live status, online players, world and version controls, join addresses, server settings, and player access](docs/dashboard.png)

*Unlocked dashboard view. While locked, the dashboard shows live server status, join addresses, and online players.*

## What Pockets Edition adds

On top of the upstream [`itzg/docker-minecraft-server`](https://github.com/itzg/docker-minecraft-server) image, this Pocket adds:

- **Web dashboard:** Displays your server's name (from `MOTD`), live status, join addresses, startup progress, and suggested fixes if the server fails to start. Status, join addresses, and online players are visible on your local network (or Tailscale); **Manage** (`DASHBOARD_PASSWORD`) unlocks administrative controls.
- **Online players & settings** — See avatars, operator badges, session durations, and the last player to leave. Admins can update difficulty, game mode, whitelist, and operators live. Use the pencil in the header to edit the server title and optional subtitle together.
- **Player messaging** — Send chat or an on-screen banner to everyone or one player. If a recipient drops off the list, the draft stays private and **Send** waits for them to return or for you to choose someone else.
- **Worlds & versions:** Switch worlds and Minecraft versions together. **Auto** matches each save's `level.dat` version to your configured `VERSION` list, caches server JARs to avoid repeat downloads, and separates worlds that need a one-way upgrade into a collapsed section with a backup copy enabled by default.
- **World management** — Create seeded worlds, import Java Edition `.zip` saves up to 2 GB, cancel an import in progress, download any world, and delete inactive saves. Legacy Paper Nether and End folders stay grouped with their overworld.
- **Datapacks per world:** Install, update, copy between worlds, download, and delete `.zip` datapacks from any world card in **Worlds & versions**. Auto-unwraps nested folders, checks `pack.mcmeta` compatibility and worldgen restart needs, toggles packs live via RCON on the active world, and surfaces `/reload` errors from the server log.
- **LAN & external access** — Copy a direct connection address or save your Pockets LAN address for Home Wi-Fi play. The **Public** tab walks you through [playit.gg](https://playit.gg) setup for friends outside your network. You can pause or resume the tunnel from the dashboard.
- **First-run setup & defaults:** Three-step EULA setup on first boot, default Pockets server icon in the Minecraft multiplayer list (preserving any custom `server-icon.png`), password-protected admin controls (`DASHBOARD_PASSWORD`), `OPS`/`WHITELIST` merging on restart, and automatic pre-update snapshots via Pockets.

## Run in Pockets

1. Install [Pockets](https://github.com/runpockets/pockets).
2. Add this Pocket:
   - **From Pockets Hub:** open **Pockets Hub** in the Pockets app and install **Docker Minecraft Server**.
   - **From GitHub:** open **New pocket → GitHub** in Pockets, or run `pockets add thetoasteth/Docker-Minecraft-Server-Pocket`.
   - **From a local clone:** run `pockets link .` (or choose **New pocket → Local folder → Link folder** in Pockets).
3. Click **Build & start**. You can start without configuring any variables first: the dashboard shows the three setup steps.
4. Open **Runtime variables**, set `EULA` to `TRUE` (plus any optional Minecraft or `playit.gg` settings), and click **Restart** / **Update**. First boot downloads the Minecraft server JAR and generates the world (usually 30-90 seconds).

## Connecting from Minecraft Java Edition

Copy an address from the dashboard header or **Join server**, then paste it into Minecraft Java Edition under **Multiplayer → Add Server**. If you opened the dashboard through Tailscale HTTPS, the dashboard URL only opens the web interface. The header stays empty until a saved LAN address or an active public address is available.

- **This device:** Works only on the computer running Pockets. When the server is empty and no shareable address is configured, **Set up sharing** opens the connection controls.
- **Home Wi-Fi:** Save your Pockets LAN address directly in the dashboard (no restart required) for devices on the same network.
- **Public** shows [playit.gg setup instructions](#letting-friends-outside-your-network-join-playitgg) even when the dashboard is locked. Once configured, it shows the tunnel address if you set `PLAYIT_ADDRESS`. Pausing hides public copy controls until you choose **Resume**, while Home Wi-Fi invites remain available.

Direct HTTP and Minecraft Java connections share the Pocket’s assigned TCP port. If your device can reach that port over Tailscale, you can also enter the server’s Tailscale IP and port directly in Minecraft.

## Switching worlds and versions

Open **Worlds & versions** from the world link at the top of the dashboard, choose **Manage**, and unlock with `DASHBOARD_PASSWORD` from Pockets **Runtime variables**. If your browser blocks sign-in inside the Pockets preview, open the dashboard in its own tab.

- **Switch worlds:** Leave **Play on** set to **Auto** and pick a saved world. Auto matches its `level.dat` version to your `VERSION` list when possible and previews the current and next world and version before confirming. A restart disconnects players.
- **Choose a version first:** Set `VERSION` to a comma-separated list such as `latest,1.20.4` to enable the version picker. Selecting a version lists compatible worlds under **Ready to play** without restarting. Newer saves appear under **Requires a newer version**, and saves with unknown versions appear under **Check compatibility**.
- **Create a world:** Open **New world** to pick a version, choose a world type, and optionally enter a seed. Existing worlds stay saved.
- **Import a world** — Open **Import .zip** or drop a zipped Java Edition world folder onto **Saved worlds** (up to 2 GB). On Windows, find saves in `%appdata%\.minecraft\saves`. The importer checks file sizes and ZIP checksums before adding the world without restarting.
- **Cancel an import** — Choose **Cancel** to clear the form before starting. During upload, extraction or verification, choose **Cancel import** beside the progress bar. Cancelling removes temporary files and leaves completed worlds intact.
- **Download a world:** Click the download button on any world. For the active world, the server saves and makes a temporary copy first, so you need free disk space roughly equal to that world's size. If the save fails, the dashboard stops the download. Split Paper dimensions go into `DIM-1` and `DIM1` inside the ZIP for Java Edition imports.
- **Manage datapacks:** Click the datapacks button on any world to drag and drop `.zip` datapacks (up to 64 MB each), replace existing packs, copy packs to other worlds, download, or delete them. On the active world, packs can be enabled, disabled, and reloaded live without restarting (worldgen and dimension packs still require a server restart).
- **Upgrade a world:** Pick the newer version and expand **Requires upgrade**. For an active world, choose **Pause to upgrade** under **Current world** and wait for the save to finish, then choose **Upgrade** to review the one-way conversion. Leave the backup checked to keep a playable copy on the original version, including any linked Paper dimension folders.

## Letting friends outside your network join (playit.gg)

1. Create a free account at [playit.gg](https://playit.gg) and create a **Docker agent** under **Agents** to get your `SECRET_KEY`.
2. Add a **Minecraft Java** tunnel on that agent and leave the local target at **`127.0.0.1`** port **`25565`** (the `playit` service forwards `127.0.0.1:25565` to `mc:25565` automatically, with no `network_mode: host` or static IPs needed).
3. In Pockets **Runtime variables**:
   - Set `PLAYIT_SECRET_KEY` to your playit.gg agent secret key.
   - Optionally set `PLAYIT_ADDRESS` to your tunnel's public address (for example `mossy-birch.gl.joinmc.link`) so it appears on the dashboard with a copy button.
   - Strongly recommended: set `WHITELIST` to a comma-separated list of allowed Minecraft usernames so random scanners cannot join.
4. Click **Update** / **Start** in Pockets. Share your playit.gg address with friends, and pause or resume external access anytime from the dashboard.

## What's included

- **`mc` (`itzg/minecraft-server:2026.12.1`):** Minecraft Java Edition server with `mem_limit: 4g`, `stop_grace_period: 30s`, `mc-health` healthcheck, and the narrow Linux capabilities (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`, `SETUID`) required under Pockets' `--cap-drop=ALL` hardening.
- **`web` (`pocket/web/`):** Lightweight, dependency-free Node.js companion service (`mem_limit: 384m`) serving the dashboard, world/version controls, and `/health` check while multiplexing HTTP and Minecraft Java TCP traffic on one port.
- **`playit` (`pocket/playit/`):** Optional [playit.gg](https://playit.gg) tunnel agent (`mem_limit: 128m`) built on `ghcr.io/playit-cloud/playit-agent:latest`. Stays idle when `PLAYIT_SECRET_KEY` is unset; when configured, forwards `127.0.0.1:25565 -> mc:25565` inside the container with dashboard pause/resume support.
- **Persistent storage:** Named volume `data` (`/data`) configured as `type: managed` with `backupPolicy: auto` for world saves, `server.properties`, ops/whitelist files, and cached server binaries.

## Runtime variables

| Variable | Kind | Required | Default | Purpose |
| --- | --- | --- | --- | --- |
| `EULA` | `plain` | Setup step | *(none)* | Set to `TRUE` to accept the Minecraft EULA and start the server |
| `TYPE` | `plain` | No | `VANILLA` | Server flavor (`VANILLA`, `PAPER`, `FABRIC`, `FORGE`, `NEOFORGE`, `PURPUR`, etc.) |
| `VERSION` | `plain` | No | `LATEST` | Minecraft version or comma-separated list (e.g. `latest,1.20.4`) for matching saves and previewing which worlds are ready to play or require an upgrade |
| `MEMORY` | `plain` | No | `2G` | JVM heap size (keep at least 1 GiB below `mc`'s `4g` `mem_limit`) |
| `MOTD` | `plain` | No | `A Minecraft Server powered by Pockets` | The default message appears under **Minecraft Java Server**. For custom messages, the first line is the title and the second is the optional subtitle. Dashboard edits override this setting until you change `MOTD` |
| `DIFFICULTY` | `plain` | No | `normal` | World difficulty (`peaceful`, `easy`, `normal`, `hard`) |
| `MODE` | `plain` | No | `survival` | Default game mode (`survival`, `creative`, `adventure`, `spectator`) |
| `MAX_PLAYERS` | `plain` | No | `20` | Maximum concurrent players |
| `LEVEL` | `plain` | No | `world` | Default world folder in `/data`. Dashboard selections override it until you change `LEVEL` |
| `WORLD` | `plain` | No | *(empty)* | Optional direct URL to a world `.zip` archive to auto-import into `LEVEL` |
| `OPS` | `plain` | No | *(empty)* | Comma-separated usernames granted operator permissions (merged on restart) |
| `WHITELIST` | `plain` | No | *(empty)* | Comma-separated usernames allowed to join (merged on restart) |
| `RCON_PASSWORD` | `secret` | Auto-generated | *(auto)* | Pockets generates this password for live controls, player messages, and saving the active world before downloads |
| `PLAYIT_SECRET_KEY` | `secret` | No | *(empty)* | Optional playit.gg agent secret key for external access without port forwarding |
| `PLAYIT_ADDRESS` | `plain` | No | *(empty)* | Tunnel’s public Minecraft address to copy from the **Public** tab and header while the tunnel is enabled |
| `DASHBOARD_PASSWORD` | `secret` | No | *(auto-generated)* | Unlocks player messaging, live settings, world and version controls (including starting and cancelling imports), LAN address editing and tunnel management. Server status, the current world and online players stay visible without unlocking |

## Upstream project

This Pocket wraps the official [`itzg/docker-minecraft-server`](https://github.com/itzg/docker-minecraft-server) container image (`itzg/minecraft-server:2026.12.1`). For advanced server configuration, such as additional server properties, modpack providers, plugins, or Bedrock compatibility, see the [upstream documentation](https://docker-minecraft-server.readthedocs.io/).

## Local verification

```sh
pockets validate
node --test pocket/web/server.test.js
```
