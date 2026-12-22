# Developing this Pocket

Use your preferred coding tool to edit this folder. Pockets manages live preview
and self-hosted installation.

Inspect the source before changing it. Work in this folder and keep this project's
identity; do not generate a separate project or edit Pockets' managed snapshots.

## Choosing the right runtime shape

Pick the simplest shape that fits what the user wants to build:

- **Live Preview starter (`pockets.dev/v1alpha1`, dependency-free root `server.js`):**
  Best for lightweight web apps and prototypes where instant live reload in the
  Pockets Preview pane is helpful. Standard Node modules and browser APIs are
  available, with no package installation or build step needed.
- **Custom single-container app (`pockets.dev/v1alpha1`):**
  Use any language, package manager, or frontend build step by updating
  `Containerfile` into a clean non-root multi-stage build. Live Preview builds
  and caches the `Containerfile` in an isolated preview container on save, and
  the user deploys via **Build & start** / **Update**.
- **Multi-service or Compose app (`pockets.dev/v1alpha2`):**
  Use `pockets.dev/v1alpha2` (native `services` or `compose:`) when the app
  needs companion services such as a database, cache, or worker. Compose and
  multi-service Pockets run via **Build & start** / **Update** and render live
  in the Preview pane once running. See the `v1alpha2` section below.

## Current runtime contract

- Keep a dependency-free root `server.js` for the fastest sub-second Live
  Preview reload path. If the project needs external packages, a frontend build
  step, or another runtime, adapt `Containerfile` — Live Preview automatically
  falls back to cached `Containerfile` builds in the same isolated preview
  sandbox.
- Bind the server to `HOST` and `PORT` provided by Pockets, with container
  defaults `0.0.0.0` and `8080`. Keep the manifest health endpoint working.
- Persist app data and temporary files under `DATA_DIR` (default `/data`),
  never in source files. Preview mounts source **read-only** at `/work`.
  Use temporary data directories and ephemeral ports in tests. For API-backed
  apps, treat `DATA_DIR` (not browser `localStorage`) as the shared cache
  across browsers, devices, and container restarts.
- Keep `pocket.yaml`'s `metadata.id` stable. Update `Containerfile` when adding
  source/assets (for example `public/`) so the installed image includes
  everything the preview serves.
- Enforce basic HTTP hygiene: bound request body sizes, validate all input,
  escape untrusted text in HTML responses, never use `GET` for state-changing
  mutations, and protect browser write endpoints against cross-origin requests
  (for example, verify `Origin` / `Sec-Fetch-Site` or require `application/json`).
- **LAN & Mobile HTTP Compatibility:** Installed Pockets are often accessed
  over plain HTTP on a LAN IP (for example `http://192.168.x.x:<port>` on
  phones or tablets where `window.isSecureContext === false`), even though Live
  Preview and local dev run on `localhost` (`window.isSecureContext === true`).
  - Never call Secure-Context-only browser APIs without guards (`crypto.randomUUID`,
    `crypto.subtle`, `navigator.clipboard`, `navigator.serviceWorker`,
    `window.caches`, `navigator.locks`, `navigator.storage`,
    `window.cookieStore`) — they are `undefined` on plain HTTP LAN origins and
    an unguarded call during app boot or hydration will crash with a blank white
    screen. Use `crypto.getRandomValues()` for client-side UUIDs (with
    `crypto.randomUUID?.()` only as an optional fast path), use `document.cookie`
    (with `path=/; SameSite=Lax`) as a cookie fallback, and feature-detect or
    guard all other Secure-Context APIs.
  - Only set the `Secure` cookie attribute when the incoming request (or
    `X-Forwarded-Proto`) is actually HTTPS; never set `Secure` unconditionally
    on plain HTTP responses (otherwise browsers silently drop session/auth
    cookies on LAN IPs).
  - Include a root error boundary / fallback UI so startup or render errors
    display a readable message instead of a silent white screen.
  - Verify client apps still boot and work when `window.isSecureContext` is
    `false` (for example with `crypto.randomUUID` undefined).
