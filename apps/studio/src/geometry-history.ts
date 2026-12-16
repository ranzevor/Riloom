import { attachmentChanges, isGeometry } from "@riloom/authoring";
import type { Change, ProjectModel } from "@riloom/contracts";
import { canonicalJson } from "@riloom/core";
export function sameGeometry(a: ProjectModel, b: ProjectModel) {
  return (
    canonicalJson([a.meshes ?? [], a.controllers ?? []]) ===
    canonicalJson([b.meshes ?? [], b.controllers ?? []])
  );
}

export function geometryHistory(
  base: ProjectModel | null,
  model: ProjectModel,
  changes: Change[],
) {
  const earlier: (Change[] | null)[] = [];
  // Parameter deletion may project stored poses before the first actual
  // gesture. Replaying field changes already restores that projection.
  const cleanup =
    base && changes.some((c) => c.type === "removeParameter")
      ? attachmentChanges(base, model.parameters)
      : [];
  let previousEnd = -1,
    projected = 0;
  for (const [i, c] of changes.entries()) {
    if (!isGeometry(c)) continue;
    if (
      previousEnd < 0 &&
      !c.gestureStart &&
      projected < cleanup.length &&
      canonicalJson(c) === canonicalJson(cleanup[projected])
    ) {
      projected++;
      continue;
    }
    if (previousEnd < 0) earlier.push(null);
    else if (c.gestureStart) earlier.push(changes.slice(0, previousEnd + 1));
    previousEnd = i;
  }
  return earlier;
}
