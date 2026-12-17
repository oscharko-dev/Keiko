<p align="center">
  <img src="img/keiko-avatar.png" alt="Keiko avatar" width="200" />
</p>

<h1 align="center">Keiko</h1>

<p align="center"><strong>Ex experientia disco</strong></p>

<p align="center">
  The governed agentic workspace for professional knowledge work.<br />
  Local-first. Human-controlled. It learns from experience.<br />
  Manifest-producing surfaces emit redacted evidence for audit.
</p>

<p align="center">
  <a href="https://github.com/oscharko-dev/Keiko/blob/dev/LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache%202.0-4EBA87.svg"></a>
  <a href="https://github.com/oscharko-dev/Keiko/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/oscharko-dev/Keiko/actions/workflows/ci.yml/badge.svg?branch=dev"></a>
  <a href="https://github.com/oscharko-dev/Keiko/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/oscharko-dev/Keiko/actions/workflows/codeql.yml/badge.svg?branch=dev"></a>
  <img alt="Local first" src="https://img.shields.io/badge/runtime-local--first-1F2937.svg">
</p>

<p align="center">
  <a href="https://sonarcloud.io/project/overview?id=oscharko-dev_Keiko"><img alt="Quality gate" src="https://sonarcloud.io/api/project_badges/measure?project=oscharko-dev_Keiko&metric=alert_status"></a>
  <a href="https://sonarcloud.io/project/overview?id=oscharko-dev_Keiko"><img alt="Lines of code" src="https://sonarcloud.io/api/project_badges/measure?project=oscharko-dev_Keiko&metric=ncloc"></a>
  <a href="https://sonarcloud.io/project/overview?id=oscharko-dev_Keiko"><img alt="Coverage" src="https://sonarcloud.io/api/project_badges/measure?project=oscharko-dev_Keiko&metric=coverage"></a>
  <a href="https://sonarcloud.io/project/overview?id=oscharko-dev_Keiko"><img alt="Maintainability" src="https://sonarcloud.io/api/project_badges/measure?project=oscharko-dev_Keiko&metric=sqale_rating"></a>
  <a href="https://sonarcloud.io/project/overview?id=oscharko-dev_Keiko"><img alt="Security" src="https://sonarcloud.io/api/project_badges/measure?project=oscharko-dev_Keiko&metric=security_rating"></a>
</p>

<p align="center">
  <a href="https://www.oscharko.dev">Product page</a>
  ·
  <a href="#download">Download</a>
  ·
  <a href="#install-with-npm">npm</a>
  ·
  <a href="#whats-new">What's new</a>
  ·
  <a href="https://github.com/oscharko-dev/Keiko/blob/dev/CONTRIBUTING.md">Contributing</a>
  ·
  <a href="https://github.com/oscharko-dev/Keiko/blob/dev/SECURITY.md">Security policy</a>
</p>

---

Keiko turns your repository, your documents and your models into one calm place to work: chat with the models you configure, understand a codebase, generate reviewable tests, investigate bugs, and keep a memory of what was learned along the way. Everything runs on your machine, and every action stays inside the authority you grant.

## What you get

- **A workspace that understands your repository** — inspect, search and reason over real code, not snippets.
- **Your own models** — bring the endpoints you already trust; Keiko never ships or hides credentials.
- **A coding workbench** — plan and edit inside a verified sandbox, under an autonomy mode you choose. It can take an issue all the way to a pull request in one governed run.
- **Tests, investigations, verification** — reviewable outcomes with honest state: no green over a broken gateway, and every refusal names its reason.
- **Memory that learns from experience** — decisions and findings persist locally and sharpen future answers.
- **Evidence you can show an auditor** — counts, hashes and statuses; never your content.

## Download

The desktop packages include the Node.js runtime and launch Keiko without a separate Node.js installation. Coding execution also requires a supported, verified platform runtime; a bundled executable alone does not make it available.