- For read-only APIs, declare each exact lowercase hostname under `previewApis`
  in `pocket.yaml` as an object with `host`, `name`, and `purpose`. Pockets asks
  the owner to approve new hosts. When `POCKETS_HTTPS_GATEWAY` is set, send `GET`
  or `HEAD` to `/fetch` on that URL with the full provider HTTPS URL in the `url`
  query parameter; the installed app calls the provider directly:

  ```js
  async function fetchApi(endpoint, headers = {}) {
    const gateway = process.env.POCKETS_HTTPS_GATEWAY;
    const url = gateway ? new URL("/fetch", gateway) : new URL(endpoint);
    if (gateway) url.searchParams.set("url", endpoint);
    return fetch(url, { headers, redirect: "error" });
  }
  ```

  Gateway limits in Preview: HTTPS port 443 on public IPv4 hosts only, `GET`/
  `HEAD` only, redirects rejected (`3xx` except `304` return `502`), 4 MiB max
  response, 10 s timeout, and only allowlisted headers are forwarded
  (`Authorization`, `Accept`, `API-Key`, `If-None-Match`, `If-Modified-Since`,
  `User-Agent`, `X-*-Key`, `X-*-Token`). Handle loading, stale data, and
  failures, and label samples.

- Read app settings from environment variables and declare each accepted
  variable under `runtimeVariables` in `pocket.yaml` with `name`, `kind`
  (`secret` or `plain`), `purpose`, and optional `required: true` so Pockets
  surfaces them automatically in **Runtime variables**. For internal signing
  keys or tokens (`JWT_SECRET`, `SESSION_SECRET`, `API_TOKEN`) that shouldn't
  require manual first-run setup, set `kind: secret` and `autoGenerate: true`:
  Pockets automatically generates and persists a 256-bit URL-safe secret per
  environment on first launch while still letting users override or clear/rotate
  it in **Runtime variables**. Ask the user to configure any non-auto-generated
  values in Pockets and start Preview there. Keep credentials out of
  `pocket.yaml`, source, browser responses, and logs.
- Source snapshots and Preview exclude secrets (`.env*`, `credentials.json`,
  `id_rsa`, `id_ed25519`, `id_ecdsa`, `*.pem`, `*.key`, `*.p12`, `*.pfx`), Git
  metadata, local `data/`, `dist/`, `target/`, `node_modules`, `venv`,
  `__pycache__`, hidden entries (except root `.gitignore`, `.containerignore`,
  `.dockerignore`, `.env.defaults`, `.env.example`), entries matched by root
  `.containerignore` (or `.dockerignore` fallback), symlinks, and hard links.
  Use `.containerignore` to exclude generated build outputs (such as `build/`
  or `apps/web/build`) and large unused folders. If a repo needs a safe hidden
  directory or file during build (for example `.github/assets/**`), opt it in
  explicitly via `snapshot.include` in `pocket.yaml` (sensitive paths like
  `.git`, `.env*`, and keys remain strictly blocked). `pockets validate` warns
  when `Containerfile` `COPY`/`ADD` references a path excluded from the
  snapshot.

## Instant startup for API-backed Pockets (optional)

- Use `DATA_DIR` (not browser `localStorage`) as the shared instant-load
  cache across browsers, devices, and container restarts. Browser storage starts
  empty on a second device, while `DATA_DIR` already holds persisted data.
- Avoid blocking first paint on upstream API fetches or sequential client boot
  waterfalls (for example, preferences → market data → status/quota checks).
  Serve persisted `DATA_DIR` cache immediately on initial page load
  (stale-while-revalidate) via a fast local bootstrap/peek path (such as an
  optional `GET /api/bootstrap` returning cached payloads plus `needsRefresh`
  flags), and refresh stale data and secondary status/quota checks in the
  background.
- The starter includes a dependency-free `lib/cache.js` helper
  (`createCache({ dataDir })`) with two-tier memory + atomic JSON persistence
  under `DATA_DIR/cache`:
  - `peek(key, ttlMs)` performs a local-only read with zero upstream calls and
    returns `{ data, fetchedAt, isFresh }` even when past TTL (or `null` if
    absent).
  - `getOrFetch(key, ttlMs, fetcher, options)` provides TTL-aware fetching,
    in-flight request coalescing, stale fallback on upstream error, and
    optional background revalidation (`staleWhileRevalidate: true`).
- Caching and bootstrap endpoints are opt-in at the app/helper level, never a
  mandatory platform contract (unlike `/health`), and `POCKETS_HTTPS_GATEWAY`
  does not cache responses blindly. Local-only or strict-freshness Pockets can
  ignore them.

## Remote access, compression & static hosting (optional)

- **Dynamic origin (skip static `PUBLIC_BASE_URL`):** A Pocket is routinely
  reached via `localhost:<port>`, Preview, and Tailscale HTTPS (`https://<node>.<tailnet>.ts.net:<port>`).
  Derive absolute URLs and CSRF origin checks dynamically from
  `X-Forwarded-Proto` + `X-Forwarded-Host` (falling back to `Host`) instead of
  asking users to set a static `PUBLIC_BASE_URL`. Both Preview's proxy and
  Tailscale Serve forward these headers automatically. Keep `3xx` redirects
  relative (such as `/login`) or built from the forwarded origin — never
  redirect to `http://localhost:...` or `http://127.0.0.1:...`.
