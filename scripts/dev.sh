#!/bin/sh
# Isolated OpenCode web server with this checkout installed: own HOME, XDG dirs and database
# under .sandbox/. Usage: sh scripts/dev.sh [start|stop]  (env: PORT, BIND)
# Loopback HTTP by default. Any other BIND (e.g. 0.0.0.0) serves HTTPS with a self-signed
# certificate in front of the loopback server: trusted networks only.
set -eu
cd "$(dirname "$0")/.."
repo=$(pwd -P)
box=$repo/.sandbox
h=$box/home
port=${PORT:-47913}
bind=${BIND:-127.0.0.1}

stop() {
  for file in "$box/proxy.pid" "$box/pid"; do
    [ -f "$file" ] || continue
    pid=$(cat "$file")
    # Guard against a reused pid: only our processes run in the sandbox project.
    if [ "$(readlink "/proc/$pid/cwd" 2>/dev/null)" = "$box/project" ]; then
      kill "$pid"
      while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
    fi
    rm "$file"
  done
}

alive() {
  sleep 2
  kill -0 "$(cat "$box/$1")" 2>/dev/null || { echo "did not start:" >&2; tail -5 "$box/$2" >&2; stop; exit 1; }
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

case $bind in 127.0.0.1) upstream=$port ;; *) upstream=$((port + 1)) ;; esac

cd "$box/project"
env -i PATH="$PATH" SHELL=/bin/sh HOME="$h" TMPDIR="$h/tmp" OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_PASSWORD="$password" \
  XDG_CONFIG_HOME="$h/config" XDG_DATA_HOME="$h/data" XDG_STATE_HOME="$h/state" XDG_CACHE_HOME="$h/cache" \
  setsid opencode serve --hostname 127.0.0.1 --port "$upstream" >"$box/serve.log" 2>&1 </dev/null &
echo $! >"$box/pid"
alive pid serve.log

if [ "$bind" = 127.0.0.1 ]; then
  echo "URL: http://127.0.0.1:$port  user: opencode  password: $password"
  exit
fi

ips=$(node -e 'console.log(Object.values(require("os").networkInterfaces()).flat().filter((i) => i.family === "IPv4").map((i) => "IP:" + i.address).join(","))')
[ -f "$box/cert.pem" ] || (umask 077; openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=opencode-dev \
  -addext "subjectAltName=DNS:localhost,$ips" -keyout "$box/key.pem" -out "$box/cert.pem" 2>/dev/null)
setsid node "$repo/scripts/tls-proxy.mjs" "$bind" "$port" "$upstream" "$box/key.pem" "$box/cert.pem" >"$box/proxy.log" 2>&1 </dev/null &
echo $! >"$box/proxy.pid"
alive proxy.pid proxy.log
echo "URL: https://<this machine's address>:$port  user: opencode  password: $password"
