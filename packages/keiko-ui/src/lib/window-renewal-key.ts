"use client";

import type { BrowserApprovalPublicKey } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { requestBrowserChallenge } from "./browser-approval-api";
import { createBrowserApprovalKey, windowApprovalId } from "./browser-approval-crypto";
import { createBrowserApprovalKeyStore } from "./browser-approval-key-store";
import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorEvidence } from "./client-error-evidence";
import { bffRequestErrorKind } from "./http";

/** A fresh key for the window a launcher is pairing: public half to the server, private half kept. */
export interface PairingWindowKey {
  readonly publicKey: BrowserApprovalPublicKey;
  readonly keep: () => Promise<void>;
}

export async function preparePairingWindowKey(
  correlationId: string,
): Promise<PairingWindowKey | undefined> {
  try {
    const origin = window.location.origin;
    const key = await createBrowserApprovalKey(correlationId);
    const approvalId = await windowApprovalId(key.publicKey);
    const store = createBrowserApprovalKeyStore(origin);
    return {
      publicKey: key.publicKey,
      keep: async (): Promise<void> => {
        const record = { privateKey: key.privateKey, approvalId, origin };
        try {
          // The pair route answers every attempt alike. Only a key the server bound gets a
          // challenge, so a refused link never replaces the key that still works.
          const bound = await requestBrowserChallenge(
            { purpose: "renew", subjectId: approvalId },
            undefined,
            correlationId,
          );
          if (bound.state !== "challenge") return;
          await store.saveWindow(record, correlationId);
        } catch (error) {
          // Pairing stands; only renewing after a break needs the kept key.
          reportClientDiagnostic("Window renewal key could not be kept.", {
            correlationId,
            errorKind: bffRequestErrorKind(error),
            errorEvidence: clientErrorEvidence(error),
          });
        }
      },
    };
  } catch (error) {
    // Pairing still works; only renewing after a break needs the key.
    reportClientDiagnostic("Window renewal key is unavailable.", {
      correlationId,
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
    return undefined;
  }
}
