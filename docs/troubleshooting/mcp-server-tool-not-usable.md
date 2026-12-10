# An MCP server's tool is not usable in Keiko

| Field             | Value                                                                  |
| ----------------- | ---------------------------------------------------------------------- |
| Severity          | Medium                                                                 |
| Surface           | Local UI                                                               |
| Stable identifier | `settings.mcp.refusedTools`, `settings.mcp.refusedReason.invalid-name` |

**Symptom**

The server's card under **Settings → MCP servers** says
`Not usable in Keiko (<count>). The server's other tools work.` or
`None of this server's tools is usable in Keiko (<count>).` A line in the list reads
`A tool without a valid name · its name is not a valid tool name`, or names the tool with
`Keiko does not accept its input description`. Chat and the Coding Workbench do not offer that
tool. A server that worked with an earlier Keiko version can show this after an update.

**Root Cause**

Keiko admits only tool names of the MCP tool-name grammar: 1 to 128 characters, each a letter, a
digit, `_`, `.` or `-` ([ADR-0181](../adr/ADR-0181-shared-managed-mcp-host.md)). A name with a
space, `:` or `/` (for example `Get Weather`, `github:create_issue` or `search/files`) is set aside
whatever its schema. Its name is never shown, because a name outside the grammar can carry text
that is not a name. Earlier versions admitted any name up to 128 characters, so such a tool stops
working after the update. A tool whose input or result schema Keiko does not accept is set aside
by name. The server's other tools stay usable in both cases.

**Diagnostic Steps**

Open **Settings → MCP servers** and read the server's card. The count names how many tools the
server set aside; the reason on each line names the rule. The Activity Log records the listing
without any tool name:

```bash
keiko support export   # prints the path of the private report it writes
keiko support analyze <report.json> --json
```

The `mcp.managed.lifecycle.line` event with phase `listed` carries `toolCount` and
`refusedToolCount`. A server that fails to connect at all is a different failure; its card says so.

**Resolution**

1. Ask the server's author to rename the tool to a name of the MCP grammar. Keiko does not rename
   tools, because the name is the tool's identity for every approval and Activity Log record.
2. For a schema reason, ask the author for an input schema Keiko accepts; the
   [standalone connector guide](../standalone-connector-mcp.md) describes what Keiko admits.
3. After the server changed, use **Check connection** on the card. The tool appears once its name
   and schema are admitted.
