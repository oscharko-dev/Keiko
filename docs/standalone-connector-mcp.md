# Standalone Jira and GitHub MCP servers

`@oscharko-dev/keiko-mcp-connectors` provides two local MCP servers for clients that start a
command over stdio. Each starts independently of Keiko. Jira connects to Jira Data Center.
GitHub connects to GitHub.com, Enterprise Cloud with data residency, or Enterprise Server.

## Install

Use the Node version required by the package. Once published, install it with
`npm install --global @oscharko-dev/keiko-mcp-connectors`. During qualification, install the
local tarball built by `npm run package:standalone-mcp` under `.keiko/standalone-mcp`.
The two commands are `keiko-jira-mcp`
and `keiko-github-mcp`. On Windows, use the installed command shim or configure the client to
start `node` with the absolute path to the matching installed `.mjs` entry.

Check the installation before you connect a client:

```sh
keiko-github-mcp --version
keiko-github-mcp --help
```

## Quickstart

1. Create an owner-private directory, for example `~/keiko-mcp`, and save the token in
   `github-token` and the configuration in `github.json` (see below).
2. Run the check from your own terminal. It loads the configuration, reads the credential and
   verifies the connection exactly as the server does at startup, prints one line and exits.
   It reads the Jira identity, or the GitHub identity and every scoped repository (also those
   that carry a numeric ID), opens the CA bundle, and opens the template directory and every
   template in it (a template the connector would refuse fails the check). Exit code `0`
   means ready, `1` means not ready, with one line that names the closed reason (for example SSO
   authorization, an IP allow list, a GitHub outage, or a rate limit with its reset time). It
   never prints the token or the URL.

   ```sh
   keiko-github-mcp --check --config /absolute/path/to/github.json
   ```

   The check opens the connector's state directory, and a state directory admits one running
   server. Stop the client's server first, or run the check before you add the server to the client.

3. Add the server to your MCP client and restart it. Always use absolute paths.

Only these clients' settings were verified against their official documentation when this guide was
written. Other clients that start a local command over stdio can use the same command and
arguments.

