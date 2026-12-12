# Recover a stalled repository-add dialog

| Field             | Value                                                 |
| ----------------- | ----------------------------------------------------- |
| Severity          | Medium                                                |
| Surface           | Local UI                                              |
| Stable identifier | `client.git-operation.settled`, `discarded-succeeded` |

**Symptom**

The Add repository dialog remains on “Adding…” after selecting a local repository or cloning one.
No error appears and the Git window keeps its previous repository.

**Root Cause**

In development builds, React StrictMode replays effect cleanup/setup. The dialog's unmount guard
was not reset during setup, so the visible dialog discarded successful and failed responses.
Registration could already have succeeded on the server. This specific replay does not occur in
the shipped production static export; no production repository-add stall has been reproduced from
the customer images. A production stall requires its own request/lifecycle evidence.

**Diagnostic Steps**

Use `keiko support analyze <activity-log-file> --correlation-id <request-id> --json`.
Join the server clone/register request to `client.git-operation.attempted` and
`client.git-operation.settled`. A failed HTTP request identifies a server failure. A completed
request without settlement identifies missing client completion evidence. `discarded-succeeded`
proves that the client discarded the result, but does not distinguish a real dismissal from the
development replay defect: dismissal itself is not recorded. Older logs may report
`lifecycle-start-missing`; the corrected dialog emits the attempt before the request.

**Resolution**

For the reproduced development replay, apply the dialog lifecycle fix and reopen the dialog. An already registered repository can be
selected from the repository list. Before repeating a clone, check for the completed destination.
The fix resets the guard on effect setup, preserves dismissal protection, surfaces failures with
retry available, and records the attempt and settlement through the existing Activity Log.

All clone/register lifecycle reports, including discarded settlements, reject missing or malformed correlation ids at ingest; they never
fallback to independently generated ingest ids that cannot join an attempt to its settlement.

## The dialog refuses an address, a folder or a clone

| Field             | Value                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------- |
| Severity          | Low                                                                                      |
| Surface           | Local UI                                                                                 |
| Stable identifier | `client.diagnostic` with `gitClientOperationRefusal`, outcome `failed` (`folder-denied`) |

**Symptom**

The Add repository dialog stays open and shows one sentence in the person's language, for example
that the address is not an HTTPS or SSH address, that a folder already exists, that the repository
was not found or the sign-in was not accepted, that the clone took too long, or that Keiko may not
use a folder. The dialog never shows the server's English message or an internal code. A folder
chosen in the system folder chooser that Keiko may not use is refused the same way, although no
request was sent.

**Root Cause**

