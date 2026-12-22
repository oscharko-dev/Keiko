# Install Keiko with npm

Install Keiko into a folder of its own and start it from there:

```bash
mkdir keiko && cd keiko && npm init -y
```

```bash
npm install @oscharko-dev/keiko
```

```bash
npx keiko start
```

Or install globally, then start Keiko from any folder:

```bash
npm install -g @oscharko-dev/keiko
keiko start
```

## On a Mac without administrator rights

The Node.js installer from nodejs.org needs an administrator, and a global npm install into a system folder needs `sudo`. Neither is needed: unpack the Node.js archive from nodejs.org into your own folder, and npm installs Keiko there too. Use `NODE_ARCH=arm64` on Apple silicon and `NODE_ARCH=x64` on an Intel Mac, and any Node.js 26 release from 26.13.1 on. The download is checked against the checksum file nodejs.org publishes, and nothing after that check runs when it does not match; `curl` sets no download mark.

```bash
cd "$HOME/Downloads"
NODE_VERSION=26.13.1
NODE_ARCH=arm64
curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-darwin-$NODE_ARCH.tar.gz"
curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" | grep " node-v$NODE_VERSION-darwin-$NODE_ARCH.tar.gz" | shasum -a 256 -c - &&
  mkdir -p "$HOME/.local/nodejs" &&
  tar -xzf "node-v$NODE_VERSION-darwin-$NODE_ARCH.tar.gz" -C "$HOME/.local/nodejs" --strip-components 1 &&
  echo 'export PATH="$HOME/.local/nodejs/bin:$PATH"' >> "$HOME/.zprofile" &&
  export PATH="$HOME/.local/nodejs/bin:$PATH" &&
  npm install -g @oscharko-dev/keiko
```

Then start Keiko with `keiko start`. New Terminal windows find `node`, `npm` and `keiko` through the line added to `~/.zprofile`. A hosted macOS job runs these lines as a standard account it creates, starts Keiko and completes a coding run ([macOS delivery forms without administrator rights](https://github.com/oscharko-dev/Keiko/blob/dev/docs/qa/macos-delivery-forms-standard-account.md)).

Connected folders do not need Git metadata or a `package.json`. Run `npx keiko init` only if you want to add optional commands to an existing Node.js project. By default Keiko keeps its data in the `.keiko` folder of the folder it starts from. Keiko starts without a preselected project. On Windows, start Keiko from its own directory outside the checkout and choose the checkout in the Coding Workbench. A workspace containing the runtime data directory cannot start a Windows coding run. Keiko's tools exclude the project's `.keiko` directory on every system. The native shell also excludes it on macOS. `npx keiko start` and `npx keiko restart`, including the generated `keiko:start` project script, open an authenticated browser session at `http://127.0.0.1:1983` by default. Use `--no-open` for a headless start. `npx keiko stop` shuts it down, and `npx keiko start --port <n>` picks another port. Requires Node.js `>=26.13.1 <27`; the desktop packages bring their own runtime. On macOS (Apple Silicon or Intel) and on Windows x64, npm selects the optional coding-runtime package for the computer, and Keiko verifies its contents before use. A missing or unsupported runtime is reported as unavailable; installing Keiko does not bypass platform checks.

## Update an npm installation

[Back up your data before updating](trust/support-and-updates.md#before-you-update).
Run `keiko update check`. If the check offers an in-app installation, run `keiko update apply`,
then `keiko restart`.

Global npm installs of 1.7.1 and 1.7.2 on Windows need a manual update to a newer release.
Those clients check the target against the release list shipped with the installed version.
If your organization manages updates, ask your administrator to deploy it.

For a global installation you manage, stop Keiko. In PowerShell, check that
`(Get-Command keiko.cmd).Source` is in the folder printed by `npm.cmd prefix -g`.
If the folders differ, find the npm installation that owns the launcher before continuing.
Replace `<version>` with the approved release number.

```powershell
npm.cmd install --global --ignore-scripts "@oscharko-dev/keiko@<version>"
keiko.cmd --version
```

Check the installed version before starting Keiko again from its usual folder.

Keiko includes the Jira and GitHub connectors. To use the connectors from another local MCP
client, see the [standalone connector guide](https://github.com/oscharko-dev/Keiko/blob/dev/docs/standalone-connector-mcp.md).

## How the npm installation behaves

- The CLI, the UI and the SDK share one product. Surface coverage is intentionally not identical. `keiko gen-tests` and `keiko investigate` print a reviewable report but do not persist an evidence manifest. Manifest-producing surfaces emit redacted evidence for audit.
- The UI can create a local runtime config during first-run setup. Keiko stores connection settings locally and uses the configured credential to authenticate requests to your gateway, including requests to list its models.
- Keiko serves loopback only: `npx keiko start` and the UI validate a loopback host value, and the server always binds `127.0.0.1`. `npx keiko start --port <n>` sets the Port to bind (default: 1983).

The [operator runbook](https://github.com/oscharko-dev/Keiko/blob/dev/docs/ui-runbook.md) is the full operator reference.
