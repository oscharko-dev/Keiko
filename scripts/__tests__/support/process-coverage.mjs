// Set this inside the test worker. Only new Node processes inherit the directory.
// The worker itself uses Vitest's precise coverage session with Vite source maps.
import { inject } from "vitest";

const directory = inject("scriptCoverageDirectory");
if (directory) process.env.NODE_V8_COVERAGE = directory;
