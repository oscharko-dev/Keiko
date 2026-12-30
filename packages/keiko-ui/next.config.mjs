/**
 * Static export (ADR-0011 D1): Next/React are build-time-only and the shipped runtime is the
 * node:http BFF, so the package gains zero runtime dependencies. Source maps are disabled so the
 * package-surface check (D6) ships no `.map` files; images are unoptimized because there is no Next
 * server at runtime to optimize them.
 */
import { writeProductDesignTokens } from "./design-tokens.mjs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { uiInputDigest } from "../../scripts/lib/ui-output-freshness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
writeProductDesignTokens(repoRoot);

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "export",
  // Next embeds this in inline scripts, so it also determines the packaged CSP hashes.
  generateBuildId: () => uiInputDigest(repoRoot),
  productionBrowserSourceMaps: false,
  images: { unoptimized: true },
  reactStrictMode: true,
  // The production build type-checks the shipped sources only. Tests, fixtures and test setup are
  // type-checked by `npm run typecheck` (tsconfig.json); checking them here as well pushed the
  // build past the default V8 heap of 2 GB-class CI runners (macOS) without checking any more of
  // what ships.
  typescript: { tsconfigPath: "tsconfig.build.json" },
  transpilePackages: ["@monaco-editor/react", "monaco-editor"],
  turbopack: {
    root: repoRoot,
  },
};

export default nextConfig;
