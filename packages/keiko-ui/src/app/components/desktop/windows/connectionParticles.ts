// The points that travel along a connection while its source delivers. Each point is one element
// animated by `transform` alone, so the compositor moves it and nothing runs between deliveries.

export interface PathPoint {
  readonly x: number;
  readonly y: number;
  /** Direction of travel, in radians. */
  readonly angle: number;
}

export interface Emission {
  readonly count: number;
  readonly gapMs: number;
  readonly speedPxPerSecond: number;
}

const SAMPLES = 32;
// A long line is crossed in this time at most, so the movement ends soon after the delivery.
const MAX_TRAVEL_MS = 2200;
// Each moving point is its own compositor layer; many delivering lines share this budget. A line
// takes a quarter of what is left, and never less than a few points, even beyond the budget: a
// delivering line must move.
export const MAX_LIVE_POINTS = 180;
const MIN_POINTS = 3;
let livePoints = 0;

// More passages send more points, closer together and faster; both ends are bounded so a very
// large search stays calm to watch and a very small one stays visible.
export function emissionFor(passages: number): Emission {
  const amount = Math.max(1, Math.min(passages, 24));
  return {
    count: Math.min(36, 4 + Math.round(amount * 1.4)),
    gapMs: Math.max(70, 320 - amount * 14),
    speedPxPerSecond: 150 + amount * 11,
  };
}

interface Coordinate {
  readonly x: number;
  readonly y: number;
}

const ORIGIN: Coordinate = { x: 0, y: 0 };

function cubicCurve(corners: readonly Coordinate[]): readonly Coordinate[] {
  const [s = ORIGIN, c1 = ORIGIN, c2 = ORIGIN, e = ORIGIN] = corners;
  return Array.from({ length: SAMPLES * 4 + 1 }, (_, i) => {
    const t = i / (SAMPLES * 4);
    const u = 1 - t;
    const [a, b, c, d] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
    return {
      x: a * s.x + b * c1.x + c * c2.x + d * e.x,
      y: a * s.y + b * c1.y + c * c2.y + d * e.y,
    };
  });
}

function distance(a: Coordinate, b: Coordinate): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

// The point `target` pixels along the curve, between the two samples that surround it.
function pointAt(
  curve: readonly Coordinate[],
  lengths: readonly number[],
  target: number,
): PathPoint {
  const after = lengths.findIndex((length) => length >= target);
  const index = after < 1 ? 1 : after;
  const from = curve[index - 1] ?? ORIGIN;
  const to = curve[index] ?? ORIGIN;
  const span = distance(from, to);
  const part = span === 0 ? 0 : (target - (lengths[index - 1] ?? 0)) / span;
  return {
    x: from.x + (to.x - from.x) * part,
    y: from.y + (to.y - from.y) * part,
    angle: Math.atan2(to.y - from.y, to.x - from.x),
  };
}

function evenlySpaced(curve: readonly Coordinate[]): readonly PathPoint[] {
  const lengths: number[] = [];
  let total = 0;
  for (const [i, point] of curve.entries()) {
    total += distance(curve[i - 1] ?? point, point);
    lengths.push(total);
  }
  return Array.from({ length: SAMPLES + 1 }, (_, sample) =>
    pointAt(curve, lengths, Math.min(total, (total * sample) / SAMPLES)),
  );
}

/** The cubic path of a connection (`M s C c1 c2 e`), sampled evenly by length. */
export function samplePath(d: string): readonly PathPoint[] {
  const values = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  if (values.length !== 8) return [];
  const corners = [0, 2, 4, 6].map((i) => ({ x: values[i] ?? 0, y: values[i + 1] ?? 0 }));
  return evenlySpaced(cubicCurve(corners));
}

export function pathLength(points: readonly PathPoint[]): number {
  return points.reduce((sum, point, i) => {
    const previous = points[i - 1];
    return previous === undefined
      ? sum
      : sum + Math.hypot(point.x - previous.x, point.y - previous.y);
  }, 0);
}

function keyframes(points: readonly PathPoint[]): Keyframe[] {
  const last = points.length - 1;
  return points.map((point, i) => ({
    transform: `translate(${point.x.toFixed(1)}px, ${point.y.toFixed(1)}px) rotate(${point.angle.toFixed(3)}rad)`,
    opacity: i === 0 || i === last ? 0 : 1,
  }));
}

function travelMs(points: readonly PathPoint[], speedPxPerSecond: number): number {
  return Math.min(MAX_TRAVEL_MS, (pathLength(points) / speedPxPerSecond) * 1000);
}

/** Sends one delivery's points from the start of `d` to its end. */
export function emitParticles(
  layer: HTMLElement,
  className: string,
  d: string,
  passages: number,
): void {
  const points = samplePath(d);
  if (points.length === 0 || document.hidden) return;
  const { count, gapMs, speedPxPerSecond } = emissionFor(passages);
  const duration = travelMs(points, speedPxPerSecond);
  const frames = keyframes(points);
  const share = Math.floor((MAX_LIVE_POINTS - livePoints) / 4);
  const sent = Math.min(count, Math.max(MIN_POINTS, share));
  // Fewer points are spread over the same time, so the line stays in motion until it calms.
  const spacing = (gapMs * (count - 1)) / (sent - 1);
  for (let i = 0; i < sent; i += 1) {
    const particle = document.createElement("span");
    particle.className = className;
    if (typeof particle.animate !== "function") return;
    layer.append(particle);
    const animation = particle.animate(frames, { duration, delay: i * spacing });
    livePoints += 1;
    animation.onfinish = (): void => {
      // A cleared line has already given its points back.
      if (particle.parentNode !== layer) return;
      livePoints -= 1;
      particle.remove();
    };
  }
}

/** Removes the points of a line that moved or left, and returns their share of the budget. */
export function clearParticles(layer: HTMLElement): void {
  livePoints -= layer.childElementCount;
  layer.replaceChildren();
}

/** How long a delivery is on its way along `d`: until its last point has arrived. */
export function deliveryMs(d: string, passages: number): number {
  const { count, gapMs, speedPxPerSecond } = emissionFor(passages);
  return Math.round((count - 1) * gapMs + travelMs(samplePath(d), speedPxPerSecond));
}
