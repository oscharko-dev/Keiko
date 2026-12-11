import { mkdirSync, writeFileSync } from "node:fs";
import { CI_PORT, ciStateDir, ciProviderPath, writeCiMode } from "../support/coding-issue-ci.js";
import { runIssueDeliveryServer } from "./coding-issue-delivery-server.mjs";
import { createCiFixtureReader } from "./coding-issue-ci-fixture.mjs";

const stateDir = ciStateDir();
mkdirSync(stateDir, { recursive: true });
writeFileSync(ciProviderPath(stateDir), JSON.stringify({ reads: 0, rejectedTargets: 0 }));
writeCiMode(stateDir, "pending");
await runIssueDeliveryServer({ port: CI_PORT, ciReader: () => createCiFixtureReader(stateDir) });
