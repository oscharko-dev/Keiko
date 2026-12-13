import { afterEach, describe, expect, it, vi } from "vitest";
import { dockCenter, flyOrb, placeDock } from "./orbMotion";

const WORKSPACE = { left: 60, right: 1560 };

describe("dockCenter", () => {
  it("is the middle of the workspace while the guide is elsewhere", () => {
    expect(dockCenter(WORKSPACE, { left: 80, right: 560 }, 380)).toBe(810);
  });

  it("moves beside a guide it would cover, to the wider side", () => {
    // Free: 60..500 on the left, 1140..1560 on the right.
    expect(dockCenter(WORKSPACE, { left: 500, right: 1140 }, 380)).toBe(280);
    expect(dockCenter(WORKSPACE, { left: 460, right: 1100 }, 380)).toBe(1330);
  });

  it("stays in the middle when neither side has room, and for a minimized guide", () => {
    expect(dockCenter(WORKSPACE, { left: 200, right: 1400 }, 380)).toBe(810);
    expect(dockCenter(WORKSPACE, { left: 0, right: 0 }, 380)).toBe(810);
  });
});

function elementAt(box: Partial<DOMRect>): HTMLElement {
  const element = document.createElement("div");
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    ...box,
  } as DOMRect);
  return element;
}

describe("placeDock", () => {
  it("positions the dock relative to its workspace", () => {
    const dock = document.createElement("div");
    placeDock(dock, elementAt(WORKSPACE), elementAt({ left: 80, right: 300 }));
    expect(dock.style.left).toBe("750px");
  });
});

describe("flyOrb", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function flyable(): {
    readonly orb: HTMLElement;
    readonly animation: { onfinish: (() => void) | null; readonly cancel: () => void };
    readonly animate: ReturnType<typeof vi.fn>;
  } {
    const orb = elementAt({ left: 700, top: 200, width: 150, height: 150 });
    const animation = { onfinish: null, cancel: vi.fn() };
    const animate = vi.fn(() => animation);
    Object.defineProperty(orb, "animate", { value: animate });
    return { orb, animation, animate };
  }
  const button = (): HTMLElement => elementAt({ left: 100, top: 50, width: 30, height: 30 });
  const guide = (): HTMLElement => elementAt({ left: 80, top: 40, right: 560, bottom: 700 });

  it("flies from the button to its place and arrives when the flight ends", () => {
    const { orb, animation, animate } = flyable();
    const arrived = vi.fn();
    flyOrb(orb, button(), guide(), "out", arrived);
    const [keyframes, options] = animate.mock.calls[0] ?? [];
    expect(keyframes).toHaveLength(3);
    expect(keyframes?.[0]).toEqual({ transform: "translate(-660px, -210px) scale(0.2)" });
    expect(options).toMatchObject({ direction: "normal" });
    expect(arrived).not.toHaveBeenCalled();
    animation.onfinish?.();
    expect(arrived).toHaveBeenCalledTimes(1);
  });

  it("flies the same way back home", () => {
    const { orb, animate } = flyable();
    flyOrb(orb, button(), guide(), "home", vi.fn());
    expect(animate.mock.calls[0]?.[1]).toMatchObject({ direction: "reverse", fill: "forwards" });
  });

  it("meets the guide's edge while the button is scrolled out of it", () => {
    const { orb, animate } = flyable();
    const scrolledAway = elementAt({ left: 100, top: -300, width: 30, height: 30 });
    flyOrb(orb, scrolledAway, guide(), "home", vi.fn());
    expect(animate.mock.calls[0]?.[0]?.[0]).toEqual({
      transform: "translate(-660px, -235px) scale(0.2)",
    });
  });

  it("abandons a flight without arriving", () => {
    const { orb, animation } = flyable();
    const arrived = vi.fn();
    flyOrb(orb, button(), guide(), "out", arrived)();
    expect(animation.cancel).toHaveBeenCalledTimes(1);
    animation.onfinish?.();
    expect(arrived).not.toHaveBeenCalled();
  });

  it("skips the flight with reduced motion", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    const { orb, animate } = flyable();
    await new Promise<void>((resolve) => {
      flyOrb(orb, button(), guide(), "out", resolve);
    });
    expect(animate).not.toHaveBeenCalled();
  });

  it("skips the flight when the orb takes over another guide or the button is not visible", async () => {
    const { orb, animate } = flyable();
    for (const origin of [null, elementAt({})]) {
      await new Promise<void>((resolve) => {
        flyOrb(orb, origin, guide(), "out", resolve);
      });
    }
    expect(animate).not.toHaveBeenCalled();
  });
});
