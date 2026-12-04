# Hermes for Visual Studio Code

Hermes shows live telemetry and events in VS Code and sends commands from notebook cells. It connects to
[YAMCS](https://yamcs.org/), a mission control server, through the
[yamcs-grpc plugin](https://github.com/nasa/hermes/tree/main/yamcs-grpc-plugin). The
[project README](https://github.com/nasa/hermes/tree/main) shows how the parts of Hermes fit together.

![A Hermes notebook cell in YAMCS mode with each command's status and the events it raised, above the telemetry table and a telemetry plot](https://github.com/nasa/hermes/raw/main/docs/assets/yamcs-mode.png)

## Features

- Notebooks (`.hermes.md`) that mix Markdown with command cells
- A telemetry table and plot
- An events panel
- Commanding from notebook cells, with completion, argument checks and each command's status on its line

## Companion extensions

[Hermes FPrime](https://github.com/nasa/hermes/tree/main/src/extensions/fprime) adds F Prime command cells, `.seq`
sequences and F Prime dictionaries.

## Requirements

- VS Code 1.98 or newer
- A YAMCS server that runs the [yamcs-grpc plugin](https://github.com/nasa/hermes/tree/main/yamcs-grpc-plugin) and
  doesn't require a login. Hermes sends no credentials, so a server that requires one refuses it with
  `UNAUTHENTICATED`.

## Install

Hermes is on the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=jet-propulsion-laboratory.hermes),
but YAMCS mode isn't released there yet. Until it is, run the extensions from this repository as described in
[Develop](#develop).

## Notebooks

1. Create a file whose name ends in `.hermes.md`. It opens as a Hermes notebook.
2. Add a code cell and set its language to **YAMCS**, or to **fprime** (from Hermes FPrime).
3. Connect to YAMCS ([YAMCS mode](#yamcs-mode)) and run the cell.

Each cell sends its commands to its target, the [YAMCS instance](#connect) it runs on. The cell's status bar shows
the target as the instance's name. Click it to pick another. On **Automatic**, the default, a cell uses the only
connected instance, and refuses to run while several are connected. **Set Target for All Cells** in the notebook
toolbar gives every F Prime and YAMCS cell the same target.

### YAMCS cells

Write one command per line: its qualified name, which is its full path in YAMCS, then its arguments, separated by
spaces or commas. When all of an instance's commands share the top-level part of that path (`/Ref_Ref` here), a line
can leave it out. Lines starting with `#` are comments.

```
CdhCore/cmdDisp/CMD_NO_OP
CdhCore/cmdDisp/CMD_NO_OP_STRING "hello"
```

Completion, hovers and argument checks use the cell's [dictionary](#dictionaries). To write F Prime names and time
tags instead, use an F Prime cell from [Hermes FPrime](https://github.com/nasa/hermes/tree/main/src/extensions/fprime).

### Run a cell

A cell sends its commands one at a time to its target, each once the one before it has passed.

The mission database, which defines an instance's commands, can give a command verifiers. These are checks YAMCS runs
on the telemetry that comes back, to decide whether the command worked.

| When | The command |
| --- | --- |
| YAMCS sends a command that has no verifiers | Passes, even if the flight software then rejects it |
| The command's verifiers pass | Passes |
| A verifier fails or times out | Fails. Its status shows `✗` and YAMCS's reason, or `?` if YAMCS doesn't fail the command itself. |
| YAMCS refuses the command or fails to send it | Fails, with YAMCS's reason |

- A failed command stops the cell, and the commands after it aren't sent.
- Hermes has no timeout of its own. A cell waits as long as YAMCS takes to send and verify a command, or until you
  stop it.
- Stopping a cell doesn't withdraw a command YAMCS already has.

### Command status

While a cell runs, each command's status shows at the end of its line. YAMCS records each stage of sending and
checking a command as a step, such as `Sent`.

| Status (example) | Meaning |
| --- | --- |
| `● Sent · 0.4 s` | In flight, with the newest step YAMCS recorded for it and the time so far |
| `✓ completed · 0.1 s` | Passed, with the time it took |
| `✗ failed · EXECUTION_ERROR` | Failed, with YAMCS's reason |
| `○ not sent` | Waiting for the commands before it, or the cell ended before sending it, or YAMCS refused it |
| `? Sent · 1.5 s` | Result unknown: the cell stopped while the command was in flight, or a verifier failed and YAMCS didn't fail the command |

Hover over a status to see each step YAMCS recorded for the command, with its UTC time and the time since the first
step. The statuses and their steps are saved with the notebook, so they come back when you reopen it, as long as the
command's line is unchanged. Running the cell again clears them.

### Cell output

While a cell runs, its output lists every event YAMCS reports for the cell's target, including ones the cell's
commands didn't cause. It keeps listing for one second after the last command ends.

- An F Prime event, from [fprime-yamcs](https://github.com/fprime-community/fprime-yamcs), shows its F Prime severity,
  such as `WARNING_HI`. Any other event shows YAMCS's severity.
- To hide F Prime events of one severity, turn off its setting, such as `hermes.notebook.evrDiagnostic`. Other events
  always show.

For events outside a cell's run, or ones these settings hide, see the events panel.

### Limits under fprime-yamcs

- Commands have no verifiers, so a command passes once YAMCS sends it, even if the flight software rejects it. The
  cell's event list shows how the flight software responded.
- Hovers show only names and types, because fprime-yamcs gives commands no descriptions.
- The editor can't check a string's length. YAMCS refuses a string that is too long when the cell runs.

## YAMCS mode

### Connect

Hermes starts in Offline mode, with no connection. Cells get completion and argument checks, but don't run. To
connect:

1. Click **Hermes: Offline** in the status bar, or run **Hermes: Change Backend Mode** from the command palette.
2. Pick **YAMCS**.
3. Enter the plugin's address, for example `localhost:8091`.

A YAMCS server can run several instances, each with its own commands, telemetry and archive. Hermes connects to every
running instance that has the processor set in [Settings](#settings), `realtime` by default. The status bar then shows
**Hermes: YAMCS** and the address. Click the address to connect to another server.

If the connection ends, for example because YAMCS stopped, the status bar turns red and the address's tooltip gives
the reason. Stopping or restarting one instance disconnects all of them. Run **Hermes: Reconnect to Backend** to
connect again, or to add an instance started after Hermes connected.

### Settings

Set these as keys of the `hermes.host.yamcs` setting in VS Code's settings:

| Key | Default | Sets |
| --- | --- | --- |
| `address` | `localhost:8091` | The yamcs-grpc plugin's `host:port`, which the connect prompt starts with |
| `processor` | `realtime` | The YAMCS processor Hermes subscribes to and sends commands through, in every instance. A processor handles an instance's data, and `realtime` handles live data. |
| `includeTopLevel` | `false` | Also show the parameters directly under a top-level path, such as `/Ref_Ref/FPrimeTime`, which [fprime-yamcs](https://github.com/fprime-community/fprime-yamcs) defines for packet header fields |

### What you see

| View | In YAMCS mode |
| --- | --- |
| Telemetry table and plot | A row for each parameter of each instance, timed by when YAMCS received it, with the instance's name as its source. Structs and arrays get a row per member or element, for example `comQueueDepth[1]`. |
| Events panel | Each instance's newest 100 events in YAMCS's archive, then live ones. An F Prime event shows its component and name, for example `CdhCore.cmdDisp` and `OpCodeDispatched`, and any other event YAMCS's source and type. |
| Status bar | How many instances are healthy, where healthy means every link is OK and data arrived in the last 10 s. If a link isn't OK, the status bar names it instead. Arrows light up while data comes in or goes out. See [Link health](https://github.com/nasa/hermes/blob/main/docs/vscode/connect.md#link-health). |
| Connections view, in the Hermes sidebar | Each instance's [dictionaries](#dictionaries). Deleting `<instance>` also deletes `<instance> (F Prime)`. |
| Times | UTC by default, including in cell event lists (`hermes.notebook.evr.timeFormat`). Under SCLK, telemetry and F Prime events show the flight software's clock reading, and other events show none. See [Times](https://github.com/nasa/hermes/blob/main/docs/vscode/telemetry-and-events.md#times). |

### Dictionaries

Completion and argument checks in cells come from a dictionary of commands. Hermes builds these for each instance:

- `<instance>`, from the instance's commands, for YAMCS cells
- `<instance> (F Prime)`, for F Prime cells, when Hermes FPrime is installed and fprime-yamcs runs the instance

A cell uses its target's dictionary. A cell on Automatic uses the one selected under `{ }` in the status bar, which
Hermes sets to the first instance's when it connects. In Offline mode the dictionaries stay available, as long as
VS Code has a folder open.

### Upload files

Hermes can send a file to an instance that fprime-yamcs runs. In the **Uplink** view of the Hermes sidebar, click
**+** and pick the file. Use the pencil buttons under it to set **Destination**, the path on the spacecraft, and
**Target**, if the instance isn't the first one that can upload. Then click the file's **Uplink File** button. Once
the upload ends, the view lists the file with its details, and YAMCS's reason if it failed, until you click **Clear
Uplink Listing** or Hermes disconnects from YAMCS. A cell in the `uplink` notebook language sends one file per line,
written `<target> <file> <destination>`, with `<file>` relative to the first workspace folder, for example
`fprime-project hello.txt /tmp/uplink/hello.txt`.

- A finished upload only means fprime-yamcs sent every packet. F Prime's `FileReceived` event tells you it saved
  the file.
- The deployment decides which destination paths it accepts. The F Prime Ref deployment saves files only under
  `/tmp/uplink/`.
- Hermes keeps every upload in YAMCS's `user.guest` bucket, which holds 100 MiB in all. Once it fills, uploads fail
  until you delete old files from it in yamcs-web.
- fprime-yamcs sends one file at a time, at about 20 KiB/s.
- Stopping an `uplink` cell skips its later files. fprime-yamcs still sends the current one, and the Uplink view
  lists it once YAMCS has.

### Download files

The **Downlink** view in the Hermes sidebar lists the files the flight software has downlinked, which fprime-yamcs keeps
in a `fprimeFilesIn` bucket for each instance. Click a file to open it, or hover over it and click **Save As...** to
save it. Click **Refresh** to see files downlinked since the view last loaded. To have the flight software send a
file, click **Request Downlink**, pick the instance, and enter the file's path and the name to downlink it as.

- The view only lists finished files, so files still arriving and failed downlinks don't appear.
- Hermes can't open or save a file over 64 MiB.
- On Linux, downlinks of a few hundred KB or more fail their checksum unless the YAMCS host has a bigger UDP receive
  buffer, for example `sudo sysctl -w net.core.rmem_default=16777216 net.core.rmem_max=16777216`.

## Develop

```sh
yarn install
yarn test      # unit tests
```

To run Hermes from this repository without installing it:

1. Open the repository folder in VS Code.
2. Open the **Run and Debug** view (Cmd+Shift+D on macOS) and pick a configuration from the dropdown at the top:
   - **Core** loads Hermes alone.
   - **All** loads Hermes and Hermes FPrime.
3. Press F5.

VS Code starts a second window, the Extension Development Host, with the extensions loaded. Open a Hermes notebook or
the Hermes sidebar in that window.

F5 also starts the `npm: watch` task, which rebuilds the extensions when you save a source file. After a change, run
**Developer: Reload Window** in the Extension Development Host (Cmd+R) to load it.

### Live tests

These need [fprime-yamcs](https://github.com/fprime-community/fprime-yamcs) running an F Prime deployment with the
yamcs-grpc plugin. Start YAMCS first, then boot the deployment: the tests wait for the FrameworkVersion telemetry
channel, which F Prime sends only at boot. Then, from the repository root:

```sh
YAMCS_GRPC_ADDRESS=localhost:8091 yarn jest src/extensions/core/test/yamcs.test.ts
node build build                           # builds the extension run.js loads
node src/extensions/core/test/e2e/run.js   # downloads VS Code 1.138.0 on first run, writes result.json next to itself
```

| Variable | Default | Effect |
| --- | --- | --- |
| `YAMCS_GRPC_ADDRESS` | `localhost:8091` (`run.js` only) | The plugin's address. Jest runs the live tests only when it is set. |
| `YAMCS_INSTANCE` | `fprime-project`, the instance fprime-yamcs creates | The YAMCS instance the tests check |
| `VSCODE_TEST_CACHE` | `.vscode-test` next to `run.js` | Where `run.js` finds or downloads VS Code |
| `E2E_HOLD_MS` | `0` | Keeps the `run.js` window open this many milliseconds with the telemetry table showing |

The jest tests and `run.js` each send `CMD_NO_OP_STRING` to the flight software. The jest tests also raise two events
of their own, which stay in the instance's archive.

## Issues and feedback

Report issues or request features on [GitHub Issues](https://github.com/nasa/hermes/issues).

## License

Copyright © 2026 California Institute of Technology. All rights reserved.
