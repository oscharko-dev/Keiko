// Control-chart arithmetic of the delivery process (#4858, docs/qa/process-control.md). Pure: every
// number here is provable from fixtures, and scripts/instrument-msa.mjs measures the detection
// power of these same functions, so the study moves with the rule.
//
// Defects are counts and rare, so they are not judged with X-bar/R. Each quality characteristic is
// a one-sided CUSUM over opportunities (a merged pull request, a decided run): the account rises by
// the events of an opportunity, falls by the reference value `k` and never drops below zero. It
// signals at the decision limit `limit`. Compared with counting pull requests between two events it
// reacts to a moderate rise that single gaps hide.

/** Subgroup size of the flow charts and its X-bar/R constant A2 (n = 5). */
export const FLOW_SUBGROUP = 5;
const A2 = 0.577;
const RUN_LENGTH = 7;
const TREND_LENGTH = 6;
const FLOW_START = 20;
export const FLOW_FREEZE = 50;
/**
 * Runs, findings and attempts are counted, and one more of them moves a mean of five by a fifth. The
 * warning limit, two thirds of the spread out, stays just beyond that. Without a floor there would be
 * no spread at all after twenty groups without any difference, and every single step would alarm.
 */
const LEAST_SPREAD = 1.5 / FLOW_SUBGROUP + 1e-9;

/**
 * The CUSUM reference value: the likelihood-ratio midpoint between the accepted event rate and the
 * rate the chart must detect. `poisson` counts events, `bernoulli` marks yes/no opportunities.
 */
export function referenceValue({ model, accepted, detect }) {
  if (!(accepted > 0 && detect > accepted)) {
    throw new RangeError("detect must be above accepted, and accepted above zero");
  }
  if (model === "poisson") return (detect - accepted) / Math.log(detect / accepted);
  if (model !== "bernoulli") throw new TypeError(`unknown chart model ${String(model)}`);
  if (detect >= 1) throw new RangeError("a bernoulli rate must stay below one");
  return (
    Math.log((1 - accepted) / (1 - detect)) /
    Math.log((detect * (1 - accepted)) / (accepted * (1 - detect)))
  );
}

function byTime(left, right) {
  return Date.parse(left.at) - Date.parse(right.at);
}

/**
 * Walks one characteristic. `opportunities` are `{ at, label, events: string[] }`. Returns every
 * account value, whether the limit was reached, and the opportunities behind it. The limit counts
 * wherever it was reached, not only at the newest point: results arrive late and in bulk, so clean
 * opportunities may already follow. Only an answer removes the events that reached it.
 *
 * `marks` are the times of gate changes and of answered alarms. Each raises the account to at least
 * half its limit (the fast initial response of Lucas and Crosier) and never lowers it: a gate
 * change and a countermeasure must both prove themselves, and neither can hide what was counted.
 */
export function walkCusum(characteristic, opportunities, marks = []) {
  const k = referenceValue(characteristic);
  const { limit } = characteristic;
  const pending = [...marks].sort(byTime);
  let value = 0;
  let reached = false;
  const alarmed = [];
  let contributors = [];
  const points = [...opportunities].sort(byTime).map((opportunity) => {
    while (pending.length > 0 && Date.parse(pending[0].at) < Date.parse(opportunity.at)) {
      pending.shift();
      value = Math.max(value, limit / 2);
    }
    value = Math.max(0, value + opportunity.events.length - k);
    if (value === 0) {
      if (reached) alarmed.push(...contributors);
      [contributors, reached] = [[], false];
    }
    if (opportunity.events.length > 0) contributors.push(opportunity);
    if (value >= limit) reached = true;
    return { at: opportunity.at, label: opportunity.label, events: opportunity.events, value };
  });
  if (pending.length > 0) value = Math.max(value, limit / 2);
  const behind = [...alarmed, ...contributors];
  const signal = reached || alarmed.length > 0;
  return { k, limit, value, signal, points, contributors: signal ? behind : contributors };
}

