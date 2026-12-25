import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "./browser-approval-api";
import * as crypto from "./browser-approval-crypto";
import * as keyStore from "./browser-approval-key-store";
import { personActionHeaders } from "./bff-correlation";
import { preparePairingWindowKey } from "./window-renewal-key";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function prepared(): Promise<{
  readonly saveWindow: ReturnType<typeof vi.fn>;
  readonly keep: () => Promise<void>;
}> {
  const saveWindow = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(keyStore, "createBrowserApprovalKeyStore").mockReturnValue({
    saveWindow,
  } as never);
  vi.spyOn(crypto, "createBrowserApprovalKey").mockResolvedValue({
    privateKey: {} as CryptoKey,
    publicKey: { x: "x", y: "y" },
  });
  const key = await preparePairingWindowKey("request-1");
  if (key === undefined) throw new Error("Missing window key");
  return { saveWindow, keep: key.keep };
}

describe("pairing window key", () => {
  it("keeps the key only once the server has bound it", async () => {
    const { saveWindow, keep } = await prepared();
    vi.spyOn(api, "requestBrowserChallenge").mockResolvedValue({ state: "unavailable" });
    await keep();
    expect(saveWindow).not.toHaveBeenCalled();
    vi.spyOn(api, "requestBrowserChallenge").mockResolvedValue({ state: "challenge" } as never);
    await keep();
    expect(saveWindow).toHaveBeenCalledOnce();
  });
});

describe("person action header", () => {
  it("is set only while the browser reports real input", () => {
    vi.stubGlobal("navigator", { userActivation: { isActive: false } });
    expect(personActionHeaders()).toEqual({});
    vi.stubGlobal("navigator", { userActivation: { isActive: true } });
    expect(personActionHeaders()).toEqual({ "x-keiko-person-action": "1" });
  });
});
