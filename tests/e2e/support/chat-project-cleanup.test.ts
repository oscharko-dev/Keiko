import { expect, it } from "vitest";
import { cleanChatProjects } from "./chat-project-cleanup.js";

it("tries both cleanup steps for every project and reports all failures in order", async () => {
  const calls: string[] = [];
  const unregister = new Error("unregister failed");
  const removal = new Error("removal failed");
  const result = cleanChatProjects(
    ["first", "second", "third"],
    (root) => {
      calls.push("unregister " + root);
      return root === "first" ? Promise.reject(unregister) : Promise.resolve();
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
      () => Promise.resolve(),
      () => undefined,
    ),
  ).resolves.toBeUndefined();
});
