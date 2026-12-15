import type {
  Keyform,
  OpeningRecipe,
  Parameter,
  Pose,
} from "@riloom/contracts";
import { RiloomError } from "@riloom/contracts";
import {
  keyWeights,
  ratio,
  unit,
  units,
  type GeometryBudget,
} from "@riloom/core";

type AxisEvent = { parameter: string; value: number; num: bigint; den: bigint };
type Sparse = Extract<Keyform, { mode: "simplex-linear" }>;
type Sample = (at: number) => Pose;

function precision(
  recipe: OpeningRecipe,
  at: number,
  parameter: string,
  values: number[],
  range: number[],
): never {
  throw new RiloomError(
    "RESOURCE_LIMIT",
    "当前轨迹精度不足以区分必检姿态，请在相邻关键坐标间加入姿态",
    {
      objectId: recipe.fabricId,
      bodyId: recipe.bodyId,
      at,
      parameter,
      values,
      complete: false,
      uncovered: [at],
      uncoveredRange: range,
      changes: [],
    },
  );
}

// Two different coordinates may round to the same binary64 path time.
// Equal rational intersections on different axes belong to one pose.
// A later midpoint must never replace a key or a declared landmark.
export function axisEvents(
  recipe: OpeningRecipe,
  anchors: Pose[],
  add: Sample,
) {
  const positions = new Map<number, AxisEvent>();
  const landmarks = new Set(recipe.sampling?.landmarks?.map((m) => m.at));
  function register(
    i: number,
    n: bigint,
    den: bigint,
    parameter: string,
    value: number,
  ) {
    if (n === 0n) return i;
    if (n === den) return i + 1;
    const num = n + BigInt(i) * den;
    const at = ratio(num, den);
    const old = positions.get(at);
    if (at <= i || at >= i + 1 || (old && old.num * den !== num * old.den))
      precision(recipe, at, parameter, old ? [old.value, value] : [value], [
        i,
        i + 1,
      ]);
    positions.set(at, { parameter, value, num, den });
    return at;
  }
  function pin(i: number, parameter: string, left: number, right = left) {
    // A nearest-key switch and a mandatory midpoint may be the same
    // mathematical event even when the midpoint itself is not binary64.
    const start = units(anchors[i]![parameter]!);
    const sum = units(left) + units(right);
    const value = left === right ? left : ratio(sum, 2n * unit);
    const at = register(
      i,
      sum - 2n * start,
      2n * (units(anchors[i + 1]![parameter]!) - start),
      parameter,
      value,
    );
    if (left !== right && (value <= left || value >= right))
      precision(recipe, at, parameter, [left, right], [i, i + 1]);
    const pose = add(at);
    const event = positions.get(at)!;
    if (
      landmarks.has(at) &&
      pose[parameter] !== value &&
      units(at) * event.den !== event.num * unit
    )
      precision(recipe, at, parameter, [pose[parameter]!, value], [i, i + 1]);
    pose[parameter] = value;
  }
  return { pin, register };
}

const word = new DataView(new ArrayBuffer(8));
function bits(x: number) {
  word.setFloat64(0, x === 0 ? 0 : x);
  return word.getBigUint64(0);
}
function time(n: bigint) {
  word.setBigUint64(0, n);
  return word.getFloat64(0);
}

// A one-ULP step in time can leave all driving coordinates unchanged.
// Find the closest representable instant on the intended side that
// reaches the same interpolation region as the interior of that interval.
export function checkSides(
  recipe: OpeningRecipe,
  jumps: Map<number, Set<Sparse>>,
  stops: number[],
  params: ReadonlyMap<string, Parameter>,
  add: Sample,
  poseAt: Sample,
  budget: GeometryBudget,
) {
  const region = (key: Sparse, pose: Pose) => {
    const weights = keyWeights(key, params, pose, budget);
    const w = weights[0]!;
    return "simplex" in w ? "s:" + w.simplex : "key" in w ? "k:" + w.key : "";
  };
  for (const [index, at] of stops.entries()) {
    const keys = jumps.get(at);
    if (!keys) continue;
    const center = add(at);
    for (const direction of [-1, 1] as const) {
      const boundary = stops[index + direction];
      if (boundary === undefined) continue;
      const interior = (at + boundary) / 2;
      const range = [Math.min(at, boundary), Math.max(at, boundary)];
      if (interior === at || interior === boundary)
        precision(recipe, at, "", [], range);
      const target = poseAt(interior);
      const active = Object.keys(target).filter(
        (id) => target[id] !== center[id],
      );
      const domains = [...keys].map((key) => ({
        key,
        expected: region(key, target),
      }));
      const reached = (pose: Pose) => {
        if (
          active.length &&
          !active.some(
            (id) =>
              (pose[id]! - center[id]!) * Math.sign(target[id]! - center[id]!) >
              0,
          )
        )
          return false;
        for (const { key, expected } of domains) {
          const moving = key.axes.filter((id) => target[id] !== center[id]);
          if (moving.length && !moving.some((id) => pose[id] !== center[id]))
            return false;
          if (region(key, pose) !== expected) return false;
        }
        return true;
      };
      const first = bits(at) + BigInt(direction);
      if (reached(add(time(first)))) continue;
      let outside = first,
        inside = bits(interior);
      while (inside - outside > 1n || outside - inside > 1n) {
        const mid = (outside + inside) / 2n;
        if (reached(poseAt(time(mid)))) inside = mid;
        else outside = mid;
      }
      const side = add(time(inside));
      if (!reached(side)) precision(recipe, at, active[0] ?? "", [], range);
    }
  }
}
