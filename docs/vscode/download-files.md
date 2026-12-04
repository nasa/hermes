---
icon: fontawesome/solid/download
---

# Download Files

When the flight software downlinks a file, fprime-yamcs keeps it in a YAMCS bucket once the whole file has arrived and
its checksum matches. Once Hermes is [connected to YAMCS](connect.md), the **Downlink** view in the Hermes sidebar
lists those files.

## Downlink view

The Downlink view is below **Uplink** in the Hermes sidebar. It lists a bucket for each instance fprime-yamcs runs:
`fprimeFilesIn` for the first instance, and `fprimeFilesIn-<instance>` for each one added with `--yamcs-instance`.
Under each bucket are its files and their sizes.

![The Downlink view listing files from three instances](../assets/downlink-view.png)

- Click a file to open it. Hermes saves a copy in its own storage and opens the copy.
- To save a file somewhere else, hover over it and click **Save As...**, the disk on its right.
- To have the flight software send a file, click **Request Downlink**, the cloud at the top of the view. Pick the
  instance, then enter the file's path on the spacecraft and the name to downlink it as. Hermes sends F Prime's
  `SendFile` command and refreshes the view once the flight software has sent the file.
- The view doesn't update by itself. Click **Refresh**, at the top of the view, to see files downlinked since it last
  loaded.

Each file keeps the path the flight software sent it to, for example `DpCat/Dp_0001.fdp`. Hermes leaves out the `./`
that F Prime data product paths start with.

## Limits

- The view only lists finished files. A file still arriving, or one whose checksum didn't match, doesn't appear, and
  Hermes doesn't show downlink progress.
- Hermes can't open or save a file over 64 MiB.
- With F Prime's default configuration, the flight software rejects a path or name over 40 characters, and the
  request fails with `FORMAT_ERROR`.
- YAMCS receives fprime-yamcs's telemetry over UDP, and with Linux's default socket buffer it drops packets from a
  downlink of a few hundred KB or more, so the file fails its checksum and never appears. On the YAMCS host, run
  `sudo sysctl -w net.core.rmem_default=16777216 net.core.rmem_max=16777216` before starting fprime-yamcs, and put both
  settings in a file in `/etc/sysctl.d/` to keep them after a reboot.
- Each bucket holds 100 MiB and 1,000 files. To delete old files, open yamcs-web, click the Storage icon in its top bar,
  and pick the bucket.
