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
  Open source. <a href="https://github.com/oscharko-dev/Keiko/blob/dev/CONTRIBUTING.md">How we work</a>
</p>

<p align="center">
  <a href="https://github.com/oscharko-dev/Keiko/blob/dev/LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache%202.0-4EBA87.svg"></a>
  <a href="https://github.com/oscharko-dev/Keiko/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/oscharko-dev/Keiko/actions/workflows/ci.yml/badge.svg?branch=dev"></a>
  <a href="https://github.com/oscharko-dev/Keiko/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/oscharko-dev/Keiko/actions/workflows/codeql.yml/badge.svg?branch=dev"></a>
  <a href="https://sonarcloud.io/project/overview?id=oscharko-dev_Keiko"><img alt="Quality gate" src="https://sonarcloud.io/api/project_badges/measure?project=oscharko-dev_Keiko&metric=alert_status"></a>
  <a href="https://sonarcloud.io/project/overview?id=oscharko-dev_Keiko"><img alt="Security" src="https://sonarcloud.io/api/project_badges/measure?project=oscharko-dev_Keiko&metric=security_rating"></a>
</p>

<p align="center">
  <a href="https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/README.md">Trust overview</a>
  ·
  <a href="#feedback-and-help">Feedback and help</a>
  ·
  <a href="https://www.oscharko.dev">Product page</a>
</p>

<table>
  <tr>
    <th width="50%">Latest</th>
    <th width="50%">Next</th>
  </tr>
  <tr>
    <td align="center">
      <a href="https://www.npmjs.com/package/@oscharko-dev/keiko"><img alt="Latest version on npm" src="https://img.shields.io/npm/v/%40oscharko-dev%2Fkeiko/latest?label=latest&amp;color=4EBA87"></a>
    </td>
    <td align="center">
      <a href="https://www.npmjs.com/package/@oscharko-dev/keiko?activeTab=versions"><img alt="Next version on npm" src="https://img.shields.io/npm/v/%40oscharko-dev%2Fkeiko/next?label=next&amp;color=3B82C4"></a>
    </td>
  </tr>
  <tr>
    <td align="center">Recommended for everyday work. Gets fixes until a proven Next version takes its place.</td>
    <td align="center">New functions first. Read <em>Before you update</em> before you switch.</td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/oscharko-dev/Keiko/releases/latest"><strong>Download Latest</strong></a></td>
    <td align="center"><!-- next-release --><a href="https://github.com/oscharko-dev/Keiko/releases/tag/v1.15.0"><strong>Download Next</strong></a><!-- /next-release --></td>
  </tr>
</table>

<p align="center">
  With Node.js: <code>npm install -g @oscharko-dev/keiko</code> for Latest,<br />
  add <code>@next</code> to the package name for Next.<br />
  Start Keiko with <code>keiko start</code>. Always start it from the same folder so it finds your data.<br />
  See <a href="https://github.com/oscharko-dev/Keiko/blob/dev/docs/install-with-npm.md">Install with npm</a> for details.
</p>

---

## What Keiko does for a team

- **Chat with your own models.** Connect the model provider or local model server your organization uses. Keiko runs locally and sends prompts to the configured provider. You supply the model.
- **Answers from your knowledge.** Knowledge Pods bring local documents, Jira, Confluence, GitHub and HTML manuals into a conversation.
- **A Coding Workbench.** An agent plans, changes code, runs checks and prepares a pull request, as far as you allow. You can follow what it does.

## Who stays in control

You give the Coding Workbench a task and choose how far the agent may go.

| Mode                     | What the agent does                                                         |
| ------------------------ | --------------------------------------------------------------------------- |
| **Ask for approval**     | Reads and plans. Asks before it changes files or runs commands.             |
| **Supervised workspace** | Makes routine changes and checks in the opened folder. Asks before more.    |
| **Full access**          | Works with files and the internet on its own, within what you have allowed. |

A new installation starts in **Ask for approval**, and an administrator can set an upper limit. Keep passwords and keys out of your files and prompts, because Keiko cannot recognize every secret. How runs are protected on each operating system, and where that protection ends, is described in [security boundaries](https://github.com/oscharko-dev/Keiko/blob/dev/docs/security-and-audit-boundaries.md#coding-run-confinement).

## Trust

Keiko stores its data on your computer. Your model provider, the services you connect and the commands an agent runs can receive data: see [what leaves your machine](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/what-leaves-your-machine.md). Keiko checks for updates by itself and installs one only after you confirm. Security, data protection and procurement reviewers find the details, including what Keiko does not have yet, in the [trust overview](https://github.com/oscharko-dev/Keiko/blob/dev/docs/trust/README.md).

## Get started

1. [Download the latest release](https://github.com/oscharko-dev/Keiko/releases/latest) and open it: `keiko-windows-x64-setup.exe` on Windows, the `keiko-macos-arm64.zip` (Apple silicon) or `keiko-macos-x64.zip` (Intel) on a Mac.
2. Start Keiko, open its local interface in your browser and connect your model.

Desktop downloads include Node.js. Keiko's own programs in them have no Apple notarization and no Windows code signature, so your computer or your IT department's rules may block the start. See [help with starting Keiko](https://github.com/oscharko-dev/Keiko/blob/dev/docs/troubleshooting/portable-launch-setup.md).

For an unpacked installation, see the [standalone folder package](https://github.com/oscharko-dev/Keiko/blob/dev/docs/release/standalone-folder-package.md). With a supported Node.js installation you can also [install with npm](https://github.com/oscharko-dev/Keiko/blob/dev/docs/install-with-npm.md).

## Set up helpers and models for the Coding Workbench

The Coding Workbench reads your OpenCode settings from your user folder and from the project you work on. Neither is inside the Keiko installation, so an update or a new installation of Keiko does not touch them.

| Applies to        | Windows                                               | Mac                                |
| ----------------- | ----------------------------------------------------- | ---------------------------------- |
| All your projects | `C:\Users\<your name>\.config\opencode\opencode.json` | `~/.config/opencode/opencode.json` |
| One project       | `opencode.json` in the top folder of the project      | the same                           |
| Your own helpers  | `.opencode\agents\<name>.md` in the project           | `.opencode/agents/<name>.md`       |

If a folder does not exist yet, create it. See [examples and limits](https://github.com/oscharko-dev/Keiko/blob/dev/docs/coding-workbench-opencode-settings.md).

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

- **macOS** (Apple silicon and Intel) and **Windows x64** are supported and have downloads. On **Linux x64**, Keiko runs from the npm package as a [community tier](https://github.com/oscharko-dev/Keiko/blob/dev/docs/adr/ADR-0183-linux-desktop-community-tier.md): there is no Linux download, the Coding Workbench runs on Windows x64 and macOS only, and new features that depend on the operating system may not reach it.
- Coding on a Mac needs Git, which the Xcode Command Line Tools provide.
- Keiko serves one person on their own computer. It is not a hosted service.

## Releases

What changed in each version: [GitHub Releases](https://github.com/oscharko-dev/Keiko/releases).

## License

[Apache 2.0](https://github.com/oscharko-dev/Keiko/blob/dev/LICENSE) · [Security policy](https://github.com/oscharko-dev/Keiko/blob/dev/SECURITY.md) · [Contributing](https://github.com/oscharko-dev/Keiko/blob/dev/CONTRIBUTING.md) · © Oliver Scharkowski
