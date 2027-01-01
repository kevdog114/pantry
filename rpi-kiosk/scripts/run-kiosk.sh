#!/bin/bash
# Start the kiosk from an image already known to work, and fetch updates in the
# background for the next start.
#
#   run-kiosk.sh <docker run options...>      (last command in ~/.xinitrc)
#
# Pulling before every start left a blank kiosk for minutes, and a restart in
# the middle of a pull left a damaged image that crashed at once (2026-12-31).
#
#   :latest    what was last downloaded, maybe incomplete
#   :ready     passed the check below; this is what runs
#   :previous  what ran before that; used when :ready dies straight away
REPO="${KIOSK_REPO:-klschaefer/pantry-kiosk}"
CRASH_SECONDS="${KIOSK_CRASH_SECONDS:-30}"
UPDATE_DELAY="${KIOSK_UPDATE_DELAY:-60}"

log() { echo "[run-kiosk] $*"; logger -t run-kiosk "$*" 2>/dev/null; }
id_of() { docker image inspect --format '{{.Id}}' "$REPO:$1" 2>/dev/null; }

# A half-written image still starts a shell, but its large programs crash.
works() {
    docker run --rm --entrypoint sh "$REPO:$1" -c \
        'node -v && /opt/venv/bin/python3 -V && /usr/lib/chromium/chromium --version' >/dev/null 2>&1
}

update() {
    docker pull -q "$REPO:latest" >/dev/null || { log "update: download failed"; return 1; }
    sync
    [ "$(id_of latest)" = "$(id_of ready)" ] && return 0
    if ! works latest; then
        log "update: the new image does not run, keeping the current one"
        docker rmi "$REPO:latest" >/dev/null 2>&1
        return 1
    fi
    local old; old=$(id_of previous)
    [ -n "$(id_of ready)" ] && docker tag "$REPO:ready" "$REPO:previous"
    docker tag "$REPO:latest" "$REPO:ready"
    # Refuses, harmlessly, when something else still uses it.
    [ -n "$old" ] && docker rmi "$old" >/dev/null 2>&1
    log "update: ready for the next start"
}

if [ "$1" = "--update-only" ]; then update; exit; fi

if [ -z "$(id_of ready)" ]; then
    log "first start: getting the kiosk image"
    update
fi
(sleep "$UPDATE_DELAY"; update) &

# Left over from a screen restart, it would block the new one by its name.
docker rm -f "${KIOSK_NAME:-pantry-kiosk}" >/dev/null 2>&1

started=$(date +%s)
docker run "$@" "$REPO:ready"
code=$?
if [ $(( $(date +%s) - started )) -lt "$CRASH_SECONDS" ] && [ -n "$(id_of previous)" ]; then
    log "the kiosk stopped after a few seconds (code $code), starting the previous version"
    docker run "$@" "$REPO:previous"
fi
