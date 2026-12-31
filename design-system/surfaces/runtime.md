# Terminal, commands and runtime

Bounded execution, runtime probes and browser capture need distinct states wherever Keiko shows them. Their own windows (Terminal, Runtime, Container, Browser and the previews) were retired with [#4876](https://github.com/oscharko-dev/Keiko/issues/4876); the rules stay valid for results shown in the Workbench, Settings and diagnostics.

[Usage, cautions and accessibility](../guide.html#runtime) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/runtime.txt)

- Command results
- Runtime and container state
- Browser session and capture

## Current entry points

See the [Workbench](workbench.md) for command results and [Settings](settings.md) for runtime
configuration. The window registry, listed under [Shell](shell.md), defines the available window
types. The source index above records the migration baseline.

- [TerminalWidget.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/TerminalWidget.module.css)
