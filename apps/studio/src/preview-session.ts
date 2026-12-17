import type {
  Parameter,
  Pose,
  ProjectModel,
  ProjectState,
} from "@riloom/contracts";
import type { ViewFrame } from "@riloom/renderer";

export interface Camera {
  zoom: number;
  frame?: ViewFrame;
}
export const fit: Camera = { zoom: 1 };

type Axis = Pick<Parameter, "id" | "name" | "unit" | "value">;
export interface Trial {
  enabled: boolean;
  axes: Axis[];
}
export type Target = {
  kind: "drawing" | "group" | "parameter" | "control";
  id: string;
  drawingId?: string;
};
interface Preferences {
  trial: Trial;
  camera: Camera;
  target: Target | null;
}
const neutral: Trial = { enabled: false, axes: [] };

function preferences(raw: string | null): Preferences {
  const defaults = { trial: neutral, camera: fit, target: null };
  if (!raw) return defaults;
  const parsed: Preferences = JSON.parse(raw);
  const { camera, trial, target } = parsed;
  const box = camera?.frame;
  const validFrame =
    box === undefined ||
    (box &&
      [box.left, box.top, box.width, box.height].every(Number.isFinite) &&
      box.width > 0 &&
      box.height > 0);
  return {
    camera:
      validFrame &&
      Number.isFinite(camera?.zoom) &&
      camera.zoom >= 0.25 &&
      camera.zoom <= 8
        ? camera
        : fit,
    trial:
      typeof trial?.enabled === "boolean" &&
      Array.isArray(trial.axes) &&
      trial.axes.every(
        (a) =>
          a &&
          typeof a.id === "string" &&
          typeof a.name === "string" &&
          typeof a.unit === "string" &&
          Number.isFinite(a.value),
      )
        ? trial
        : neutral,
    target:
      target &&
      typeof target.id === "string" &&
      ["drawing", "group", "parameter", "control"].includes(target.kind) &&
      (target.drawingId === undefined || typeof target.drawingId === "string")
        ? target
        : null,
  };
}

// Keep the requested coordinates intact across revisions. A missing axis in one
// comparison view can still be meaningful in another one, or after undo.
export function projectTrial(
  trial: Trial,
  model: Pick<ProjectModel, "parameters">,
) {
  const requested = new Map(trial.axes.map((a) => [a.id, a]));
  const pose: Pose = Object.create(null);
  const issues: string[] = [];
  if (trial.enabled) {
    for (const p of model.parameters) {
      const a = requested.get(p.id);
      if (!a) {
        issues.push(p.name + " · 新参数，使用本版数值");
        continue;
      }
      requested.delete(p.id);
      if (a.unit !== p.unit) issues.push(p.name + " · 单位已变，使用本版数值");
      else if (!(a.value >= p.min && a.value <= p.max))
        issues.push(
          p.name +
            " · " +
            a.value +
            " 超出 " +
            p.min +
            " 至 " +
            p.max +
            "，使用本版数值",
        );
      else pose[p.id] = a.value;
    }
    for (const a of requested.values()) issues.push(a.name + " · 本版无此参数");
  }
  return { pose, issues };
}

// View changes never enter the draft queue or advance editGeneration.
export class PreviewSession {
  private scope = "";
  private state = preferences(null);
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly storage: Pick<Storage, "getItem" | "setItem">,
    private readonly workspace: string,
  ) {}

  open(project: ProjectState) {
    const scope =
      "riloom.view." +
      JSON.stringify([
        this.workspace,
        project.model.projectId,
        project.storageGeneration,
      ]);
    if (scope === this.scope) return;
    this.scope = scope;
    try {
      this.state = preferences(this.storage.getItem(scope));
    } catch {
      this.state = preferences(null);
    }
    for (const notify of this.listeners) notify();
  }

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };
  trial = () => this.state.trial;
  camera = () => this.state.camera;
  target = () => this.state.target;

  private update(change: Partial<Preferences>) {
    this.state = { ...this.state, ...change };
    try {
      if (this.scope)
        this.storage.setItem(this.scope, JSON.stringify(this.state));
    } catch {
      // Preferences remain usable in memory even when the tab has no quota.
    }
    for (const notify of this.listeners) notify();
  }
  locate(target: Target | null) {
    this.update({ target });
  }
  move(camera: Camera) {
    this.update({ camera });
  }
  reset = () => this.update({ trial: neutral });
  toggle = () => {
    const trial = this.state.trial;
    if (trial.axes.length)
      this.update({ trial: { ...trial, enabled: !trial.enabled } });
  };

  // Inspection samples can omit unchanged axes. Resolve them against
  // the sampled model without losing coordinates exclusive to other versions.
  visit(model: ProjectModel, sample: Pose) {
    const values = Object.fromEntries(
      model.parameters.map((p) => [
        p.id,
        Object.hasOwn(sample, p.id) ? sample[p.id]! : p.value,
      ]),
    );
    this.adjust(model, values);
  }

  // A gesture fixes *all* axes of this model, including those left untouched.
  // Otherwise switching versions would change the pose under the pointer.
  adjust(
    model: Pick<ProjectModel, "parameters">,
    values: Pose,
    replace = false,
  ) {
    const trial = this.state.trial;
    const axes = new Map((replace ? [] : trial.axes).map((a) => [a.id, a]));
    for (const {
      id,
      name,
      unit,
      value: original,
      min,
      max,
    } of model.parameters) {
      const changed = Object.hasOwn(values, id);
      if (!changed && trial.enabled && axes.has(id)) continue;
      const value = changed ? values[id]! : original;
      if (Number.isFinite(value) && value >= min && value <= max)
        axes.set(id, { id, name, unit, value });
    }
    if (axes.size)
      this.update({ trial: { enabled: true, axes: [...axes.values()] } });
    else if (replace) this.reset();
  }
}
