#!/usr/bin/env node
import { runConnector } from "./application.js";
import { jiraConfig } from "./config.js";
import { composeJira } from "./jira-provider.js";

await runConnector("jira", jiraConfig, composeJira);
