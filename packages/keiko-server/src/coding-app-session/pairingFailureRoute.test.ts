// ADR-0141 (#4673): a browser whose first pairing failed still leaves one bounded, body-free line
// under the pairing's own correlation id, while the general diagnostic ingest stays protected.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { buildRedactor, type UiHandlerDeps } from "../deps.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import { createRunRegistry } from "../runs.js";
import { UI_HOST } from "../server.js";
import { createInMemoryUiStore } from "../store/index.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { closeUiTestServer, startUiTestServer } from "../ui-test-server/_support.js";
import {
  CODING_APP_SESSION_PAIRING_FAILURE_PATH,
  PAIRING_FAILURE_REPORTS_PER_WINDOW,
} from "./pairingFailureRoute.js";

const CORRELATION_ID = "req_pairing-failure-0001";
const OP = "coding-app-session.pairing.failure-reported";

afterEach(() => {
  resetServerLogger();
});

describe("failed first pairing evidence (ADR-0141)", () => {
  it("records a cold pairing failure under its own correlation and keeps the general ingest protected", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const { channel } = createPairedBrowserFixture();
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-pairing-failure-")));
    const deps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      store: createInMemoryUiStore(),
      codingAppSessionChannel: channel,
    };
    const { server, port } = await startUiTestServer({
      staticRoot: root,
      csp: "default-src 'none'",
      handlerDeps: deps,
    });
    const origin = `http://${UI_HOST}:${String(port)}`;
    const post = (path: string, body: unknown): Promise<Response> =>
      send(path, JSON.stringify(body));
    const send = (path: string, body: string): Promise<Response> =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Keiko-CSRF": "1",
          "X-Keiko-Correlation-Id": CORRELATION_ID,
          Origin: origin,
        },
        body,
      });
    try {
      // The protected ingest still refuses an unpaired browser.
      expect((await post("/api/diagnostics/client", { message: "x" })).status).toBe(401);
      expect(
        (await post(CODING_APP_SESSION_PAIRING_FAILURE_PATH, { errorKind: "timeout" })).status,
      ).toBe(204);
      const lines = sink.events.filter((event) => event.op === OP);
      expect(lines).toHaveLength(1);
      const persisted = expectActivityLogProof(
        "coding-app-session.pairing.failure-reported.kind",
        formatActivityLogProofLine(lines[0] ?? {}),
      );
      expect(persisted).toMatchObject({
        correlationId: CORRELATION_ID,
        reportedErrorKind: "timeout",
        errorKind: "timeout",
      });

      // Anything wider than one closed kind is refused and records nothing.
      // A parsed `status` field never impersonates the parser's own 413 (#4673).
      for (const body of [
        {},
        { errorKind: "free text" },
        { errorKind: "timeout", detail: "x" },
        { status: 413 },
      ]) {
        expect((await post(CODING_APP_SESSION_PAIRING_FAILURE_PATH, body)).status).toBe(400);
      }
      // The bounded parser's own refusals stay distinct: malformed JSON 400, a body over the cap 413.
      expect((await send(CODING_APP_SESSION_PAIRING_FAILURE_PATH, "{errorKind")).status).toBe(400);
      expect(
        (await send(CODING_APP_SESSION_PAIRING_FAILURE_PATH, `{"errorKind":"${"x".repeat(512)}"}`))
          .status,
      ).toBe(413);
      for (let sent = 1; sent < PAIRING_FAILURE_REPORTS_PER_WINDOW; sent += 1) {
        expect(
          (await post(CODING_APP_SESSION_PAIRING_FAILURE_PATH, { errorKind: "unavailable" }))
            .status,
        ).toBe(204);
      }
      expect(
        (await post(CODING_APP_SESSION_PAIRING_FAILURE_PATH, { errorKind: "unavailable" })).status,
      ).toBe(429);
      expect(sink.events.filter((event) => event.op === OP)).toHaveLength(
        PAIRING_FAILURE_REPORTS_PER_WINDOW,
      );
    } finally {
      await closeUiTestServer(server);
      await rm(root, { recursive: true, force: true });
    }
  });
});
