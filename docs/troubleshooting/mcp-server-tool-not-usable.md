# An MCP server's tool is not usable in Keiko

| Field             | Value                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Severity          | Medium                                                                                                                                                                                |
| Surface           | Local UI                                                                                                                                                                              |
| Stable identifier | `settings.mcp.refusedTools`, `settings.mcp.refusedReason.invalid-name`, `settings.mcp.refusedReason.unsupported-input-schema`, `settings.mcp.refusedReason.unsupported-output-schema` |

**Symptom**

The server's card under **Settings → MCP servers** says
`Not usable in Keiko (<count>). The server's other tools work.` or
`None of this server's tools is usable in Keiko (<count>).` A line in the list reads
`A tool without a valid name · its name is not a valid tool name`, or names the tool with
`Keiko does not accept its input description` or `Keiko does not accept its result description`. Chat and the Coding Workbench do not offer that
tool. A server that worked with an earlier Keiko version can show this after an update.

**Root Cause**

Keiko admits only tool names of the MCP tool-name grammar: 1 to 128 characters, each a letter, a
digit, `_`, `.` or `-` ([ADR-0181](../adr/ADR-0181-shared-managed-mcp-host.md)). A name with a
space, `:` or `/` (for example `Get Weather`, `github:create_issue` or `search/files`) is set aside
whatever its schema. Its name is never shown, because a name outside the grammar can carry text
that is not a name. Earlier versions admitted any name up to 128 characters, so such a tool stops
working after the update. A tool whose input schema (`inputSchema`) or result schema
(`outputSchema`) Keiko does not accept is set aside by name. The server's other tools stay usable
in both cases.

Keiko applies the same rules to both schemas before any schema reaches a validator. A schema must
be a JSON object of at most 64 KiB, 2,048 nodes, 16 levels of nesting and 128 keys per object. A
`$schema`, if present, names JSON Schema 2020-12, 2019-09 or draft-07. A `$ref` points only into
the same schema (`#` or `#/…`), and the keywords `$id`, `$anchor`, `$dynamicRef`,
`$dynamicAnchor`, `$recursiveRef`, `$recursiveAnchor` and `$async` are refused. An input schema's
header declarations (SEP-2243) must also be admissible. A tool without a result schema is
admitted; its result is then not checked against one.

**Diagnostic Steps**

Open **Settings → MCP servers** and read the server's card. The count names how many tools the
server set aside; the reason on each line names the rule. The Activity Log records the listing
without any tool name:

```bash
keiko support export   # prints the path of the private report it writes
keiko support analyze <report.json> --json
```

The `mcp.managed.lifecycle` operation with phase `listed` carries `toolCount` and
`refusedToolCount`. A server that fails to connect at all is a different failure; its card says so.

**Resolution**

1. Ask the server's author to rename the tool to a name of the MCP grammar. Keiko does not rename
   tools, because the name is the tool's identity for every approval and Activity Log record.
2. For `Keiko does not accept its input description`, ask the author to correct the tool's input
   schema. For `Keiko does not accept its result description`, ask the author to correct its
   result schema (`outputSchema`) or to leave it out; changing the input schema does not help.
   The rules are under **Root Cause**; the [standalone connector guide](../standalone-connector-mcp.md)
   describes how Keiko's own connector servers meet them.
3. After the server changed, use **Check connection** on the card. The tool appears once its name
   and schema are admitted.
