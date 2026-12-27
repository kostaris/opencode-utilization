#!/bin/sh
# Isolated OpenCode web server with this checkout installed: own HOME, XDG dirs and database
# under .sandbox/. Usage: sh scripts/dev.sh [start|stop]  (env: PORT, BIND)
# Loopback by default. BIND=0.0.0.0 exposes plain HTTP to the network: trusted networks only.
set -eu
cd "$(dirname "$0")/.."
box=$(pwd -P)/.sandbox
h=$box/home
port=${PORT:-47913}

stop() {
  [ -f "$box/pid" ] || return 0
  pid=$(cat "$box/pid")
  # Guard against a reused pid: only our server runs in the sandbox project.
  if [ "$(readlink "/proc/$pid/cwd" 2>/dev/null)" = "$box/project" ]; then
    kill "$pid"
    while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
  fi
  rm "$box/pid"
}

case ${1:-start} in
stop) stop; exit ;;
start) ;;
*) echo "usage: sh scripts/dev.sh [start|stop]" >&2; exit 2 ;;
esac

stop
dest=$h/config/opencode/plugins/utilization
rm -rf "$dest"
mkdir -p "$dest" "$h/tmp" "$box/project"
cp -r package.json src gui "$dest/"
# Its own repository, so the server does not treat this checkout as the project.
[ -d "$box/project/.git" ] || git -C "$box/project" init -q
[ -f "$box/password" ] || (umask 077; od -An -N12 -tx1 /dev/urandom | tr -d ' \n' >"$box/password")
password=$(cat "$box/password")

cd "$box/project"
env -i PATH="$PATH" SHELL=/bin/sh HOME="$h" TMPDIR="$h/tmp" OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_PASSWORD="$password" \
  XDG_CONFIG_HOME="$h/config" XDG_DATA_HOME="$h/data" XDG_STATE_HOME="$h/state" XDG_CACHE_HOME="$h/cache" \
  setsid opencode serve --hostname "${BIND:-127.0.0.1}" --port "$port" >"$box/serve.log" 2>&1 </dev/null &
echo $! >"$box/pid"
sleep 2
kill -0 "$(cat "$box/pid")" 2>/dev/null || { echo "server did not start:" >&2; tail -5 "$box/serve.log" >&2; exit 1; }
echo "URL: http://${BIND:-127.0.0.1}:$port  user: opencode  password: $password"