**Claude Desktop.** Open Settings, Developer, Edit Config. The file is
`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS and
`%APPDATA%\Claude\claude_desktop_config.json` on Windows. Add the entry, then quit and restart
Claude Desktop completely:

```json
{
  "mcpServers": {
    "keiko-github": {
      "command": "keiko-github-mcp",
      "args": ["--config", "/Users/me/keiko-mcp/github.json"]
    }
  }
}
```

On Windows, use `"C:\\Users\\me\\keiko-mcp\\github.json"` as the path. If the client cannot find
the command, give the absolute path of the installed command or of `node` and the `.mjs` entry.

**Claude Code.** Add it with the command line, or put the same `mcpServers` entry in a
project-level `.mcp.json`. `--scope user` makes it available in every project:

```sh
claude mcp add --transport stdio --scope user keiko-github -- keiko-github-mcp --config /Users/me/keiko-mcp/github.json
```

**Codex.** Add it with the command line, or add the table to `~/.codex/config.toml`:

```sh
codex mcp add keiko-github -- keiko-github-mcp --config /Users/me/keiko-mcp/github.json
```

```toml
[mcp_servers.keiko-github]
command = "keiko-github-mcp"
args = ["--config", "/Users/me/keiko-mcp/github.json"]
```

For Jira, use `keiko-jira-mcp` and the Jira configuration path in the same places. VS Code and
Cursor are not listed because their configuration formats could not be confirmed from their
official documentation at the time of writing.

## Configure a connection

Save an owner-private JSON file in a directory you control. Use Unix mode `0600` or an
owner-only Windows ACL for the file. Relative paths are relative to that file. Keep each
server's state in a separate owner-private directory.

```json
{
  "url": "https://jira.example.org",
  "stateDirectory": "./jira-state",
  "credential": { "kind": "file", "path": "./jira-token" },
  "templateDirectory": "./jira-templates"
}
```

For GitHub, list the repositories the server may touch as `"owner/name"`. The server looks each
one up once at startup through the verified connection and fails closed, with a message that
names the repository, when GitHub cannot be reached or the token cannot read it. Use
`defaultRepository` for the repository that is selected when a read omits it. With exactly one
repository you can leave the default out. Owners may contain an underscore, as in the app. A
scope holds at most 50 repositories; a longer list is refused before any request, and the
lookups run a few at a time.

```json
{
  "url": "https://github.com",
  "stateDirectory": "./github-state",
  "credential": { "kind": "file", "path": "./github-token" },
  "repositories": ["example-org/example-repo"],
  "defaultRepository": "example-org/example-repo",
  "language": "en"
}
```

An entry may also be `{ "owner": "example-org", "name": "example-repo" }`, or carry the numeric
`id` that GitHub reports (`{ "id": 123456, "owner": "...", "name": "..." }`), together with
`defaultRepositoryId`. An entry with an `id` is used as written and is not looked up. The same
choice exists for the organization template repository (`organizationTemplateRepository` or
`organizationTemplateRepositoryId`), which must be one of the listed repositories.

### Token permissions

Create a fine-grained personal access token for the repositories you list and grant only what
you use. When GitHub refuses a read, the result names the refusal rather than the token.

| Use                                                                                          | Fine-grained token permission                       |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Read pull requests, files, commits, comparisons and review templates                         | Metadata: read, Contents: read, Pull requests: read |
| Read commit statuses, workflow runs and jobs (why a check failed)                            | Commit statuses: read, Actions: read                |
| Read check runs and their annotations                                                        | see the note below                                  |
| Read issues                                                                                  | Issues: read                                        |
| Publish a review or reply to a review comment                                                | Pull requests: write                                |
| Create or update pull requests, request or remove reviewers                                  | Pull requests: write                                |
| Comment on an issue or pull request conversation, create or edit issues                      | Issues: write                                       |
| Create or delete a remote branch, merge, create or publish a release, generate release notes | Contents: write                                     |
| Re-run the failed jobs of a workflow run                                                     | Actions: write                                      |

GitHub does not list check runs and their annotations among the endpoints a fine-grained token can
call. If check results are reported as unavailable for a private repository, use a classic token
with the `repo` scope instead; Keiko reports a permission it could not prove as not verified, never
as granted. Create a fine-grained token on github.com at
`https://github.com/settings/personal-access-tokens/new`; on GitHub Enterprise Cloud with data
residency and on GitHub Enterprise Server use the same path on your instance. The same permissions
apply when you connect GitHub inside Keiko; see [Connecting GitHub](guides/connecting-github.md).

A read-only token cannot publish anything, even if writes are enabled. Jira uses a personal
access token with the permissions of its account: reads need Browse access to the projects, and
each write needs the same permission in Jira that the person would need to make it by hand.
Writes are off until you set both `"profile": "write"` and `"writesEnabled": true`.

An owner-only credential file holds the token as plain text; keep the directory and file
private (Unix `0700` and `0600`, or an owner-only Windows ACL). The same field can instead
reference an existing environment variable with `{"kind":"environment","name":"JIRA_PAT"}`
or a macOS Keychain entry with `{"kind":"keychain","service":"jira-lab","account":"reviewer"}`.
The keychain reference works on macOS only today; on Windows and Linux the server reports the
credential as unusable. Use an owner-only file on Windows if the application cannot pass an
environment reference.

On Windows, restrict the file to your account with `icacls`. Replace the path, then run it for the
configuration file, the token file and the state directory:

```bat
icacls "C:\Users\me\keiko-mcp\github-token" /inheritance:r /grant:r "%USERNAME%:F"
```

`/inheritance:r` removes the permissions the folder passes down and `/grant:r` leaves only your
account. For a directory, use `"%USERNAME%:(OI)(CI)F"`. The server refuses a configuration or
credential file that other accounts can read.

Save the configuration and token files as UTF-8 text; Windows PowerShell 5.1 writes UTF-16 with `>`.

The server refuses to start when Windows cannot inspect the configuration or a credential file. If
only the inspection of the state directory fails, it starts, and the Activity Log holds a
`security.vault.custody` warning with the outcome `unattested`, unless `KEIKO_LOG_LEVEL` leaves
warnings out.