- **Launcher & Preview iframe compatibility:** Both Live Preview
  (`pockets.localhost:18786` → preview port) and the Tailscale mobile launcher
  (`https://<node>.<tailnet>.ts.net` on port `443` → `:<port>`) embed Pockets
  across ports (cross-origin). Do not send `X-Frame-Options: DENY` or
  `X-Frame-Options: SAMEORIGIN`, or `Content-Security-Policy` with
  `frame-ancestors 'none'` / `'self'` — Safari blocks those headers across
  ports. Omit `X-Frame-Options` (for example, `helmet({ frameguard: false })`)
  and either omit `frame-ancestors` or explicitly allow
  `'self' http://pockets.localhost:* http://localhost:* https://*.ts.net`.
- **Compression for snappy Tailscale/remote loads:** Because installed Pockets
  are served directly (and via Tailscale Serve) without a Pockets proxy in the
  data path, compress text/JS/CSS/JSON/SVG/WASM responses (Brotli/gzip) inside
  the app when serving non-trivial bundles or API payloads, while skipping
  `text/event-stream`, already-compressed formats (PNG/WebP/WOFF2), and
  responses with `Cache-Control: no-transform`.
- **Starter HTTP helper (`lib/http.js`):** New Pockets scaffolded from the
  basic starter include a dependency-free `lib/http.js` module with:
  - `getRequestOrigin(req)` — resolves `http(s)://host` from `X-Forwarded-*` / `Host`.
  - `sendCompressed(req, res, body, opts)` — automatic Brotli/gzip negotiation
    with `Vary: Accept-Encoding`, skipping SSE and binary formats.
  - `serveStatic(req, res, { rootDir, spaFallback, immutablePrefix })` — safe
    static/SPA serving with traversal protection, `ETag`/`304`, `immutable`
    caching only under hashed prefixes (e.g. `/assets/`), and `no-cache` for
    HTML/unhashed files.
  - `isSameOriginWrite(req)` — `Sec-Fetch-Site` + `Origin` CSRF guard.
- **SSE & Secure Contexts:** Both Preview and Tailscale Serve stream
  `text/event-stream` without response buffering; send
  `Cache-Control: no-cache, no-transform` and periodic `: keepalive` comments
  (every 15–25 s) so proxies and browsers detect dead connections cleanly.
  Browser APIs requiring a Secure Context (`window.isSecureContext`:
  `crypto.randomUUID`, `crypto.subtle`, `navigator.clipboard`,
  `navigator.serviceWorker`, `window.caches`, `navigator.locks`,
  `navigator.storage`, `window.cookieStore`, OPFS, Notifications) work on
  `localhost` and Tailscale HTTPS (`*.ts.net`), but are `undefined` on plain
  `http://<lan-ip>` — follow the **LAN & Mobile HTTP Compatibility** contract
  above.

## Lifecycle, builds & stateful app safety

- **Shutdown grace (`SIGTERM`):** On **Stop** and **Update**, Pockets sends
  `SIGTERM` with a **5-second** grace timeout for `v1alpha1` containers (or the
  configured `stopGracePeriod` for `v1alpha2` services) before `SIGKILL`.
  Checkpoint SQLite WAL files and flush open writes on `SIGTERM`. Preview Stop
  uses a 0-second timeout because preview data is disposable.
- **Automatic pre-update backups:** Before replacing an installed Pocket on
  **Update**, Pockets automatically snapshots its managed `/data` volume (up to
  500 MiB, retaining the last 3 snapshots with one-click restore in the UI), so
  apps don't need to build their own pre-update backup rotation.
- **Host sleep/wake clock jumps:** Pockets often runs on laptops whose
  container VM sleeps and wakes. For timers, schedulers, or countdowns, check
  wall-clock deadlines (`Date.now()`) rather than relying solely on long
  `setTimeout` durations.
- **Fast cached `Containerfile` builds:** Prefer canonical slim base images
  (such as `docker.io/library/node:24-alpine` or `docker.io/library/python:3.12-slim`)
  so multiple Pockets share cached layers on the host. BuildKit cache mounts
  (`RUN --mount=type=cache,target=/root/.npm ...`) are supported on both Docker
  and Podman. Keep static assets lean (e.g. WebP instead of large PNGs); build
  logs report snapshot file count and context size at the start of every build.

## Iterate and verify

