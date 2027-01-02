import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import type { PackageSourceCause } from "@oscharko-dev/keiko-contracts";

import { PackageSourceNotice } from "./PackageSourceNotice";

// Every cause by name: a new one does not compile until it is listed here.
const CAUSES = Object.keys({
  "login-missing": true,
  "login-rejected": true,
  "access-denied": true,
  "rate-limited": true,
  "proxy-blocked": true,
  "proxy-auth-required": true,
  unreachable: true,
  "certificate-unknown": true,
  "certificate-invalid": true,
  "login-unusable": true,
} satisfies Record<PackageSourceCause, true>) as readonly PackageSourceCause[];

describe("the package source notice", () => {
  it.each(CAUSES)("says what to do for %s, calmly and accessibly", async (cause) => {
    const { container } = render(<PackageSourceNotice cause={cause} status={401} />);
    expect(screen.getByRole("status")).toHaveTextContent("Your files and task are safe.");
    expect(screen.getByRole("status")).not.toHaveTextContent("sourceNotice.");
    expect(screen.getByRole("status")).not.toHaveAttribute("data-tone", "danger");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("marks a setup step as a hint and a waiting state as a warning", () => {
    render(<PackageSourceNotice cause="login-missing" />);
    render(<PackageSourceNotice cause="login-rejected" />);
    const [setup, waiting] = screen.getAllByRole("status");
    expect(setup).toHaveAttribute("data-tone", "hint");
    expect(waiting).toHaveAttribute("data-tone", "warn");
  });

  it("offers to try again only where that can be done", async () => {
    const onRetry = vi.fn();
    render(<PackageSourceNotice cause="unreachable" onRetry={onRetry} />);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("keeps the focused button while a retry runs", async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<PackageSourceNotice cause="unreachable" onRetry={onRetry} />);
    const retry = screen.getByRole("button", { name: "Try again" });
    retry.focus();
    rerender(<PackageSourceNotice cause="unreachable" onRetry={onRetry} busy />);
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(retry);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("names the sign-in file and the status only where they apply", () => {
    render(<PackageSourceNotice cause="login-rejected" status={401} loginFile="~/.npmrc" />);
    render(<PackageSourceNotice cause="unreachable" loginFile="~/.npmrc" />);
    const [login, offline] = screen.getAllByRole("status");
    expect(login).toHaveTextContent("~/.npmrc");
    expect(login).toHaveTextContent("HTTP 401");
    expect(offline).not.toHaveTextContent("~/.npmrc");
  });
});
