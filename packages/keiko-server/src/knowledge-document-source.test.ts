import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { updateCapsuleDetails } from "@oscharko-dev/keiko-local-knowledge";
import { expect, it } from "vitest";

import { podFixture } from "./_requirementSupport.js";
import { knowledgeDocumentSnapshot } from "./knowledge-document-source.js";

it.each(["new-read", "made-result"] as const)(
  "excludes Pods that deny raw content release from %s document scopes",
  async (admission) => {
    const fixture = await podFixture([
      { capsuleId: "cap-visible", text: "Visible passage." },
      { capsuleId: "cap-restricted", text: "Restricted passage." },
    ]);
    try {
      fixture.withStore((store) => {
        const [visible, restricted] = fixture.capsuleIds;
        if (visible === undefined || restricted === undefined)
          throw new Error("Missing seeded Pod");
        const snapshot = (): ReturnType<typeof knowledgeDocumentSnapshot> =>
          knowledgeDocumentSnapshot(fixture.deps, store, fixture.chatId, admission);
        expect(snapshot().scopes).toEqual(
          expect.arrayContaining([{ capsuleIds: [visible] }, { capsuleIds: [restricted] }]),
        );

        const policy = standardPodModelUsePolicy();
        updateCapsuleDetails(store, restricted, {
          modelUsePolicy: {
            ...policy,
            mode: "custom",
            operations: { ...policy.operations, rawContentRelease: "deny" },
          },
        });
        // Editing policy marks the index stale. Isolate the release check on a ready Pod.
        store._internal.db
          .prepare("UPDATE capsules SET lifecycle_state = 'ready' WHERE id = ?")
          .run(restricted);
        const current = snapshot();
        expect(current.scopes.map((scope) => scope.capsuleIds)).toEqual([[visible]]);
        expect(current.refusals).toEqual(["policy-denied"]);
      });
    } finally {
      fixture.cleanup();
    }
  },
);
