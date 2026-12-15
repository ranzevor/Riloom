import { RiloomError, type Vec2 } from "@riloom/contracts";

// Every finite binary64 value is an integer multiple of 2^-1074. Keeping
// predicates in these units also covers subnormals and very uneven axes.
const bits = new DataView(new ArrayBuffer(8));
export const unit = 1n << 1074n;
export function units(x: number): bigint {
  if (!Number.isFinite(x))
    throw new RiloomError("INVALID_INPUT", "几何数值必须有限");
  if (!x) return 0n;
  bits.setFloat64(0, Math.abs(x), false);
  const u = bits.getBigUint64(0, false);
  const exp = Number(u >> 52n);
  const magnitude =
    exp === 0 ? u : ((u & ((1n << 52n) - 1n)) + (1n << 52n)) << BigInt(exp - 1);
  return x < 0 ? -magnitude : magnitude;
}
export const absInt = (n: bigint) => (n < 0n ? -n : n);
export function gcdInt(a: bigint, b: bigint) {
  a = absInt(a);
  b = absInt(b);
  while (b) [a, b] = [b, a % b];
  return a;
}

// Round the quotient once, to nearest with ties to even. Neither operand
// needs to be representable as a Number.
export function ratio(num: bigint, den: bigint): number {
  if (den === 0n) throw new RiloomError("INVALID_INPUT", "几何变换不可逆");
  if (!num) return 0;
  const sign = num < 0n === den < 0n ? 1 : -1;
  const a = absInt(num),
    b = absInt(den);
  let e = a.toString(2).length - b.toString(2).length;
  if (e >= 0 ? a < b << BigInt(e) : a << BigInt(-e) < b) e--;
  if (e > 1023) throw new RiloomError("INVALID_INPUT", "几何数值溢出");
  const step = Math.max(-1074, e - 52);
  const upper = step < 0 ? a << BigInt(-step) : a;
  const lower = step > 0 ? b << BigInt(step) : b;
  let q = upper / lower;
  const twice = 2n * (upper % lower);
  if (twice > lower || (twice === lower && (q & 1n) === 1n)) q++;
  const out = sign * Number(q) * 2 ** step;
  if (!Number.isFinite(out))
    throw new RiloomError("INVALID_INPUT", "几何数值溢出");
  return out;
}
export class GeometryBudget {
  constructor(public remaining = 8_000_000) {}
  spend(count: number, objectId: string, stage: string) {
    this.remaining -= count;
    if (this.remaining < 0)
      throw new RiloomError(
        "RESOURCE_LIMIT",
        "几何检查未完整执行，请减少组合或拆分操作",
        { objectId, stage, complete: false, changes: [] },
      );
  }
}

export function reduceRow(row: bigint[]) {
  let d = 0n;
  for (const v of row) if (v !== 0n) d = gcdInt(d, v);
  return d > 1n ? row.map((x) => x / d) : row;
}

// Fraction-free elimination. Resolve equal pivots in original row order.
// Last column is the RHS. Cramer's numerators are integral, so all divisions
// below are exact, including the back substitution.
export function solveInteger(input: bigint[][]) {
  const n = input.length,
    a = input.map((r) => r.slice()),
    order = a.map((_, i) => i);
  let prev = 1n,
    sign = 1n;
  for (let k = 0; k < n; k++) {
    let best = k;
    for (let r = k + 1; r < n; r++) {
      const x = absInt(a[r]![k]!),
        y = absInt(a[best]![k]!);
      if (x > y || (x === y && order[r]! < order[best]!)) best = r;
    }
    if (!a[best]![k]) return null;
    if (k !== best) {
      [a[k], a[best]] = [a[best]!, a[k]!];
      [order[k], order[best]] = [order[best]!, order[k]!];
      sign = -sign;
    }
    const pivot = a[k]![k]!;
    for (let i = k + 1; i < n; i++) {
      const row = a[i]!;
      for (let j = k + 1; j <= n; j++)
        row[j] = (row[j]! * pivot - row[k]! * a[k]![j]!) / prev;
      row[k] = 0n;
    }
    prev = pivot;
  }
  const denominator = absInt(prev);
  const values = Array<bigint>(n);
  for (let i = n - 1; i >= 0; i--) {
    let x = a[i]![n]! * denominator;
    for (let j = i + 1; j < n; j++) x -= a[i]![j]! * values[j]!;
    values[i] = x / a[i]![i]!;
  }
  return { denominator, values, det: prev * sign };
}

export function orient(a: Vec2, b: Vec2, c: Vec2) {
  const l = (b[0] - a[0]) * (c[1] - a[1]),
    r = (b[1] - a[1]) * (c[0] - a[0]);
  const det = l - r;
  if (
    Number.isFinite(det) &&
    Math.abs(det) >
      Math.max(1e-291, 8 * Number.EPSILON * (Math.abs(l) + Math.abs(r)))
  )
    return Math.sign(det);
  const x =
    (units(b[0]) - units(a[0])) * (units(c[1]) - units(a[1])) -
    (units(b[1]) - units(a[1])) * (units(c[0]) - units(a[0]));
  return x < 0n ? -1 : x > 0n ? 1 : 0;
}
export function exactBarycentric(
  points: readonly number[][],
  q: readonly number[],
) {
  const a = points[0]!;
  const matrix = q.map((x, j) =>
    reduceRow([
      ...points.slice(1).map((b) => units(b[j]!) - units(a[j]!)),
      units(x) - units(a[j]!),
    ]),
  );
  const solution = solveInteger(matrix);
  if (!solution) return null;
  const { denominator, values } = solution;
  const weights = [denominator - values.reduce((x, y) => x + y, 0n), ...values];
  return { weights, denominator, inside: weights.every((w) => w >= 0n) };
}
