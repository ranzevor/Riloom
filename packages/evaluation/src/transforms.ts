import {
  type Affine,
  type Vec2,
  type Controller,
  type Rotate,
  type Warp,
  type BranchAttachment,
} from "@riloom/contracts";
import {
  affinePoint,
  finiteGeometry,
  geometryError,
  units,
  ratio,
  unit,
  reduceRow,
  solveInteger,
} from "@riloom/core";

export function point(x: number, y: number, id: string): Vec2 {
  return [finiteGeometry(x, id), finiteGeometry(y, id)];
}
export function multiply(a: Affine, b: Affine): Affine {
  const [u, v] = affinePoint(a, [b[4], b[5]]);
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    u,
    v,
  ];
}
export function inverse(b: Affine, id: string): Affine {
  const [a, c, d, e, x, y] = b.map(units) as [
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
  ];
  const det = a * e - d * c;
  if (!det) geometryError(id, "当前姿态下的局部映射不可逆");
  return [
    ratio(e * unit, det),
    ratio(-c * unit, det),
    ratio(-d * unit, det),
    ratio(a * unit, det),
    ratio(d * y - e * x, det),
    ratio(c * x - a * y, det),
  ];
}
// Only reduce the interpolated angle. A fixed polynomial order and range
// reduction are shared by Node and the browser, including exact right angles.
export function rotation(angle: number): Vec2 {
  const deg = angle % 360,
    k = Math.round(deg / 90),
    r = (deg - k * 90) * (Math.PI / 180);
  let c = 1,
    s = r,
    dc = 1,
    ds = r;
  for (let i = 2; i <= 20; i += 2) {
    dc *= (-r * r) / ((i - 1) * i);
    ds *= (-r * r) / (i * (i + 1));
    c += dc;
    s += ds;
  }
  switch (((k % 4) + 4) % 4) {
    case 1:
      return [-s, c];
    case 2:
      return [-c, -s];
    case 3:
      return [s, -c];
    default:
      return [c, s];
  }
}
export function rotate(c: Rotate, p: Vec2): Vec2 {
  return rotateInto(c, p, rotation(c.angle), [0, 0]);
}
function rotateInto(c: Rotate, p: Vec2, basis: Vec2, out: Vec2) {
  const u = c.pivot[0],
    v = c.pivot[1],
    x = p[0] - u,
    y = p[1] - v;
  out[0] = finiteGeometry(
    u + c.translation[0] + (basis[0] * x - basis[1] * y),
    c.id,
  );
  out[1] = finiteGeometry(
    v + c.translation[1] + (basis[1] * x + basis[0] * y),
    c.id,
  );
  return out;
}

function axis(x: number, o: number, w: number, count: number) {
  const raw = ((Math.min(o + w, Math.max(o, x)) - o) / w) * (count - 1);
  const i = Math.max(0, Math.min(count - 2, Math.floor(raw)));
  return {
    index: i,
    fraction: Math.min(1, Math.max(0, raw - i)),
    region: x < o ? -1 : x > o + w ? count - 1 : i,
  };
}
export function warpCell(c: Warp, [x, y]: Vec2) {
  const a = axis(x, c.origin[0], c.size[0], c.columns);
  const b = axis(y, c.origin[1], c.size[1], c.rows);
  const i = b.index * c.columns + a.index;
  return {
    i,
    s: a.fraction,
    t: b.fraction,
    attachment: {
      controllerId: c.id,
      column: a.region,
      row: b.region,
      lower: a.fraction < b.fraction,
    },
  };
}
export function warp(c: Warp, x: Vec2): Vec2 {
  const { i, s, t } = warpCell(c, x);
  const a = c.nodes[i]!,
    b = c.nodes[i + 1]!,
    d = c.nodes[i + c.columns]!,
    e = c.nodes[i + c.columns + 1]!;
  function component(j: 0 | 1) {
    const v =
      s >= t
        ? (1 - s) * a[j] + (s - t) * b[j] + t * e[j]
        : (1 - t) * a[j] + s * e[j] + (t - s) * d[j];
    return x[j] + v;
  }
  return point(component(0), component(1), c.id);
}
export function deform(c: Controller, p: Vec2) {
  return c.mode === "rotate" ? rotate(c, p) : warp(c, p);
}
// A prepared mapping mutates only the fresh pair produced by meshPlacement.
// It never aliases rest vertices or controller data.
export function vertexMapping(chain: readonly Controller[]) {
  const bases = chain.map((c) =>
    c.mode === "rotate" ? rotation(c.angle) : undefined,
  );
  return (p: Vec2) => {
    for (let i = 0; i < chain.length; i++) {
      const c = chain[i]!;
      const transformed =
        c.mode === "rotate" ? rotateInto(c, p, bases[i]!, p) : warp(c, p);
      affinePoint(c.binding, transformed, p);
      finiteGeometry(p[0], c.id);
      finiteGeometry(p[1], c.id);
    }
    return p;
  };
}
export function through(chain: readonly Controller[], p: Vec2): Vec2 {
  return vertexMapping(chain)([p[0], p[1]]);
}
export function rigid(c: Rotate): Affine {
  const [cos, sin] = rotation(c.angle);
  return [cos, sin, -sin, cos, ...rotate(c, [0, 0])];
}

