import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { KeikoAvatar } from "./KeikoAvatar";
import { loadKeikoAvatar, type KeikoAvatarModule } from "./keikoAvatarModule";

vi.mock("./keikoAvatarModule", () => ({ loadKeikoAvatar: vi.fn() }));
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));

const load = vi.mocked(loadKeikoAvatar);
const report = vi.mocked(reportClientDiagnostic);
const dispose = vi.fn();
const mountKeiko = vi.fn<KeikoAvatarModule["mountKeiko"]>();
const loseContext = vi.fn();

let reduced = false;
let motionChanged: () => void = () => undefined;

beforeEach(() => {
  reduced = false;
  mountKeiko.mockReturnValue(dispose);
  load.mockResolvedValue({ mountKeiko });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    getExtension: () => ({ loseContext }),
  } as unknown as RenderingContext as never);
  vi.spyOn(window, "matchMedia").mockImplementation(
    () =>
      ({
        get matches(): boolean {
          return reduced;
        },
        addEventListener: (_: string, listener: () => void): void => {
          motionChanged = listener;
        },
        removeEventListener: vi.fn(),
      }) as unknown as MediaQueryList,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

async function show(): Promise<ReturnType<typeof render>> {
  const view = render(<KeikoAvatar presence={{ state: "idle", clip: null }} />);
  await act(() => Promise.resolve());
  return view;
}

const isLive = (container: HTMLElement): boolean =>
  container.querySelector("[data-live] canvas") !== null;

describe("the Keiko mascot", () => {
  it("is drawn with what Keiko is doing right now", async () => {
    const { container, rerender } = await show();
    expect(isLive(container)).toBe(true);
    const readFrame = mountKeiko.mock.calls[0]?.[1];
    expect(readFrame?.().state).toBe("idle");
    rerender(<KeikoAvatar presence={{ state: "listening", clip: null }} />);
    expect(readFrame?.().state).toBe("listening");
    expect(mountKeiko).toHaveBeenCalledTimes(1);
  });

  it("gives its drawing context back when the orb closes", async () => {
    const { unmount } = await show();
    unmount();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(loseContext).toHaveBeenCalledTimes(1);
  });

  it("is not drawn any more when the orb closed while the model was loading", async () => {
    const { unmount } = render(<KeikoAvatar presence={{ state: "idle", clip: null }} />);
    unmount();
    await act(() => Promise.resolve());
    expect(mountKeiko).not.toHaveBeenCalled();
  });

  it("is a still picture with reduced motion, also when that is chosen later", async () => {
    const { container } = await show();
    reduced = true;
    act(() => {
      motionChanged();
    });
    expect(isLive(container)).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
    reduced = false;
    await act(async () => {
      motionChanged();
      await Promise.resolve();
    });
    expect(isLive(container)).toBe(true);
  });

  it("never loads the model while motion is reduced", async () => {
    reduced = true;
    await show();
    expect(load).not.toHaveBeenCalled();
  });

  it("falls back to the still picture when the browser takes the context away", async () => {
    const { container } = await show();
    act(() => {
      container.querySelector("canvas")?.dispatchEvent(new Event("webglcontextlost"));
    });
    expect(isLive(container)).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the model cannot be loaded", (): void => void load.mockRejectedValue(new Error("offline"))],
    [
      "WebGL does not start",
      (): void =>
        void mountKeiko.mockImplementation(() => {
          throw new Error("no WebGL");
        }),
    ],
  ])("falls back to the still picture and reports it when %s", async (_, fail) => {
    fail();
    const { container } = await show();
    expect(isLive(container)).toBe(false);
    expect(container.querySelector("canvas")).toBeNull();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[1]?.errorEvidence).toBeDefined();
    expect(JSON.stringify(report.mock.calls[0])).not.toMatch(/offline|no WebGL/);
  });
});