The server answers each refusal with its own code. The contract maps the codes a person can act on
to a closed class (`repository-url-invalid`, `repository-host-unverified`,
`repository-host-key-untrusted`, `repository-access-refused`, `repository-unreachable`,
`repository-clone-failed`, `destination-exists`, `destination-holds-clone`, `destination-invalid`,
`destination-denied`,
`folder-not-found`, `folder-not-a-directory`, `folder-invalid`, `folder-denied`,
`git-unavailable`); every other code is recorded as `other`. Some causes read alike:
`repository-host-unverified` covers a host that does not resolve and an address class Keiko does not
clone from, and `repository-access-refused` covers a missing repository, a refused sign-in and a
refused permission. `folder-denied` means Keiko's path rules refuse the folder, not that the folder is damaged.
Three codes carry their own sentence inside a class: `GIT_CLONE_POD_AMBIGUOUS`
(`repository-access-refused`) means two GitHub Pods hold the repository, so Keiko cannot tell which
connection to use; `GIT_CLONE_CERTIFICATE_NOT_TRUSTED` (`repository-clone-failed`) means the
server's certificate is not trusted on this computer, usually because a company proxy inspects the
traffic and its certificate is missing from the trust the clone uses: Keiko's CA bundle for a clone
through a GitHub Pod, the system's certificate store or Git's own settings for any other;
`GIT_CLONE_PUBLISH_FAILED` (`repository-clone-failed`) means the clone finished but could not be
moved into the destination, and the finished clone was kept. Its `keptClone` field names the kept
folder and why: `busy` when something held the folder, `other` for any other refusal (a disk
error, a name the system refuses). The dialog keeps that sentence in sight on the Open local
repository tab, where the person adds the kept folder.
`GIT_CLONE_PRIVATE_NEEDS_POD` (`repository-access-refused`) means a GitHub host (github.com,
`*.ghe.com` or a GitHub connection's host) refused the clone. Keiko never lends this computer's own
Git sign-in to GitHub, and Pods are the one place a GitHub connection is configured, so a private
github.com repository needs a GitHub Pod, also when no GitHub connection exists yet. A Git message
such as "could not read Username" never reaches the person; this sentence names Knowledge Pods
instead. A checkout that fails after a finished transfer (a file name the system refuses, a full
disk) is `GIT_CLONE_FAILED` with its own sentence, never a credential refusal.

**Diagnostic Steps**

Use `keiko support analyze <activity-log-file> --correlation-id <request-id> --json` and read the
`client.git-operation.attempted` and `client.git-operation.settled` pair for the closed refusal. For
`repository-access-refused` and `repository-unreachable`, join the server's clone line by the same
correlation id to see its closed failure reason (`auth-failed`, `permission-denied`,
`repository-not-found`, `remote-unavailable`, `certificate-not-trusted`, `timeout`); a kept clone
shows the outcome `publish-failed` with the number of publish attempts. A `folder-denied` pair without a server
register request comes from the system folder chooser. The log carries no address, path or server
sentence.

**Resolution**

Follow the sentence shown. For a refused sign-in, check the GitHub connection in Knowledge Pods or
the sign-in for that server. For a private github.com repository without a connection, connect GitHub and add the repository to a GitHub Pod in Knowledge Pods. For a clone that took too long, try again or clone a smaller
repository. For a destination that belongs to another user, choose another destination. For
`folder-denied`, choose a folder outside the denied locations or enter its path by hand. For two
Pods holding one repository, keep it in one Pod in Knowledge Pods. For an untrusted certificate
on a clone through a GitHub Pod, add the company certificate to Keiko's CA bundle (`caBundlePath`)
and clone again; the connected clone uses the same proxy and CA bundle as Keiko's own GitHub
requests. Any other clone uses Git on this computer, so the certificate goes into the system's
certificate store or Git's own settings. For a kept clone, close whatever holds the folder or move
the kept folder the dialog names, then add it with Open local repository. If the
folder button reports that the chooser is not available, enter the folder path instead; the button
asks the server before it says so. The mode tabs are disabled while a request is pending, so a
result always lands in the tab that sent it.

## A `.keiko-clone-<id>` folder is left beside a destination

| Field             | Value                                        |
| ----------------- | -------------------------------------------- |
| Severity          | Low                                          |
| Surface           | Local files                                  |
| Stable identifier | `git.clone.outcome` (none after a hard kill) |

**Symptom**

A hidden folder named `.keiko-clone-` followed by a UUID sits next to the folder a clone was meant to
create. It holds a partial clone.

**Root Cause**

A clone runs in a private staging folder beside the destination and is published by one rename. A failed or cancelled clone removes that folder itself; only a clone that finished but could not be
renamed into place after several attempts (`publish-failed`, for example a scanner holding the
folder on Windows) is kept on purpose, and the dialog names where. A process that was killed hard (power loss,
`kill -9`, a crash of the whole app) cannot clean up, so its staging folder stays. Keiko does not
sweep such folders: a clone of another Keiko process, or one running for many hours, is
indistinguishable from an abandoned one by name or age, and a deletion by pattern could remove work
that is still running. The destination itself was never created, so no project is registered.

**Diagnostic Steps**

Find the clone's `git.clone.outcome` line by its correlation id; a killed process wrote none. Check
that no Keiko process is cloning into that parent folder.

**Resolution**

Delete the one `.keiko-clone-<id>` folder yourself after you confirmed no clone is running, then
clone again.
