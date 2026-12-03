// Preloaded into the child process that runs the checked-in author workflow script. It replaces
// `fetch` with a scripted GitHub and records every request, so the script itself runs unchanged.
import { appendFileSync } from "node:fs";

const scenario = JSON.parse(process.env.KEIKO_LAB_FAKE_GITHUB ?? "{}");
const log = process.env.KEIKO_LAB_FAKE_LOG;
const ROOT = "https://api.github.com/repos/example-team/synthetic-lab-reset";
const json = (value, status = 200) => globalThis.Response.json(value, { status });

globalThis.fetch = (input, init = {}) => {
  const url = String(input);
  const method = init.method ?? "GET";
  appendFileSync(log, `${JSON.stringify({ method, url, body: init.body })}\n`);
  if (init.redirect !== "error") throw new Error("Unscripted redirect policy");
  if (url === ROOT) return Promise.resolve(json(scenario.repository));
  if (url.startsWith(`${ROOT}/pulls?`)) return Promise.resolve(json(scenario.existing ?? []));
  if (url === `${ROOT}/pulls` && method === "POST")
    return Promise.resolve(json({}, scenario.createStatus ?? 201));
  throw new Error("Unscripted fixture route");
};