If the server uses a private certificate authority, set `caBundle` to the trusted PEM file.

## Connect a client

Pass only the configuration file path to the command. Here is a Claude Code stdio entry.
Use the same command and arguments in any local client that supports stdio.
Keep the configuration file readable only by your OS account. On macOS, use file mode
`0600`. On Windows, restrict the file's ACL to its owner. Startup failures report a reason
and guidance on stderr. The Activity Log records the same reason once the state directory opens.

```json
{
  "mcpServers": {
    "keiko-jira": {
      "command": "keiko-jira-mcp",
      "args": ["--config", "/path/to/private/jira.json"]
    }
  }
}
```

In Codex, the equivalent server entry sets `command` and `args` under
`[mcp_servers.keiko-jira]` in its configuration. To add GitHub, use a second entry with the
GitHub command and GitHub configuration path.

Keiko can use the servers too, in place of a Jira or GitHub Pod. In **Settings → MCP**, select
**Add MCP server**. Give it a name such as `keiko-github` and choose **Program on this computer**.
Enter the full path of the installed command as **Start program**. Put `--config` on the first line
of **Arguments** and the configuration file's full path on the second. Keiko starts a local
program with a short search path: the program's own folder and the system folders (`/usr/bin` and
`/bin` on macOS and Linux, `System32` and the Windows folder on Windows). The command finds `node`
only if `node` is in the same folder. On macOS and Linux it is after a global npm install with
Homebrew, nvm or the Node.js installer. On Windows, npm puts the command in `%AppData%\npm`, away
from `node.exe`. Where `node` is not beside the command, enter the full path of `node` (or
`node.exe`) as **Start program**, and put the installed `keiko-github-mcp.mjs` (or
`keiko-jira-mcp.mjs`) on the first line of **Arguments**, before `--config`. Keiko also starts the
program with an environment of its own, without your shell's variables. A credential of the
`environment` kind therefore needs its value under **Advanced options → Environment values**
(`JIRA_PAT=…`, encrypted by Keiko); a `file` credential needs nothing more. Select **Save and
connect**.

