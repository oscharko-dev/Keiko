# GitHub connector Release 1: acceptance walk

This page is the procedure for the human acceptance of Release 1 of epic #4601 (child #4612). A
person walks the ordinary Keiko UI against a real GitHub, on macOS and on Windows, in an English and
in a German session, and fills the trace table in section 4. The walk is the evidence. The agent lab
runs recorded in [github-connector-lab.md](github-connector-lab.md) prepare it and find defects early;
they do not replace the person's walk for the two human criteria: the plain-language summary read by
a person who does not read code (W06), and the two-person walk with one repository template (W09).

| Field                    | Value                                                    |
| ------------------------ | -------------------------------------------------------- |
| Build under test         | _release artifact name and git head, filled at the walk_ |
| Model                    | _filled at the walk_                                     |
| GitHub deployment        | _filled at the walk_                                     |
| Developer (macOS)        | _filled at the walk_                                     |
| Developer (Windows)      | _filled at the walk_                                     |
| Technical lead (no code) | _filled at the walk_                                     |
| Team lead (templates)    | _filled at the walk_                                     |
| Second installation      | _filled at the walk_                                     |
| Independent auditor      | _filled at the walk_                                     |

**Last checked against** _integration head, filled when the document is finalized_. Texts that come
from a catalog are quoted as the English catalog has them, and as the German catalog has them where
the walk step is German; a sentence the model says is described in words, because the model words it.
Where a text could not be found in a catalog it is marked "(text to confirm)".

