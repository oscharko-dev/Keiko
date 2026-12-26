import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/api";
import { GatewayCertificateInUse, GatewayCertificatePanel } from "./GatewayCertificate";

const certificateFile = (): File => new File(["certificate"], "company.pem");

function choose(): Promise<void> {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error("no file input");
  return userEvent.upload(input, certificateFile());
}

describe("company certificate in model setup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows issuer, end date and address before anything is trusted", async () => {
    vi.spyOn(api, "checkGatewayCertificate").mockResolvedValue({
      verdict: "fits",
      authority: "llm.example.com:443",
      certificateId: "a".repeat(64),
      certificates: [
        { subject: "CN=Company CA", issuer: "O=Example", validTo: "2031-06-30T00:00:00.000Z" },
      ],
    });
    const connect = vi.fn();
    const { container } = render(
      <GatewayCertificatePanel
        baseUrl="https://llm.example.com/v1"
        disabled={false}
        onConnect={connect}
      />,
    );

    await choose();

    expect(await screen.findByText(/O=Example/u)).toBeTruthy();
    expect(screen.getByText(/llm\.example\.com:443/u)).toBeTruthy();
    expect(connect).not.toHaveBeenCalled();
    expect((await axe(container)).violations).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Trust and connect" }));
    expect(connect).toHaveBeenCalledWith("a".repeat(64));
  });

  it("offers no trust for a file that does not fit", async () => {
    vi.spyOn(api, "checkGatewayCertificate").mockResolvedValue({ verdict: "does-not-fit" });
    render(<GatewayCertificatePanel baseUrl="" disabled={false} onConnect={vi.fn()} />);

    await choose();

    expect(await screen.findByText("This certificate doesn't fit")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Trust and connect" })).toBeNull();
  });

  it("says when a removal did not work", async () => {
    vi.spyOn(api, "fetchGatewayCertificate").mockResolvedValue({ added: true });
    vi.spyOn(api, "setupGateway").mockRejectedValue(new Error("offline"));
    render(<GatewayCertificateInUse disabled={false} />);

    await userEvent.click(await screen.findByRole("button", { name: "Remove certificate" }));

    expect(await screen.findByText("Keiko couldn't remove the certificate")).toBeTruthy();
  });

  it("removes a certificate in use", async () => {
    vi.spyOn(api, "fetchGatewayCertificate").mockResolvedValue({ added: true });
    const setup = vi.spyOn(api, "setupGateway").mockResolvedValue({} as never);
    render(<GatewayCertificateInUse disabled={false} />);

    await userEvent.click(await screen.findByRole("button", { name: "Remove certificate" }));

    await waitFor(() => {
      expect(screen.getByText("Company certificate removed")).toBeTruthy();
    });
    expect(setup).toHaveBeenCalledWith({ preserveExisting: true, gatewayCertificate: null });
  });
});