function axisRule(o: number, w: number, n: number, index: number) {
  if (index < -1 || index > n - 1) throw new RangeError("Invalid cell");
  const i = Math.max(0, Math.min(n - 2, index));
  if (index === -1 || index === n - 1)
    return { i, scale: 0, bias: index < 0 ? 0 : 1 };
  const scale = (n - 1) / w;
  return { i, scale, bias: -o * scale - i };
}
// The clamped part only affects the displacement, never the incoming point.
function pieceFrame(c: Warp, cell: BranchAttachment) {
  if (
    cell.controllerId !== c.id ||
    cell.column < -1 ||
    cell.column >= c.columns ||
    cell.row < -1 ||
    cell.row >= c.rows
  )
    geometryError(c.id, "变形笼附着分片不存在");
  const a = axisRule(c.origin[0], c.size[0], c.columns, cell.column),
    b = axisRule(c.origin[1], c.size[1], c.rows, cell.row);
  const i = b.i * c.columns + a.i;
  const a00 = c.nodes[i]!,
    a11 = c.nodes[i + c.columns + 1]!,
    other = c.nodes[i + (cell.lower ? c.columns : 1)]!;
  return { a, b, a00, a11, other };
}
export function piece(c: Warp, cell: BranchAttachment): Affine {
  const { a, b, a00, a11, other } = pieceFrame(c, cell);
  function coefficients(j: 0 | 1) {
    const ds = cell.lower ? a11[j] - other[j] : other[j] - a00[j];
    const dt = cell.lower ? other[j] - a00[j] : a11[j] - other[j];
    return [
      ds * a.scale,
      dt * b.scale,
      a00[j] + ds * a.bias + dt * b.bias,
    ] as const;
  }
  const [xx, xy, x] = coefficients(0),
    [yx, yy, y] = coefficients(1);
  return [1 + xx, yx, xy, 1 + yy, x, y];
}
// Solve for the two unbounded cell coordinates before rounding the result.
// Rounding an inverse matrix first can put the same diagonal point on the
// wrong side in both adjacent triangles.
function inversePiece(c: Warp, cell: BranchAttachment, p: Vec2): Vec2 | null {
  const { a, b, a00, a11, other } = pieceFrame(c, cell);
  const counts = [BigInt(c.columns - 1), BigInt(c.rows - 1)] as const;
  const offsets = [BigInt(a.i), BigInt(b.i)] as const;
  function equation(j: 0 | 1) {
    let base = units(a00[j]);
    const middle = units(other[j]),
      end = units(a11[j]);
    let ds = cell.lower ? end - middle : middle - base;
    let dt = cell.lower ? middle - base : end - middle;
    if (cell.column !== a.i) {
      if (cell.column > 0) base += ds;
      ds = 0n;
    }
    if (cell.row !== b.i) {
      if (cell.row > 0) base += dt;
      dt = 0n;
    }
    const n = counts[j],
      size = units(c.size[j]);
    return reduceRow([
      ds * n + (j === 0 ? size : 0n),
      dt * n + (j === 1 ? size : 0n),
      (units(p[j]) - units(c.origin[j]) - base) * n - offsets[j] * size,
    ]);
  }
  const solution = solveInteger([equation(0), equation(1)]);
  if (!solution) return null;
  const { values, denominator } = solution;
  function coordinate(j: 0 | 1) {
    const length = counts[j] * denominator;
    return ratio(
      units(c.origin[j]) * length +
        units(c.size[j]) * (offsets[j] * denominator + values[j]!),
      unit * length,
    );
  }
  return [coordinate(0), coordinate(1)];
}
export function sameCell(a: BranchAttachment, b: BranchAttachment) {
  return (
    a.controllerId === b.controllerId &&
    a.column === b.column &&
    a.row === b.row &&
    a.lower === b.lower
  );
}
export function closePoint(a: Vec2, b: Vec2) {
  return (
    Number.isFinite(a[0]) &&
    Number.isFinite(a[1]) &&
    Number.isFinite(b[0]) &&
    Number.isFinite(b[1]) &&
    Math.abs(a[0] - b[0]) <= 1e-9 &&
    Math.abs(a[1] - b[1]) <= 1e-9
  );
}
// A singular piece has no affine inverse, but its image can still contain
// the query. A neighboring regular piece must not mask a whole line of roots.
function collapsedAt(c: Warp, cell: BranchAttachment, p: Vec2) {
  const { row, column, lower } = cell;
  const outsideX = column < 0 || column === c.columns - 1;
  const outsideY = row < 0 || row === c.rows - 1;
  function corner(i: number, j: number): Vec2 {
    const x = Math.min(c.columns - 1, Math.max(0, i)),
      y = Math.min(c.rows - 1, Math.max(0, j));
    const [dx, dy] = c.nodes[y * c.columns + x]!;
    return [
      c.origin[0] + (x / (c.columns - 1)) * c.size[0] + dx,
      c.origin[1] + (y / (c.rows - 1)) * c.size[1] + dy,
    ];
  }
  const a = corner(column, row),
    b = corner(column + 1, row + 1);
  if (outsideX || outsideY) {
    // On a clamped strip the unbounded axis remains an identity plus
    // translation. The other coordinate has collapsed to a constant.
    if (outsideX && outsideY) return false;
    if (outsideX) {
      if (lower !== column < 0 || Math.abs(p[1] - a[1]) > 1e-9) return false;
      return column < 0
        ? p[0] < Math.max(a[0], b[0])
        : p[0] > Math.min(a[0], b[0]);
    }
    if (lower !== row >= 0 || Math.abs(p[0] - a[0]) > 1e-9) return false;
    return row < 0 ? p[1] < Math.max(a[1], b[1]) : p[1] > Math.min(a[1], b[1]);
  }
  const points = [
    a,
    b,
    lower ? corner(column, row + 1) : corner(column + 1, row),
  ];
  for (const axis of [0, 1] as const) {
    const values = points.map((v) => v[axis]);
    if (
      p[axis] < Math.min(...values) - 1e-9 ||
      p[axis] > Math.max(...values) + 1e-9
    )
      return false;
  }
  // Find the longest non-collapsed component for the segment parameter.
  const ranges = ([0, 1] as const).map(
    (j) =>
      Math.max(...points.map((q) => q[j])) -
      Math.min(...points.map((q) => q[j])),
  );
  const j = ranges[0]! > ranges[1]! ? 0 : 1;
  if (ranges[j] === 0) return closePoint(p, a);
  points.sort((v, w) => v[j] - w[j]);
  const [lo, mid, hi] = points as [Vec2, Vec2, Vec2];
  const t = (p[j] - lo[j]) / ranges[j]!;
  if (
    t < 0 ||
    t > 1 ||
    (t === 0 && mid[j] !== lo[j]) ||
    (t === 1 && mid[j] !== hi[j])
  )
    return false;
  return closePoint(p, [
    (1 - t) * lo[0] + t * hi[0],
    (1 - t) * lo[1] + t * hi[1],
  ]);
}
export function invertWarp(c: Warp, p: Vec2, attachment?: BranchAttachment) {
  if (c.nodes.every((v) => v[0] === 0 && v[1] === 0)) {
    const cell = warpCell(c, p).attachment;
    if (attachment && !sameCell(cell, attachment))
      geometryError(c.id, "当前点不在指定的附着分片内");
    return { point: p, attachment: cell };
  }
  let selected: { point: Vec2; attachment: BranchAttachment } | undefined;
  function tryCell(cell: BranchAttachment) {
    const x = inversePiece(c, cell, p);
    if (!x) {
      if (collapsedAt(c, cell, p))
        geometryError(c.id, "变形笼分片已压平，反求位置不唯一", {
          row: cell.row,
          column: cell.column,
        });
      return;
    }
    if (
      !sameCell(warpCell(c, x).attachment, cell) ||
      !closePoint(warp(c, x), p)
    )
      return;
    if (selected && !closePoint(selected.point, x))
      geometryError(c.id, "反求位置不唯一，请指定附着分片");
    selected = { point: x, attachment: cell };
  }
  if (attachment) tryCell(attachment);
  else {
    // The displacement is a convex combination of adjacent nodes. Include
    // neighboring cells at both ends to account for boundary rounding.
    function range(j: 0 | 1, n: number) {
      let lo = Infinity,
        hi = -Infinity;
      for (const node of c.nodes) {
        lo = Math.min(lo, node[j]);
        hi = Math.max(hi, node[j]);
      }
      const start = axis(p[j] - hi, c.origin[j], c.size[j], n).region;
      const end = axis(p[j] - lo, c.origin[j], c.size[j], n).region;
      return [Math.max(-1, start - 1), Math.min(n - 1, end + 1)] as const;
    }
    const [top, bottom] = range(1, c.rows),
      [left, right] = range(0, c.columns);
    for (let row = top; row <= bottom; row++)
      for (let column = left; column <= right; column++)
        for (const lower of [false, true])
          tryCell({ controllerId: c.id, column, row, lower });
  }
  if (!selected)
    geometryError(c.id, "无法唯一反求当前姿态的位置，请检查附着分片");
  return selected;
}
export function toLocal(
  chain: readonly Controller[],
  p: Vec2,
  attachments: readonly BranchAttachment[] = [],
) {
  const branches: BranchAttachment[] = [];
  for (let i = chain.length - 1; i >= 0; i--) {
    const c = chain[i]!;
    p = affinePoint(inverse(c.binding, c.id), p);
    if (c.mode === "rotate") p = affinePoint(inverse(rigid(c), c.id), p);
    else {
      const resolved = invertWarp(
        c,
        p,
        attachments.find((a) => a.controllerId === c.id),
      );
      p = resolved.point;
      branches.unshift(resolved.attachment);
    }
  }
  return { point: p, attachments: branches };
}
