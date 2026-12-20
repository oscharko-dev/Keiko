<p align="center">
  <img src="https://raw.githubusercontent.com/oscharko-dev/Keiko/dev/img/keiko-avatar.png" alt="Keiko avatar" width="200" />
</p>

<h1 align="center">Keiko</h1>

<p align="center"><strong>Ex experientia disco</strong></p>

<p align="center">
  A governed AI workspace for regulated teams.<br />
  It runs on your computers, with the models you choose, under the authority a person grants.
</p>

<p align="center">
  Open source and maintainer-curated: every change is made or accepted by the core team and
  independently reviewed before it ships. <a href="https://github.com/oscharko-dev/Keiko/blob/dev/CONTRIBUTING.md">How we work</a>
</p>

<p align="center">
  <a href="https://github.com/oscharko-dev/Keiko/blob/dev/LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache%202.0-4EBA87.svg"></a>
  <a href="https://github.com/oscharko-dev/Keiko/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/oscharko-dev/Keiko/actions/workflows/ci.yml/badge.svg?branch=dev"></a>
  <a href="https://github.com/oscharko-dev/Keiko/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/oscharko-dev/Keiko/actions/workflows/codeql.yml/badge.svg?branch=dev"></a>
  <a href="https://sonarcloud.io/project/overview?id=oscharko-dev_Keiko"><img alt="Quality gate" src="https://sonarcloud.io/api/project_badges/measure?project=oscharko-dev_Keiko&metric=alert_status"></a>
  <a href="https://sonarcloud.io/project/overview?id=oscharko-dev_Keiko"><img alt="Security" src="https://sonarcloud.io/api/project_badges/measure?project=oscharko-dev_Keiko&metric=security_rating"></a>
</p>

<p align="center">
  <a href="https://github.com/oscharko-dev/Keiko/releases/latest"><strong>Download</strong></a>
  ·
  <a href="https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/README.md">Trust overview</a>
  ·
  <a href="#feedback-and-help">Feedback and help</a>
  ·
  <a href="https://www.oscharko.dev">Product page</a>
</p>

---

## What Keiko does for a team

- **Chat with your own models.** Connect the model provider or local model server your organization already uses. Keiko ships no model and runs no service of its own that sees your work.
- **Answers from your knowledge.** Knowledge Pods bring local documents, Jira, Confluence, GitHub and HTML manuals into a conversation.
- **A Coding Workbench.** An agent plans and changes code in a repository, runs the project's own checks and can deliver a pull request. Every command and tool call is shown with what went in and what came out.

## Who stays in control

A person chooses the task and one of three modes:

| Mode                     | What an agent may do without asking                  |
| ------------------------ | ---------------------------------------------------- |
| **Ask for approval**     | Read and plan. Every change or command asks first.   |
| **Supervised workspace** | Routine changes and checks inside the opened folder. |
| **Full access**          | File and internet work inside the granted authority. |

Some limits hold in every mode: no access outside the opened folder, no access to sensitive files such as keys, and no sending of secrets. An administrator can cap the highest mode for the whole installation.

## OpenCode, bounded

