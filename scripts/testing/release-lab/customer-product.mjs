import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { writeCustomerShapeGatewayConfig } from "../../lib/customer-shape-litellm-twin.mjs";
import {
  createRepository,
  lifecycle,
  reservePort,
} from "../qualify-coding-workbench-customer-shape.mjs";
import { addCodingProject } from "./customer-coding-task.mjs";

/** One installed product with its own state, project, gateway settings and port. */
export async function setupProduct(root, profile, artifact, twin) {
  const stateDir = join(root, "state");
  const config = join(root, "gateway.json");
  const repository = join(root, "project");
  const port = await reservePort();
  const pairingSecret = randomBytes(32).toString("hex");
  writeCustomerShapeGatewayConfig(config, twin.baseUrl, {
    pod: profile === "pod-turns",
    recovery: profile === "workbench-recovery",
  });
  createRepository(repository, "https://code.example.invalid/team/synthetic.git");
  if (profile === "windows-application-control") addCodingProject(repository);
  const cli = lifecycle(artifact.installDir, stateDir, port, config, pairingSecret, {
    npmRuntime: true,
  });
  let running = false;
  return {
    profile,
    stateDir,
    repository,
    pairingSecret,
    twin,
    port,
    start() {
      running = true;
      cli("start");
    },
    stop() {
      if (!running) return;
      cli("stop");
      running = false;
    },
  };
}
