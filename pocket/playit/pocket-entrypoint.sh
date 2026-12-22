#!/bin/sh
set -eu

MC_HOST="${MC_HOST:-mc}"
MC_PORT="${MC_PORT:-25565}"
LOCAL_PORT="${LOCAL_PORT:-25565}"
PAUSE_FILE="${PLAYIT_PAUSE_FILE:-/data/.pockets-playit-paused}"

EULA_LOWER="$(printf '%s' "${EULA:-}" | tr '[:upper:]' '[:lower:]')"

if [ "${EULA_LOWER}" != "true" ] || [ -z "${SECRET_KEY:-}" ]; then
  if [ "${EULA_LOWER}" != "true" ]; then
    echo "Minecraft EULA is not yet accepted; playit tunnel is idle until EULA=TRUE and PLAYIT_SECRET_KEY are configured."
  else
    echo "PLAYIT_SECRET_KEY is not set; playit tunnel is idle."
    echo "Set PLAYIT_SECRET_KEY in Pockets Runtime variables to enable external playit.gg access."
  fi
  trap 'exit 0' TERM INT
  while :; do
    sleep 3600 &
    wait "$!" || true
  done
fi

# Running as non-root: keep the IPC socket and TLS cert dir in writable locations.
PLAYIT_RUN_DIR="${PLAYIT_RUN_DIR:-/tmp/playit}"
PLAYIT_CERT_DIR="${CERT_DIR:-/playit/certs}"
mkdir -p "${PLAYIT_RUN_DIR}" "${PLAYIT_CERT_DIR}"

SOCAT_PID=""
AGENT_PID=""
STOPPING=0
LOGGED_PAUSED=0

stop_tunnel() {
  if [ -n "${AGENT_PID}" ]; then
    kill -TERM "${AGENT_PID}" 2>/dev/null || true
    wait "${AGENT_PID}" 2>/dev/null || true
    AGENT_PID=""
  fi
  if [ -n "${SOCAT_PID}" ]; then
    kill -TERM "${SOCAT_PID}" 2>/dev/null || true
    wait "${SOCAT_PID}" 2>/dev/null || true
    SOCAT_PID=""
  fi
}

start_tunnel() {
  if [ -z "${SOCAT_PID}" ] || ! kill -0 "${SOCAT_PID}" 2>/dev/null; then
    echo "Starting loopback forwarder 127.0.0.1:${LOCAL_PORT} -> ${MC_HOST}:${MC_PORT} for playit.gg..."
    socat "TCP-LISTEN:${LOCAL_PORT},bind=127.0.0.1,reuseaddr,fork" "TCP:${MC_HOST}:${MC_PORT}" &
    SOCAT_PID="$!"
  fi

  if [ -x /playit/entrypoint.sh ]; then
    CERT_DIR="${PLAYIT_CERT_DIR}" /playit/entrypoint.sh --socket-path="${PLAYIT_RUN_DIR}/playitd.sock" &
  elif command -v playitd >/dev/null 2>&1; then
    playitd --secret "${SECRET_KEY}" --platform-docker --cert-dir="${PLAYIT_CERT_DIR}" --socket-path="${PLAYIT_RUN_DIR}/playitd.sock" &
  elif command -v playit >/dev/null 2>&1; then
    playit --secret "${SECRET_KEY}" &
  else
    echo "Error: playit agent binary not found in image." >&2
    stop_tunnel
    exit 1
  fi
  AGENT_PID="$!"
}

cleanup() {
  STOPPING=1
  stop_tunnel
  exit 0
}
trap cleanup TERM INT

while [ "${STOPPING}" -eq 0 ]; do
  if [ -f "${PAUSE_FILE}" ]; then
    if [ -n "${AGENT_PID}" ] || [ -n "${SOCAT_PID}" ]; then
      echo "Pausing playit.gg tunnel..."
      stop_tunnel
      LOGGED_PAUSED=1
    elif [ "${LOGGED_PAUSED}" -eq 0 ]; then
      echo "playit.gg tunnel is paused. Resume it from the dashboard to enable external access."
      LOGGED_PAUSED=1
    fi
  else
    LOGGED_PAUSED=0
    if [ -z "${AGENT_PID}" ] || ! kill -0 "${AGENT_PID}" 2>/dev/null; then
      if [ -n "${AGENT_PID}" ]; then
        wait "${AGENT_PID}" 2>/dev/null || true
        AGENT_PID=""
        echo "playit.gg agent exited; restarting in 3s..."
        sleep 3 &
        wait "$!" || true
        if [ "${STOPPING}" -ne 0 ] || [ -f "${PAUSE_FILE}" ]; then
          continue
        fi
      fi
      start_tunnel
    fi
  fi
  sleep 2 &
  wait "$!" || true
done
