---
description: Update the Hermes extensions, backend, and Grafana data source.
icon: fontawesome/solid/arrows-rotate
---

# Updating Hermes

Hermes releases can include the VS Code extensions, standalone backend, and
Grafana data source plugin. If your deployment uses more than one of these
components, update them during the same maintenance window and use assets from
the same release when available.

Before starting, read the release notes and confirm that the release contains
each asset required by your deployment. Release assets are available on the
[Hermes releases page](https://github.com/nasa/hermes/releases).
If a release omits one of the components, keep the currently installed version
unless the release notes identify a compatible replacement.

!!! note "Local backend"

    The core Hermes VS Code extension includes a backend for local mode.
    Updating the core extension also updates that bundled backend. A standalone
    backend only needs to be updated when it is installed separately, such as
    for remote or shared deployments.

## Before You Update

1. Finish any active commanding or file transfers and stop active profiles.
2. Record the backend command-line arguments and configuration currently in use.
3. Back up the backend configuration, its `--root` directory, and any external
   databases used by the deployment.
4. Keep the previous binaries and plugin package until the update is verified.

## Select Release Assets

Release asset names use the following formats:

| Component | Asset name |
| --- | --- |
| Standalone backend | `hermes-<tag>-<os>-<arch>.tar.gz` |
| Core VS Code extension | `hermes-<tag>-<vscode-platform>.vsix` |
| F Prime VS Code extension | `hermes-fprime-<tag>.vsix` |
| Grafana data source | `nasa-hermes-datasource-<version>.zip` |

The release tag includes the leading `v`, such as `v5.0.7`. The Grafana asset
uses the version without the leading `v`, such as `5.0.7`. Go archives use
architecture names such as `amd64`, while VS Code packages use target names
such as `x64`.

## Update the VS Code Extensions

For Marketplace installations:

1. Open the **Extensions** view in VS Code.
2. Update **Hermes** and, if installed, **Hermes FPrime**.
3. Reload VS Code when prompted.

For offline or version-pinned installations, download both VSIX files from the
target release and install them with the VS Code CLI. For example, on Linux
x64:

```bash
code --install-extension hermes-vX.Y.Z-linux-x64.vsix --force
code --install-extension hermes-fprime-vX.Y.Z.vsix --force
```

Replace `vX.Y.Z` with the selected release tag and choose the core extension
package for your platform.

## Update a Standalone Backend

This section does not apply when Hermes only runs in VS Code local mode.

1. Stop the service that runs the backend.
2. Download the archive for the target operating system and architecture.
3. Extract the archive into a new directory.
4. Replace the deployed binaries without replacing the existing configuration
   or `--root` directory.
5. Start the backend with the same configuration and command-line arguments.

For example, the following downloads and extracts a Linux AMD64 release. Set
`TAG` to the release being installed:

```bash
TAG=vX.Y.Z
PLATFORM=linux-amd64
curl -fLO "https://github.com/nasa/hermes/releases/download/${TAG}/hermes-${TAG}-${PLATFORM}.tar.gz"
mkdir "hermes-${TAG}"
tar -xzf "hermes-${TAG}-${PLATFORM}.tar.gz" -C "hermes-${TAG}"
```

Use the deployment's normal service manager or installation procedure to put
the extracted binaries in place.

## Update the Grafana Plugin

If Grafana is managed with Docker Compose, pin `GF_INSTALL_PLUGINS` to the
selected release. The release tag in the URL includes `v`, while the plugin
filename does not:

```yaml
GF_INSTALL_PLUGINS: "https://github.com/nasa/hermes/releases/download/vX.Y.Z/nasa-hermes-datasource-X.Y.Z.zip;nasa-hermes-datasource"
```

Recreate the Grafana container after changing the URL:

```bash
docker compose up -d --force-recreate grafana
```

For a Grafana installation outside Docker, download the versioned plugin ZIP,
stop Grafana, and replace the existing `nasa-hermes-datasource` plugin directory
with the directory from the archive. Then restart Grafana. The setting that
allows the unsigned `nasa-hermes-datasource` plugin must remain enabled.

See [Installing the Hermes Data Source Plugin](../tlm/grafana.md#installing-the-hermes-data-source-plugin)
for installation locations and configuration details.

## Verify the Update

1. Confirm that the Hermes and Hermes FPrime extension pages in VS Code show
   the intended version.
2. Connect VS Code to the backend and confirm that the expected profiles and
   dictionaries are present.
3. Start the required profiles and confirm that events and telemetry arrive.
4. In Grafana, confirm that the Hermes data source plugin loads, then run a
   representative telemetry or event query.

If verification fails, stop the updated services and restore the previous
binaries, VSIX packages, plugin directory, and data backups as appropriate.
Review release notes for any version-specific migration or rollback steps.
