# opencode-utilization

CPU, memory, disk and network usage of the machine the OpenCode server runs on, as a line in the sidebar footer. Press it for history, load, uptime and every attached disk.

## Install

```jsonc
// opencode.json
{ "plugins": ["opencode-utilization@0.2.2"] }
```

Then accept the plugin prompt. Options are under **Settings > Utilization**: visibility per metric, details card side, outside-click dismissal (on by default; pin the card to keep it open), top-bar pill (by default shown when the sidebar is not), refresh interval, warning and critical thresholds. They are stored on the server in `$XDG_CONFIG_HOME/opencode/utilization.json` and shared by all clients.

## Requirements and limits

- Used memory is `MemTotal - MemAvailable`, less the ZFS ARC above its minimum size, so it can read lower than `free` on ZFS hosts.

- Linux server, OpenCode 2.6.7 or later. The GUI plugin API is experimental and may change.
- Mounted storage comes first. The service joins `/proc/self/mountinfo` and, where readable, `/proc/1/mountinfo` to `/sys/block` by major/minor, without resolving `/dev` aliases. Partitions are merged into their parent disk; mounted LVM/md and other stacked devices own their usage instead of charging it to each member. Optical, loop and RAM devices are omitted.
- Reachable mounts use `statfs`. Unreachable ext4 filesystems can use `/proc/fs/ext4` plus cached udev metadata; this is an allocator estimate, not writable free space. Block capacity alone cannot establish free space. Partial groups total only known filesystems.
- One row per ZFS pool, labeled with the pool's own mount, else a public path, else one under the server user's home (as `~/`); member disks and datasets get no rows. Usage comes from `zpool` when `/dev/zfs` is accessible, otherwise it is derived from the member partition size and the space available to a dataset (single-device pools, default ZFS tunables). Multi-device pools fall back to the sum of mounted datasets, which leaves out snapshots and unmounted datasets. Rows are sorted by mount point.
- Network speed counts hardware interfaces; in containers without any, all but loopback and veth.
- The sidebar disk figure is all readable disks combined; unreadable ones are left out. Warning and critical values are color-coded.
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
