import { describe, expect, it, vi } from "vitest";
import { reportWindowsGatewayServiceRetention } from "./uninstall-gateway-service.js";
import { makeCapturedIo } from "./test-support/cli-io.js";

const runGatewayServiceCli = vi.hoisted(() => vi.fn(() => Promise.resolve(0)));
vi.mock("./gateway-service.js", () => ({ runGatewayServiceCli }));

type Input = Parameters<typeof reportWindowsGatewayServiceRetention>[0];

function input(overrides: Partial<Input> = {}): Input {
  return {
    platform: "win32",
    env: { ProgramFiles: "C:\\PF" },
    io: makeCapturedIo().io,
    ...overrides,
  };
}

describe("Windows gateway service during application uninstall", () => {
  it("has no retention notice on another platform", () => {
    const captured = makeCapturedIo();
    expect(
      reportWindowsGatewayServiceRetention(input({ platform: "darwin", io: captured.io })),
    ).toBeUndefined();
    expect(captured.out()).toBe("");
    expect(runGatewayServiceCli).not.toHaveBeenCalled();
  });

  it("reports conditional retention without a Program Files marker", () => {
    const captured = makeCapturedIo();
    expect(reportWindowsGatewayServiceRetention(input({ env: {}, io: captured.io }))).toBe(
      "ownership-unverified",
    );
    expect(captured.out()).toContain("Any installed gateway service stays in place.");
    expect(runGatewayServiceCli).not.toHaveBeenCalled();
  });

  it.each([undefined, "user-local"])(
    "keeps a service without installation ownership proof (%s)",
    (management) => {
      const captured = makeCapturedIo();
      expect(
        reportWindowsGatewayServiceRetention(
          input({
            env: { ProgramFiles: "C:\\PF", KEIKO_PORTABLE_MANAGEMENT: management },
            io: captured.io,
          }),
        ),
      ).toBe("ownership-unverified");
      expect(captured.out().trim().split("\n")).toEqual([
        "keiko uninstall: this Keiko cannot verify ownership of the Windows runtime gateway. Any installed gateway service stays in place.",
      ]);
      expect(runGatewayServiceCli).not.toHaveBeenCalled();
    },
  );

  it.each(["organization-managed", "machine-managed", "not-a-known-mode"])(
    "keeps the service of an installation managed outside the app (%s)",
    (management) => {
      const captured = makeCapturedIo();
      expect(
        reportWindowsGatewayServiceRetention(
          input({
            env: { ProgramFiles: "C:\\PF", KEIKO_PORTABLE_MANAGEMENT: management },
            io: captured.io,
          }),
        ),
      ).toBe("managed-outside");
      expect(captured.out()).toContain(
        "managed outside this Keiko. Any installed gateway service stays in place.",
      );
      expect(runGatewayServiceCli).not.toHaveBeenCalled();
    },
  );
});
