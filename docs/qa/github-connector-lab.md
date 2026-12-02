# GitHub connector qualification lab

## Standalone MCP client

The scripted client starts one local server over stdio. It discovers the server in the selected
protocol revision, lists its tools and invokes one named tool with arguments from a JSON file.
Use an absolute executable path and a private arguments file. Put credential references in the
standalone server configuration. The client prints the negotiated revision, tool count and pass or
failure code. Its programmatic caller can compare the returned result with the independently
observed GitHub state.

```sh
node scripts/testing/github-chat-lab/mcp-client.mjs \
  "$REVISION" "$TOOL" "$ARGUMENTS_FILE" -- "$SERVER_EXECUTABLE" "$SERVER_CONFIG"
```

The client supports the managed protocol revision `2026-07-28` and the legacy revisions
`2025-11-25`, `2025-06-18` and `2025-03-26`. Modern discovery uses `server/discover` with
per-request metadata. Legacy discovery uses `initialize` and verifies the returned revision before
sending `notifications/initialized`.

The hermetic test launches an SDK-backed stub as a separate process, verifies discovery and tool
listing, and checks a synthetic tool result for every claimed revision.

```sh
npm run build:packages
npx vitest run scripts/__tests__/github-chat-lab-mcp.test.mjs
```