1. Review the files, then implement the requested app in this folder.
2. Run `pockets validate` (or `pockets validate --json`) and the project's test
   suite (for the Node starter: `node --check server.js` and `npm test`) when
   authorized by the user's session. `pockets validate` checks `pocket.yaml`,
   snapshot hygiene, `Containerfile` security, and client-side non-secure HTTP
   warnings without executing app code. Also verify client apps boot cleanly
   when `window.isSecureContext` is `false` (e.g. `crypto.randomUUID`
   undefined).
3. For single-container `v1alpha1` Pockets, the user can click **Start** in
   **Live Preview Workspace** to watch saved edits refresh automatically
   (dependency-free root `server.js` reloads instantly with live CSS swaps;
   custom `Containerfile` stacks rebuild cleanly into the preview sandbox,
   requiring a manual restart if `Containerfile` itself changes). Broken code
   reports an error and retries after a fix. Use `pockets logs --preview` (or
   `pockets status --json`) from this folder to inspect diagnostics. For
   multi-service `v1alpha2` / Compose apps, verify with tests and
   `pockets validate`, then let the user run **Build & start** / **Update**.
4. Pockets validates the manifest/source on Start and **Sync source**. After
   reviewing the result, the user chooses **Build & start** / **Update** to
   capture and install the current version. Further external edits do not deploy it.

Preview uses separate, disposable test data. Stop discards preview data;
installed data is separate and is retained by installed-app Stop/Update.
Keep build, deploy, container execution, destructive data changes and dependency
installation within the user's explicit authorization. Do not start or provision
a container runtime (Docker or Podman VM), pull images, or change host runtime
configuration as a side effect of edits.

## Multi-container & Compose Pockets (`pockets.dev/v1alpha2`)

- Single-container apps should keep using `pockets.dev/v1alpha1`.
- Multi-service apps or projects with an existing `compose.yaml` /
  `docker-compose.yml` can use `pockets.dev/v1alpha2` (either native `services`
  or `compose:` pointing at a snapshot-relative Compose file, with
  `compatibility.runtimePreference: docker` when appropriate while remaining
  Podman-compatible).
- Never put host filesystem paths, local storage grants, or secret values in
  `pocket.yaml` or Compose files. Declare named volumes (`type: managed` or
  `user-selected`, with `backupPolicy: auto | manual | exclude | external`) and
  optional `externalFolders` (`read-only` by default); Pockets binds real host
  folders locally only after explicit user approval.
- Set a realistic `mem_limit` (or `deploy.resources.limits.memory`) per service
  in `compose.yaml` — or `resources.memory` in native `v1alpha2` `pocket.yaml` —
  sized to the app's actual workload (for example `512m`–`1g` for lightweight
  web/API services, `2g`–`4g` for media servers, databases, or full stacks, and
  `4g`–`8g` for ML/indexing workloads; supported range `16m`–`64g`, defaulting
  to `2g` when omitted). Cgroup memory limits are upper ceilings, not reserved
  RAM.
- Pockets runs every container with `--cap-drop=ALL` and `no-new-privileges`.
  Official database and cache images (such as Postgres, Redis/Valkey, MariaDB,
  MySQL, or MongoDB) that run `chown` and drop privileges with `gosu`/`su-exec`
  in their entrypoint require explicit narrow capabilities in `compose.yaml`:
  `cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, SETGID, SETUID]`. Pair those services
  with a `healthcheck:` and `depends_on: { <service>: { condition: service_healthy } }`
  so app servers wait for database initialization before connecting.

## Documenting this Pocket (`POCKETS_README.md` / `README.md`)

When documenting this Pocket for visitors on GitHub or Pockets Hub:

- **For new Pockets:** update `README.md`.
- **For forks of an upstream repository:** keep upstream's `README.md` intact
  (optionally adding a short Pockets link banner at the top) and put your
  Pocket-specific documentation in `POCKETS_README.md`. Pockets Hub and GitHub
  import recognize `POCKETS_README.md` automatically, avoiding recurring
  `README.md` merge conflicts when merging upstream changes. Keeping Pocket
  adapter files isolated in a `pocket/` subfolder also keeps upstream merges
  clean.
- Link back to the Pockets repository
  (`[Pockets](https://github.com/runpockets/pockets)`) in the intro or **Run in
  Pockets** / **Install** section so readers know how to install Pockets first.
