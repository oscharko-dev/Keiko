import { expect, it } from "vitest";
import { cleanChatProjects } from "./chat-project-cleanup.js";

it("tries both cleanup steps for every project and reports all failures in order", async () => {
  const calls: string[] = [];
  const unregister = new Error("unregister failed");
  const removal = new Error("removal failed");
  const result = cleanChatProjects(
    ["first", "second", "third"],
    async (root) => {
      calls.push("unregister " + root);
      if (root === "first") throw unregister;
    },
    (root) => {
      calls.push("remove " + root);
      if (root === "second") throw removal;
    },
  );
  await expect(result).rejects.toMatchObject({ errors: [unregister, removal] });
  expect(calls).toEqual([
    "unregister first",
    "remove first",
    "unregister second",
    "remove second",
    "unregister third",
    "remove third",
  ]);
});

it("accepts an empty project list", async () => {
  await expect(
    cleanChatProjects(
      [],
      async () => {},
      () => {},
    ),
  ).resolves.toBeUndefined();
});
