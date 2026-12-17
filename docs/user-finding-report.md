# User-Finding Report Form

Use this form to report a bug or defect found while using Keiko. This page is intentionally a public, account-free intake template: it can be opened and filled without signing in to GitHub.

GitHub's native issue submission flow requires a signed-in GitHub account. If you do not have one, fill out the report below and send it through your established Keiko support, pilot, or account contact. A maintainer will transfer the redacted report into the tracked GitHub User-Finding issue form.

Do not include API keys, customer data, private screenshots, internal model endpoints, private logs, or other secrets. Redact sensitive values before sharing the report.

## Report

```markdown
## Keiko version

<!-- Shown in the footer of the Keiko window, or run `keiko --version`. -->

## Installation

<!-- npm package, portable archive (.zip), Windows setup (.exe), standalone folder package, npm folder package, built from source, or not sure. -->

## Operating system and version

<!-- macOS (Apple silicon or Intel), Windows, or Linux (community tier), with the version. -->

## Area

<!-- Chat, Coding Workbench, Files and Editor, Knowledge Pods, Jira/Confluence/GitHub Pods, Memory, Voice, Settings/models/MCP servers, Installation/start/update, or other. -->

## Model and gateway type

<!-- Only when a model is involved: the type and model, never an endpoint address or key. -->

## Coding mode

<!-- Only for a coding run: Ask for approval, Supervised workspace, or Full access. -->

## What happened

<!-- One or two sentences, with the exact error text if one was shown. -->

## Steps to reproduce

1.
2.
3.

## Expected result

## Actual result

## How often does it happen?

<!-- Every time, sometimes, or once so far. -->

## Screenshots or diagnostic report

<!-- Attach redacted screenshots. For a diagnostic report: Choose **Create error report** on a visible error message, then **Download report**. For a problem without an error message, run `keiko support export`, which records the problem and writes its report ([support guide](observability/support-workspace.md)). Keiko never sends a report anywhere by itself. By design the report holds no prompts, chat or file contents, paths, endpoints, credentials or personal data. It does hold technical metadata: versions, platform, process and correlation identifiers, timings, error classes, Keiko stack frames and fingerprints (hashes). That metadata can still reveal details about your setup. Issues are public: attach a report to an issue only if you may publish it, and otherwise send it through your Keiko support or pilot contact. -->

## Impact

<!-- Blocks installation or startup, blocks a core workflow, degrades a core workflow, degrades a secondary workflow, or cosmetic or minor. -->

## Before you submit

- [ ] This report contains no secrets, API keys, customer data, internal endpoints or confidential content, and it does not describe a suspected security vulnerability.
```

## Maintainer Handoff

Maintainers copy the completed report into the tracked [GitHub User-Finding issue form](https://github.com/oscharko-dev/Keiko/issues/new?template=user_finding.yml), keep the public issue redacted, and keep a diagnostic report private unless the reporter agreed to publish it. Both forms use the same fields and impact values, so no mapping is needed. A suspected vulnerability or data-loss issue goes to [private vulnerability reporting](https://github.com/oscharko-dev/Keiko/security/advisories/new) instead.
