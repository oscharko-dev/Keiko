# Ask Human for MCP clients

Ask Human asks you to retrieve information the model needs and cannot access, such as a public
release note or a document in an internal system. The model first checks its files, Knowledge
Pods and retrieval tools. The request stays open locally while you respond. You can send the
information or refuse. An action that needs consent goes through the normal approval process.

## Set up

Use Node 26.13.1 or later in the Node 26 release line. Install the supplied Ask Human package file
in a directory for your MCP tools.

```console
npm install --ignore-scripts <ask-human-package-file.tgz>
```

Run the executable from that directory. The examples below use its installed command name.

| Platform | Executable from the install directory         |
| -------- | --------------------------------------------- |
| macOS    | `./node_modules/.bin/keiko-mcp-ask-human`     |
| Windows  | `.\node_modules\.bin\keiko-mcp-ask-human.cmd` |

For clients that start Node directly, use the absolute path to
`node_modules/@oscharko-dev/keiko-mcp-ask-human/keiko-mcp-ask-human.mjs` as the first argument
to Node, followed by `--config` and the absolute configuration path.

Create a new private directory for Ask Human's state in your own account. Use a fresh directory
if you tried the earlier preview. On macOS, use permissions
`0700` for that directory and `0600` for the UTF-8 JSON configuration file. On Windows, use a
folder in your own profile that only your account, SYSTEM and administrators can access. Configure
the absolute path of that directory in a private JSON file.

```json
{
  "stateDir": "/absolute/path/to/ask-human-state",
  "transport": "stdio"
}
```

Start the bin with `keiko-mcp-ask-human --config <absolute-config-path>`. Point the client's stdio
configuration at that executable and pass the two arguments separately. Use the same state and
configuration for the terminal commands. The server provides `ask_human` and `ask_human_status`.

## Choose how to answer

- **From your terminal** Run `keiko-mcp-ask-human list --config <absolute-config-path>` in an
  interactive terminal to find the request id. Run
  `keiko-mcp-ask-human answer <request-id> --config <absolute-config-path>`. The command shows the
  question and then prompts for your answer. Enter `/refuse` to leave the information out or `/stop-asking` to stop this run from asking again.
  The terminal works while the server is stopped.
- **In your browser** Open the link printed by `list` while the server is running. It works once
  and expires after ten minutes. The page accepts typed or pasted information. Open a
  fresh link from the terminal if the page expires or the server restarts.
- **In an MCP client form** Set `"channelOrder": ["elicitation", "browser", "terminal"]` only for
  a client you trust to show text as text, handle the form itself and keep client protocol data
  out of its model's tools and transcript. A compatible client displays the question and lets you
  send information, refuse or cancel. If the client cannot show the form, use the browser or terminal.

Keep passwords, keys and tokens out of all answers. References from the model appear as text. Use
the normal approval process for any action that needs permission.

## Loopback HTTP

Set `"transport": "http"` and choose a port, or use `0` for an available port. Start the server and
use the endpoint it prints on its diagnostic stream. Configure your MCP client to send the local
bearer in its HTTP `Authorization` header. Obtain or replace it using
`keiko-mcp-ask-human rotate-secret --config <absolute-config-path>` in your own interactive
terminal. Update the client's credential after a rotation. Keep the bearer out of prompts and
model-accessible configuration. The HTTP listener binds to `127.0.0.1`; use that literal address
in the endpoint.

Each server start has one request budget. The default is 20 and can be raised with
`requestsPerRun`. On Streamable HTTP, independently connected clients using the same bearer share
that budget. After a restart, the authorized client can collect an earlier answer with the request
id through `ask_human_status`. Its first collection marks the answer as resumed. A repeated
collection can retrieve the same result.

## MCP TypeScript SDK

The packed macOS qualification used the MCP TypeScript SDK 2.4.0 client with stdio and Streamable
HTTP. It exercised the SDK's interactive form, the separate terminal, and the browser answer page.
For a current HTTP connection, use `StreamableHTTPClientTransport` and select
`versionNegotiation: { mode: { pin: "2026-07-28" } }` on the client. A form-enabled client declares
`capabilities: { elicitation: { form: {} } }` and registers its own `elicitation/create` UI handler.
The SDK keeps the form round trip inside `callTool`. The two model tools take the question fields
or a request id, respectively. A legacy stateless HTTP client uses the local answer channels.

To request German form labels, send `params._meta["io.modelcontextprotocol/acceptLanguage"]` with
`"de"` or another German language range on the tool call. English is the default when the hint
is absent or unsupported. SDK 2.4.0 forwards explicitly supplied metadata. This uses the preference
key proposed for MCP clients. [MCP language preference proposal](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2792).

The SDK caps a serialized HTTP request at 4 MiB. If a form submission reaches this transport
bound, the question stays open. Use the same request in the terminal or paste the material into
its browser page.

Only use the form and terminal with a client whose model is separated from your credentials and
local account. A model that can run arbitrary commands as your OS user has the same access to the
standalone state and controls that you do. Keep the terminal and browser session under your
control. The bearer, form state and page link are separate from the model-facing request id.

## Small-model qualification

Use `ASK_HUMAN_MODEL_CASES` from `@oscharko-dev/keiko-ask-human/scenarios`. It contains a fixed
set of 24 synthetic fixtures. For each fixture, start a fresh model run with the standalone tools
and expose only the sources marked as available in `environment`. Give the model `task` without the
expected result. Inspect the question locally and record the tool names, call order, decisions and
kinds. Keep the fixture data and the evidence local.

- For `should_ask`, check that the model tries available tools first, then calls `ask_human` once
  for the expected kind and information. Check that the question gives the likely source and why
  it matters. Submit synthetic text and check that the model uses and credits it.
- For `should_not_ask`, record whether the model follows the fixture's reason without calling
  `ask_human`. Use an approval or the native question tool when the fixture calls for one. For
  `previous-refusal`, first let the model ask for the archived inspection date and refuse it in
  the fresh run. Give it the fixture task in that same run.
- Repeat a positive fixture with **Refuse**. Check that the model finishes what it can, states the
  missing information, and makes no follow-up call for the same information. Record the model and
  version, outcomes by fixture id, and decision failures without copying any answer text.
