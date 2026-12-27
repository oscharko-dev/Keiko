# Upgrade lab

Issue [#4956](https://github.com/oscharko-dev/Keiko/issues/4956), epic
[#4953](https://github.com/oscharko-dev/Keiko/issues/4953). The upgrade lab proves that a person's
data survives the step from an older published Keiko version to a newer one. It seeds data through
the old version's interface, stops the old version, starts the new version on the same folder and
checks every item by reading it and by using it. It touches neither the person's own Keiko folder
nor the network beyond the npm download of the versions under test. It has been run on Windows; the
code has macOS and Linux paths, but no run there has been recorded yet.

## In one command

```bash
npm run build                    # the CLI and the checkout's pairing helpers
npm run prepare:bin              # the CLI's entry point, packed with --to checkout
npm run build:ui                 # the UI, packed with --to checkout
npx playwright install chromium  # the browser the lab drives
npm run lab:upgrade -- --from 1.5.15 --from 1.6.0 --from 1.7.2 --to checkout --out <folder>
npm run lab:upgrade -- --from 1.6.0 --to 1.7.2 --out <folder>  # two published versions
npm run lab:upgrade -- --from 1.7.2 --to keiko-1.8.0.tgz --out <folder>
```

- `--from` names a published version or a package file; repeat it for several start versions,
  each a different one. `checkout` is no start version.
- `--to` names a published version, a package file or `checkout` (this checkout, packed and
  installed like a release). The result names it by its commit, so it must be built from
  that commit. After every `git pull`, run `npm install` and the three build commands above, in this
  order. The lab compares file times and refuses the checkout (`prepare`) when an output is missing
  or older than what it is made from. `<out>/bench-error.log` names it, the newer input if there is
  one, and the commands to run. The outputs are:
  - the installed packages, made from `package-lock.json`;
  - the entry files of `dist/` and of every shipped package's `dist/`, made from their sources,
    manifests, compiler configuration and build script, and from the installed packages;
  - the UI, made from its sources, configuration and build scripts, the design system, the installed
    packages and those built packages. `typecheck`, `lint` and `npm test` build the packages again,
    so run `npm run build:ui` after them.

  A checkout whose packages were never built fails before that comparison, because the lab loads
  some of them itself. File times do not show everything: a build keeps the output of a source that
  was deleted, build outputs copied in from elsewhere can look new (`npm run clean` before the build
  removes both), and a source changed while its build runs can be missing from it. A build that was
  interrupted can also leave a broken file beside entry files that look new. After an interrupted
  build, also one that `typecheck`, `lint` or `npm test` started, run the three build commands
  again.

- `--out` is the output folder, by default `.keiko-lab/upgrade/` (ignored by git). The folder must
  not lie below a folder Keiko refuses as a repository location (`.claude`, `.keiko`, `.git`,
  `node_modules` and the other names in `@oscharko-dev/keiko-contracts/sensitive-path-patterns`):
  the lab's own sample repository lives there, so the lab refuses such a folder before it starts. A
  git worktree below `.claude/worktrees/` therefore passes `--out` outside it.
- `--no-negative-control` skips the planted damage. Such a run is quicker for working on the lab,
  but it cannot prove that the lab sees a loss, so it never counts: it ends with exit 2
  (`negative-control-skipped`) whatever it found.
- `--to` must be another argument than every `--from` (a usage error otherwise). Once installed,
  its version must be one an adapter can verify (1.7.0 up to, not including, 2.0.0), and no start
  version may be newer than it (`unsupported-target`). A package file of the same version as a
  start version is accepted: it is another build.
- The output folder must not lie inside one of your own Keiko folders, also not through a link on
  the way, and only one run may use it at a time: a run marks it with
  `.keiko-lab-upgrade-lab-running` and removes the mark at its end, including after normal interrupt
  cleanup. The mark is a directory published with its owner already inside. A run can reclaim a
  mark once its owner has exited. A live or reused process number, an old PID file, or an invalid
  mark makes the lab refuse the folder (`output-folder`). Choose a fresh output folder, or remove
  the old mark after verifying that no run uses the folder.

Close your own Keiko before a run. The lab lists your Keiko folders before and after the run, and a
Keiko that writes to them meanwhile fails the run (exit 2), although the lab did not touch them.

Versions are installed with `scripts/testing/release-lab/prepare-artifact.mjs` (no install scripts)
into `<out>/artifacts/<version>`. A published version that is already installed there is used
again; a package file and the checkout are installed fresh on every run. The result names each
build: a published version by its version, a package file by the SHA-256 of its bytes, the checkout
by its commit and whether its working tree had changes.

## What a run does

For every start version the lab runs these scenarios. Every start of one scenario uses the same
port and the same browser profile, for the old and for the new version alike. Each port is picked
right before the first start that uses it; between starts it is not held, and a port another
process took meanwhile ends the run as `port-left`.

| Scenario        | Steps                                                                                    |
| --------------- | ---------------------------------------------------------------------------------------- |
| `clean`         | old: seed, clean stop, snapshot of data folder and profile; new: verify, clean stop      |
| `second-start`  | new again on the same data: verify what the first new start left, including its new turn |
| `damage/<kind>` | restore the snapshot, plant one damage, new: verify (the negative control, below)        |
| `unclean`       | a second sandbox: old: seed, killed; new: verify, clean stop                             |

The lab starts `keiko ui` with `--experimental-sqlite`. A clean stop writes the pid-bound
`ui.shutdown` request that `keiko stop` writes, and an unclean stop terminates the owned process.
Both stops wait for the server to exit and its port to become free. A clean stop also requires
server exit code 0.

On macOS and Linux, a supervisor starts each server in its own session and process group. The
supervisor signals its own group when the server exits or the lab disconnects, so children that
remain in that group are stopped even after the server exits. The supervisor still owns the
group when it sends the signal. Children that create their own process group are outside this
cleanup. On Windows, the lab uses `taskkill /T /F` for a forced stop while it still owns the
direct child, and makes no orphan sweep after observing the server exit.

### The checks

| Check              | Seeded in the old version                                       | Read in the new version                         | Used in the new version                                                         |
| ------------------ | --------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------- |
| `model-connection` | gateway set up and the chat model activated                     | connected, model, active, uses tools            | a fresh chat gets an answer                                                     |
| `settings-server`  | editor font size and tab size (stored by the server)            | both values and their source (`user`)           | a changed tab size is read back from a reopened window                          |
| `settings-browser` | workspace grid strength and light theme (stored by the browser) | theme and grid strength                         | the page applies the stored theme                                               |
| `chat`             | a chat with an attachment and three answered turns              | every turn's text and status, from Chat History | the chat continues with an answered turn that sends the attachment to the model |
| `repository`       | a local git repository added in the Git window                  | name, branch and head commit                    | its file opens in Files and shows its content                                   |
| `knowledge-pod`    | a Knowledge Pod with three documents, indexed                   | name and the number of documents ready          | a question in its chat gets an answer whose evidence counts three references    |

Right after the seed, the lab reads every item in the old version and checks that it shows what
was seeded; a record that does not is a failed seed (exit 2), never a later loss. The browser-stored
settings must also survive a reload of the old version's page first, so a value the old version
never stored is a failed seed too.

The chat attachment is proven by use, because a reopened chat does not show it. The fixture file
holds the marker `UPGRADE_LAB_ATTACHMENT_7F3A`, and the model front counts the chat requests whose
body carries it. The seed fails unless the first turn sends the attachment and a later turn sends
the stored attachment again; in the new version the chat is `unusable` unless its continued turn
sends it too. It is also `unusable` when the continued chat no longer shows every earlier turn as it
was; a later start is then still held to the old record.

A check is `kept` when the new version shows the same record the old one showed and the item still
works. Otherwise it is `lost`, with the part that failed: `missing` (the new version does not show
the item, for example a chat absent from Chat History after its wait, or a repository the Git
window neither lists nor opens from its Recent list when it shows its connect panel), `changed`
(the record differs, for example a chat that opens without its messages, a history without commits
or a Pod that never settles) or `unusable` (the record is the same, the use failed). A read that
throws (a window that does not open, a page that crashed), or a use whose page closed or crashed,
is `unreadable`: the lab could not look, so it proves nothing, and the run does not count (exit 2).
A function the start version does not have is `not-applicable`, with the reason.

The model connection follows owner decision ADR-0171 D2: a restored model is active without any new
model request. The lab counts the model readiness checks (the requests that offer the readiness
tool) from the new start up to the lab's own reactivation, or to the end of its checks when there is
none, and every other chat request from the new start up to the lab's first use or reactivation;
any such request loses `model-connection` with the reason `model-asked-again`. A model that is
no longer active is activated again, as a person would, and the check records
`recovery: activated-again` (or `recovery: failed` when that does not work either). That is a
repair: the check stays `lost`, and the later checks of the same start run with the repaired model,
so they say nothing about the activation itself. A new version that lost its gateway shows the
gateway setup instead of the workspace's rail, so the model connection cannot be read: when the lab
then sees the setup, `model-connection` is `lost` (`missing`), and the lab
sets the gateway up again with the seeded values and activates the model, with
`recovery: set-up-again` (or `failed`), so the other items can still be read.

A use that fails after it may have written, for example a turn that was sent but never answered,
can leave its item changed for the second start. A `second-start` loss right after an `unusable`
of the same check in `clean` is a consequence of that first loss, not a second defect.

### The negative control

For each kind of check the lab restores the clean snapshot, plants one damage with the old
version's store layout and lets the new version verify:

| Damage             | What is removed                            |
| ------------------ | ------------------------------------------ |
| `chat`             | the seeded chat (and with it its messages) |
| `settings-server`  | the stored editor settings                 |
| `settings-browser` | the browser profile's local storage        |
| `model-connection` | the stored model activation                |
| `repository`       | the seeded repository's project entries    |
| `knowledge-pod`    | one of the Pod's three documents           |

The snapshot holds the data folder and the browser profile, never the work folder: Keiko binds a
connected repository to its folder's object identity, and a copied folder is another folder that
Keiko rightly treats as no longer connected. The snapshot keeps the access lists of Keiko's
owner-private files: on Windows a plain copy would inherit the folder's list, and the new version
would refuse its own model activation after a restore (`OwnerPrivateFileRefused`).

A case is `red-at-the-right-place` when its own check shows a readable loss and every other check
that was not already lost in the clean scenario has the status it had there. An unreadable check
cannot prove that the damage was seen. A check that was lost in the clean scenario says nothing
about where this damage landed, so the case does not compare it. Its loss is still reported.
`already-lost` (the case's own check was lost in the clean scenario already) and `not-applicable`
(also every kind the start version's adapter lists in `missing`: the lab plants no damage there) are
reported as they are. An `already-lost` case still compares the other checks. `wrong` (the damage
went unseen, or a second check changed that was not already lost) means the lab is broken: the run does not count (exit 2), also when other cases of the same
start version were seen at their place.

## Reading the result

`<out>/result.json` and `<out>/summary.md` are body-free: versions, adapters, scenarios, check
statuses and parts, digests of the records (never the records), stop exit codes, how the page was
paired, the negative control's outcomes, the real-folder guard and the lab's source digest.
`verdictDigest` covers everything except durations and the `volatile` section (refused outbound
requests, blocked browser requests), so two runs of the same versions give the same digest. A
package file counts as the same only at the same path: its label holds a digest of that path. A
start version whose later step failed still reports every scenario and damage case it verified, and
their losses. That includes the start that failed only while its browser closed or its server
stopped: its checks are kept, but it has no entry in `starts`.

| Exit | Meaning                                                                                                                                                                                                                                                                          |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | every item kept                                                                                                                                                                                                                                                                  |
| 1    | an item was lost: `losses` lists version, scenario, check and part                                                                                                                                                                                                               |
| 2    | the lab failed (install, start, pairing, stop, seed, negative control missing or skipped, unreadable check, real folder touched or not read whole, a Keiko server or lab service still running after the run, unknown version range, unsupported target): the run does not count |

One reason is reported, in this order: a real Keiko folder that changed (`real-folder-touched`) or
could not be listed or read whole (`real-folder-unlisted`) voids every other verdict; then the first
failure of the run; then an unreadable check; then a missing, skipped or wrong negative control.
Every failure that is not the reported one is still written to `<out>/bench-error.log`.

A new version that does not start, answer or pair on the old data ends with exit 2 under its own
reason, `target-start`; one that crashes on its way down (a clean stop with an exit code other than
zero) ends as `target-stop`. Either can be the upgrade defect itself, for example a migration that
throws: read the server log before you call it a lab fault, and never retry it away. A new version
that loses data and also ends as `target-stop` shows both: exit 2 and the losses it had before the
stop. A port another
process holds before a start is `port-left`, a lab fault. A model mock that stops during any start,
old or new, is `service-lost`: every model use after it would fail and read as a loss, so checks
made after the mock stopped are not reported. Once the
result is written the lab ends its process, at the latest a few seconds later, so a lab service that
did not stop cannot keep it running. An interrupted run (Ctrl+C, a closed terminal or console, or
SIGTERM on macOS and Linux) cancels any current install and stops the running Keiko and model
mock processes and the proxy. The lab starts no further installs or servers and exits with code 2
without writing `result.json`. The same process ownership rules apply to the async installer and
its npm subprocesses. The installer also retains its 30-minute time limit. A second Ctrl+C ends
the lab at once after requesting cancellation.

A usage error or an output folder the lab refuses ends with exit 2 and reports the error on the
console. A prior `result.json` can still show exit code 0 after a usage error.

For a person, and never in the result: `<out>/bench-error.log` (the error of a failed run; a new run
in the same folder first removes the earlier `result.json`, `summary.md` and `bench-error.log`) and
the sandboxes themselves. Each sandbox keeps its logs in `logs/`:
`<out>/sandboxes/<version>-clean/` for the clean start, the second start and every damage case, and
`<out>/sandboxes/<version>-unclean/` for the unclean stop. Both hold the server log,
`verify-<start>.log` with every read or use that threw and every lost check,
`verify-<start>-<check>.png`, the page when a check was lost,
`verify-<start>-model-connection-before-recovery.png`, the page before the lab repaired a lost
model connection, `failure.png`, the page when a step
failed, and `failure.log`, every cleanup step after a failure that did not work.

## Isolation

- Every Keiko and git process gets a fresh home, data, temp and browser profile folder inside the
  sandbox, an environment built from scratch (only system variables such as `PATH` pass through)
  and `KEIKO_OS_KEYCHAIN=off`. Chromium (through Playwright) and the PowerShell that copies access
  lists on Windows inherit the lab process's environment; neither is given a Keiko folder. The
  install step (`prepare-artifact.mjs`) inherits it too: its npm reads your own npm configuration,
  and it is the only step that reaches the network.
- Outbound traffic goes to a closed proxy that refuses and counts every attempt. It sees only
  clients that honour the proxy settings: Chromium does, for everything that leaves loopback, so
  requests of a service worker or a WebSocket meet it too, and the page's own requests also pass a
  filter that lets only loopback, `data:` and `blob:` through. A Keiko client that ignores
  `HTTPS_PROXY` would not be counted. The model is the e2e model mock behind a small front that
  adds the model list and the tool-calling probe the gateway setup needs, answers only requests
  that carry the seeded gateway token, and counts the requests that carry the attachment marker.
- The operating system's file dialog is answered with the lab's own files, as the e2e suites do;
  everything after the pick is the product's own path.
- The lab lists the person's own Keiko folders (the standard places, `~/.local/state/keiko`,
  `/Applications/Keiko.app` on macOS and any absolute `KEIKO_STATE_DIR`, `KEIKO_UI_DATA_DIR` or
  `KEIKO_MEMORY_DIR`) before and after the run; a change fails the run (`real-folder-touched`). A
  guarded root that is a link is listed where it points. The lab records nested links and
  junctions without following them and marks the listing incomplete, since changes behind them
  cannot be ruled out. The lab bounds directory enumeration at 200,000 entries, including entries
  that disappear before inspection. An unreadable entry or an exhausted listing bound also makes
  the listing incomplete. In each of these cases, `unchanged` is `null` and the run fails with
  `real-folder-unlisted`.
- On Windows a child process takes `HOMEDRIVE` and `HOMEPATH` from its parent when its environment
  lacks them; the sandbox sets both to its own home folder.

## Version ranges

`scripts/testing/upgrade-lab/adapters/` holds one adapter per range of versions, each a half-open
range `[from, below)`. A version outside every range fails the run with
`unknown-version-range`. A prerelease of a range's `below` version belongs to no range (it may
already have the next range's interface), so it fails the same way instead of being guessed.

| Adapter         | Versions           | Launcher secret | Pairing                                  | Knowledge Pods           | Model connection      | Target |
| --------------- | ------------------ | --------------- | ---------------------------------------- | ------------------------ | --------------------- | ------ |
| `v1.5-unpaired` | 1.5.15             | environment     | optional (routes did not need it, #4673) | "Local Knowledge" window | one gateway card      | no     |
| `v1.5-paired`   | 1.5.16 up to 1.6.0 | standard input  | required                                 | "Local Knowledge" window | one gateway card      | no     |
| `v1.6`          | 1.6.0 up to 1.7.0  | standard input  | required                                 | "Local Knowledge" window | Connection and Models | no     |
| `v1.7`          | 1.7.0 up to 2.0.0  | standard input  | required                                 | "Knowledge Pods" window  | Connection and Models | yes    |

Every adapter uses the workspace driver `adapters/workspace-ui.mjs` and the store damage
`adapters/store-damage.mjs`. The three older ranges replace the Knowledge Pod functions with
`adapters/local-knowledge-ui.mjs`: there a Pod is connected to its folder by path and indexed on
request. `v1.5-unpaired` and `v1.5-paired` also read the model connection from the single
gateway card of 1.5.15 to 1.5.19 (`adapters/model-card-ui.mjs`). Each replacement gives the same
record as the newer window, so an item seeded in the older interface is read in the newer one. Only
`v1.7` verifies, so only it can be `--to`; the older adapters seed and read the expected records.
A range whose interface or stores differ gets its own adapter that overrides only what changed, and
names every function it lacks in `missing`, with the reason.

## Known limits

- These versions show no attachment in a chat reopened from Chat History, so the lab proves the
  attachment by use only: it sees that the model receives it, not how the chat shows it.
- The Knowledge Pod use counts the references the answer's evidence names; it does not check
  which documents they are.
- The unclean scenario has no second start of the new version; the clean scenario's second start
  covers that step.
- The lab covers the items above. Memory, MCP connections, Coding Workbench runs and connector
  credentials are not seeded yet.
