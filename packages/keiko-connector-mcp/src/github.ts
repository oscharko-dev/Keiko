#!/usr/bin/env node
import { runConnector } from "./application.js";
import { gitHubSetup } from "./config.js";
import { composeGitHubSetup } from "./github-provider.js";

await runConnector("github", gitHubSetup, composeGitHubSetup);