- Include brief install instructions for this Pocket:
  - **In Pockets:** install [Pockets](https://github.com/runpockets/pockets),
    then add the repository via **New pocket → GitHub** or
    `pockets add <owner/repo>` (use the real `owner/repo` slug if a GitHub
    remote is configured, or keep `<owner/repo>` as a placeholder until
    published).
  - **From a local clone:** run `pockets link .` (or choose **New pocket → Local folder → Link folder** in
    Pockets), then click **Build & start**.
- Document what the app does, any `runtimeVariables`, `previewApis`, or
  `externalFolders` it uses, and optional local/container commands.

Report the changes, checks performed and any runtime limitations when handing
back to the user.

## Publishing to Pockets Hub (optional)

If the user plans to publish this Pocket to GitHub and submit it to Pockets Hub:

- Update `metadata.description` in `pocket.yaml` with a clear one-line summary
  of the app (this text is shown on both Hub cards and Live Pocket cards).
- Bumping `metadata.version` in `pocket.yaml` is optional during everyday
  development; Pockets tracks every Build/Update automatically in **Versions**
  using `POCKETS_CHANGES.md`. Pockets only parses `- ` / `* ` bullet lines and
  computes the delta against the previous installed build (capped at 30 notes
  per version), so grouping older entries under version headings or archiving
  old bullets is completely safe. Update `metadata.version` (for example `0.2.0`
  or `1.0.0`) when you want to label a milestone or release for Hub users.
- For pure dependency-free Node apps with no native binaries, declare
  `architectures: [arm64, amd64]` in `pocket.yaml` so both Apple Silicon and
  Linux/Intel users can pull and build it.
- Provide root documentation in `README.md` (or `POCKETS_README.md` for
  upstream forks) — keeping a link back to
  `[Pockets](https://github.com/runpockets/pockets)` and install instructions
  (`pockets add <owner/repo>` / **New pocket → GitHub**) — and include a root
  `LICENSE`.
- Keep the final `USER` in `Containerfile` non-root (`USER node`), avoid
  `curl | sh` or hardcoded `ENV` secrets, and never commit `.env` or key files.
- _Optional (suggested):_ add a browser-tab icon (`public/favicon.svg` or a
  `<link rel="icon">` tag) so the Pocket displays a custom logo on Live Pocket
  cards and browser tabs.

## Adapting an existing project

This folder was pocketized from an existing project. Complete these steps so
Pockets can build and run it cleanly:

1. **Replace the placeholder `Containerfile`** (or verify an existing one):
build and run this repository's stack inside a single container as a
non-root user, preparing a writable `/data` directory for the persistent
volume. If a `Dockerfile` is present, adapt its steps into `Containerfile`.
2. **Bind `0.0.0.0` on `PORT`** (matching `web.port` in `pocket.yaml`) and
serve `GET /health` returning HTTP `200` when the app is ready.
3. **Move persistent state to `DATA_DIR`** (defaults to `/data`), including
databases, JSON files, uploads, or caches.
4. **Declare environment variables and APIs** under `runtimeVariables` and
`previewApis` in `pocket.yaml` (never commit `.env` values; `.env*` files
are excluded from snapshots).
5. **Check LAN & Mobile HTTP Compatibility** (plain `http://<lan-ip>:<port>`
has `window.isSecureContext === false`): guard Secure-Context-only browser
APIs (such as `crypto.randomUUID()`, `crypto.subtle`, `navigator.clipboard`,
`navigator.serviceWorker`, `window.caches`, `navigator.locks`,
`navigator.storage`, `window.cookieStore`) with fallbacks like
`crypto.getRandomValues()` and `document.cookie` (`path=/; SameSite=Lax`),
only set `Secure` on cookies when the request / `X-Forwarded-Proto` is
HTTPS, and keep a root error boundary / fallback UI so startup errors never
render a silent white screen.
6. **Allow Live Preview & Tailscale launcher embedding:** Live Preview and the
Tailscale mobile launcher (`https://<host>.ts.net` -> `:<port>`) embed
Pockets cross-origin. Remove or relax `X-Frame-Options: DENY`/`SAMEORIGIN`
and restrictive `Content-Security-Policy: frame-ancestors 'none'`/`'self'`
(e.g. `helmet({ frameguard: false })` or allowing `https://*.ts.net` and
`http://pockets.localhost:*`), and keep `3xx` redirects relative instead of
pointing to `http://localhost:...`.
7. **Remove `# POCKETS-PLACEHOLDER-CONTAINERFILE`** from `Containerfile` once
adapted, verify with `pockets validate` (and tests if applicable), and
record a one-line summary in `POCKETS_CHANGES.md`.

> Note: Dependency-free root `server.js` apps get instant Live Preview reload.
> For frameworks, npm dependencies, or other languages (Python, Go, Rust,
> etc.), Live Preview builds and runs your adapted `Containerfile` in the
> isolated preview sandbox (and **Build & start** installs it permanently).
