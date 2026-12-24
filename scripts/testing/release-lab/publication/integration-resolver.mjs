// Process-local transport for the unmodified resolver. Neither the parent nor a test worker
// has its fetch implementation replaced. Every absent request is a hard capture failure.
import { URL } from "node:url";
import { resolveEvidence } from "../../../resolve-verified-tree-evidence.mjs";
import { records } from "./capture.mjs";
import { requireProof } from "../workbench/evidence.mjs";

const { read } = records(process.cwd());
globalThis.fetch = async (target) => {
  const url = new URL(target);
  requireProof(url.origin === "https://api.github.com", "unexpected replay origin");
  const record = read(url.pathname.slice(1) + url.search);
  return globalThis.Response.json(record.body, { status: record.status });
};

const result = await resolveEvidence();
process.stdout.write(JSON.stringify(result));