**[Download the latest release →](https://github.com/oscharko-dev/Keiko/releases/latest)**

| Platform              | Package                                                  |
| --------------------- | -------------------------------------------------------- |
| macOS (Apple Silicon) | `keiko-macos-arm64.zip`                                  |
| macOS (Intel)         | `keiko-macos-x64.zip`                                    |
| Windows x64           | `keiko-windows-x64-setup.exe` or `keiko-windows-x64.zip` |
| Linux x64 (community) | `keiko-linux-x64.zip`                                    |

Keiko is an open-source project and does not yet buy Apple and Microsoft code-signing certificates, so macOS and Windows ask once before the first launch: on macOS **System Settings → Privacy & Security → Open Anyway**, on Windows SmartScreen **More info → Run anyway**. Every release states this plainly. Keiko then opens at `http://127.0.0.1:1983`. Windows 11 **Smart App Control** has no such per-file option and can block untrusted native files; see [Smart App Control](https://github.com/oscharko-dev/Keiko/blob/dev/docs/troubleshooting/portable-launch-setup.md#smart-app-control).

Without administrator rights on a Mac, use the [npm package](#on-a-mac-without-administrator-rights), the [standalone folder package](https://github.com/oscharko-dev/Keiko/blob/dev/docs/release/standalone-folder-package.md) or the [npm folder package](https://github.com/oscharko-dev/Keiko/blob/dev/docs/release/standalone-npm-package.md). The portable desktop package above is not for that: its setup copies Keiko to `/Applications`, which needs an administrator. A browser marks every download, and with Gatekeeper on, as macOS ships, macOS held a marked copy of the unsigned Keiko in an administrator's own desktop session, so a folder package comes from an internal file share or has its download mark removed before it is extracted ([The Download Mark](https://github.com/oscharko-dev/Keiko/blob/dev/docs/release/standalone-folder-package.md#the-download-mark)). What npm installs carries no mark.

On Windows the desktop package brings everything the Coding Workbench needs: the coding runtime, its native helpers and the `KeikoRuntimeGateway` service. The first launch sets the service up and Windows asks for approval once; nothing else needs installing, configuring or unpacking. Updates run from **Review updates** in Keiko, and the relaunched version updates the service the same way. If the approval was declined, the Coding Workbench offers **Repair**.

## Install with npm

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

### On a Mac without administrator rights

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

Connected folders do not need Git metadata or a `package.json`. Run `npx keiko init` only if you want to add optional commands to an existing Node.js project. `npx keiko start` and `npx keiko restart`, including the generated `keiko:start` project script, open an authenticated browser session at `http://127.0.0.1:1983` by default. Use `--no-open` for a headless start. `npx keiko stop` shuts it down, and `npx keiko start --port <n>` picks another port. Requires Node.js `>=26.13.1 <27`; the desktop packages bring their own runtime. On macOS (Apple Silicon or Intel) and on Windows x64, npm selects the optional coding-runtime package for the computer, and Keiko verifies its contents before use. A missing or unsupported runtime is reported as unavailable; installing Keiko does not bypass platform checks. Update an npm installation with `keiko update apply`, then `keiko restart`.

Keiko includes the Jira and GitHub connectors. To use the connectors from another local MCP
client, see the [standalone connector guide](https://github.com/oscharko-dev/Keiko/blob/dev/docs/standalone-connector-mcp.md).

## Honest limits

- The Linux package is a community tier. It keeps what it does today, but new features that depend on the operating system are built and qualified for macOS and Windows first and may not reach Linux ([ADR-0183](https://github.com/oscharko-dev/Keiko/blob/dev/docs/adr/ADR-0183-linux-desktop-community-tier.md)).
- Updating from before 1.2.0 requires manual review of custom support scripts: legacy inclusion flags, filename-based `--out` arguments and sidecar bundles are replaced by the canonical private report workflow. See the [support guide](https://github.com/oscharko-dev/Keiko/blob/dev/docs/observability/support-workspace.md).
- On macOS, Keiko runs OpenCode in its own Seatbelt profile, enforced by the operating system, in the npm package and both folder packages. It needs no administrator rights and no Docker or Podman, but it needs Git, which the Xcode Command Line Tools provide; the npm folder package is proven as a standard account in its publication run, and the portable desktop package's setup needs an administrator. A run's shell writes files only inside the folder it works in and the run's private area, and it cannot write the hooks or the configuration in the opened repository's `.git` folder; through macOS's preferences service it can still change the account's app settings. It cannot read `.env` files, SSH keys, AWS, Azure or Kubernetes credentials, the Keychain or the clipboard, and no provider key is passed to it; other credential files are out of reach only while they lie outside the opened folder. Below Full access the kernel refuses outgoing internet and local-network connections before any packet leaves; loopback, which includes the computer's own addresses, stays open, and Keiko's repository relay reads the Maven and npm repositories you configured for the run. Keiko's policy refuses `git commit`, `git push` and `gh pr create` as typed and points the model to its governed delivery tools; it checks the command text, not the kernel, so a script, an alias or low-level Git can still write local history in an opened folder. While Keiko runs, it ends every process a run started, detached ones included, when the run's runtime ends, and records it when it cannot prove that. macOS lets the shell read the start environment of the account's other programs, Keiko's own included, so a provider key should not be handed to Keiko as a variable when it starts. Each sentence, its proof and its limits: [The macOS coding boundary](https://github.com/oscharko-dev/Keiko/blob/dev/docs/coding-runtime/macos-native-boundary.md).
- Windows Coding runs as the signed-in standard user, without administrator rights and without a service: a supervisor confines each run. Keiko must be started in a signed-in desktop session. The Windows packages carry an unsigned evaluation runtime; a Windows guest has completed coding runs from the npm and the folder package, and the qualification on real Windows hardware remains open ([#4068](https://github.com/oscharko-dev/Keiko/issues/4068)). On Windows a run verifies its change with the project's own check in confined steps, each in its own AppContainer as the standard user, and needs no container runtime; Windows runs a coding task only in a new worktree of a Git repository on the Windows drive. On Windows installations that deny app containers access to the mount manager, a coding run ends before it starts; GitHub's hosted Windows Server images are one example ([#4774](https://github.com/oscharko-dev/Keiko/issues/4774)). On macOS a run verifies its change with the project's own check in its sandboxed shell and needs no container runtime.
- Model weights and inference servers are not bundled. Connect a compatible local model server, including a separately installed Gemma server, through Keiko's gateway configuration, directly or through a proxy such as LiteLLM. This release does not install MLX or certify every model and context-window configuration.
- The CLI, the UI and the SDK share one product. Surface coverage is intentionally not identical. `keiko gen-tests` and `keiko investigate` print a reviewable report but do not persist an evidence manifest.
- The UI can create a local runtime config during first-run setup. To list models, Keiko calls the gateway model list endpoint you configured — credentials stay in your local config.
- Keiko serves loopback only: `npx keiko start` and the UI validate a loopback host value, and the server always binds `127.0.0.1`. `npx keiko start --port <n>` sets the Port to bind (default: 1983).

## What's new

### What's new in 1.5.18

- **Opening Keiko on a slow first start.** When the browser takes longer than half a minute to start for the first time, Keiko still opens signed in. Before, the window opened without a session and a second `keiko start` was needed.
- **Git reads on a slow repository.** A Git status, history, branch, diff or summary read now ends after one minute in total, however many Git commands it runs. Before, each command had its own 30-second limit, so one read could take several minutes. The Files window starts a fresh status read once a stalled one is given up.
- **Dependency updates.** `ws` 8.23.2 closes two denial-of-service advisories in the WebSocket dependency; `sigstore`, `corepack`, `vite` and other dependencies move to their reviewed versions.

### What's new in 1.5.17

- **Opening Keiko on managed Windows computers.** Keiko 1.5.16 could not be opened where the browser policy blocks `file://` pages. Keiko now opens in the browser without such a page.
- **Git on a busy computer.** Pull and fetch, and reading changes, no longer stop after five seconds when the computer is slow to answer.
- **Answers in your language.** Keiko answers in the language of your question. Before, it answered in German unless you asked for another language.
- **Memory.** A fact is kept when the model adds a full stop to the end of the words it quotes. A changed number replaces the old one when it is written as a word, too. What you did or reached (“I just reached 132 points”, “I moved to Hamburg”) counts as the new state.
- **Knowledge Pods.** A question that ends with a full stop finds the same documents as without it.
- **Windows.** On computers without a system permission that the Coding runtime needs, a Coding run still cannot start. The Coding Workbench now names the cause and points to the troubleshooting page. The fix has to come from the Bun runtime that OpenCode is built on.
- **Keiko's avatar.** It greets you on the empty workspace, where it opens a new Chat, and in a new Coding Workbench.
- **Trust overview.** The documentation explains what Keiko sends where, what administrators can control, and how releases are supported and verified.

### What's new in 1.5.16

- **Documents in connected folders.** A Chat reads PDF, Word and Excel files in a connected folder, as single files and through a Knowledge Pod. A file it cannot read is named together with the reason.
- **MemoriaViva stays off until you allow it.** Keiko neither recalls nor learns until you switch on **Allow memory** in the MemoriaViva window. This now also holds for Coding, which read project memory without asking before. If you already use memory, switch it on once after the update; stored memories are kept.
- **One window for memory.** See, search, correct, pin and delete what Keiko knows. Stored answers no longer keep a copy of memory text.
- **Parallel work.** By default up to five Chats and Coding Workbenches are open at once, each with its own run.
- **Slow gateways.** Keiko keeps waiting while a connection is alive, shows a calm notice and the model's speed, and lets you cancel at any time.
- **Coding Workbench.** OpenCode 2.5.1, Knowledge Pods and MCP servers in a run, and a composer shared with Chat. A run stays in one language, and a missing model is named as the reason it cannot start.
- **GitHub in Chat.** Create and edit issues and pull requests, review with team templates, reply to threads, merge after confirmation, analyse failed checks and publish releases.
- **Repositories.** Remove a repository from Keiko without touching its files, or register a folder again after you moved it.
- **MCP servers.** Keiko sets aside only the tools it cannot use and keeps the server's other tools.
- **Security.** Keiko's browser routes require the paired browser session, and the repository relay, the read-only terminal and the voice connections check their input more strictly.

### What's new in 1.5.15

- **GitHub in Knowledge Pods.** Connect github.com, GitHub Enterprise Cloud or GitHub Enterprise Server with a token in the Knowledge Pods hub; Keiko checks the connection when you save it. A GitHub Pod names the repositories it may read. Bind it to a Chat or a Coding Workbench run and ask about pull requests: description, changed files, diffs, checks, reviews, comments and your review queue. Keiko only reads, stays inside the Pod's repositories, and says when GitHub trimmed or refused part of an answer.
- **Windows: no console windows.** Server child processes start without opening a console window.
- **Window layout kept.** Windows you placed keep their layout when the workspace is resized.
- **Security update.** DOMPurify 3.5.1.

### What's new in 1.5.14

- **Dialog headers are back in shape.** The New window and relationship dialogs show their icon, title, subtitle and close button in one row again, and the close button has its size, hover and focus ring. The rules were lost when the window launcher was removed in 1.5.13.
- **The file and folder picker works again on macOS.** On current macOS the picker opened but could not be used: its "Choose" button stayed grey and clicks selected nothing. It now comes to the front ready to use, in Knowledge Pods, the Files and Editor windows and everywhere else you browse for a file or folder.
- **Window titles stay readable.** In a narrow window the folder path gives way, not the title, so a new Files window no longer reads "F…". The zoom buttons in a window's header no longer cover the title or the window buttons when you point at them.

### What's new in 1.5.13

- **A Coding Workbench for developers.** Every shell command stands verbatim with its exit code, duration and output in one console panel, for the whole run; a failing command opens by itself. Every other tool call opens to its arguments, its result (a file change's diff) and its error. Detail that the live feed had to shed under load is read back per call instead of being lost. Thinking is one quiet line, the run status and the only working indicator sit at the composer, the composer is the one Chat uses, and an approval or review card appears directly above it.
- **A long run stays still.** A long timeline no longer twitches while you read it, and the stream keeps its end when the window shrinks.
- **The workspace canvas fills its frame.** The workspace zoom sits in the header, Files opens from the left rail directly under New chat, and the "New window" button and the zoom strip under the canvas are gone.

### What's new in 1.5.12

- **Every OpenCode 2.4.2 function in the Coding Workbench.** Images and PDFs from outside the workspace are attached by the button, by drag and drop or by paste, and the sent message names them. A subagent's launch row runs until its report arrives and shows that report. A scheduled continuation that a running task holds back waits for the run instead of failing, and a wake's run appears without a reload.
- **Document formats in Chat and the Workbench.** A model that does not read a format itself gets the file's text from Keiko's attachment reader for PDF, Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`), HTML, CSV and any UTF-8 text file. Other formats, such as OpenDocument (`.odt`) and the legacy binary `.doc`, `.xls` and `.ppt`, are refused as unsupported, and the composer names why. A PDF goes as a document only to a model that reads documents, images still need an image model, and an SVG is sent as its XML text, never drawn.
- **Approvals wait as long as you do.** A tool approval left open no longer ends after five minutes; the 60-minute decision wait applies again. Reading one file outside the workspace asks once.
- **Git delivery.** An agent's push sets upstream tracking, and a push to a plain Git remote no longer shows a stale pull request description card.

### What's new in 1.5.11

- **Commit messages that describe the change.** The Git window drafts the commit message from the staged changes alone, read together from the index, and keeps the complete patch. A draft belongs to its repository and staged revision: changing the staging or switching repositories never fills in a stale message, and text you typed yourself is kept. When a protected file such as `.env` is staged, Keiko says so and sends nothing to a model.
- **Guided MCP setup.** Settings offers guided forms for a local program and a remote server, and imports one or several servers from pasted JSON or JSONC or from a file. The whole batch is checked and shown before anything is saved, imported servers start disabled, credentials go to the encrypted vault, and an address that carries a credential in its query is refused.
- **Activated models stay active.** A model you activated is active again after a restart, without a model request. After an update, a changed connection or Deactivate, activate it once more.
- **Windows portable starts explain Smart App Control.** When a portable start fails, Keiko keeps the original reason and, where Smart App Control is on, adds that policy context and the guide link to the dialog, the console and both readmes. On Windows with Docker installed but stopped, a Coding run's automatic dependency installation runs under the Windows step backend instead of being refused.
- **Coding Workbench and Git.** Run outcomes and row states are honest, a run that ran no check settles with its reported outcome, Undo is offered only where Keiko can take the change back, and Stop, reloads and restarts during a run settle cleanly. Staging and committing large change sets is about 3.4 times faster, and the Git window refreshes outside changes and names the cause of a refused stage.

### What's new in 1.5.10

- **Windows Full access can commit.** Git for Windows converts line endings by default, and governed staging used to refuse every conversion, so each Full access run ended at the Git stage. Keiko now stages the same object Git's own `git add` stores when it can prove that it checks the verified bytes out unchanged, and still refuses mixed line breaks and every other conversion.
- **Autonomy mode can be saved again.** After another window saved a mode, or after Keiko's state started over, saving failed with a conflict. The page now reads the server's current revision and saves once more.
- **"Merke dir" is honest while Chat memory is off.** Keiko says that nothing was saved instead of confirming it, and names the missing vault when memory is on without one.
- **Coding Workbench.** A repository cloned again at the same path names its real cause with Retry, the branch choice applies to the repository the window shows, a follow-up after the model created its own task branch is accepted, a stale refusal from a previous session is dropped, and the stream keeps following after an approval or a changeset review. A commit proposal no longer shows "Waiting for approval" once Full access has executed it.
- **Git window.** A generated commit message survives "Create branch first" and a status read, Undo and Restore refresh the Changes list, and Regenerate is offered only where the server accepts it.
- **`keiko start`** refuses a state directory inside the start folder and names the reason, instead of ending in "Keiko stopped while it was starting".
- **Repairs.** Coding History rename keeps keyboard focus, editor language features no longer appear twice after a reload, a folder of your own named Recycled and files named like ntuser.notes.md stay searchable, and Windows example paths and a stranded Windows step drive letter are fixed.

### What's new in 1.5.9

- **Windows without administrator rights or Docker.** As a standard user on Windows 11, a Coding run's verification steps run confined in an AppContainer: only the run's private copy of the workspace is writable, the toolchain folders are readable and the step has no network. Credential stores, the Maven settings and whole drives are never granted. Runs end succeeded in Ask for approval, Supervised workspace and Full access, from the npm and the Standalone form, on a Windows 11 guest; the qualification on real Windows hardware remains open ([#4068](https://github.com/oscharko-dev/Keiko/issues/4068)).
- **OpenCode 2.4.2** is the one Coding runtime on macOS and Windows, with the coding runtime packages 1.1.9.
- **Chat reads a connected folder.** Chat on a connected folder can list, search and read the folder through one read-only tool, several times in one turn.
- **Search on Windows.** Large folders are indexed within bounds, locked and changing entries are skipped, CRLF files read like LF files, and globs and `.gitignore` match without regard to case.
- **The Coding Workbench shows the model's work whole.** Answers and reasoning are shown in full, tool rows say what happened, and the timeline follows steadily.
- **Repairs.** After an upgrade a stale tab offers Reload Keiko instead of failing. Files hand-offs reach Git, Git refreshes after agent edits, and a refused debug start explains itself. The startup update notice stays readable when the system forces colours. A repository search returns its correct hits where one changed file used to fail the whole search.

### What's new in 1.5.8

- **Long work finishes.** A Coding run or a Chat turn may now work up to 480 minutes and make up to 10,000 tool calls, before 120 or 60 minutes and 256 or 250 calls. Keiko runs on your own models, so only a runaway loop should reach these bounds. A model's first answer may take 15 minutes. A whole answer may take 30 minutes. A model provider that is down no longer ends a run after about 20 minutes: the run waits as long as its own duration allows, and Stop ends it earlier. Verification steps, dependency installs, approvals, and Jira and MCP reads also wait long enough for slow self-hosted models. The ADRs and the owner decisions name each value.
- **Commands run up to 30 minutes.** One command may now run 30 minutes, as long as one verification step, before 30 seconds. This covers a command in the terminal, a task run, a container run and a Coding run's governed command.
- **A shortened conversation is shown.** Sometimes older tool results reach the model only as a summary to fit its context window. The Chat answer then carries a short Keiko note with their count.
- **A failed Coding run offers an error report.** The failure card of a failed run carries the Create error report action for that run. A model call that Keiko cut at its output limit is named as such instead of as an internal error.
- **Verification without a blind reminder.** Each mode's instructions ask the model for the project's check up front. Keiko continues a run by itself only once, and only after a check ran and failed after the last code change; it names that check and its failed steps. A run that changed code without a passing check says so on its card. Keiko's own continuation turns appear as notes, not as your messages.
- **Coding Workbench tasks.** A completed or left task stays out of view after a reload. A rename or completion made in Coding History shows in the open task at once. A project that still holds Coding tasks cannot be removed. A cancelled Start keeps the composer draft, and a task opened from Coding History opens at its newest message.
- **npm repositories behind a company login.** On macOS a run's lockfile now fetches its pinned packages through Keiko's repository relay too. npm's update check stays off. A project's own `.npmrc` keeps its precedence over an inherited registry name.

### What's new in 1.5.7

- **Coding on a Mac without administrator rights or Docker.** On macOS a run changes files, runs the project's own checks in its confined shell and ends `succeeded` only when they ran and passed. It needs no administrator rights and no Docker or Podman. A standard account proves this in all three modes; in the npm package and the standalone folder package, a standard account installs, starts and stops Keiko and completes a short Workbench run. The npm folder package is qualified as a standard account in its publication run.
- **Maven and npm projects behind a company login.** On macOS a run builds and tests a Maven or npm project whose dependencies come from the password-protected repositories in your own `~/.m2/settings.xml` and `~/.npmrc`, in every mode and without an approval for the read. Keiko adds the credential outside the run; the run holds only a read-only capability that ends with it. Only the user-level files and active Maven profiles are read, each Maven repository needs a unique `id`, Gradle is not covered, and a credential written as `${env.NAME}` or `${NAME}` is read from Keiko's environment, which the run's shell can read on macOS ([repository dependencies](https://github.com/oscharko-dev/Keiko/blob/dev/docs/troubleshooting/coding-workbench-repository-dependencies.md)).
- **Missing npm dependencies.** On macOS, when the model calls Keiko's verifier for an npm project without `node_modules`, Keiko installs the dependencies from the public npm registry with install scripts off and tells the model. A Yarn or pnpm project, a mismatched lockfile, a project whose own package needs install scripts, or a source outside the public registry is refused with a closed reason.
- **Install on a Mac without an administrator.** This README shows how to unpack Node.js into your own folder and install Keiko there; the standalone and npm folder packages bring their own Node.js, and the npm folder package fetches Keiko from the registry at its first start. A copy downloaded with a browser carries the download mark; take a folder package from an internal file share or remove the mark from the archive before extracting it. The portable `Keiko.app` is not covered: its setup copies Keiko to `/Applications`.
- **A run starts on a busy Mac.** For a Git repository, reading the repository's identity before a run starts now has 20 seconds instead of 5; on a loaded Mac the start was refused before.
- **Git hooks stay out of a run's reach.** On macOS a run's shell can no longer write the hooks in an opened repository's `.git` folder, which your own next `git commit` would run outside the sandbox.
- **Starts and Windows.** A second start after a crash or a restart no longer refuses when another program now holds the old process number. On Windows the Coding Workbench no longer flashes console windows while it prepares a local task workspace.
- **Proof and limits.** The standard-account proofs run on GitHub's macOS 15 runner on Apple silicon, with a scripted model and the runtime this repository stages; the real-model runs used an administrator account. On Intel Macs installation, start and the coding-runtime package are checked, not a coding run. On Windows a run still verifies its change only with Docker or Podman, and the repository relay and the dependency installation do not apply there yet. Each statement and its limits: [The macOS coding boundary](https://github.com/oscharko-dev/Keiko/blob/dev/docs/coding-runtime/macos-native-boundary.md) and [macOS delivery forms without administrator rights](https://github.com/oscharko-dev/Keiko/blob/dev/docs/qa/macos-delivery-forms-standard-account.md).

### What's new in 1.5.1

- **Chat and browser connection.** Chat opens while saved gateway models settle. Late responses preserve the newest selection, and reconnecting keeps the draft.
- **Windows Git and Editor.** Git discovery handles the Windows user environment. Fetch and Pull show the resulting branch counts. File-list refresh and Windows Editor history are more reliable.
- **Jira Pods and Skills.** Jira displays the actual approval card and downloadable reports. Recent reports remain downloadable after restart. A verified Jira Pod enables editable Epic, Issue and Bug examples in Skills.
- **Local state.** UI schema 79 adds bounded Jira report downloads and preserves existing Chats. Keep a matching pre-update backup if you may need to downgrade.

### What's new in 1.5.0

- **More complete Jira workflows.** Jira Pods support project planning and collaboration, readable structure templates, governed batch drafts and reports. Sub-task checks resolve Jira's localized parent field, and delayed Chat responses preserve the access mode you selected.
- **Memory follows your decisions.** Clear requests to remember or forget act immediately. Keiko learns routine private facts from new conversations, replaces corrected facts and maintains a standing profile; older messages are not automatically enrolled for retrospective learning.
- **More reliable document and conversation work.** Document parsers preserve requirement inventories, managed MCP retrieval can ground Jira drafts, and Chat keeps context across longer conversations and restarts.
- **Updated coding runtime.** The Coding Workbench uses OpenCode 2.2.5, with fixes for build tools, corporate certificates and reopening Coding History tasks. Platform availability still depends on the installed, verified native runtime.
- **Node 26 LTS.** npm installations require Node.js 26.13.1 or newer in the 26.x line and npm 11.20.0 or newer in the 11.x line. Desktop packages include their own runtime.

This runtime transition requires a manual update review. Upgrade a host Node installation before installing 1.5.0 through npm. Back up local state and retain its private keys before replacing the application. UI, Memory Vault and Knowledge databases migrate automatically; restoring an older application requires the corresponding pre-update state backup. The existing updater-bootstrap requirement for 1.2.6 and earlier still applies.

### What's new in 1.4.0

- **Jira requirements work in Chat.** Chat reads and writes every field Jira offers for a project, including custom fields of installed apps. When Jira refuses a value, you see Jira's own message.
- **Structure rules.** A project lead sets a template for Epics, Tasks and Bugs on the Jira Pod. Keiko checks it on create, edit and transition, and a write that breaks it never reaches Jira.
- **Backlog drafts you review once.** A draft opens as one readable approval. Deselect what you do not want; running it again creates nothing twice.
- **Traceable requirements.** Keiko reads requirements from Word, Excel, PowerPoint, PDF and text documents in a Knowledge Pod with stable identifiers, traces them to Jira, finds gaps and shows what a new document version changes.
- **Project reports.** Reports count deviations straight from Jira, show them on a card the model's wording cannot change, and export as Markdown or CSV.
- **Longer Jira turns.** A turn follows the accepted authority budget instead of fixed limits, and a turn that ends early lists exactly what it already did.

Answers depend on the model you connect: a model may skip a tool or leave items out, so check long lists against the card or the source. Updating from 1.3.5 needs no action, and your Chats carry over unchanged.

### What's new in 1.3.5

- **The Coding Workbench is ready when your model is.** The Workbench judges the model you picked, so a ready model no longer waits behind "Keiko is still checking the model source" because another model is busy or down.
- **Coding runs use your installed Git.** On a managed Mac without administrator rights, runs use the Git your IT provides instead of failing with "Model source unavailable"; Keiko installs nothing.
- **No probing in the background.** Each model is checked once when Keiko starts. Opening the Workbench or a model list, choosing a model or reloading the page checks it again; nothing keeps a busy single-slot model occupied on a timer.
- **Clearer model state.** A model that has not answered its tool-calling check yet is reported as unverified, not as unable to call tools.
- **Corporate TLS.** Keiko remembers which gateway needs your configured CA bundle, so later calls skip a failing handshake. Rerank, discovery and embedding calls now appear in the Activity Log.

Updating from 1.3.4 needs no action, and your tasks and Coding History carry over unchanged.

### What's new in 1.3.4

- **More resilient Chat continuity.** Private checkpoints survive restarts independently of audit logging, and indexed original messages help recover older identifiers and conversation details. Long-term quality across repeated compactions remains under qualification.
- **Governed Coding delivery.** Create a task branch, open a draft PR without an issue and select a Jira Pod for a run. Native commits, readiness after runs and stopped-run tool history are more reliable; protected integration still requires its checks.
- **Shipped dependency fixes.** Reviewed glob and minimatch updates address the shipped advisories.

Chat's local database upgrades automatically and retains original messages. Back up state before downgrading; older versions may refuse the upgraded database. Existing updater-bootstrap requirements for 1.2.6 and earlier remain in effect.

### What's new in 1.3.2

- **Live feeds no longer stop on a long message.** Chat answers, task timelines and the other live feeds used to close when a single update was large. They now wait for your browser to catch up, and only a browser that reads nothing for 30 seconds is disconnected.
- **Bigger code changes fit in one task.** The Coding Workbench accepts changes of up to 8 MiB per changeset and 64 MiB per run, and the model is told the same limits.
- **Large Git diffs open.** A diff above the size limit now opens as a shortened view instead of failing with an error. The diff of your own repository keeps unusual sections readable, while keys, tokens and other secrets stay masked.
- **A busy local model stays available.** A local model that is still answering another request, such as a single-slot server, can be picked in the Coding Workbench instead of showing as not ready.
- **Steadier coding runs.** A model answer that stops in the middle of a tool call is repaired once, runs left over from an interrupted session are cleaned up when Keiko starts, and the task timeline follows the newest entry and tells you when it reconnects. `keiko start` also tells you when Keiko already runs on another port.
- **More secrets removed.** Credentials shaped like a JSON Web Token are masked wherever Keiko removes credentials, and the bundled search tool runs only after its checksum has been verified.

Updating from 1.3.0 or 1.3.1 needs no action, and your tasks and Coding History carry over unchanged.

An installation on 1.2.6 or earlier must run the verified updater bootstrap once before automatic updates. Back up local state and preserve private keys during that step; the [repair evidence](https://github.com/oscharko-dev/Keiko/blob/dev/docs/qa/portable-updater-repair-4055.md) describes it.

### What's new in 1.3.1

- **Long coding runs stay connected.** The task timeline keeps updating during a long run, reconnects on its own after a brief drop, and a quiet stretch while the model thinks no longer signs your browser window out.
- **Clear reasons instead of bare failures.** A failed step in the timeline says why, for example which exit code a command returned. In Full access on macOS, when Keiko cannot prepare a project's dependencies for its isolated check, the model is pointed to the project's own checks and the Activity Log names the reason.
- **Editor and Git-change Chat work again.** Go to definition, find references, rename and the other code navigation commands answer again, and a Chat about a Git change can connect, send and apply proposals.
- **Coding answers arrive as the model wrote them.** The Coding Workbench no longer replaces parts of the agent's answer, such as a quoted change, with `[REDACTED]`. Credentials and private keys are still removed. A command that returned a non-zero exit code, such as a test run that reproduces a defect, now shows its exit code instead of a red Failed.
- **Keep authorized document details in Chat.** When every configured model is one you trust with your documents, start Keiko with `KEIKO_CONTENT_REDACTION=off` and Chat keeps details such as phone numbers, account numbers and configuration values instead of masking them. Credentials and private keys are still removed, and without the setting nothing changes. See [the operator guide](https://github.com/oscharko-dev/Keiko/blob/dev/docs/troubleshooting/chat-content-redaction.md).

Updating from 1.2.7 or 1.3.0 needs no action, and your tasks and Coding History carry over unchanged.

An installation on 1.2.6 or earlier must run the verified updater bootstrap once before automatic updates. Back up local state and preserve private keys during that step; the [repair evidence](https://github.com/oscharko-dev/Keiko/blob/dev/docs/qa/portable-updater-repair-4055.md) describes it.

### What's new in 1.3.0

- **A stronger coding engine, still under your control.** On macOS the Coding Workbench now runs the original OpenCode 2.1.4 engine with its own tools for searching, reading, editing and running checks. Keiko's three modes — Ask for approval, Supervised workspace and Full access — still decide what it may do, and models are reached only through your configured gateway.
- **Work the way you think.** Plan first or build right away, undo the latest turn, queue follow-up messages, and read formulas and diagrams directly in the task timeline.
- **Pick up where you left off.** Continue or branch off a finished task, export it as JSON or Markdown, or import a saved task into Coding History. Secrets in imported text are masked before it is stored.
- **Honest status.** Without a network, web lookups and remote skills end promptly with a clear message instead of waiting. The Workbench shows which coding engine is installed and the latest Keiko release.

Your tasks and Coding History carry over unchanged; the first new run of an earlier task starts a fresh engine session with that task's history as context. The macOS desktop packages and npm installations include the new engine. On Linux the Workbench keeps Keiko's own coding tools, and Windows Coding remains unavailable (see Honest limits).

### What's new in 1.2.6

- **Portable updates on macOS.** Application lifecycle and update restart no longer depend on Apple Developer membership or Endpoint Security activation. Keiko release signatures continue to authenticate update artifacts.
- **Consecutive updates and workspace continuity.** Native cleanup finishes before startup reports ready, completed sessions release their ownership, and restart retains the selected workspace and existing state. This patch adds no database schema migration.
- **Future release metadata.** Signed manifests carry future release impacts, and archives declare measured expanded sizes. Invalid, altered or oversized inputs remain refused.

Already published 1.2.5 installations need the verified updater bootstrap before automatic updates.
Back up local state and preserve private keys during that repair. The [repair evidence](https://github.com/oscharko-dev/Keiko/blob/dev/docs/qa/portable-updater-repair-4055.md)
distinguishes local bootstrap and fixture qualification from the live public-release SSD test,
which remains pending deployment. Installed Windows and Linux cross-version qualification is not
claimed by the macOS repair.

### What's new in 1.2.5

- **Chat and connected Files.** Source transitions hold or cancel generation until the selected scope is acknowledged. Reconnection and shared conversation creation preserve request ownership and avoid replaying accepted sends.
- **Browser access and private drafts.** Approve another browser explicitly, optionally remember its access with expiration, and revoke it through the existing session controls. Draft acknowledgements remain bound to their originating conversation and revision.
- **Updater status and recovery.** Setup requirements are distinguished from an available newer version. Native handoff, cancellation and recovery retain bounded process and installation ownership checks.
- **Source fidelity and privacy.** Recursive evidence collection retains certified source relationships within existing grants. Credential redaction preserves supported code syntax, and copying an answer preserves its code formatting. Patched Vite tooling and private native-host MCP build inputs address newly reviewed security advisories.

Repository skill examples for import into Chat cover [Java/Spring Boot](scripts/testing/chat-skills-lab/skills/java-spring-unit-tests.md)
and [React/MUI/Vitest](scripts/testing/chat-skills-lab/skills/react-mui-vitest-tests.md).
These compact instructions remain model-agnostic and reviewable. Repeatable generated-test benefit,
installed update cycles, SSD continuity and complete browser/retrieval acceptance remain in
[follow-up #4051](https://github.com/oscharko-dev/Keiko/issues/4051); this release does not certify them.
The local UI store advances from V44 to V46 for browser approvals and shared Chat creation intents.
Back up local state before upgrading; older binaries cannot read the newer schema. Existing manual
update eligibility remains unchanged.

### What's new in 1.2.4

- **Slow-gateway resilience.** Chat waits through extended response-start silence within bounded gateway deadlines, preserves unchanged drafts after cancellation and avoids duplicate conversations during model-catalog refresh.
- **Clearer connected sources.** The compact Sources header follows acknowledged Files navigation without OK or Keep folder confirmations. Completed conversation history remains intact. A source snapshot invalidated while a window loads is refreshed before that window becomes ready.
- **More relevant repository evidence.** Search improves compound-term and related-source selection, retains explicitly requested files, and excludes incidental lockfiles while preserving dependency-version evidence. Cooperative indexing keeps existing authority and resource limits.
- **Windows host containment.** OpenCode metadata and home resolution stay inside private host state; original host and dependency-consumer compatibility tests cover the supported integration.

The [Java/Spring Boot skill](scripts/testing/chat-skills-lab/skills/java-spring-unit-tests.md) and
[React/MUI/Vitest skill](scripts/testing/chat-skills-lab/skills/react-mui-vitest-tests.md) are editable
candidates for review. Immediate client cancellation before source acknowledgement, complete
multi-source compaction qualification and repeated generated-test quality remain tracked in
[follow-up #4040](https://github.com/oscharko-dev/Keiko/issues/4040). This release does not claim
complete Gemma qualification.

### What's new in 1.2.3

- **Reliable dictation through LiteLLM.** Browser recordings are normalized to mono PCM16 WAV for compatible Whisper deployments. Click the microphone to record, follow the subtle input waveform, and click the same control to stop. The transcript is inserted directly into your editable draft; it is never sent automatically.
- **Skills and drafts that recover correctly.** The Skills dialog refreshes when the normal launcher session becomes available. Private Chat drafts survive reload and restart; simultaneous edits require an explicit choice. Deleted selected skills stop the turn rather than silently sending without the chosen instructions.
- **Better source fidelity.** Generated skill references must match the actual admitted source. History recovery after compaction retains complementary relevant sections, and maximized Chat windows fit the current tab's viewport.

The local UI store advances to schema V44 for private drafts. Keep a backup before changing versions; older binaries cannot read the newer schema. Existing manual-update eligibility and platform qualification limits remain unchanged.

### Previous additions in 1.2.2

- **Private skills in Chat.** Open **Skills** beside the Composer, upload a Markdown file and select it for that chat. The active skill is visible beside the context meter. Preview, replace, download or delete a skill in the same dialog; uploading alone does not activate it.
- **Instructions that survive compaction.** The complete selected revision counts toward the context budget and remains intact when conversation history is summarized. If it cannot fit or its revision is unavailable, Chat explains the correction instead of silently dropping it.
- **Create a skill from a concept.** Paste text or select a document, prepare a draft through your configured gateway, review and edit it, then explicitly save or download it. A repository is not required. Skills remain local and grant no additional execution or network permissions.

See the [private Chat skills guide](https://github.com/oscharko-dev/Keiko/blob/dev/docs/prompt-enhancer/user-guide.md#private-markdown-skills-in-chat) for import limits, selection, privacy and context handling. OpenCode/Coding Workbench skill integration is separate work; this release adds skills to Keiko Chat.

### Previous improvements in 1.2.1

- **More relevant source evidence.** Connected-folder questions retain named files and relevant implementation bodies more reliably within the existing read, token and time budgets. Physical source ranges and the evidence actually sent to the model stay aligned.
- **Reliable startup and edits.** Configured gateways and selected models survive normal project startup, readiness refreshes automatically, and governed file edits preserve ordinary text exactly. Coding completion requires fresh verification after the final edit.
- **Workbench progress and recovery.** Compatible self-hosted models stream answers and reasoning, with bounded repair of empty answers and visible recovery from temporary gateway outages. New runs default to 120 minutes; operators can lower this through `KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES`. (The prompt-token allowance of that release was later removed: Keiko does not cap prompt tokens. The duration default was later raised to its 480-minute maximum.)

The original long-context Gemma question still fails complete answer and validated-citation qualification even when the relevant implementation is present in the model's evidence. This release improves source selection and reliability; it does not establish complete Gemma qualification or standalone OpenCode parity. Existing Windows Coding and manual-update limitations above remain in force.

### What's in 1.2

1.2 brings the integrated changes since 1.1.13 to everyday chat, connected folders and support:

- **Model-aware context.** Chat uses the selected model's available gateway metadata for context and output limits. Context displays distinguish estimates from provider-reported usage, and compaction keeps conversation history within its budget.
- **Recursive source search.** Connected Git repositories and ordinary folders are searched through subfolders for eligible text files up to and including 2 MiB, with cancellation and workspace boundaries preserved. Unavailable subfolders do not discard directly readable declared manifests; incomplete coverage stays visible. Source links retain the correct folder and file identity, and coverage indicators distinguish files examined from excerpts used in the answer. Chat can draft test examples from freshly read, budgeted folder evidence and return the code for copying.
- **A report at the error.** Download a private support report directly from an error message. The report carries bounded diagnostic evidence and can be validated offline; Keiko does not send it automatically. When server evidence is unavailable, the browser can retain available client failure facts in a limited report.
- **Reliable workspace navigation.** Files and the ordinary Editor retain their selected roots through navigation and recovery. Reloaded file connections retain one copy of each selected folder. The ordinary Editor remains a manual file editor; agent actions belong to the separate Coding Workbench. Windows Git checkout binding uses canonical paths.
- **Clearer outcomes under failure.** Model retries, stream completion, cancellation and support-report delivery preserve their failure evidence and release owned resources. A failed or superseded operation cannot silently claim the result of a newer action.

See the [release notes and changelog](https://github.com/oscharko-dev/Keiko/releases) for the full change list, compatibility guidance and release-specific qualification limits.

### What's in 1.1

1.1 folds every reviewed customer-facing change since 1.0.5 into one minor bump. The published surface is unchanged from 1.0 — nothing was added, removed or renamed — so `1.x` remains the supported line under the same promise.

- The activity log is now a strict machine-reconstruction contract: every record is validated against a versioned registry, support exports refuse unsafe filesystem targets and never silently overwrite, and support analysis explicitly classifies legacy, corrupt, truncated or incomplete evidence.
- The Coding Workbench moves to OpenCode 2 and keeps per-conversation task history so a run's steps stay visible across restarts.
- Voice conversations with the Digital Twin are turn-based, with a simpler audio setup.
- The stable-release workflow gained an owner-authorized button and automatic publication after its prerequisites pass. The current workflow requires the chosen version and reviewed release metadata to land through a protected pull request before that button is pressed; it does not prepare a version bump itself.
- Chat and workbench polish: the Chat History **New** button no longer flashes enabled during load, and the workbench composer chip row is removed.

### What's in 1.0

1.0 is the first stable major. The published surface is unchanged from 0.3.17 — nothing was added, removed or renamed — so what changes is the promise around it: **`1.x` is the supported line, and a breaking change to it requires a new major release.**

- Updates are production-ready on Windows, macOS and Linux, and a failed update preserves the complete current install.
- The Coding Workbench takes an issue to a pull request in one governed run, and an approved changeset edit now lands instead of expiring beneath the decision.
- Linux x64 joins macOS and Windows as a downloadable package, with its coding runtime shipping qualified and generated code reaching the network only through the gateway boundary.
- Windows installs through a native bootstrap, with the setup executable's digest bound into the published manifest.
- Every Git outcome can be reconstructed from the activity log alone.
- Grounded retrieval is bounded on large workspaces, and local knowledge retrieval runs on a fast approximate-nearest-neighbour index.
- Security: Next.js 16.3.3 closes two critical advisories.

## Principles

- **Human-controlled by design.** You select the task, the autonomy mode and the authority envelope; hard limits fail closed.
- **Local-first.** Your repositories, memory and evidence live on your machine, and Keiko serves loopback only.
- **Evidence over trust.** Manifests and audit exports carry counts, scopes and hashes — never raw content.
- **Honest state.** No silent failure, no green over broken.

## Learn more

- [oscharko.dev](https://www.oscharko.dev) — the product page
- [Release notes and changelog](https://github.com/oscharko-dev/Keiko/releases) — published changes and compatibility guidance
- [Documentation](https://github.com/oscharko-dev/Keiko/tree/dev/docs) — architecture decisions, design system, troubleshooting
- [Operator runbook](https://github.com/oscharko-dev/Keiko/blob/dev/docs/ui-runbook.md) — the full operator reference
- [Contributing](https://github.com/oscharko-dev/Keiko/blob/dev/CONTRIBUTING.md) — the quality bar and how changes land
- [Security policy](https://github.com/oscharko-dev/Keiko/blob/dev/SECURITY.md) — reporting and boundaries
- [Trust overview](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/README.md) — what leaves your machine, administrator controls and release verification
- [Report a finding](https://github.com/oscharko-dev/Keiko/blob/dev/docs/user-finding-report.md) — structured, account-free intake

## License

[Apache 2.0](https://github.com/oscharko-dev/Keiko/blob/dev/LICENSE) — © Oliver Scharkowski