The Coding Workbench runs [OpenCode](https://opencode.ai) under tighter limits than OpenCode has on its own. With its default permissions, standalone OpenCode lets the agent edit files, run shell commands with all the rights of your account and use the internet without asking ([OpenCode permissions](https://opencode.ai/docs/permissions/)). In Keiko:

- OpenCode and every command it starts run inside an operating-system boundary: a Seatbelt profile on macOS, an AppContainer without network access on Windows. Without that boundary the run does not start.
- The run's shell writes only inside the opened folder and the run's own working area.
- Below **Full access** the run's shell has no internet connection. The model and Keiko's governed tools are reached through Keiko.
- In **Ask for approval**, the mode a new installation starts in, edits, shell commands and new task worktrees wait for a person's approval.
- `git commit`, `git push` and `gh pr create` typed into a shell are refused in every mode. Delivery goes through Keiko's governed tools. A script can still write local Git history; see the limits.
- On macOS the run's shell cannot read `.env` files, the account's SSH keys, its AWS credentials, Git's stored credentials, the Keychain or the clipboard.

Each macOS statement and its test: [the macOS coding boundary](https://github.com/oscharko-dev/Keiko/blob/dev/docs/coding-runtime/macos-native-boundary.md). The boundary on every platform: [security boundaries](https://github.com/oscharko-dev/Keiko/blob/dev/docs/security-and-audit-boundaries.md#coding-run-confinement).

## Trust

The [trust overview](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/README.md) is written for security, data protection and procurement reviewers. Each answer links to its evidence.

- **What is sent where.** Conversations, files, credentials and logs stay on the computer. Content goes only to services you configure. The one connection Keiko makes on its own is an anonymous update check. [What leaves your machine](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/what-leaves-your-machine.md)
- **What administrators control.** The highest autonomy mode, in-app updates, stricter redaction, proxies and your own certificate authority. [Administrator controls](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/administrator-controls.md)
- **How releases are verified and supported.** Release builds carry signed build provenance. The desktop updater installs a release only when it carries Keiko's release signature, and only after a person confirms it. Security fixes go to the latest `1.x` release. [Support and updates](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/support-and-updates.md)
- **How it is built.** A change reaches `dev` only through a pull request whose required checks pass, including CodeQL security analysis, a dependency and supply-chain review, and a software bill of materials (SBOM). SonarCloud tracks code quality and security. `dev` takes only signed commits, and build actions are pinned to exact versions.
- **What Keiko is not.** Keiko holds no certification such as ISO 27001, SOC 2 or BSI C5. Open gaps are listed in the trust overview.

## Get started

1. [Download the latest release](https://github.com/oscharko-dev/Keiko/releases/latest) and open it: `keiko-windows-x64-setup.exe` on Windows, the `keiko-macos-arm64.zip` (Apple silicon) or `keiko-macos-x64.zip` (Intel) on a Mac.
2. Keiko opens in your browser. Connect your model, and start.

No separate Node.js, Docker or terminal is needed. The packages are not yet signed with Apple or Microsoft certificates, so the first launch asks once: on macOS **System Settings → Privacy & Security → Open Anyway**, on Windows **More info → Run anyway**. Windows 11 Smart App Control has no such option and can block Keiko; see [Smart App Control](https://github.com/oscharko-dev/Keiko/blob/dev/docs/troubleshooting/portable-launch-setup.md#smart-app-control).

Where nothing may be installed, or without administrator rights on a Mac, use the [standalone folder package](https://github.com/oscharko-dev/Keiko/blob/dev/docs/release/standalone-folder-package.md). Keiko is also available [on npm](https://www.npmjs.com/package/@oscharko-dev/keiko); see [Install with npm](https://github.com/oscharko-dev/Keiko/blob/dev/docs/install-with-npm.md).

## For administrators

- [Administrator controls](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/administrator-controls.md): the highest autonomy mode, in-app updates, redaction, proxies and your own certificate authority.
- [Running Keiko behind Nexus, Artifactory and corporate proxies](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/package-gateways.md): updates, governed checks and Coding runs that read npm, Python and Maven packages only through your artifact gateway.

## Feedback and help

| You want to…                                  | Use                                                                                                                                    |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Report a bug or something that does not work  | The [User Finding form](https://github.com/oscharko-dev/Keiko/issues/new?template=user_finding.yml)                                    |
| Report a problem without a GitHub account     | The [account-free form](https://github.com/oscharko-dev/Keiko/blob/dev/docs/user-finding-report.md), sent through your support contact |
| Ask a question about using Keiko              | [Discussions](https://github.com/oscharko-dev/Keiko/discussions)                                                                       |
| Report a suspected vulnerability or data loss | [Private vulnerability reporting](https://github.com/oscharko-dev/Keiko/security/advisories/new), never a public issue                 |

Issues and Discussions are public. Leave out keys, passwords, customer data, internal addresses and confidential screenshots. Anything private goes through the [security policy](https://github.com/oscharko-dev/Keiko/blob/dev/SECURITY.md). More options, including diagnostic reports: [getting help](https://github.com/oscharko-dev/Keiko/blob/dev/SUPPORT.md).

## Platforms and limits

- **macOS** (Apple silicon and Intel) and **Windows x64** are supported and have downloads. On **Linux x64**, Keiko runs from the npm package as a [community tier](https://github.com/oscharko-dev/Keiko/blob/dev/docs/adr/ADR-0183-linux-desktop-community-tier.md): there is no Linux download, and new features that depend on the operating system may not reach it.
- At **Full access** a coding run on macOS can use the internet, so project content can leave the computer. On Windows the run reaches only Keiko's own local routes. Further limits: [security boundaries](https://github.com/oscharko-dev/Keiko/blob/dev/docs/security-and-audit-boundaries.md#known-limits).
- Coding on a Mac needs Git, which the Xcode Command Line Tools provide.
- Keiko serves one person on their own computer. It is not a hosted service.

## Releases

What changed in each version: [GitHub Releases](https://github.com/oscharko-dev/Keiko/releases).

## License

[Apache 2.0](https://github.com/oscharko-dev/Keiko/blob/dev/LICENSE) · [Security policy](https://github.com/oscharko-dev/Keiko/blob/dev/SECURITY.md) · [Contributing](https://github.com/oscharko-dev/Keiko/blob/dev/CONTRIBUTING.md) · © Oliver Scharkowski
