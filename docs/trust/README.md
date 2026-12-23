# Keiko trust overview

This page is for security, data protection and procurement reviewers who assess Keiko. They
include financial services under DORA, operators under NIS2, and public authorities that assess
software against BSI IT-Grundschutz. Each answer links to the evidence behind it: a document, an
architecture decision record (ADR), a test or a release attestation. The page is versioned with the
source, so the copy in a release tag describes that release.

Keiko holds no certification or attestation such as ISO 27001, SOC 2 or BSI C5. C5 is a catalogue
for cloud services; Keiko is software that you install and run on your own computers. Nothing on
this page is a legal statement or a statement of regulatory compliance.

## In short

- Keiko runs on your computer with the model provider that you choose. Its vendor runs no service
  that receives your prompts, files, conversations or logs.
- A person chooses each task and how much an agent may do without asking. An installation can cap
  that for everyone.
- Every place Keiko can send data to is listed in [What leaves your machine](what-leaves-your-machine.md).

## The five questions

**1. Which package did we receive, and where does it come from?**
Keiko is distributed as an npm package and as portable, standalone and setup downloads. Releases
carry signed build provenance; a release published through the local recovery path carries no npm
provenance attestation. The portable updater validates platform signing evidence or Keiko
release trust. An npm installation updates by running npm for the exact version. Keiko adds
no verification step there, and the published signatures and attestations let you verify a
package separately. See [support and updates](support-and-updates.md#how-an-update-is-verified) and
[ADR-0121](../adr/ADR-0121-portable-managed-install-and-release-asset-update-authority.md).

**2. Which data stays on this device, and what goes to a service we select?**
Keiko stores conversations, knowledge indexes, credentials and logs locally. Provider requests,
authorized tool calls and exports can transmit content or credentials. Update checks run
automatically and can authenticate to your configured npm registry. See
[what leaves your machine](what-leaves-your-machine.md).

**3. Who authorizes a task, what can the agent do, and how can a person stop it?**
A person selects the task and one of three modes: **Ask for approval**, **Supervised workspace** or
**Full access**. The mode decides what an agent may do without asking. Hard denials hold in every
mode. A person can request a stop at any time. Operating-system protections depend on the
platform and available execution backend. See [security boundaries](../security-and-audit-boundaries.md) and
[ADR-0129](../adr/ADR-0129-product-wide-authority-and-autonomy-model.md).

**4. Which responsibilities belong to Keiko, to our IT team and to our providers?**
Keiko enforces its boundaries and ships the fixes. Your IT team chooses the delivery form, the
limits in [administrator controls](administrator-controls.md), device protection such as full-disk
encryption, and backups. Your model provider is responsible for how it processes the requests that
you send it, under your contract with that provider.

**5. How do we stay supported and share diagnostics while protecting our work?**
Use the latest `1.x` release; see [support and updates](support-and-updates.md). For a fault, a
person can export a diagnostic report. It carries technical metadata, not prompts, file contents,
paths or credentials, and Keiko never sends it anywhere. See the
[support workspace](../observability/support-workspace.md).

## Data on the device

- The credential vault seals credentials with AES-256-GCM. The configuration refers to vaulted
  values by reference. A failed migration leaves the original file in place. A
  [team archive](../release/standalone-folder-package.md) can contain keys in its configuration.
  Protect those files as credentials
  ([ADR-0046](../adr/ADR-0046-local-credential-vault.md),
  [ADR-0128](../adr/ADR-0128-atlassian-connector-authority-and-security-design.md)).
- Memory that an earlier version stored stays encrypted at rest
  ([ADR-0035](../adr/ADR-0035-memory-vault-encryption-at-rest.md)); this version's interface offers
  no memory. The local knowledge store encrypts the extracted document text, chunk texts, vectors and section path labels. A source's
  name, description and tags stay unencrypted, and the text of each indexed chunk stays in a plaintext index for keyword search
  ([ADR-0047](../adr/ADR-0047-local-knowledge-content-encryption.md)); full-disk encryption covers
  that index.
- The chat database is not encrypted by Keiko. Where chat content must be protected at rest, use
  full-disk encryption ([local runtime state](../local-runtime-state-contract.md)).
- The activity log holds no content and no personal data, and its size is bounded
  ([ADR-0173](../adr/ADR-0173-server-activity-log-v2-machine-reconstruction-contract.md)).
- `keiko uninstall --state` removes the files on Keiko's allowlist of its own state. It keeps the
  state directory when that directory still holds a file or link Keiko does not recognize, and it
  records the operation in a log outside the removed directory
  ([local runtime state](../local-runtime-state-contract.md#confidentiality-enforcement-keiko-repair--keiko-uninstall)).
  It is not a secure deletion: removing files does not sanitize the storage medium. Full-disk
  encryption protects the data at rest while the volume is locked or the computer is off;
  sanitizing the medium is a separate procedure of the host
  ([NIST SP 800-88](https://csrc.nist.gov/pubs/sp/800/88/r2/final)).

## Scope

Keiko serves one person under their own operating-system account. It is not a hosted service and
has no multi-user sign-in. Its interface listens on this computer's loopback address only, and a
browser must be paired with the running Keiko before it can use it
([ADR-0141](../adr/ADR-0141-authenticated-local-app-session-channel.md)).

## AI-specific risks

- **Untrusted input.** Repository files, connector data, web content and model output are treated
  as hostile input. They cannot widen an agent's authority.
- **Human oversight.** The three modes decide which actions need a person's approval. An
  installation can cap the mode with `KEIKO_CODING_DEPLOYMENT_CEILING`.
- **Hard denials.** Keiko refuses governed operations outside the active grant, including
  expired authority, denied paths and unsupported actions.
- **Your model.** Review answers and code. Tool details can be truncated or unavailable.
  Keep secrets out of prompts and project files.

## Known limits

See [security boundaries](../security-and-audit-boundaries.md#known-limits). In particular: at Full
access a Coding run can use the internet, so project content can leave the computer; checks run a
project's own scripts; and local files can be changed by anyone with access to the account.

## Status

| Area                                           | Status                                    | Where                                                                             |
| ---------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------- |
| Private vulnerability reporting and advisories | In place                                  | [SECURITY.md](../../SECURITY.md)                                                  |
| Build provenance for releases                  | In place, except local recovery publishes | [support and updates](support-and-updates.md#how-an-update-is-verified)           |
| Outbound connection inventory                  | In place                                  | [what leaves your machine](what-leaves-your-machine.md)                           |
| Operating-system confinement of Coding runs    | Depends on the active runtime backend     | [security boundaries](../security-and-audit-boundaries.md#coding-run-confinement) |
| Verification commands for every delivery form  | Partial                                   | [#4754](https://github.com/oscharko-dev/Keiko/issues/4754)                        |
| Complete software bill of materials (SBOM)     | Partial                                   | [#4764](https://github.com/oscharko-dev/Keiko/issues/4764)                        |
| Switch for the automatic update check          | Not yet                                   | [#4784](https://github.com/oscharko-dev/Keiko/issues/4784)                        |
| Platform code signing (Apple, Windows)         | Not yet                                   | [#4004](https://github.com/oscharko-dev/Keiko/issues/4004)                        |
| Reproducible builds                            | Not yet                                   | [#3996](https://github.com/oscharko-dev/Keiko/issues/3996)                        |
| Pre-answered security questionnaire            | Not yet                                   | [#4785](https://github.com/oscharko-dev/Keiko/issues/4785)                        |