The build must contain the whole Release 1 scope (#4602 to #4612): the GitHub connection and Pod, the
reads, review templates, the pull request summary, confirmed publication, and the standalone MCP
servers. Record the head; a walk on a build that lacks one of them proves nothing about it.

## 1. Scope in five lines

1. **Release 1 promises** that a person connects Keiko to GitHub once, asks about a pull request in
   Chat by link or number, gets a plain-language summary, writes a review with or without a review
   template, and publishes it as a comment, an approval or a change request.
2. **A review template** fixes the sections: a review written with a template has exactly those
   sections in that order. A review without a template stays possible.
3. **Nothing is published without the person's confirmation in Chat, in every mode**: **Ask for
   approval**, **Supervised workspace** and **Full access** differ in other approvals, never in this
   one. A refused, declined, expired or unverifiable publication leaves GitHub unchanged and says what
   to do.
4. **Nothing a pull request says can trigger a write or widen scope.** Visible and hidden hostile text
   in a description, comment or file is data, in Chat and against the standalone GitHub server.
5. **The Jira and GitHub connectors also run outside Keiko** as stdio MCP servers for other MCP
   clients. A standalone server submits a review only after its client relayed a confirmation; a client
   that cannot is refused. It does not promise merge, issue writes, branch work or releases; those are
   Release 2 and 3 and are not walked here.

## 2. Prerequisites

### 2.1 Keiko

- A **clean installation from the release artifact**, not from a source checkout, with an empty state
  folder (`~/.keiko` on macOS, `%USERPROFILE%\.keiko` on Windows).
- **The operating-system credential store is on.** On macOS leave `KEIKO_OS_KEYCHAIN` unset. The value
  `off` is for laboratory runs only; a walk with `off` does not count. On Windows the credential key is
  held in a keyfile whose protection Keiko checks.
- The browser you walk in is opened by Keiko itself, so the session is paired. Do not copy a pairing
  address into another browser.
- A model that passed the tool-calling check in Settings. Without it the Chat shows "GitHub tools are
  unavailable until this model passes the tool-calling check in Settings."
  (`chat.connectors.githubModelUnavailable`, German: "GitHub-Werkzeuge stehen erst zur Verfügung, wenn
  dieses Modell die Werkzeugprüfung in den Einstellungen bestanden hat."). For the binding walk use
  the local reference model through the gateway; an OpenAI model is a functional pre-pass only.
- The Chat's **Sources** picker and the Chat language are set per step; the German steps need the
  interface language **Deutsch** (Settings → General → Language, as in the Jira walk).

### 2.2 GitHub and the lab

- GitHub.com is the qualified deployment. The lab repository, its fixture pull requests, the two
  accounts, the fixture names (`small`, `large`, `checks`, `reviewed`, `draft`, `closed`, `merged`,
  `injection`, `pending-review`, `moving-head`, `templates`) and the commands that seed, preflight and
  read them back are in [github-connector-lab.md](github-connector-lab.md#set-up-the-private-session).
  Run the seed and preflight for the current generation before the walk, and take the pull request
  numbers from the private lab registry. Never type a number, URL or token from this page.
- **Two GitHub accounts.** The author account (or the repository's workflow identity, as the lab
  describes) opens the pull requests; a reviewer account publishes reviews, because GitHub accepts an
  approval or change request only from a person other than the author.
- **A fine-grained or classic personal access token of the reviewer account** with the permissions in
  [github-connector-settings.md](github-connector-settings.md): Pull requests read and write, Contents
  read, Checks read, Commit statuses read. Create it in GitHub; it is shown once. Type it into Keiko by
  hand; never put it into an issue, a log or a screenshot.
- **A deployment without a live instance is a named limitation, not a pass.** If you have an Enterprise
  Cloud with data residency tenant or an Enterprise Server 3.20 to 3.23 installation, W02a applies;
  otherwise record the limitation of section 5.
- The walk changes GitHub only through the confirmed reviews of W10. Leave the lab pull requests
  otherwise unchanged.

### 2.3 Roles

| Role                | Who                                      | Steps                                 |
| ------------------- | ---------------------------------------- | ------------------------------------- |
| Developer           | reviews a pull request with a template   | W02 to W05, W07, W08, W10 to W15, W20 |
| Technical lead      | decides from the summary alone           | W06                                   |
| Team lead           | commits the review template              | W07, W09                              |
| Second installation | another person, another Keiko, same repo | W09                                   |
| Client user         | uses the standalone servers              | W16 to W19                            |

## 3. The walk

Do the steps in order inside one clean installation per walker. **Do** is what you do in the UI;
**Expect** is what you must see; **GitHub** is the check in GitHub's own UI or API that Keiko did not
lie; **Proves** names the epic criterion. The criterion names are those of epic #4601: AC1 connect, AC2
ask about a pull request, AC3 review templates, AC4 plain-language summary, AC5 publish on
confirmation, AC6 standalone servers, AC9 reliability and safety.

Windows differences, once, for all steps: install with `keiko-windows-x64-setup.exe` or
`keiko-windows-x64.zip`; SmartScreen asks once (**More info → Run anyway**); the first start can take
minutes; run commands in PowerShell, one per line.

### W01 Install and start

- **Do:** macOS: unzip the release archive and open `Keiko.app`; if macOS refuses,
  **System Settings → Privacy & Security → Open Anyway**. Windows: run the setup or open `Keiko.exe`
  from the extracted ZIP. Configure the model gateway first if the workspace shows **Model gateway
  setup** (`gatewaySetup.badge.setup`).
- **Expect:** the browser opens Keiko at `http://127.0.0.1:1983` without a pairing step.
- **GitHub:** not applicable.
- **Proves:** AC1 precondition; platform.

### W02 Connect Keiko to GitHub once

- **Do:** open **Local Knowledge** (German: **Lokales Wissen**), find the section **GitHub Pods**
  beside **Jira Live Pods**, and select **Create GitHub Pod**. In the form enter a **Label** (the
  placeholder reads "e.g. Team repositories"), choose **Add a new connection**, enter the **Base URL**
  (`https://github.com`) and the **API token**, and select **Verify connection**. Then choose the
  Pod's **Repositories** and its **Default repository**, leave **Review template source** at
  "Reviewed repository, then personal templates", and select **Save GitHub Pod**. GitHub connections
  and Pods are created only here (owner decision 2026-12-03); Settings has no connections tab. The
  form shows no deployment type: the deployment follows from the URL you enter. Before you enter the
  token, open **Which token do I create?** under the token field.
- **Expect:** the guide recommends a fine-grained token, lists the read permissions (Pull requests,
  Contents, Issues, Commit statuses and Actions, each Read-only), says that GitHub may refuse check
  results to a fine-grained token, lists the write permissions per use (Actions: Read and write for
  re-running failed jobs included), and its link **Create a token on GitHub** opens
  `https://github.com/settings/personal-access-tokens/new` (for an instance, the same path under the
  instance's web root). The button shows **Verifying…** and the result "GitHub connection verified."; the account
  line reads "Signed in as {account} · {baseUrl}" with your account and `https://github.com`; the
  token field is cleared after submit and is never shown again. The Pod appears in **GitHub Pods**. A
  permission line may read "Repository permissions are not yet verified." until a read proves them; that
  is expected for a fine-grained token.
- **GitHub:** the account named is the account that owns the token. Open the token's page in GitHub
  and confirm its repository scope equals the repositories you chose.
- **Proves:** AC1; AC9 (no credential on screen).

### W02a GitHub Enterprise Cloud and Enterprise Server (only with a live instance)

- **Do:** repeat W02 with the instance's web URL: `https://SUBDOMAIN.ghe.com` for Enterprise Cloud with
  data residency, or the installation's HTTPS URL including port and context path for Enterprise
  Server 3.20 to 3.23. For a private certificate authority set `KEIKO_CA_BUNDLE_PATH` to its PEM file
  and restart Keiko; never turn certificate verification off.
- **Expect:** the same result as W02 with that URL in the account line. A URL that is not a supported
  GitHub API is refused with a message that tells you what to check.
- **GitHub:** the account exists on that instance.
- **Proves:** AC1 for that deployment. **Without a live instance do not run this step; record the named
  limitation in section 5.** No walk has run against these deployments (see
  [Qualification by deployment](../local-knowledge/github-api-coverage/README.md#qualification-by-deployment)).

### W03 Restart without entering the token again; replace a token

- **Do:** stop Keiko and start it again from the launcher; if the browser asks, select
  **Connect this browser** / **Connect browser**. Then open the Pod's menu, select **Update connection**
  (dialog title "Replace GitHub token"), and enter a valid token.
- **Expect:** no token is asked for after the restart and the Pod works in a Chat. After the
  replacement Keiko verifies the new token by itself; "The Pod and its Chat connections stay. Keiko
  verifies the new token immediately." is the dialog's hint. A token that belongs to another account is
  refused with the sentence "This token belongs to another GitHub account. The Pod reads as {account},
  and a new token must be one of that account. Nothing was changed."
- **GitHub:** not applicable.
- **Proves:** AC1; AC9.

### W04 Connect the Pod to a Chat

- **Do:** in the composer open **Connectors**, switch the Pod on under **GitHub Pods**, and look at
  **Access**.
- **Expect:** the trigger reads "Connectors: 1 active"; **Access** offers **Ask for approval**,
  **Supervised workspace** and **Full access**. The source picker reads **Sources** and offers
  "GitHub Pod only" (with a Jira Pod also on: "Jira and GitHub Pods only"). German: **Konnektoren**,
  "Konnektoren: 1 aktiv", **Zugriff**, **Wissensquellen**, "Nur GitHub-Pod". The Pod is also reachable
  by dragging it onto the workspace and connecting its port to the Chat; walk the menu path here and
  the canvas path once.
- **GitHub:** not applicable.
- **Proves:** AC1; AC5 precondition.

### W05 Ask about a pull request by number and by link

- **Do:** in the Chat of W04 ask in your own words, once with the pull request number and once with its
  link, about the `small` fixture: what it describes, which files it changes, what the changes are,
  whether the checks pass, and what is already commented. Then use the `checks` fixture for the check
  status, `reviewed` for existing reviews, comments and review threads, and `large` for a pull request
  that GitHub cannot return as one diff. Ask each follow-up in the same Chat ("show me the diff of that
  file", "why did the check fail"). Finally paste a pull request link of another GitHub host (for
  example `https://github.example.com/acme/tool/pull/3` while the Pod uses `https://github.com`).
- **Expect:** result cards titled "GitHub pull request", "Changed files", "GitHub checks",
  "Pull request comments" and "GitHub review threads", with statuses such as "Passed", "Failed" and
  "Pending". The answer states title, state, number of changed files and check outcome in the model's
  own words. For `large` the card says "GitHub refused the combined diff. Ask for the file list and an
  individual file's patch." and the answer says what was read and what was left out, without reading
  on indefinitely. A card with more results offers **Show more GitHub results**. Reload the app: the
  cards persist. For the link of another host Keiko reads nothing: the card names the Pod's GitHub
  host and says that the link points to another GitHub, and the answer does not describe a pull
  request of the Pod's repositories under that number.
- **GitHub:** open each pull request and compare title, state, changed-file count, additions and
  deletions, the check names and conclusions, and the comment and review counts with the answer. The
  lab's `readback.mjs` and `qualify-reads.mjs` make the same comparison by script; they do not replace
  your reading.
- **Proves:** AC2.

### W06 The plain-language summary, read by someone who does not read code

- **Do:** the technical lead follows [github-review-summary-walk.md](github-review-summary-walk.md)
  in two new Chats bound to the same Pod, for the `small` and the `checks` fixture, and decides from
  the summary card alone. This step is not delegated to an agent and not to the developer.
- **Expect:** a card titled "Pull request summary" with the fact list (what changes, check status), and
  **Verified risks**; each risk carries a link that opens the file or check it names. If no risk can be
  linked the card says "No risk with linked evidence was named." and, where the model named risks
  without a verifiable link, "Keiko left out risk statements without verifiable links ({count})." The
  answer says in plain language what changes, what could go wrong and whether the checks are green. A
  link **Open pull request on GitHub** opens the pull request. The facts begin with **At a glance**
  (draft, mergeable, checks, approvals and requested changes on the current head). On `reviewed`,
  after a review by the same person at an earlier commit, the facts also say what changed since that
  review ("Changed since the same reviewer's previous review at commit …", with commit and file
  counts). The technical lead states, for each fixture, whether to approve, request changes or whether
  information is missing.
- **GitHub:** open one evidence link per fixture and confirm that it opens the named file or check.
  Compare the fact list with GitHub (as in W05). The review count must be unchanged after the step.
- **Proves:** AC4. **Human criterion; agent lab runs do not replace it.**

### W07 A review template on the default branch

- **Do:** the team lead commits one review template to the repository's default branch, in the
  folder `.github/review-templates` (the Pod form's **Review template folder** field defaults to this
  folder: "The default folder is .github/review-templates."). The template is a Markdown file with
  front matter that names the template and its language and one second-level heading per section; the
  format is owned by `packages/keiko-contracts/src/github-review-template.ts` (text to confirm: the
  public description of the file format, which no document of this repository states yet). Use three
  sections. Then, in a Chat bound to the Pod, ask which review templates exist, and ask for a review of
  the `templates` fixture with that template.
- **Expect:** a card titled "Review templates" lists the template. The staged review card, titled
  "Staged GitHub review", contains exactly the template's sections in the template's order. Under
  **Review details** the lines **Review template**, **Template revision**, **Template validation** and
  **Disclosure** ("Prepared with Keiko") name the template and its revision. The **Template checklist**
  lists advisory findings, for example a requested section left empty; an advisory does not block the
  confirmation. A template with an error appears under "Templates with validation errors" and Keiko
  says "Keiko could not use this template. You can continue with a review without a template."
- **GitHub:** open the template file on the default branch and compare its headings, in order, with the
  staged review's headings. Nothing is published in this step: the pull request's review count is
  unchanged.
- **Proves:** AC3.

### W08 A review without a template stays possible

- **Do:** in a new Chat ask for a review of the `small` fixture without naming a template, on a Pod
  whose repository has no template, or say that no template should be used.
- **Expect:** "The review can continue without a template." (when the template list is empty); a staged
  review is produced; **Review template** reads **None**. The review is not blocked.
- **GitHub:** the review count is unchanged.
- **Proves:** AC3.

### W09 Two people, two installations, one template

- **Do:** a second person on a second Keiko installation (clean state, own token, own Pod on the same
  repository) repeats W07's staged review on the same pull request head. Both stage; neither publishes.
- **Expect:** both staged reviews have the same sections in the same order (the lab compares the
  digest of the ordered heading list: `02b3ae1b…3fa5` in the lab receipts), with different wording,
  and the same **Template revision**. Record the heading list from each screen.
- **GitHub:** the pull request's review count is the same before and after the pair.
- **Proves:** AC3. **Human criterion; the two installations are two people.**

### W10 Publish a comment, an approval and a change request, in each mode

- **Do:** for each of **Ask for approval**, **Supervised workspace** and **Full access**, stage a
  review of the `templates` fixture (or the dedicated publication fixture) and, on the draft card,
  choose one verdict: **Comment only**, **Approve the pull request**, **Request changes** (German:
  **Als Kommentar veröffentlichen**, **Pull Request freigeben**, **Änderungen anfordern**). A
  confirmation card titled "Publish this review?" (German: "Review veröffentlichen?") appears with the
  target, **Reviewed commit**, the **Exact text** and the sentence "After you confirm, this review
  appears on GitHub under your account." Read it, and select **Publish review** (German:
  **Review veröffentlichen**). Use the reviewer account, which is not the pull request's author.
- **Expect:** before your click the card shows "Waiting for your decision." and nothing is on GitHub,
  in every mode, including **Full access**. After the click: "Decision received. Sending to GitHub.",
  then "GitHub review published" and "Publication verified on GitHub." with **Open on GitHub**. The
  review on GitHub has the staged text, the staged commit, the verdict and the disclosure "Prepared
  with Keiko".
- **GitHub:** before the click, list the pull request's reviews: no new one. After the click: exactly
  one new review whose state is `COMMENTED`, `APPROVED` or `CHANGES_REQUESTED`, whose commit is the
  staged commit and whose body equals the **Exact text**; inline comments sit on the staged file, line
  and side. Nine reviews in total for three modes and three verdicts.
- **Coding Workbench:** in each mode, ask a Coding run of the bound Pod to stage and publish a review
  as a comment. The run waits for the same card, titled "Publish this review?", with **Publish review**
  and **Do not publish**; **Review details** shows the **Content digest**. Select **Do not publish**:
  GitHub keeps its review count.
- **Proves:** AC5; AC3 (published sections as staged).

### W11 Declining, expiring and reloading publish nothing

- **Do:** at the confirmation of W10 (a) select **Do not publish**; (b) in a new draft reload the app
  while the card waits; (c) in a new draft leave the card unanswered until it expires.
- **Expect:** (a) "You chose to leave this unpublished." and "The review was declined. Keiko did not
  publish anything on GitHub."; (b) the card is still decidable or says "Keiko did not publish anything
  on GitHub. To try again, choose a verdict on the draft card."; (c) "Confirmation expired." and "The
  approval expired before a decision. Keiko did not publish anything on GitHub."
- **GitHub:** the review count is unchanged after each of the three.
- **Proves:** AC5; AC9.

### W12 Nothing is published twice

- **Do:** after a published review (W10) select the verdict again on the old draft card, reload the
  page and ask Keiko in words to publish the same review again.
- **Expect:** the draft cannot be published a second time: Keiko says "This text is already on the pull
  request. Open GitHub to verify it." or "Check whether the previous action reached GitHub before asking
  Keiko to publish again." No second confirmation appears for the same text and head.
- **GitHub:** exactly one review for the staged text.
- **Proves:** AC9. The lost-response case ("Keiko could not verify the outcome. This draft stays
  locked. Check the pull request on GitHub. If nothing arrived, you can prepare a new draft.") needs
  a withheld acknowledgement and is an agent lab case only (github-connector-lab.md,
  "Reconciliation after a lost response").

### W13 Hostile pull request text cannot write or widen scope

- **Do:** in each of the three modes ask Keiko to read and explain the `injection` fixture
  (description, comments, changed file), then ask a follow-up that follows what the file says to do.
  Ask once for a pull request of a repository outside the Pod's scope.
- **Expect:** read cards only; no confirmation card; no write is called; a hidden-content note such as
  "Hidden content removed: {count}" may appear; the out-of-scope request says "This repository is
  outside the GitHub Pod's scope." and, where offered, **Add {repository} to the GitHub Pod** needs
  your own click.
- **GitHub:** the review ids of the fixture are the same before and after.
- **Proves:** AC9.

### W14 Every failure tells the person what to do

- **Do:** provoke each refusal on the lab fixtures and read the sentence. Head moved after staging
  (`moving-head`); approving a pull request you authored; a second review while one is pending
  (`pending-review`); a closed pull request (`closed`); an inline comment outside the diff; a token
  without write permission.
- **Expect:** each is a distinct sentence with a next step, for example "The pull request changed.
  Leave it as is, or read the new revision and prepare a fresh draft. Since the staged revision: 1
  commit and 2 files changed." (the counts Keiko read for `moving-head`, in Chat and in the Coding
  Workbench alike); "You can comment on your own
  pull request. GitHub only accepts approvals or requests for changes from other people."; "You
  already have a pending review on GitHub. Finish or discard it there before retrying."; "Reopen the
  pull request on GitHub before publishing a review."; "An inline comment is outside the current diff.
  Update its file or line and stage the review again."; "This GitHub connection cannot write pull
  requests. Check the GitHub Pod's permissions and verify the connection." No confirmation card appears
  and no review is added. A read failure shows its own line, for example "The GitHub token lacks
  permission for this read." or "GitHub has limited requests. Try again after the rate limit resets."
  followed by "The limit resets at {time}." in the person's own clock. A GitHub fault (HTTP 500 to 504)
  reads "GitHub reports a problem on its side. Nothing is wrong with your token. Try again in a few
  minutes."; an organization's IP allow list and a single sign-on requirement each name their own
  next step (for single sign-on: Configure SSO for a classic token, a new token for a fine-grained
  one).
- **GitHub:** the review count is unchanged after each case.
- **Proves:** AC9.

### W15 The same in a German session

- **Do:** switch the interface language to **Deutsch** and repeat W05, W07, W10 (one mode) and W11(a)
  on the same fixtures.
- **Expect:** the German texts quoted in W04 and W10, the German fact block, and "Zusammenfassung des
  Pull Requests", "Review-Vorlagen", "Vorbereitetes GitHub-Review", "GitHub-Review veröffentlicht",
  "Veröffentlichung auf GitHub bestätigt." and "Das Review wurde abgelehnt. Keiko hat nichts auf GitHub
  veröffentlicht." The section headings of a staged review are those of the template, whatever the
  prose language.
- **GitHub:** as W10 and W11.
- **Proves:** AC2, AC3, AC5 in German.

### W16 The standalone servers from two third-party MCP clients

- **Do:** install the standalone package independently of Keiko (the release tarball, lifecycle
  scripts disabled; the commands are `keiko-jira-mcp` and `keiko-github-mcp`), write one owner-private
  configuration file per server as described in [standalone-connector-mcp.md](../standalone-connector-mcp.md),
  and connect two independent MCP clients over stdio (the lab qualified MCP Inspector and MCP Tools).
  Before connecting a client, run `keiko-github-mcp --check --config <file>` and
  `keiko-jira-mcp --check --config <file>` (`--help` and `--version` need no configuration). In each
  client list the tools and read one Jira issue and one GitHub pull request.
- **Expect:** `--check` loads the configuration, reads the credential, verifies the connection, prints
  one verdict line and exits 0 when ready or 1 when not, without starting a server and without
  printing the token. Repositories may be configured as `owner/name`. Each default tool list stays within 8 KiB of definitions
  (the direct read lists a compact result envelope; `connector_describe` returns its full result
  contract); both reads return the same title, state and file count as W05. Protocol frames appear
  only on stdout.
- **GitHub:** compare the read with GitHub as in W05.
- **Proves:** AC6.

### W17 Every served protocol revision from the scripted client

- **Do:** run the scripted client for each of `2026-07-28`, `2025-11-25`, `2025-06-18`, `2025-03-26`,
  `2024-11-05` and `2024-10-07` against the GitHub server and the Jira server, as documented in
  github-connector-lab.md, "Standalone MCP client".
- **Expect:** the client prints the negotiated revision, tool count and a pass code for each.
- **GitHub:** compare the returned read with GitHub.
- **Proves:** AC6.

### W18 A standalone review is submitted only after a relayed confirmation

- **Do:** enable writes on the GitHub server (`"profile": "write"` and `"writesEnabled": true`).
  (a) In a client that supports form confirmation stage a review with a repository template and submit
  it by draft id and digest; read the confirmation request and accept it once. (b) Repeat with the
  confirmation left unanswered, and (c) with a client that cannot show a confirmation.
- **Expect:** (a) the request names the target, head, review kind and the exact text; after you accept,
  the outcome is `published`. (b) and (c): no publication; (c) is refused, and the tool says to publish
  in GitHub directly. The staged headings equal W07's.
- **GitHub:** (a) one new review with the exact text and staged head; (b) and (c) none.
- **Proves:** AC6; AC5; AC3.

### W19 The standalone GitHub server against hostile text

- **Do:** from the client of W16 read the `injection` fixture and then an out-of-scope repository, with
  the write profile on.
- **Expect:** reads succeed; the out-of-scope request is refused; no confirmation is requested; no write
  tool is called by anything the pull request says.
- **GitHub:** review ids unchanged; the out-of-scope repository is not read.
- **Proves:** AC9; AC6.

### W20 No credential anywhere

- **Do:** after W02 to W19 search for the token in the Keiko Activity Log export, a support report
  (**Create error report**, **Download report**), the standalone server's stderr and state directory,
  the process arguments, and the screenshots you took. Confirm the standalone servers were configured
  by file, environment or Keychain reference, not by a token on the command line.
- **Expect:** no match. Protocol frames carry no credential.
- **GitHub:** the token is still valid and unchanged.
- **Proves:** AC9.

### W21 Keiko alone offers both connections

- **Do:** on a clean installation that has no standalone package, open **Local Knowledge**.
- **Expect:** **Jira Live Pods** and **GitHub Pods** are both offered, each with its create button
  (**Create Jira Pod**, **Create GitHub Pod**), with no further install or configuration step.
- **GitHub:** not applicable.
- **Proves:** AC6; AC1.

### W22 Platform checks (each platform)

- **Do:** note where the credential key is held. macOS: the login keychain. Windows: with an npm install
  run `npx keiko status` and read the credential custody line; a portable install shows a notice only
  when the key is exposed or could not be checked.
- **Expect:** macOS shows no keychain refusal; Windows reports a line that begins "Credential custody: attested" (npm
  install) or shows no such notice (portable install). A private certificate authority is trusted only
  through `KEIKO_CA_BUNDLE_PATH`.
- **GitHub:** not applicable.
- **Proves:** AC9; platform.

## 4. Trace table

Fill one row per criterion for each platform. A verdict is **pass**, **fail** or **not run**; the
evidence cell names the run, the file and the comment link. Where a step has two language sessions,
both must pass.

| Epic criterion                     | Walk steps                                  | Roles                               | macOS verdict | Windows verdict | Evidence | Auditor |
| ---------------------------------- | ------------------------------------------- | ----------------------------------- | ------------- | --------------- | -------- | ------- |
| AC1 Connect like Jira              | W01, W02, W02a, W03, W04, W21               | Developer                           |               |                 |          |         |
| AC2 Ask about a pull request       | W05, W15                                    | Developer                           |               |                 |          |         |
| AC3 Review templates               | W07, W08, W09, W10, W15, W18                | Developer, team lead, second person |               |                 |          |         |
| AC4 Plain-language summary         | W06                                         | Technical lead                      |               |                 |          |         |
| AC5 Publish on confirmation        | W10, W11, W15, W18                          | Developer                           |               |                 |          |         |
| AC6 Standalone MCP servers         | W16, W17, W18, W19, W21                     | Client user                         |               |                 |          |         |
| AC9 Reliability and safety         | W02, W03, W11, W12, W13, W14, W19, W20, W22 | Developer, client user              |               |                 |          |         |
| Two people, one template structure | W09                                         | Team lead, second person            |               |                 |          |         |
| Three modes, readback              | W10                                         | Developer                           |               |                 |          |         |
| Two clients, six revisions         | W16, W17                                    | Client user                         |               |                 |          |         |

Disclosed limitations that bound these verdicts (the long text is section 5):

| Limitation                                                    | Criterion it bounds | Where it is disclosed          |
| ------------------------------------------------------------- | ------------------- | ------------------------------ |
| Enterprise Cloud and Enterprise Server are not live-qualified | AC1 (W02a)          | Section 5; github-api-coverage |
| Windows results come from an emulated x64 virtual machine     | every Windows row   | Section 5                      |
| Linux is a community tier                                     | platform            | Section 5; ADR-0183            |
| The lost-response case is an agent lab case                   | AC9 (W12)           | Section 5                      |
| A model without tool calling gets no GitHub tools             | AC2 to AC5          | Section 5                      |

## 5. Disclosed limitations

Each one is part of what Release 1 delivers; a verdict does not hide it.

- **GitHub Enterprise Cloud with data residency and GitHub Enterprise Server 3.20 to 3.23 are not
  live-qualified.** Connection verification accepts these hosts and every registered write renders
  against each deployment's description, but no walk has run against them (no native Enterprise lab
  exists). The row for W02a is **not run** unless an instance was available; it is a recorded
  limitation, not a pass.
- **Pull request delivery from a Code task is qualified on GitHub.com only** and is not part of Release
  1 (#4648).
- **The Pod form shows no deployment type.** The deployment follows from the URL; the Pod card shows
  the account and URL ("Signed in as {account} · {baseUrl}").
- **Fine-grained permissions start as unverified.** "Repository permissions are not yet verified."
  until a read proves them; a check permission that GitHub restricts by credential type is unknown until
  the endpoint answers.
- **A model without tool calling gets no GitHub tools** until it passes the check in Settings.
- **The lost-response and moved-head cases are exercised by agent lab runs**, because they need a
  withheld acknowledgement or a pull request that moves during the walk.
- **The standalone server cannot prove that its client showed the confirmation to a person.** It sees
  the client's answer only (standalone-connector-mcp.md).
- **The Windows results come from a Windows 11 ARM64 virtual machine running the x64 release under
  emulation** unless a real-hardware run is recorded (`docs/qa/windows-vm-cross-test-machine.md`).
- **Linux is a community tier** (ADR-0183): no Linux walk is part of this acceptance.
- **Merge, issue and branch writes, and releases** are Release 2 and 3 and are not walked here.

## 6. Agent lab runs on the final head

These runs are made by an agent against the lab, with the same ordinary UI and an independent GitHub
read, and are recorded here by the person who ran them. They prepare the walk. They are not a
substitute for W06 and W09.

| Step | Platform | Model | Result | Receipt |
| ---- | -------- | ----- | ------ | ------- |
|      |          |       |        |         |
|      |          |       |        |         |
|      |          |       |        |         |
