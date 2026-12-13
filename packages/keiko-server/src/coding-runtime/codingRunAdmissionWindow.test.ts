import { expect, it, vi } from "vitest";
import { deferred } from "../_support.js";
import {
  CodingRunAdmissionWindow,
  type CodingRunAdmissionActor,
} from "./codingRunAdmissionWindow.js";

function fixture(): {
  readonly create: ReturnType<
    typeof vi.fn<(durable: () => void) => CodingRunAdmissionActor<Actor>>
  >;
  readonly window: CodingRunAdmissionWindow<Actor>;
  readonly release: ReturnType<typeof vi.fn<() => void>>;
} {
  const release = vi.fn<() => void>();
  const create = vi.fn((durable: () => void): CodingRunAdmissionActor<Actor> => ({
    actor: { durable, awaitingReap: false },
    releaseUnadmitted: release,
  }));
  return {
    create,
    release,
    window: new CodingRunAdmissionWindow(create, (actor) => actor.awaitingReap),
  };
}

interface Actor {
  readonly durable: () => void;
  awaitingReap: boolean;
}

it("allocates each successor on demand and presents it after its durable admission", async () => {
  const { create, window } = fixture();
  expect(window.current()).toBeUndefined();
  expect(create).not.toHaveBeenCalled();
  await window.admit(false, (actor, previous) => {
    expect(previous).toBeUndefined();
    expect(window.current()).toBeUndefined();
    actor.durable();
    return Promise.resolve(true);
  });
  const first = window.current();
  expect(first).toBeDefined();
  await window.admit(false, (actor, previous) => {
    expect(previous).toBe(first);
    expect(window.current()).toBe(first);
    actor.durable();
    expect(window.current()).toBe(actor);
    expect(window.current()).not.toBe(first);
    return Promise.resolve(true);
  });
  expect(create).toHaveBeenCalledTimes(2);
});

it("retains a failed attempt privately until its process cleanup is established", async () => {
  const { create, release, window } = fixture();
  await window.admit(false, (actor) => {
    actor.awaitingReap = true;
    return Promise.resolve(false);
  });
  const pending = window.current();
  expect(pending?.awaitingReap).toBe(true);
  expect(release).not.toHaveBeenCalled();
  await window.admit(false, (actor, previous) => {
    expect(previous).toBe(pending);
    expect(previous).toBeDefined();
    if (previous !== undefined) previous.awaitingReap = false;
    expect(window.current()).toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
    actor.durable();
    return Promise.resolve(true);
  });
  expect(create).toHaveBeenCalledTimes(2);
  expect(window.close()).toEqual([window.current()]);
  expect(await window.admit(false, () => Promise.resolve(true))).toBe(false);
  expect(create).toHaveBeenCalledTimes(2);
});

it("settles an abandoned admission without waiting for or releasing the active lane", async () => {
  const { create, window } = fixture();
  const entered = deferred<undefined>();
  const finished = deferred<undefined>();
  const active = window.admit(false, async () => {
    entered.resolve(undefined);
    await finished.promise;
    return true;
  });
  const abandoned = new AbortController();
  const obsolete = vi.fn(() => Promise.resolve(true));
  const pending = window.admit(false, obsolete, {
    signal: abandoned.signal,
    result: () => false,
  });
  const next = vi.fn(() => Promise.resolve(true));
  const following = window.admit(false, next);
  try {
    await entered.promise;
    abandoned.abort();
    await expect(Promise.race([pending, Promise.resolve("still waiting")])).resolves.toBe(false);
    expect(create).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
  } finally {
    finished.resolve(undefined);
    await Promise.all([active, pending, following]);
  }
  expect(obsolete).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledOnce();
});
