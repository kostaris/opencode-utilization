# Changelog

Versions follow [Semantic Versioning](https://semver.org/).

## 0.2.2

- Count the ZFS ARC above its minimum size as available memory, so ZFS hosts no longer report file cache as used.

## 0.2.1

- Right-align the `stale` marker on the last sidebar row.

## 0.2.0

- Rework disk and volume detection: match mounts by device number instead of `/dev` paths, merge partitions per disk, and report LVM/md volumes on their own.
- Show one row per ZFS pool. Without `/dev/zfs`, single-device pools are sized from the partition and dataset free space; multi-device pools show the mounted-dataset sum.
- Name disks by host mount points, including ones hidden from the server, and sort rows by mount point.
- Truncate long disk names, right-align amounts, and space the details card buttons.

## 0.1.2

- Hide sidebar meters when space is tight and move the details card closer to its trigger.
- Close details on outside click by default, with a setting to disable it and a pin button that keeps the card open without remounting it.

## 0.1.1

- Remove `!` and `!!` warning suffixes from all utilization values. Warning colors remain.

## 0.1.0

- First release: sidebar line, details popover, disk list, settings page.
