export type Invocation =
  | { readonly kind: "help" }
  | { readonly kind: "version" }
  | { readonly kind: "check"; readonly args: readonly string[] }
  | { readonly kind: "serve"; readonly args: readonly string[] };

/** Reads the command line. Only `--check` combines with `--config`; everything else stands alone. */
export function parseInvocation(args: readonly string[]): Invocation {
  const [first] = args;
  if (args.length === 1 && (first === "--help" || first === "-h")) return { kind: "help" };
  if (args.length === 1 && (first === "--version" || first === "-v")) return { kind: "version" };
  if (args.length === 3 && args.filter((arg) => arg === "--check").length === 1) {
    const rest = args.filter((arg) => arg !== "--check");
    if (rest.length === 2) return { kind: "check", args: rest };
  }
  return { kind: "serve", args };
}

export function usageText(command: string): string {
  return [
    `Usage: ${command} --config <absolute-path-to-owner-private-json>`,
    `       ${command} --check --config <absolute-path-to-owner-private-json>`,
    `       ${command} --help | --version`,
    "",
    "--config   Start the MCP server on stdio with this configuration file.",
    "--check    Load the configuration, read the credential and verify the connection,",
    "           then print one verdict line and exit. Exit code 0 means ready, 1 means not.",
    "--help     Show this text.  --version  Show the version.",
    "",
  ].join("\n");
}