/**
 * Events and opportunities per phase, so before and after a gate change stand side by side. A
 * `pending` opportunity (events since the newest merge) brings its events, but it is no merge yet. The
 * verdict says only what the interval supports: `worse` when even its lower end is above the
 * accepted rate, `holds` when its upper end stays below the rate to detect, else `too-few`.
 */
export function phaseRates(characteristic, opportunities, gateChanges, start) {
  const starts = [{ at: start }, ...gateChanges].sort(byTime);
  return starts.map((phase, index) => {
    const from = Date.parse(phase.at);
    const to = index + 1 < starts.length ? Date.parse(starts[index + 1].at) : Infinity;
    const inside = opportunities.filter(({ at }) => Date.parse(at) > from && Date.parse(at) <= to);
    const events = inside.reduce((sum, { events: list }) => sum + list.length, 0);
    const passed = inside.filter(({ pending }) => pending !== true).length;
    const interval = rateInterval(characteristic.model, events, passed);
    return {
      at: phase.at,
      opportunities: passed,
      events,
      interval,
      verdict: verdictOf(characteristic, interval),
    };
  });
}

function verdictOf({ accepted, detect }, interval) {
  if (interval === null) return "too-few";
  if (interval.lower > accepted) return "worse";
  return interval.upper < detect ? "holds" : "too-few";
}

/**
 * P(X <= count) of the events in `opportunities` chances at `rate`. Each term is carried as its
 * logarithm: the first ones of a long phase are smaller than any number JavaScript can hold.
 */
function chanceAtMost(model, count, opportunities, rate) {
  if (model === "bernoulli" && count >= opportunities) return 1;
  const mean = rate * opportunities;
  let term = model === "poisson" ? -mean : opportunities * Math.log1p(-rate);
  let total = 0;
  for (let index = 0; index <= count; index += 1) {
    total += Math.exp(term);
    term += Math.log(
      model === "poisson"
        ? mean / (index + 1)
        : ((opportunities - index) / (index + 1)) * (rate / (1 - rate)),
    );
  }
  return total;
}

function bisect(high, isBelow) {
  let [from, to] = [0, high];
  for (let step = 0; step < 60; step += 1) {
    const middle = (from + to) / 2;
    if (isBelow(middle)) from = middle;
    else to = middle;
  }
  return (from + to) / 2;
}

