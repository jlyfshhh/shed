#!/bin/sh
set -eu

umask 077
runtime_dir="/tmp/shed-runtime"
runtime_env="$runtime_dir/shed-worker.env"

case "${SHED_BOOTSTRAP_TOKEN:-}" in
  replace-with-a-different-long-random-secret)
    echo "Shed will not start with the published example bootstrap token. Generate a private token in .env or run the installer again." >&2
    exit 1
    ;;
esac
case "${SHED_DISPLAY_TOKEN:-}" in
  replace-with-a-separate-long-random-secret)
    echo "Shed will not start with the published example display token. Generate a private token, leave it blank, or run the installer again." >&2
    exit 1
    ;;
esac

mkdir -p \
  "$runtime_dir" \
  "${HOME:-/tmp/shed-home}" \
  "${XDG_CACHE_HOME:-/tmp/shed-home/.cache}" \
  "${XDG_CONFIG_HOME:-/tmp/shed-home/.config}" \
  "${XDG_DATA_HOME:-/tmp/shed-home/.local/share}" \
  "${MINIFLARE_CACHE_DIR:-/tmp/miniflare-cache}"

if ! probe="$(mktemp /data/.shed-write-test.XXXXXX 2>/dev/null)"; then
  echo "Shed cannot write to /data as uid $(id -u). Check SHED_UID/SHED_GID and the host data-directory ownership." >&2
  exit 1
fi
rm -f "$probe"

# A fresh secret per start for the internal notification scheduler below. It
# never leaves the container, so nothing on the network can trigger a send.
notify_token="$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))")"

{
  printf 'SHED_NOTIFY_TOKEN=%s\n' "$notify_token"
  printf 'SHED_TIME_ZONE=%s\n' "${SHED_TIME_ZONE:-America/New_York}"
  printf 'SHED_AUTH_REQUIRED=%s\n' "${SHED_AUTH_REQUIRED:-true}"
  printf 'SHED_TRUSTED_PROXY_IP_HEADER=%s\n' "${SHED_TRUSTED_PROXY_IP_HEADER:-}"
  printf 'SHED_BOOTSTRAP_TOKEN=%s\n' "${SHED_BOOTSTRAP_TOKEN:-}"
  printf 'SHED_DISPLAY_TOKEN=%s\n' "${SHED_DISPLAY_TOKEN:-}"
} > "$runtime_env"
chmod 0600 "$runtime_env"

# Disable miniflare's LOCAL observability collector (it defaults on). Under this
# long-running `wrangler dev --local` it wrote a logs+spans trace per request to a
# persisted, unretained store (/data) that grew unbounded and fed the runtime heap
# (F14). The Worker-level observability.enabled:false in wrangler.json covers the
# deployed worker; this process-env flag is what the local dev runtime actually
# reads (wrangler getBooleanEnvironmentVariableFactory, defaultValue: true).
export X_LOCAL_OBSERVABILITY=false

# Phone notifications (Settings → Phone notifications) need something to wake
# Shed up when nobody has the app open. Every five minutes this asks Shed
# whether a morning summary or evening reminder is due; Shed itself decides,
# remembers what it already sent today, and does nothing while the feature is
# switched off. Set SHED_NOTIFICATIONS=off to stop the loop entirely.
if [ "${SHED_NOTIFICATIONS:-on}" != "off" ]; then
  (
    sleep 45
    while :; do
      SHED_NOTIFY_TOKEN="$notify_token" node -e "
        fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/notifications/tick', {
          method: 'POST', headers: { 'X-Shed-Notify-Token': process.env.SHED_NOTIFY_TOKEN },
        }).then(async (r) => { if (!r.ok) console.error('Shed notifications:', r.status, await r.text()); })
          .catch(() => {});
      " || true
      sleep 300
    done
  ) &
fi

exec ./node_modules/.bin/wrangler dev \
  --config dist/server/wrangler.json \
  --local \
  --persist-to /data \
  --ip 0.0.0.0 \
  --port "${PORT:-3000}" \
  --env-file "$runtime_env" \
  --log-level warn \
  --show-interactive-dev-session=false
