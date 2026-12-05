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

For GitHub, choose the repository scope using the numeric repository IDs reported by GitHub.
Use `defaultRepositoryId` for whichever repository should be selected when a read omits it.

```json
{
  "url": "https://github.com",
  "stateDirectory": "./github-state",
  "credential": { "kind": "file", "path": "./github-token" },
  "repositories": [{ "id": 123456, "owner": "example-org", "name": "example-repo" }],
  "defaultRepositoryId": 123456,
  "language": "en"
}
```

An owner-only credential file holds the token as plain text; keep the directory and file
private (Unix `0700` and `0600`, or an owner-only Windows ACL). The same field can instead
reference an existing environment variable with `{"kind":"environment","name":"JIRA_PAT"}`
or a macOS Keychain entry with `{"kind":"keychain","service":"jira-lab","account":"reviewer"}`.
Use an owner-only file on Windows if the application cannot pass an environment reference.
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

Jira's default `everyday` profile offers issue reads. GitHub's `review` profile offers
pull request reads and local review staging. Each default tool list stays within 8 KiB of tool
definitions. Use `connector_discover` to search the rest of the profile. `connector_describe` returns the operation's schema and contract digest. The read
executor accepts that identity and digest together with the typed arguments.

## Templates, drafts, and publishing

For Jira, put Markdown skills exported from Keiko in `templateDirectory`. The Jira provider
applies the same template rules used in Keiko before dispatching a create.

For GitHub, Keiko reads `.github/review-templates` from the default branch. The optional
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

GitHub requires an accepted protocol confirmation even when writes are enabled. If the client
cannot relay one, copy the staged text and publish it directly in GitHub. Jira also requires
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