/** Exact two-sided 95 % interval of an event rate; null without an opportunity. */
export function rateInterval(model, events, opportunities) {
  if (opportunities === 0) return null;
  const highest = model === "poisson" ? (events * 3 + 20) / opportunities : 1;
  const atMost = (count, rate) => chanceAtMost(model, count, opportunities, rate);
  return {
    lower: events === 0 ? 0 : bisect(highest, (rate) => 1 - atMost(events - 1, rate) < 0.025),
    upper: bisect(highest, (rate) => atMost(events, rate) > 0.025),
  };
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function flowLimits(subgroups) {
  const centre = mean(subgroups.map(({ mean: value }) => value));
  const spread = Math.max(A2 * mean(subgroups.map(({ range }) => range)), LEAST_SPREAD);
  return { centre, warning: centre + (2 / 3) * spread, action: centre + spread };
}

/** The upper-side X-bar rules at the newest point: each needs that point itself to be high. */
export function flowSignals(means, limits) {
  const newest = means.length - 1;
  const recent = (count) => (means.length >= count ? means.slice(-count) : null);
  const signals = [];
  if (means[newest] > limits.action) signals.push("above the action limit");
  const aboveWarning = (value) => value > limits.warning;
  if (aboveWarning(means[newest]) && recent(3)?.filter(aboveWarning).length >= 2) {
    signals.push("two of three above the warning limit");
  }
  if (recent(RUN_LENGTH)?.every((value) => value > limits.centre)) {
    signals.push(`${String(RUN_LENGTH)} in a row above the centre`);
  }
  const trend = recent(TREND_LENGTH);
  if (trend?.every((value, index) => index === 0 || trend[index - 1] < value)) {
    signals.push(`${String(TREND_LENGTH)} in a row rising`);
  }
  return signals;
}

function nextFlowLimits(active, clean, count) {
  if (clean.length < 2 || count < FLOW_START || count > FLOW_FREEZE) return active;
  const own = flowLimits(clean);
  return {
    centre: Math.min(active.centre, own.centre),
    warning: Math.min(active.warning, own.warning),
    action: Math.min(active.action, own.action),
  };
}

/**
 * The X-bar chart of one flow measure over consecutive pull requests. Its limits start at the plan
 * and, with `ownLimits`, follow the own means from the twentieth on, but only ever to tighten, and
 * freeze at the fiftieth. A subgroup with a missing reading has no mean and raises nothing; it never
 * shifts its neighbours. Every point carries the signals it raised and the action limit it met.
 */
export function walkFlow(limits, values, { ownLimits = true } = {}) {
  let active = { ...limits };
  const clean = [];
  const means = [];
  const points = [];
  for (let start = 0; start + FLOW_SUBGROUP <= values.length; start += FLOW_SUBGROUP) {
    const readings = values.slice(start, start + FLOW_SUBGROUP);
    if (readings.includes(null)) {
      points.push({ mean: null, action: active.action, signals: [] });
      continue;
    }
    const subgroup = { mean: mean(readings), range: Math.max(...readings) - Math.min(...readings) };
    means.push(subgroup.mean);
    const signals = flowSignals(means, active);
    if (signals.length === 0) clean.push(subgroup);
    points.push({ mean: subgroup.mean, action: active.action, signals });
    if (ownLimits) active = nextFlowLimits(active, clean, means.length);
  }
  return { limits: active, points };
}

function eventChances(model, rate) {
  if (model === "bernoulli") return [1 - rate, rate];
  const chances = [];
  let term = Math.exp(-rate);
  for (let count = 0; term > 1e-9 || count <= rate; count += 1) {
    chances.push(term);
    term *= rate / (count + 1);
  }
  return chances;
}

/**
 * One opportunity later: the chance of still being silent in each grid cell. An account between two
 * cells is shared between them in proportion, so the grid does not round `k` and shift the drift.
 */
function advance(cells, chances, k, step) {
  const next = new Float64Array(cells.length);
  for (let cell = 0; cell < cells.length; cell += 1) {
    if (cells[cell] === 0) continue;
    for (let events = 0; events < chances.length; events += 1) {
      const target = Math.max(0, cell + (events - k) / step);
      const below = Math.floor(target);
      const chance = cells[cell] * chances[events];
      const share = target - below;
      if (below < cells.length) next[below] += chance * (1 - share);
      if (below + 1 < cells.length) next[below + 1] += chance * share;
    }
  }
  return next;
}

/**
 * How many opportunities pass until the chart signals when events occur at `rate`: the mean (the
 * average run length), the median and the 90 % point. Computed by carrying the distribution of the
 * account forward on a fine grid, not by simulation, so the answer is the same on every machine.
 */
export function runLength(characteristic, rate, { start = 0, horizon = 20_000 } = {}) {
  const step = 0.01;
  const k = referenceValue(characteristic);
  const chances = eventChances(characteristic.model, rate);
  let cells = new Float64Array(Math.ceil(characteristic.limit / step));
  cells[Math.min(cells.length - 1, Math.round(start / step))] = 1;
  const result = { mean: 0, median: null, p90: null };
  for (let time = 1, silent = 1; time <= horizon && silent > 1e-6; time += 1) {
    result.mean += silent;
    cells = advance(cells, chances, k, step);
    silent = cells.reduce((sum, chance) => sum + chance, 0);
    if (result.median === null && silent <= 0.5) result.median = time;
    if (result.p90 === null && silent <= 0.1) result.p90 = time;
  }
  return result;
}
