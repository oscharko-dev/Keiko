# User-Finding Report Form

Use this form to report a bug or defect found while using Keiko. This page is intentionally a public, account-free intake template: it can be opened and filled without signing in to GitHub.

GitHub's native issue submission flow requires a signed-in GitHub account. If you do not have one, fill out the report below and send it through your established Keiko support, pilot, or account contact. A maintainer will transfer the redacted report into the tracked GitHub User-Finding issue form.

Do not include API keys, customer data, private screenshots, internal model endpoints, private logs, or other secrets. Redact sensitive values before sharing the report.

## Report

```markdown
## Keiko version

<!-- Shown in the footer of the Keiko window, or run `keiko --version`. -->

## Installation

<!-- One of: npm package (npm install -g @oscharko-dev/keiko); Portable archive (.zip); Windows setup (.exe); Standalone folder package; npm folder package; Built from source; Not sure. -->

## Operating system

<!-- One of: macOS (Apple silicon); macOS (Intel); Windows; Linux (community tier). -->

## Operating system version

<!-- e.g. macOS 26.1, Windows 11 24H2 -->

## Area

<!-- One of: Chat; Coding Workbench; Files and Editor; Knowledge Pods; Jira, Confluence or GitHub Pods; Memory; Voice; Settings, models or MCP servers; Installation, start or update; Other. -->

## Model and gateway type

<!-- Only when a model is involved: the type and model, never an endpoint address or key. -->

## Coding mode

<!-- Only for problems in a coding run. One of: Ask for approval; Supervised workspace; Full access. -->

## What happened

<!-- One or two sentences, with the exact error text if one was shown. -->

## Steps to reproduce

1.
2.
3.

## Expected result

## Actual result

## How often does it happen?

<!-- One of: Every time; Sometimes; Once so far. -->

## Screenshots or recordings

<!-- Attach the files. Crop or blur anything confidential first. -->

## Diagnostic report (optional)

<!-- Helps us rebuild the problem without access to your computer. Choose **Create error report** on a visible error message, then **Download report**. Without such a message, list the problems Keiko already recorded with `keiko support incident list` and export one with `keiko support export --incident <incident-id>`. For a problem Keiko did not record, run `keiko support export` without a selector: it records the problem as a new incident and writes its report ([support guide](observability/support-workspace.md)). Keiko never sends a report anywhere by itself. By design the report holds no prompts, chat or file contents, paths, endpoints, credentials or personal data. It does hold technical metadata: versions, platform, process and correlation identifiers, timings, error classes, Keiko stack frames and fingerprints (hashes). That metadata can still reveal details about your setup. Issues are public: attach a report to an issue only if you may publish it, and otherwise send it through your Keiko support or pilot contact. -->

## Impact

<!-- One of: Blocks installation or startup; Blocks a core workflow; Degrades a core workflow; Degrades a secondary workflow; Cosmetic or minor. -->

## Before you submit

- [ ] This report contains no secrets, API keys, customer data, internal endpoints or confidential content, and it does not describe a suspected security vulnerability.
```

## Maintainer Handoff

Maintainers copy the completed report into the tracked [GitHub User-Finding issue form](https://github.com/oscharko-dev/Keiko/issues/new?template=user_finding.yml), keep the public issue redacted, and keep a diagnostic report private unless the reporter agreed to publish it. Both forms use the same fields, in the same order, with the same labels and values, so each section maps to the form field of the same name. The screenshots and recordings go into their own field; the diagnostic report follows its own publication rule above. A suspected vulnerability or data-loss issue goes to [private vulnerability reporting](https://github.com/oscharko-dev/Keiko/security/advisories/new) instead.
