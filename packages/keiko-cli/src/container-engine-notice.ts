import type { CliIo } from "./runner.js";

// A suite may use the same host for several fixtures. A skipped backend is a host observation,
// independent of the verification verdict. Keep stdout machine-readable in JSON mode.
export function passedOverEngineNotice(io: CliIo): (engine: "docker" | "podman") => void {
  const shown = new Set<string>();
  return (engine) => {
    if (shown.has(engine)) return;
    shown.add(engine);
    const name = engine === "docker" ? "Docker" : "Podman";
    io.err(
      `Note: ${name} is installed but does not answer on this computer or does not run Linux ` +
        "containers, so the checks do not use it.\n",
    );
  };
}