The card shows `Connected · Tools: 4`. The default profiles change nothing in Jira or GitHub.
GitHub's `review` profile also stages review drafts in the server's local store: a new draft for
the same pull request replaces the person's earlier open draft, and nothing is published. Keiko's
own GitHub Pod treats staging as a read in the same way. Under **Edit → Tool permissions**, set each
of the four tools to **Read only**. Keiko treats a new tool as able to change data, so without
that, Ask for approval and Supervised workspace ask before every call. A Chat can
use every enabled server, with no Pod attached. With a write profile, leave the write executor's
permission at its default: Keiko answers a server's question only for a tool it treats as able to
change data, so a write tool set to **Read only** cannot confirm, and the server declines the
write. When a write tool asks for confirmation, Keiko
shows the server's question on an approval card in the Chat, in every mode, Full access included.
Approve lets the server write; Decline tells the server not to write, and the Chat names the
action as not confirmed and its outcome as unconfirmed, since Keiko cannot prove that the server
wrote nothing. In Ask for approval and Supervised workspace, Keiko first asks whether
the tool may run; when the server then asks, its question replaces that card with its own, since
approving the call never showed what the server is about to write. Jira's `"unconfirmedWrites":
true` lets Jira write without a question only for a client that cannot show one. Keiko shows
forms, so Jira still asks, and Keiko shows the card in every mode. A write that a Jira or
GitHub Pod governs takes a separate path: attach the Pod in Chat. That path does not use the
standalone server.
Keiko sets aside a tool whose input or result schema it does not accept, and names it on the
server's card in Settings. The server's other tools stay usable. The tests in
`packages/keiko-connector-mcp` check that Keiko accepts every tool of both servers.

Jira's default `everyday` profile offers issue reads. GitHub's `review` profile offers
pull request reads and local review staging. Each default tool list stays within 8 KiB of tool
definitions. Use `connector_discover` to search the rest of the profile. `connector_describe` returns the operation's schema and contract digest. The read
executor accepts that identity and digest together with the typed arguments.

## Templates, drafts, and publishing

For Jira, put Markdown skills exported from Keiko in `templateDirectory`. The Jira provider
applies the same template rules used in Keiko before dispatching a create.

For GitHub, Keiko reads `.github/review-templates` from the default branch. The format, with a
complete example, is described in Keiko's guide "Writing a GitHub review template"
(`docs/review-templates.md` in the repository). The optional
`organizationTemplateRepositoryId` points to one of the repositories already in scope. Use
`templateDirectory` for the local Markdown fallback. GitHub stages the assembled text with the
same headings, facts and provenance as Keiko. Prompts and the MCP skills extension expose
templates for clients that support them. The discovery tools and explicit template name also
work in clients without those features. If the catalog refresh exceeds its deadline, the client
gets a retryable template-source error and the Activity Log records the refusal.
The Activity Log distinguishes an unavailable source, a credential-floor refusal and an aborted
request without retaining the template text.

Jira lists its tools when the instance is temporarily unreachable. Staging and writing require
verification of the Jira account. If verification fails, check the connection, credential and TLS
trust before retrying.

Enable writes by setting both `"profile": "write"` and `"writesEnabled": true`. The write
executor appears only when both settings are present. On GitHub, select a review kind and
submit by draft ID and digest. A compatible client displays a confirmation with the target,
head and exact review text, including inline comments. Replies use the same confirmation
exchange. Confirm only after checking what will be published. The server sees the client's
answer and cannot verify that the client showed the request to a person.

GitHub requires an accepted protocol confirmation even when writes are enabled. If the MCP client
does not support the confirmation request (called elicitation in the MCP protocol), the refusal
is `confirmation-unavailable` and its guidance says that this MCP client cannot ask the person to
confirm. Copy the staged review text and publish it in GitHub yourself, or use a client that
supports confirmation. Keiko does; for other clients check their documentation, because this
guide does not list them. Jira also requires
confirmation by default. To allow unattended Jira writes from a client without forms, set
`"unconfirmedWrites": true` in addition to the write profile and write switch. The startup
Activity Log records this setting. A client with forms still asks for confirmation, and Jira
enforces its template rules on every client. Give each new Jira write a unique `writeKey` in the
write executor call and keep it for retries. Reusing the key with changed arguments is refused.
Jira verifies the actor and returns the original outcome for a matching key even if the client
cannot display a confirmation. This lookup sends no Jira mutation.
When a write result is uncertain, check the native record in Jira or GitHub. The journal
survives restarts and blocks another attempt at the same uncertain effect, even when two
different Jira arguments produce the same primary request. If Jira account verification or
journal access is unavailable, the result stays `pending`. Retry with the original key once
access returns. `not-dispatched` with `earlier-effect-unsettled` means the current call never
reached Jira. The result gives the earlier `actionDigest` and the unique `attemptDigest` for
the recorded write.

If you independently verify in Jira that the earlier action had no effect, stop the Jira
connector and run its entry point from your own terminal with the same owner-private configuration
and state.

```sh
keiko-jira-mcp --config /absolute/path/to/jira.json --record-no-effect ATTEMPT_DIGEST
```

Replace `ATTEMPT_DIGEST` with the full `attemptDigest` from the refusal and type it again at the
prompt. The Activity Log records the verification and records the release after the journal
commits it. The original write key still returns its recorded outcome. Use a fresh key for a
new write. If Jira did apply the effect or you cannot verify what happened, leave the original
attempt in place and reconcile in Jira.

The server uses stdout for MCP frames and stderr for short diagnostics. Its standalone
state holds the drafts, the mutation journal and the body-free Activity Log. Protect the
state directory as you would your local connector credentials. Give each connector its own
directory. A state directory admits one running process, including during local repair. A
directory in use or belonging to the other connector is refused at startup.

## Upgrade and restart

Settings are read once at startup, and the credential is read once per process. After you change
the configuration, the token file or an environment variable, or install a new version, restart
the MCP client (or its server entry) so it starts a new process. Run
`keiko-github-mcp --version` to see which version is installed, and `--check` to confirm the
connection before you restart the client. Keep each connector's state directory: it holds
drafts and the write journal.
