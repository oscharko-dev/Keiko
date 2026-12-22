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
  Open source and maintainer-curated. Our contribution policy requires independent review
  before delivery. <a href="https://github.com/oscharko-dev/Keiko/blob/dev/CONTRIBUTING.md">How we work</a>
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

- **Chat with your own models.** Connect the model provider or local model server your organization uses. Keiko runs locally and sends prompts to the configured provider. You supply the model.
- **Answers from your knowledge.** Knowledge Pods bring local documents, Jira, Confluence, GitHub and HTML manuals into a conversation.
- **A Coding Workbench.** An agent can plan, edit, run available checks and prepare a pull request within the authority you grant. The activity view shows tool inputs and results and marks truncated content. Some details can be unavailable.

## Who stays in control

In the Coding Workbench a person chooses the task and one of three modes.

| Mode                     | What an agent may do without asking                           |
| ------------------------ | ------------------------------------------------------------- |
| **Ask for approval**     | Read and plan. Workspace edits and commands require approval. |
| **Supervised workspace** | Routine changes and checks inside the opened folder.          |
| **Full access**          | File and internet work inside the granted authority.          |

An administrator can cap the highest mode. Keiko checks governed actions against the granted paths, operation and expiry. A grant can include additional read locations. Keep secrets out of project files and prompts. On macOS, treat startup environment variables as accessible to other processes under the same account. Filters for known credentials cannot identify every sensitive value.

## OpenCode, bounded

The Coding Workbench runs [OpenCode](https://opencode.ai) with Keiko's tool policy. Process protection depends on the platform and the tools the host permits.

- With a managed model, macOS and Windows offer **Build** and **Plan**. On Windows, Plan can inspect the project. Switch to Build to edit files or request project checks. You can connect selected Knowledge Pods for the run. Linux keeps the governed Build tools without a general shell.
- On macOS, the native shell runs under a Seatbelt profile. The profile limits ordinary file writes to the workspace and the run's private area. Keiko uses the system sandbox independently of its optional process supervisor.
- Below **Full access**, the macOS profile blocks direct internet connections. Loopback services remain reachable, including local proxies. Keiko can contact the configured model and use authorized tools.
- On Windows, Keiko normally uses an AppContainer and a Job Object. If the supervisor is missing, Windows refuses its launch or its one startup probe cannot identify it, Keiko can start OpenCode under your account and show a notice. **In this fallback, your account's file permissions and the host's network policy apply.** Keiko still checks tool requests and tracks observed child processes for cleanup.
- Windows Workbench checks prefer a running container or the verified step supervisor. If both are unavailable, approved checks can run on a private project copy under your account. Your file permissions and network policy apply. Keiko still checks script trust and records how each check ran. A failed integrity check blocks that path. Read each result to see which tests ran and passed.
- **Ask for approval** is the initial Workbench mode. Workspace edits, shell commands and new task worktrees require approval. On macOS, the native agent can maintain its private plan.
- The native shell policy reserves direct `git commit`, `git push` and `gh pr create` calls for governed delivery. Scripts can still change local Git history.
- The macOS profile restricts access to paths including `.env` files (except `.env.example`), SSH keys and AWS and Git credential files. It also restricts Keychain and clipboard services.

See the [macOS coding boundary](https://github.com/oscharko-dev/Keiko/blob/dev/docs/coding-runtime/macos-native-boundary.md) for tested configurations and limits. For other platforms, see [security boundaries](https://github.com/oscharko-dev/Keiko/blob/dev/docs/security-and-audit-boundaries.md#coding-run-confinement).

## Trust

The [trust overview](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/README.md) is written for security, data protection and procurement reviewers. Each answer links to its evidence.

- **What is sent where.** Keiko stores workspace state locally. Model requests, connected services and authorized commands can send content off the device. The interface checks for updates automatically. A configured npm registry can receive its own credentials. [What leaves your machine](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/what-leaves-your-machine.md)
- **What administrators control.** Administrators can set the autonomy ceiling, disable installation of updates from the app and configure stricter Chat redaction, proxies and trusted certificate authorities. [Administrator controls](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/administrator-controls.md)
- **How updates work.** In-app installation requires confirmation. The portable updater checks the archive against the manifest and requires accepted platform signing evidence or Keiko release trust. npm installations use npm. Security fixes target the latest `1.x` release. [Support and updates](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/support-and-updates.md)
- **How it is built.** The contribution policy requires signed commits, pull requests and passing required checks for `dev`. Workflows include CodeQL and dependency review. The full CI path produces a software bill of materials. Release workflows generate provenance for desktop assets.
- **What Keiko is not.** Keiko holds no certification such as ISO 27001, SOC 2 or BSI C5. Open gaps are listed in the trust overview.

## Get started

1. [Download the latest release](https://github.com/oscharko-dev/Keiko/releases/latest) and open it: `keiko-windows-x64-setup.exe` on Windows, the `keiko-macos-arm64.zip` (Apple silicon) or `keiko-macos-x64.zip` (Intel) on a Mac.
2. Start Keiko, open its local interface in your browser and connect your model.

Desktop downloads include Node.js. Keiko's macOS launcher and helpers have no Developer ID signature or Apple notarization. Keiko's Windows launcher and helpers have no Authenticode signature. Bundled third-party components have their own signing status. Device policy can prevent launch. Check with your administrator before installing. See [platform launch guidance](https://github.com/oscharko-dev/Keiko/blob/dev/docs/troubleshooting/portable-launch-setup.md).

For an unpacked installation, see the [standalone folder package](https://github.com/oscharko-dev/Keiko/blob/dev/docs/release/standalone-folder-package.md). With a supported Node.js installation you can also [install with npm](https://github.com/oscharko-dev/Keiko/blob/dev/docs/install-with-npm.md).

## For administrators

- [Administrator controls](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/administrator-controls.md) cover the autonomy ceiling, update controls, Chat redaction, proxies and trusted certificate authorities.
- [Running Keiko behind Nexus, Artifactory and corporate proxies](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/package-gateways.md) explains how to configure package sources. Use your network policy to enforce organization-wide destination restrictions.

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
- At **Full access**, the macOS shell can use the internet. A Windows AppContainer routes requests through Keiko. For the standard Windows child process, the host's network policy applies. [Security boundaries](https://github.com/oscharko-dev/Keiko/blob/dev/docs/security-and-audit-boundaries.md#known-limits)
- Coding on a Mac needs Git, which the Xcode Command Line Tools provide.
- Keiko serves one person on their own computer. It is not a hosted service.

## Releases

What changed in each version: [GitHub Releases](https://github.com/oscharko-dev/Keiko/releases).

## License

[Apache 2.0](https://github.com/oscharko-dev/Keiko/blob/dev/LICENSE) · [Security policy](https://github.com/oscharko-dev/Keiko/blob/dev/SECURITY.md) · [Contributing](https://github.com/oscharko-dev/Keiko/blob/dev/CONTRIBUTING.md) · © Oliver Scharkowski
