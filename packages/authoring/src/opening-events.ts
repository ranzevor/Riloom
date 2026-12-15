import type { Keyform, Parameter, Pose } from "@riloom/contracts";
import {
  type GeometryBudget,
  exactBarycentric,
  finiteGeometry,
  gridCell,
  interpolate,
  normalizedScale,
  ratio,
  units,
} from "@riloom/core";

type Sparse = Extract<Keyform, { mode: "simplex-linear" }>;
type Grid = Extract<Keyform, { mode: "grid-linear" }>;
type Params = ReadonlyMap<string, Parameter>;
type Event = (t: number, jump?: boolean) => void;

type Fraction = { n: bigint; d: bigint };
const zero = { n: 0n, d: 1n },
  one = { n: 1n, d: 1n };
const compare = (a: Fraction, b: Fraction) => a.n * b.d - b.n * a.d;

// Keep ratios exact through gap selection and the addition of the segment
// origin. Rounding 2/3 and then adding 1 can split one physical crossing.
// A linear path cuts each simplex in one interval. Use the same signed
// barycentric weights as pose evaluation, including shared faces.
export function sparseEvents(
  k: Sparse,
  params: Params,
  a: Pose,
  b: Pose,
  add: (t: Fraction, jump?: boolean) => void,
  budget: GeometryBudget,
) {
  const d = k.axes.length;
  if (!d || k.axes.every((id) => a[id] === b[id])) return;
  const from = k.axes.map((id) => a[id]!),
    to = k.axes.map((id) => b[id]!);
  const points = new Map(k.points.map((p) => [p.id, p.at]));
  const covered: [Fraction, Fraction][] = [];
  for (const cell of k.simplices) {
    budget.spend(2 * d ** 3, k.id, "opening-simplex");
    const ps = cell.keys.map((id) => points.get(id)!);
    const start = exactBarycentric(ps, from)!,
      end = exactBarycentric(ps, to)!;
    let lo = zero,
      hi = one;
    for (let j = 0; j <= d; j++) {
      const u = start.weights[j]! * end.denominator,
        v = end.weights[j]! * start.denominator;
      if (u < 0n && v < 0n) {
        lo = { n: 2n, d: 1n };
        break;
      }
      if (u < 0n) {
        const x = { n: -u, d: v - u };
        if (compare(lo, x) < 0n) lo = x;
      }
      if (v < 0n) {
        const x = { n: u, d: u - v };
        if (compare(hi, x) > 0n) hi = x;
      }
    }
    if (compare(lo, hi) <= 0n) {
      add(lo);
      add(hi);
      covered.push([lo, hi]);
    }
  }
  if (k.outside !== "nearest-key") return;
  const gaps: [Fraction, Fraction][] = [];
  let cursor = zero;
  for (const [lo, hi] of covered.sort((a, b) => Number(compare(a[0], b[0])))) {
    if (compare(lo, cursor) > 0n) gaps.push([cursor, lo]);
    if (compare(hi, cursor) > 0n) cursor = hi;
  }
  if (compare(cursor, one) < 0n) gaps.push([cursor, one]);
  if (!gaps.length) return;
  for (const [s, e] of gaps) {
    add(s, true);
    add(e, true);
  }
  // Squared normalized distance to each key shares the same t² term.
  // Only switches on the lower envelope can change the nearest key.
  const scale = normalizedScale(k.axes.map((id) => params.get(id)!));
  budget.spend(
    k.points.length * (d + Math.ceil(Math.log2(k.points.length))),
    k.id,
    "opening-nearest",
  );
  const lines = k.points.map((p) => {
    const distance = (q: number[]) =>
      q.reduce(
        (sum, x, j) => sum + ((units(x) - units(p.at[j]!)) * scale[j]!) ** 2n,
        0n,
      );
    const intercept = distance(from);
    return { intercept, slope: distance(to) - intercept, start: zero };
  });
  lines.sort((a, b) =>
    a.slope > b.slope
      ? -1
      : a.slope < b.slope
        ? 1
        : a.intercept < b.intercept
          ? -1
          : a.intercept > b.intercept
            ? 1
            : 0,
  );
  const hull: typeof lines = [];
  for (const line of lines) {
    if (hull.at(-1)?.slope === line.slope) continue;
    for (;;) {
      const last = hull.at(-1);
      if (!last) {
        line.start = zero;
        break;
      }
      const num = line.intercept - last.intercept,
        den = last.slope - line.slope;
      line.start = num <= 0n ? zero : { n: num, d: den };
      if (compare(line.start, last.start) > 0n) break;
      hull.pop();
    }
    if (compare(line.start, one) <= 0n) hull.push(line);
  }
  let i = 0;
  for (const { start } of hull) {
    while (gaps[i] && compare(gaps[i]![1], start) < 0n) i++;
    if (gaps[i] && compare(start, gaps[i]![0]) >= 0n) add(start, true);
  }
}

