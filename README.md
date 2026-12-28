# opencode-utilization

CPU, memory, disk and network usage of the machine the OpenCode server runs on, as a line in the sidebar footer. Press it for history, load, uptime and every attached disk.

## Install

```jsonc
// opencode.json
{ "plugins": ["opencode-utilization@0.1.2"] }
```

Then accept the plugin prompt. Options are under **Settings > Utilization**: visibility per metric, details card side, outside-click dismissal (on by default; pin the card to keep it open), top-bar pill (by default shown when the sidebar is not), refresh interval, warning and critical thresholds. They are stored on the server in `$XDG_CONFIG_HOME/opencode/utilization.json` and shared by all clients.

## Requirements and limits

- Linux server, OpenCode 2.6.7 or later. The GUI plugin API is experimental and may change.
- Disks are physical or virtual drives from `/sys/block` (no optical drives, loop, RAM, LVM or md devices).
- Disk usage comes from mounted filesystems; unreachable ext4 ones are read from `/proc/fs/ext4`; ZFS pools need `zpool` and access to `/dev/zfs` (a pool spanning several disks shows the pool's usage on each). Other cases show why usage is missing.
- Network speed counts hardware interfaces; in containers without any, all but loopback and veth.
- The sidebar disk figure is all readable disks combined; unreadable ones are left out. Warning and critical values are color-coded.
- A root filesystem listed only as `/dev/root` may show no usage.
- History lives in the browser and resets on reload.
- Every client that can reach the server sees these statistics, the host name, disk models and mount paths.

## Develop

| Path | Content |
|---|---|
| `src/` | Server half: host counters, settings, RPC |
| `gui/` | Web UI half |
| `test/` | `npm test` |
| `scripts/dev.sh` | `npm run dev` starts an isolated OpenCode on `127.0.0.1:47913` with this checkout; `npm run dev -- stop` ends it |

The dev server listens on loopback. From another machine, tunnel it: `ssh -L 47913:127.0.0.1:47913 user@host`. `BIND=0.0.0.0 npm run dev` exposes it instead, over HTTPS with a self-signed certificate (needs `openssl`); accept the browser warning. The password grants command execution on the host, so use it on trusted networks only.

## License

MIT
