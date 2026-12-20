import { join } from "node:path";

export interface DevServerEnvOptions {
  readonly publicPort: number;
  readonly bffPort: number;
  readonly nextPort: number;
  readonly stateDir: string;
  readonly runtimeConfigPath: string;
}

/** Port 9 (discard) on loopback: nothing listens there, so a proxied request is refused at once. */
export const HERMETIC_DEAD_PROXY = "http://127.0.0.1:9";

/**
 * Hermetic outbound traffic for every Keiko server a Playwright suite starts. The startup update
 * preflight asks the public npm registry for the latest release, so whenever a release newer than
 * the checkout existed, the update notice covered controls and journeys failed on an unrelated click
 * (`update-notice ... intercepts pointer events`). Every non-loopback request goes to a closed
 * loopback proxy and fails at once; the preflight then reports the registry unavailable and shows no
 * notice. Loopback stays direct, so model mocks and the servers themselves are unaffected. Every
 * Playwright config spreads this into each web server's env (pinned by
 * dev-server-env-hermetic.static.test.ts).
 */
export const HERMETIC_OUTBOUND_ENV: Readonly<Record<string, string>> = Object.freeze({
  KEIKO_HTTP_PROXY: HERMETIC_DEAD_PROXY,
  KEIKO_HTTPS_PROXY: HERMETIC_DEAD_PROXY,
  KEIKO_NO_PROXY: "127.0.0.1,localhost,::1",
});

/**
 * A journey whose governed check installs the project's declared packages (the editor run
 * verification of #2215) needs the public npm registry: the verifier's dependency install reads the
 * registry through Keiko's own proxy (#4877), and the hermetic proxy above refuses it. Only that
 * registry's host goes direct. Keiko's own scope, the one the startup update check reads, is
 * pointed at the same closed loopback port, so the update check stays as hermetic as above and no
 * update notice can cover a control.
 */
export const PUBLIC_NPM_INSTALL_ENV: Readonly<Record<string, string>> = Object.freeze({
  KEIKO_NO_PROXY: `${HERMETIC_OUTBOUND_ENV.KEIKO_NO_PROXY ?? ""},registry.npmjs.org`,
  "npm_config_@oscharko-dev:registry": `${HERMETIC_DEAD_PROXY}/`,
});

/** The environment every Playwright suite gives the dev runner it starts on a prebuilt graph. */
export function devServerEnv(options: DevServerEnvOptions): Record<string, string> {
  return {
    KEIKO_OS_KEYCHAIN: "off",
    NODE_ENV: "test",
    KEIKO_DEV_UI_PORT: String(options.publicPort),
    KEIKO_DEV_BFF_PORT: String(options.bffPort),
    KEIKO_DEV_NEXT_PORT: String(options.nextPort),
    // The Playwright webServer command already runs a deterministic one-shot package build
    // before starting the dev runner. Starting the dev runner's package watch in the same E2E
    // process can rewrite packages/*/dist while the BFF is running under node --watch, producing
    // transient API 502s exactly as browser tests begin. Keep E2E on the hermetic, prebuilt graph.
    KEIKO_DEV_TEST_SKIP_PACKAGE_WATCH: "1",
    // Node's internal watch restarts do not emit an exit from the outer watcher process, so the
    // proxy can retain a stale ready=true state while the BFF port is briefly unavailable.
    // E2E runs against a prebuilt graph and must keep one stable BFF process for the whole suite.
    KEIKO_DEV_TEST_SKIP_BFF_WATCH: "1",
    KEIKO_DEV_MAX_RESTARTS: "0",
    KEIKO_DEV_NEXT_BUNDLER: "webpack",
    KEIKO_STATE_DIR: options.stateDir,
    KEIKO_UI_DATA_DIR: join(options.stateDir, "ui"),
    KEIKO_MEMORY_DIR: join(options.stateDir, "memory"),
    // #4213: a journey learns right after its turn instead of after the product's pause.
    KEIKO_MEMORY_LEARNING_IDLE_MS: "0",
    KEIKO_CONFIG_FILE: options.runtimeConfigPath,
    ...HERMETIC_OUTBOUND_ENV,
  };
}