type Polynomial = number[]; // increasing powers of the local segment fraction
function derivative(p: Polynomial) {
  return p.slice(1).map((x, i) => (i + 1) * x);
}
function value(p: Polynomial, t: number) {
  return p.reduceRight((s, x) => s * t + x, 0);
}

// Derivative roots split the interval into monotone pieces. Only roots
// that change sign are needed to find local extrema of the parent curve.
function roots(p: Polynomial): number[] {
  while (p.length && p.at(-1) === 0) p.pop();
  if (p.length < 2) return [];
  if (p.length === 2) {
    const t = -p[0]! / p[1]!;
    return t > 0 && t < 1 ? [t] : [];
  }
  const interior = roots(derivative(p)),
    out: number[] = [];
  let a = 0,
    fa = p[0]!;
  for (const b of [...interior, 1]) {
    const fb = value(p, b);
    if (fb === 0 && b !== 1) out.push(b);
    if (fa !== 0 && fb !== 0 && fa < 0 !== fb < 0) {
      let lo = a,
        hi = b;
      for (let step = 0; step < 56; step++) {
        const mid = (lo + hi) / 2;
        if (mid === lo || mid === hi) break;
        const f = value(p, mid);
        if (f === 0) {
          lo = hi = mid;
          break;
        }
        if (f < 0 === fa < 0) lo = mid;
        else hi = mid;
      }
      out.push((lo + hi) / 2);
    }
    a = b;
    fa = fb;
  }
  return out;
}

// Restrict the multilinear grid to the line in this single cell. Blending
// two lower-dimensional polynomials by an affine weight adds at most one
// degree. No fitting, finite differences or fixed sampling rate.
function gridCurves(
  k: Grid,
  a: Pose,
  b: Pose,
  budget: GeometryBudget,
  visit: (p: Polynomial) => void,
) {
  const q = k.axes.map((id) => a[id]! / 2 + b[id]! / 2);
  const { first, strides, lower } = gridCell(k, q);
  const weights = k.axes.map((id, j) => {
    const keys = k.coordinates[j]!;
    const lo = keys[lower[j]!]!,
      hi = keys[lower[j]! + 1]!;
    const weight = (x: number) =>
      x <= lo
        ? 0
        : x >= hi
          ? 1
          : ratio(units(x) - units(lo), units(hi) - units(lo));
    const start = weight(a[id]!);
    return [start, weight(b[id]!) - start] as const;
  });
  const n = 2 ** k.axes.length,
    components = k.values[0]!.length;
  budget.spend(n * components, k.id, "opening-extrema");
  const rows = Array.from(
    { length: n },
    (_, i) =>
      k.values[strides.reduce((v, s, j) => v + (i & (1 << j) ? s : 0), first)]!,
  );
  for (let component = 0; component < components; component++) {
    let polys = rows.map((row) => [row[component]!]);
    for (const [start, delta] of weights) {
      const next: Polynomial[] = [];
      for (let i = 0; i < polys.length; i += 2) {
        const l = polys[i]!,
          r = polys[i + 1]!;
        const result = new Array<number>(l.length + 1).fill(0);
        for (let j = 0; j < l.length; j++) {
          const diff = r[j]! - l[j]!;
          result[j] = finiteGeometry(result[j]! + l[j]! + start * diff, k.id);
          result[j + 1] = finiteGeometry(delta * diff, k.id);
        }
        next.push(result);
      }
      polys = next;
    }
    visit(polys[0]!);
  }
}

// An order gap can have an extremum even when both layers are monotonic.
export function curveEvents(
  keys: Keyform[],
  params: Params,
  a: Pose,
  b: Pose,
  add: Event,
  budget: GeometryBudget,
) {
  const active = (k: Keyform) => k.axes.filter((id) => a[id] !== b[id]).length;
  if (!keys.some((k) => k.mode === "grid-linear" && active(k) > 1)) return;
  const orders: Polynomial[] = [];
  for (const k of keys) {
    if (!active(k)) continue;
    if (k.mode === "grid-linear") {
      if (active(k) === 1 && k.target !== "drawOrder") continue;
      gridCurves(k, a, b, budget, (p) => {
        for (const t of roots(derivative(p))) add(t);
        if (k.target === "drawOrder") orders.push(p);
      });
    } else if (k.target === "drawOrder") {
      // A simplex restriction is affine on the open interval. Sample
      // inside it so endpoint ties cannot affect a nearest-key plateau.
      const sample = (t: number) =>
        interpolate(
          k,
          params,
          Object.fromEntries(
            k.axes.map((id) => [id, (1 - t) * a[id]! + t * b[id]!]),
          ),
          budget,
        )[0]!;
      orders.push([0, 2 * (sample(0.75) - sample(0.25))]);
    }
  }
  for (const [i, left] of orders.entries())
    for (const right of orders.slice(i + 1)) {
      const gap = Array.from(
        { length: Math.max(left.length, right.length) },
        (_, j) => (left[j] ?? 0) - (right[j] ?? 0),
      );
      for (const t of roots(derivative(gap))) add(t);
    }
}
