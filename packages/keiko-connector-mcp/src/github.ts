#!/usr/bin/env node
import { runConnector } from "./application.js";
import { gitHubConfig } from "./config.js";
import { composeGitHub } from "./github-provider.js";

await runConnector("github", gitHubConfig, composeGitHub);
