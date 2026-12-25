// Which level a chat message takes is decided by design-system/messages.html, "from state to level".
// These checks keep three mistakes from coming back: a file left out of a send shown as a red
// failure, a limit the person can act on shown the same way, and a normal action dressed as the red
// stop button.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { SendAttachmentWarning } from "./AttachmentStrip";
import { SourceConnectionNotice } from "./SourceConnectionNotice";

const DESKTOP = join(process.cwd(), "src", "app", "components", "desktop");

function productSources(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return productSources(path);
    return /(?<!\.test)\.tsx?$/u.test(entry.name) ? [path] : [];
  });
}

describe("files left out of a send", () => {
  it("are never reported as a failure", () => {
    const session = readFileSync(join(DESKTOP, "hooks", "useChatSession.ts"), "utf8");
    const attachmentErrors = [...session.matchAll(/setReportedError\(([^;]*?)\);/gu)]
      .map(([, argument]) => argument ?? "")
      .filter((argument) => /notice|grounded|attachment/iu.test(argument));

    // These two are not about a file left out: a draft's files could not be kept, or not removed.
    expect(new Set(attachmentErrors)).toEqual(
      new Set(["DRAFT_ATTACHMENTS_UNSAVED_ERROR", "ATTACHMENT_CLEANUP_DEFERRED_ERROR"]),
    );
  });

  it.each([
    [
      { kind: "text", text: "scan.pdf holds no readable text." },
      "scan.pdf holds no readable text.",
    ],
    [{ kind: "grounded-refused" }, /Attachments are not supported for grounded chats/u],
    [{ kind: "grounded-dropped" }, /its attachments are not supported/u],
  ] as const)("are a warning at the composer (%o)", (warning, text) => {
    render(
      <I18nProvider>
        <SendAttachmentWarning warning={warning} />
      </I18nProvider>,
    );

    expect(screen.getByRole("status")).toHaveAttribute("data-tone", "warning");
    expect(screen.getByRole("status")).toHaveTextContent(text);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("a limit the person can act on", () => {
  it("is never sent through the failure path", () => {
    const shell = readFileSync(join(DESKTOP, "AppShell.tsx"), "utf8");
    const limits = [...shell.matchAll(/tone: "(\w+)",\s*title: t\("[^"]*Limit[^"]*"\)/gu)];
    const failures = [...shell.matchAll(/rejectForConnectionFailure\(\s*t\("([^"]+)"\)/gu)]
      .map(([, key]) => key ?? "")
      .filter((key) => /limit/iu.test(key));

    expect(limits.map(([, tone]) => tone)).toEqual(["warn", "warn"]);
    expect(failures).toEqual([]);
  });

  it("waits on the person at the workspace notice, and only a failure is an alert", () => {
    const notice = (tone: "danger" | "warn"): ReactElement => (
      <I18nProvider>
        <SourceConnectionNotice
          notice={{ tone, title: "Source limit reached" }}
          onDismiss={() => undefined}
          onForget={undefined}
        />
      </I18nProvider>
    );
    const view = render(notice("warn"));

    expect(document.querySelector("[data-connection-notice]")).toHaveAttribute("data-tone", "warn");
    expect(screen.queryByRole("alert")).toBeNull();

    view.rerender(notice("danger"));

    expect(screen.getByRole("alert")).toHaveTextContent("Source limit reached");
  });
});

describe("a notice", () => {
  // messages.html: errors and hints never time out, only confirmations do.
  it("is never taken away by a timer", () => {
    const timed =
      /setTimeout\(\s*(?:\(\)\s*(?::\s*void\s*)?=>\s*)\{?\s*set\w*(?:Notice|Warning|Error|Hint|Banner)\w*\(\s*(?:null|undefined|""|false)/u;

    expect("window.setTimeout(() => setSourceConnectionNotice(null), 10_000)").toMatch(timed);
    expect(
      productSources(join(process.cwd(), "src", "app")).filter((path) =>
        timed.test(readFileSync(path, "utf8")),
      ),
    ).toEqual([]);
  });
});

describe("chat actions", () => {
  it("never carry the red stop style", () => {
    const dressedAsStop = productSources(join(process.cwd(), "src", "app")).filter((path) =>
      /className=[^\n]*\bai-stop\b/u.test(readFileSync(path, "utf8")),
    );

    expect(dressedAsStop).toEqual([]);
  });
});
