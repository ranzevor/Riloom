import { afterEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { RecipeQueue } from "../apps/service/dist/recipe-queue.js";
import { readFileSync } from "node:fs";
import {
  dispatchRecipeJob,
  executeRecipeStep,
  hashValue,
} from "../packages/application/dist/index.js";
import {
  RiloomError,
  deformation,
  geometryMath,
  type GeometryEdit,
  recipeProtocol,
  stationVersion,
  defaultRecipeBudget,
  type Candidate,
  type Draft,
  type ProjectState,
  type RecipeJob,
  type StationRecipe,
  type RecipeStep,
} from "../packages/contracts/dist/index.js";
import { prepareGeometry } from "../packages/authoring/dist/index.js";
import { identity } from "../packages/core/dist/index.js";
import { evaluatePose } from "../packages/evaluation/dist/index.js";
import {
  artworkImportRequest,
  layersSampleRequest,
  geometryPrepareRequest,
  recipeRunRequest,
  recipePreviewRequest,
  recipeSaveRequest,
  recipeDeleteRequest,
  recipeGetRequest,
  recipeListRequest,
  recipePlanRequest,
  candidateReprepareRequest,
  jobControlRequest,
  jobGetRequest,
  waitForRecipeJob,
} from "../packages/sdk/dist/index.js";
import { Editor } from "../apps/studio/src/editor.js";
import { fixture, request, success } from "./helpers.js";

let active: ReturnType<typeof fixture> | undefined;
afterEach(() => {
  active?.dispose();
  active = undefined;
});
const paper = readFileSync(
  new URL("./fixtures/paper-boat.psd", import.meta.url),
);
function setup() {
  const f = (active = fixture());
  const book = () => ({
    workspaceId: f.store.workspaceId,
    requestId: randomUUID(),
  });
  const scope = (s: ProjectState) => ({
    projectId: s.model.projectId,
    expectedRevision: s.revision,
    expectedStateHash: s.stateHash,
    expectedStorageGeneration: s.storageGeneration,
  });
  function boat(folder: string) {
    const { projectId } = f.create(folder, folder + ".riloom");
    const result = success(
      f.execute(
        artworkImportRequest({
          projectId,
          requestId: randomUUID(),
          expectedStorageGeneration: f.project(projectId).storageGeneration,
          expectedDraftVersion: 0,
          name: "纸舟",
          source: paper,
          format: "psd",
        }),
      ),
    ).result;
    success(
      f.execute(
        f.applyRequest(
          projectId,
          result.draft as Draft,
          result.candidate as Candidate,
        ),
      ),
    );
    return f.project(projectId);
  }
  const state = boat("first"),
    { projectId } = state.model;
  const step = (id: string, dep?: string) => ({
    id,
    version: stationVersion,
    enabled: true,
    dependsOn: dep ? [dep] : [],
  });
  const recipe: StationRecipe = {
    protocolVersion: recipeProtocol,
    id: "wind",
    name: "迎风",
    driverName: "风",
    budget: { ...defaultRecipeBudget },
    parts: ["船帆", "灯芯"].map((label, i) => ({
      label,
      id: "part" + i,
      pivot: [0.5, 1],
      gain: i ? 0.5 : 1,
    })),
    steps: [
      {
        ...step("mesh"),
        station: "mesh.grid",
        columns: 3,
        rows: 3,
        when: "without-mesh",
      },
      { ...step("swing", "pivot"), station: "key.swing", degrees: 12 },
      { ...step("pivot", "mesh"), station: "control.rotate" },
      {
        ...step("test", "swing"),
        station: "check.pose",
        samples: 5,
        rejectFold: true,
      },
    ],
  };
  const command = (s = state) => ({
    ...scope(s),
    requestId: randomUUID(),
    recipeId: recipe.id,
    recipeVersion: 1,
    editorId: "test",
    bindings: recipe.parts.map((p) => ({
      partId: p.id,
      drawingId: s.model.drawItems!.find((d) => d.name === p.label)!.id,
    })),
  });
  function save(expectedVersion = 0) {
    return recipeSaveRequest({
      ...book(),
      recipe: structuredClone(recipe),
      expectedVersion,
    });
  }
  function start() {
    success(f.execute(save()));
    const run = recipeRunRequest(command());
    const receipt = f.execute(run);
    expect(receipt.status).toBe("accepted");
    expect(f.execute(run)).toEqual(receipt);
    return receipt.result.jobId as string;
  }
  const read = (jobId: string, id = projectId) =>
    success(
      f.execute(
        jobGetRequest({ projectId: id, requestId: randomUUID(), jobId }),
      ),
    ).result.job as RecipeJob;
  const control = (action: "pause" | "cancel" | "resume", job: RecipeJob) =>
    f.execute(
      jobControlRequest(action, {
        projectId,
        jobId: job.jobId,
        expectedJobVersion: job.jobVersion,
        requestId: randomUUID(),
        expectedStorageGeneration: f.project(projectId).storageGeneration,
      }),
    );
  return {
    f,
    state,
    projectId,
    book,
    scope,
    boat,
    step,
    recipe,
    command,
    save,
    start,
    read,
    control,
  };
}
const compute = async (input: Parameters<typeof executeRecipeStep>[0]) =>
  executeRecipeStep(input);

it("T14 rebinds a multi-part recipe to another PSD, keeps concurrent edits and replays a single undo group", async () => {
  const { f, projectId, state, scope, boat, command, start, read } = setup();
  const id = start();
  const sail = state.model.drawItems!.find((d) => d.name === "船帆")!;
  f.apply(projectId, [
    {
      type: "updateDrawItem",
      before: sail,
      after: { ...sail, name: "手调船帆" },
    },
  ]);
  const manual = f.project(projectId);
  await dispatchRecipeJob(f.store, projectId, id, compute);
  expect(f.project(projectId).revision).toBe(manual.revision);
  f.reopen();
  const job = read(id);
  expect(job.status).toBe("succeeded");
  expect(job.steps.map((s) => s.stepId)).toEqual([
    "mesh",
    "pivot",
    "swing",
    "test",
  ]);
  expect(job.steps[3]!.visits.map((v) => v.check?.samples)).toEqual([5, 5]);
  const result = job.result!;
  if (!("draftId" in result)) throw new Error("missing candidate");
  const candidate = success(
    f.execute(
      candidateReprepareRequest({
        ...scope(manual),
        requestId: randomUUID(),
        draftId: result.draftId,
        candidateId: result.candidateId,
        expectedDraftVersion: 1,
        editorId: "review",
        choices: [],
      }),
    ),
  ).result;
  const applied = success(
    f.execute(
      f.applyRequest(
        projectId,
        candidate.draft as Draft,
        candidate.candidate as Candidate,
      ),
    ),
  ).result.project as ProjectState;
  expect(applied.revision).toBe(manual.revision + 1);
  expect(applied.model.drawItems).toEqual(manual.model.drawItems);
  expect(applied.model.meshes).toHaveLength(2);
  const axis = applied.model.parameters[0]!;
  for (const v of [-1, 0, 0.5, 1]) {
    const pose = evaluatePose(applied.model, { [axis.id]: v });
    expect(pose.controllers.map((c) => c.mode === "rotate" && c.angle)).toEqual(
      [12 * v, 6 * v],
    );
  }
  success(
    f.execute(
      request(
        "riloom.project.undo",
        { undoGroupId: applied.undoGroupId },
        { ...scope(applied), expectedHistoryVersion: applied.historyVersion },
      ),
    ),
  );
  expect(f.project(projectId).model).toEqual(manual.model);
  const second = boat("second");
  expect(
    f.execute(recipeRunRequest({ ...command(), ...scope(second) })).error?.code,
  ).toBe("INVALID_INPUT");
  const run = f.execute(recipeRunRequest(command(second)));
  expect(run.status).toBe("accepted");
  await dispatchRecipeJob(
    f.store,
    second.model.projectId,
    run.result.jobId as string,
    compute,
  );
  expect(read(run.result.jobId as string, second.model.projectId).status).toBe(
    "succeeded",
  );
});

it("T14 keeps the pinned version through edits, deletion and restart, and skips completed steps on recovery", async () => {
  const { f, book, projectId, state, recipe, start, save, read } = setup();
  const jobId = start();
  recipe.name = "新版";
  expect(f.execute(save()).error?.code).toBe("REVISION_CONFLICT");
  const update = save(1);
  expect(success(f.execute(update)).result.recordVersion).toBe(2);
  success(
    f.execute(
      recipeDeleteRequest({
        ...book(),
        recipeId: recipe.id,
        expectedVersion: 2,
      }),
    ),
  );
  expect(success(f.execute(recipeListRequest(book()))).result.items).toEqual(
    [],
  );
  expect(f.execute(update).result.recordVersion).toBe(2);
  expect(() =>
    f.execute(recipeGetRequest({ ...book(), recipeId: recipe.id })),
  ).toThrow(/配方/);
  let stop = false;
  await dispatchRecipeJob(
    f.store,
    projectId,
    jobId,
    async (work) => {
      if (work.stepId === "pivot") stop = true;
      return compute(work);
    },
    false,
    () => stop,
  );
  expect(read(jobId).steps.map((s) => s.stepId)).toEqual(["mesh"]);
  f.reopen();
  expect(f.store.projectsWithRecipeJobs()).toContain(projectId);
  const seen: string[] = [];
  await dispatchRecipeJob(
    f.store,
    projectId,
    jobId,
    async (work) => {
      seen.push(work.stepId);
      return compute(work);
    },
    true,
  );
  expect(seen).toEqual(["pivot", "swing", "test"]);
  expect(read(jobId)).toMatchObject({
    status: "succeeded",
    source: { saved: { recipe: { name: "迎风" }, recordVersion: 1 } },
    leaseEpoch: 2,
  });
  expect(f.project(projectId).model).toEqual(state.model);
});

it("T14 rejects broken plans before dispatch and reports a failed step without publishing a prefix", async () => {
  const { f, state, projectId, save, recipe, command, read } = setup();
  recipe.steps[0]!.dependsOn = ["test"];
  expect(f.execute(save()).error?.message).toMatch(/循环/);
  recipe.steps[0]!.dependsOn = [];
  recipe.steps[1]!.version = "2.0.0";
  expect(f.execute(save()).error?.code).toBe("UNSUPPORTED_VERSION");
  recipe.steps[1]!.version = stationVersion;
  recipe.budget.maxSamples = 4;
  success(f.execute(save()));
  expect(f.execute(recipeRunRequest(command())).error?.code).toBe(
    "RESOURCE_LIMIT",
  );
  recipe.budget.maxSamples = 10;
  success(f.execute(save(1)));
  const run = { ...command(), recipeVersion: 2 };
  const invalid = structuredClone(run);
  invalid.bindings[1]!.drawingId = invalid.bindings[0]!.drawingId;
  expect(() => f.execute(recipePlanRequest(invalid))).toThrow(/不同/);
  const id = f.execute(recipeRunRequest(run)).result.jobId as string;
  await dispatchRecipeJob(f.store, projectId, id, async (work) => {
    if (work.stepId === "pivot")
      throw new RiloomError("INTERNAL_ERROR", "工位中断");
    return compute(work);
  });
  const failed = read(id);
  expect(failed).toMatchObject({
    status: "failed",
    error: { details: { stepId: "pivot", changes: [] } },
  });
  expect(failed.result).toBeUndefined();
  expect(
    f.store
      .openProject(projectId)
      .read((tx) => tx.drafts().filter((d) => d.draftStatus === "editing")),
  ).toEqual([]);
  expect(f.project(projectId).revision).toBe(state.revision);
  const continuation = jobControlRequest("resume", {
    jobId: id,
    requestId: randomUUID(),
    expectedJobVersion: failed.jobVersion,
    projectId,
    expectedStorageGeneration: state.storageGeneration,
  });
  success(f.execute(continuation));
  expect(
    f.execute({ ...continuation, requestId: randomUUID() }).error?.code,
  ).toBe("REVISION_CONFLICT");
  await dispatchRecipeJob(f.store, projectId, id, async (work) => {
    expect(work.stepId).not.toBe("mesh");
    return compute(work);
  });
  expect(read(id)).toMatchObject({
    status: "succeeded",
    attempts: 2,
    deadline: failed.deadline,
  });
});

it("T14 fences late computation after cancellation or takeover and retains only the winning candidate", async () => {
  const { f, projectId, read, start, command, control } = setup();
  const first = start();
  await dispatchRecipeJob(f.store, projectId, first, async (work) => {
    if (work.stepId === "test") success(control("cancel", read(first)));
    return compute(work);
  });
  expect(read(first)).toMatchObject({
    status: "cancelled",
    cancelGeneration: 1,
  });
  expect(read(first).result).toBeUndefined();
  const next = f.execute(recipeRunRequest(command())).result.jobId as string;
  await dispatchRecipeJob(f.store, projectId, next, async (work) => {
    if (work.stepId === "swing")
      await dispatchRecipeJob(f.store, projectId, next, compute, true);
    return compute(work);
  });
  const winner = read(next);
  expect(winner).toMatchObject({ status: "succeeded", leaseEpoch: 2 });
  expect(
    f.store
      .openProject(projectId)
      .read((tx) => tx.candidateSummaries(false).items.filter((s) => s.recipe)),
  ).toHaveLength(1);
  expect(success(control("cancel", winner)).result.job).toEqual(winner);
});

it("T14 composes contour, cage, opacity and pose checks on different parts without changing an applied drawing", async () => {
  const { f, recipe, step, projectId, read, start, state, scope } = setup();
  recipe.parts[0]!.outline = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const steps: RecipeStep[] = [
    {
      ...step("contour"),
      station: "mesh.contour",
      parts: ["part0"],
      spacing: 50,
      pinBoundary: true,
    },
    {
      ...step("grid"),
      station: "mesh.grid",
      when: "without-mesh",
      rows: 2,
      columns: 2,
    },
    {
      ...step("cage"),
      station: "control.warp",
      rows: 3,
      columns: 3,
      parts: ["part0"],
    },
    {
      ...step("bend", "cage"),
      station: "key.bend",
      offset: [3, 0],
      parts: ["part0"],
    },
    {
      ...step("fade", "grid"),
      station: "key.opacity",
      low: 0.2,
      high: 1,
      parts: ["part1"],
    },
    { ...step("unused"), station: "control.rotate", enabled: false },
    { ...step("check"), station: "check.pose", samples: 3, rejectFold: true },
  ];
  recipe.steps = steps;
  const id = start();
  await dispatchRecipeJob(f.store, projectId, id, compute);
  const job = read(id);
  expect(job.status, JSON.stringify(job.error)).toBe("succeeded");
  expect(job.steps[1]!.visits.map((v) => v.partId)).toEqual(["part1"]);
  expect(job.plan.disabled).toEqual(["unused"]);
  const result = job.result!;
  if (!("candidateId" in result)) throw new Error("missing recipe");
  const model = success(
    f.execute(
      request(
        "riloom.project.apply",
        { candidateId: result.candidateId, draftId: result.draftId },
        { ...scope(state), expectedDraftVersion: 1 },
      ),
    ),
  ).result.project as ProjectState;
  expect(model.model.meshes![0]!.pinned?.length).toBeGreaterThan(0);
  expect(model.model.controllers?.map((c) => c.mode)).toEqual(["warp"]);
  expect(model.model.drawItems).toEqual(state.model.drawItems);
  const axis = model.model.parameters[0]!;
  expect(
    evaluatePose(model.model, { [axis.id]: -1 }).meshes[1]!.opacity,
  ).toBeCloseTo(0.2);
  expect(evaluatePose(model.model, { [axis.id]: 1 }).meshes[1]!.opacity).toBe(
    1,
  );
  const backup = success(
    f.execute(
      request("riloom.project.backup", scope(model), {
        workspaceId: f.store.workspaceId,
      }),
    ),
  );
  expect(backup.result.backup).toBeDefined();
});

it("T14 pauses an active batch, resumes the durable prefix and runs a read-only inspection", async () => {
  const {
    f,
    state,
    projectId,
    start,
    read,
    control,
    step,
    recipe,
    command,
    save,
    scope,
  } = setup();
  const id = start();
  await dispatchRecipeJob(f.store, projectId, id, async (work) => {
    if (work.stepId === "pivot")
      expect(success(control("pause", read(id))).result.job).toMatchObject({
        status: "pausing",
      });
    return compute(work);
  });
  const paused = read(id);
  expect(paused.status).toBe("paused");
  expect(paused.steps.map((s) => s.stepId)).toEqual(["mesh"]);
  f.reopen();
  await dispatchRecipeJob(f.store, projectId, id, compute, true);
  expect(read(id)).toEqual(paused);
  success(control("resume", paused));
  const executed: string[] = [];
  await dispatchRecipeJob(f.store, projectId, id, async (work) => {
    executed.push(work.stepId);
    return compute(work);
  });
  expect(executed).toEqual(["pivot", "swing", "test"]);
  const resumed = read(id);
  expect(resumed.deadline).toBe(paused.deadline);
  const result = resumed.result!;
  if (!("draftId" in result)) throw new Error("expected batch candidate");
  const applied = success(
    f.execute(
      request(
        "riloom.project.apply",
        { candidateId: result.candidateId, draftId: result.draftId },
        { ...scope(state), expectedDraftVersion: 1 },
      ),
    ),
  ).result.project as ProjectState;
  recipe.steps = [
    { ...step("static"), station: "check.pose", samples: 32, rejectFold: true },
  ];
  recipe.budget.maxSamples = 2;
  success(f.execute(save(1)));
  const next = f.execute(
    recipeRunRequest({ ...command(applied), recipeVersion: 2 }),
  );
  expect(next.status).toBe("accepted");
  const checkId = next.result.jobId as string;
  await dispatchRecipeJob(f.store, projectId, checkId, compute);
  expect(read(checkId)).toMatchObject({
    status: "succeeded",
    plan: { samples: 2 },
    result: { unchanged: true },
  });
  expect(f.project(projectId).revision).toBe(applied.revision);
  expect(
    f.store
      .openProject(projectId)
      .read((tx) => tx.drafts().filter((d) => d.draftStatus === "editing")),
  ).toEqual([]);
});

it("T14 rejects a mismatched checker response and an unrelated mesh without publishing partial work", async () => {
  const { f, projectId, start, read, control, state } = setup();
  const id = start();
  await dispatchRecipeJob(f.store, projectId, id, async (work) => {
    const output = await compute(work);
    if (work.stepId === "test") output.resultType = "Candidate";
    return output;
  });
  const failed = read(id);
  expect(failed).toMatchObject({
    status: "failed",
    error: {
      details: { station: "check.pose", fields: ["/resultType"], changes: [] },
    },
  });
  success(control("resume", failed));
  await dispatchRecipeJob(f.store, projectId, id, async (work) => {
    const output = await compute(work);
    output.progress.visits[0]!.meshId = output.progress.visits[1]!.meshId;
    return output;
  });
  expect(read(id)).toMatchObject({
    status: "failed",
    error: { details: { partId: "part0", field: "meshId", changes: [] } },
  });
  expect(
    f.store
      .openProject(projectId)
      .read((tx) => tx.candidateSummaries(false).items.some((c) => c.recipe)),
  ).toBe(false);
  expect(f.project(projectId).model).toEqual(state.model);
});

it("T14 shows the other drawing driven by a shared parent and replays each stage against the original revision", async () => {
  const {
    f,
    projectId,
    step,
    state,
    recipe,
    command,
    save,
    start,
    read,
    scope,
  } = setup();
  recipe.steps = [
    { ...step("grid"), station: "mesh.grid", rows: 2, columns: 2 },
    { ...step("base"), station: "control.rotate", parts: ["part0"] },
  ];
  const first = start();
  await dispatchRecipeJob(f.store, projectId, first, compute);
  const original = read(first).result!;
  if (!("draftId" in original)) throw new Error("expected control");
  const initial = success(
    f.execute(
      request(
        "riloom.project.apply",
        { candidateId: original.candidateId, draftId: original.draftId },
        { ...scope(state), expectedDraftVersion: 1 },
      ),
    ),
  ).result.project as ProjectState;
  const parentId = initial.model.controllers![0]!.id;
  recipe.steps = [
    {
      ...step("link"),
      station: "control.attach",
      parts: ["part1"],
      preserve: true,
    },
    {
      ...step("swing", "link"),
      station: "key.swing",
      degrees: 16,
      parts: ["part0"],
    },
    {
      ...step("pose", "swing"),
      station: "check.pose",
      samples: 3,
      rejectFold: true,
    },
  ];
  success(f.execute(save(1)));
  const input = command(initial);
  const args = {
    ...input,
    recipeVersion: 2,
    bindings: input.bindings.map((binding, i) =>
      i ? { ...binding, parentId } : binding,
    ),
  };
  const requestRun = recipeRunRequest(args);
  const second = f.execute(requestRun);
  expect(second.status).toBe("accepted");
  const jobId = second.result.jobId as string;
  const preview = (stepId: string) =>
    success(
      f.execute(
        recipePreviewRequest({
          projectId,
          requestId: randomUUID(),
          jobId,
          stepId,
        }),
      ),
    ).result.model as ProjectState["model"];
  expect(() => preview("link")).toThrow(/成功完成/);
  await dispatchRecipeJob(f.store, projectId, jobId, compute);
  expect(read(jobId).plan.sharedControls).toEqual([
    {
      stepId: "swing",
      partId: "part0",
      controllerId: parentId,
      drawingIds: [args.bindings[1]!.drawingId],
    },
  ]);
  expect(read(jobId).status).toBe("succeeded");
  const linked = preview("link");
  expect(linked.meshes!.map((m) => m.parent)).toEqual([parentId, parentId]);
  expect(linked.parameters).toEqual([]);
  const applied = read(jobId).result!;
  if (!("draftId" in applied)) throw new Error("expected key");
  const current = success(
    f.execute(
      request(
        "riloom.project.apply",
        { candidateId: applied.candidateId, draftId: applied.draftId },
        { ...scope(initial), expectedDraftVersion: 1 },
      ),
    ),
  ).result.project as ProjectState;
  expect(current.model.controllers![0]!.keyforms).toHaveLength(1);
  expect(preview("pose")).toEqual(current.model);
  expect(preview("link")).toEqual(linked);
  expect(f.project(projectId).revision).toBe(initial.revision + 1);
});

it("T14 handles pause and cancel from Studio when the worker has already claimed a queued batch", async () => {
  const { f, recipe, command, save, projectId, read, state } = setup();
  recipe.source = { projectId, bindings: command().bindings };
  success(f.execute(save()));
  const editor = new Editor(
    async (cmd) => f.execute(cmd),
    f.store.workspaceId,
    {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
  );
  try {
    await editor.open(projectId);
    const session = editor.recipeSession();
    await session.load(recipe.id);
    await session.prepare(true);
    const id = session.getSnapshot().selected!.jobId;
    const act = async (action: "pause" | "cancel") => {
      // Dispatch advances the version before Studio's first progress poll.
      expect(session.getSnapshot().selected?.status).toBe("queued");
      await dispatchRecipeJob(f.store, projectId, id, async (work) => {
        if (work.stepId === "mesh") await session.control(action);
        return compute(work);
      });
      await session.poll();
      expect(session.getSnapshot().error).toBe("");
      return read(id);
    };
    expect((await act("pause")).status).toBe("paused");
    await session.control("resume");
    expect((await act("cancel")).status).toBe("cancelled");
    expect(f.project(projectId).model).toEqual(state.model);
    session.dispose();
  } finally {
    editor.dispose();
  }
});

it("T14 replays a queued pause receipt without stopping the resumed worker", async () => {
  const { f, state, projectId, start, read } = setup();
  const jobId = start();
  const requestFor = (action: "pause" | "resume") =>
    jobControlRequest(action, {
      projectId,
      jobId,
      requestId: randomUUID(),
      expectedJobVersion: read(jobId).jobVersion,
      expectedStorageGeneration: state.storageGeneration,
    });
  const pause = requestFor("pause");
  const paused = success(f.execute(pause));
  expect(read(jobId).status).toBe("paused");
  const queue = new RecipeQueue(f.store);
  try {
    const resume = requestFor("resume");
    queue.observe(resume, success(f.execute(resume)));
    // The first turn claims a new lease and starts the worker.
    await nextTurn();
    const running = read(jobId);
    expect(running.status).toBe("running");
    const replay = success(f.execute(pause));
    queue.observe(pause, replay);
    expect(replay).toEqual(paused);
    const complete = await waitForRecipeJob(
      { execute: async (input) => f.execute(input) },
      projectId,
      jobId,
      { timeoutMs: 20000 },
    );
    expect(complete.status, complete.error?.message).toBe("succeeded");
    expect(complete.leaseEpoch).toBe(running.leaseEpoch);
    expect(complete.steps.map((s) => s.stepId)).toEqual([
      "mesh",
      "pivot",
      "swing",
      "test",
    ]);
    expect(complete.result).toHaveProperty("candidateId");
    expect(f.project(projectId).model).toEqual(state.model);
  } finally {
    await queue.close();
  }
});

function batchWithParents() {
  const { f, recipe, projectId, step, command, save, read, state, scope } =
    setup();
  const parents = ["left", "up", "spin"];
  const parentEdits = parents.map((id, i): GeometryEdit => ({
    op: "replaceController",
    controller: {
      id,
      name: id,
      mode: "rotate",
      algorithm: deformation,
      kernel: geometryMath,
      pivot: [0, 0],
      translation: i === 0 ? [12, 0] : i === 1 ? [0, 12] : [8, -2],
      angle: i === 2 ? 90 : 0,
      binding: identity(),
      keyforms: [],
    },
  }));
  f.apply(projectId, prepareGeometry(state.model, parentEdits).changes);
  const base = f.project(projectId);
  recipe.parts = ["船帆", "灯芯", "船身"].map((label, i) => ({
    id: "p" + i,
    label,
    pivot: [0, 0],
    gain: 1,
  }));
  recipe.steps = [
    { ...step("grid"), station: "mesh.grid", rows: 2, columns: 2 },
    {
      ...step("link"),
      station: "control.attach",
      parts: ["p2"],
      preserve: true,
    },
    { ...step("turn"), station: "control.rotate", parts: ["p0", "p2"] },
    {
      ...step("swing"),
      station: "key.swing",
      degrees: 90,
      parts: ["p0", "p2"],
    },
    {
      ...step("cage"),
      station: "control.warp",
      columns: 2,
      rows: 2,
      parts: ["p1"],
    },
    { ...step("bend"), station: "key.bend", offset: [1, 0], parts: ["p1"] },
    { ...step("inner"), station: "control.rotate", parts: ["p1"] },
    {
      ...step("inspect"),
      station: "check.pose",
      samples: 3,
      rejectFold: false,
    },
  ];
  success(f.execute(save()));
  const submit = () => {
    const input = command(base);
    const receipt = f.execute(
      recipeRunRequest({
        ...input,
        bindings: input.bindings.map((b, i) => ({
          ...b,
          parentId: parents[i]!,
        })),
      }),
    );
    expect(receipt.status).toBe("accepted");
    return receipt.result.jobId as string;
  };
  return { f, projectId, base, read, scope, submit };
}

it("T14 keeps source pivots and the cage base fixed under translated, rotated and nested parents", async () => {
  const { f, projectId, base, read, submit, scope } = batchWithParents();
  const jobId = submit();
  await dispatchRecipeJob(f.store, projectId, jobId, compute);
  const job = read(jobId);
  expect(job.status, job.error?.message).toBe("succeeded");
  const result = job.result!;
  if (!("draftId" in result)) throw new Error("missing candidate");
  const current = success(
    f.execute(
      request(
        "riloom.project.apply",
        { draftId: result.draftId, candidateId: result.candidateId },
        { ...scope(base), expectedDraftVersion: 1 },
      ),
    ),
  ).result.project as ProjectState;
  const model = current.model;
  const [sail, wick, hull] = model.meshes!;
  const inner = model.controllers!.find((c) => c.id === wick!.parent)!;
  expect(model.controllers!.find((c) => c.id === inner.parent)).toMatchObject({
    mode: "warp",
    parent: "up",
  });
  const origin = [sail!, wick!, hull!].map((m) => {
    const d = model.drawItems!.find((d) => d.id === m.drawItemId)!;
    return [d.x, d.y] as const;
  });
  for (const value of [-1, 0, 1]) {
    const poses = evaluatePose(model, {
      [model.parameters[0]!.id]: value,
    }).meshes;
    expect(poses[0]!.vertices[0]).toEqual(origin[0]);
    expect(poses[2]!.vertices[0]).toEqual(origin[2]);
    const [x, y] = origin[1]!;
    expect(poses[1]!.vertices[0]).toEqual([x + value, y]);
    expect(poses[1]!.vertices[2]).toEqual([x, y + wick!.vertices[2]![1]]);
  }
  success(
    f.execute(
      request(
        "riloom.project.undo",
        { undoGroupId: current.undoGroupId },
        { ...scope(current), expectedHistoryVersion: current.historyVersion },
      ),
    ),
  );
  expect(f.project(projectId).model).toEqual(base.model);
});

it("T14 rejects off-plan edits and a checker's incorrect sample value before publishing", async () => {
  const { f, projectId, base, read, submit } = batchWithParents();
  for (const station of [
    "grid",
    "link",
    "turn",
    "cage",
    "inner",
    "swing",
    "inspect",
  ]) {
    const jobId = submit();
    await dispatchRecipeJob(f.store, projectId, jobId, async (work) => {
      const out = await compute(work);
      if (work.stepId !== station) return out;
      const mesh = out.changes.find((c) => c.type === "replaceMesh")?.after;
      const ctrl = out.changes.find(
        (c) => c.type === "replaceController",
      )?.after;
      const visit = out.progress.visits[0]!;
      if (station === "grid") {
        mesh!.parent = "up";
        visit.controllerId = "up";
      } else if (station === "link" || station === "cage")
        mesh!.vertices[0]![0] += 1;
      else if (station === "inspect")
        Object.assign(visit.check!, {
          folded: 1,
          firstIssue: { sample: 1, value: 0.5, face: 0 },
        });
      else ctrl!.parent = "up";
      return out;
    });
    const job = read(jobId);
    expect(job).toMatchObject({
      status: "failed",
      error: {
        code: "INVALID_INPUT",
        details: { stepId: station, field: expect.any(String), changes: [] },
      },
    });
    expect(job.result).toBeUndefined();
  }
  expect(
    f.store
      .openProject(projectId)
      .read((tx) => tx.drafts().filter((d) => d.draftStatus === "editing")),
  ).toEqual([]);
  expect(f.project(projectId).model).toEqual(base.model);
});

it("T14 verifies the requested contour and all pose samples before publishing a batch", async () => {
  const { f, recipe, command, save, step, read, state, projectId } = setup();
  const wick = state.model.drawItems!.find((item) => item.name === "灯芯")!;
  const asset = state.model.assets!.find((item) => item.id === wick.assetId)!;
  recipe.parts = [
    {
      id: "wick",
      label: wick.name,
      pivot: [0, 0],
      gain: 1,
      outline: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    },
  ];
  const inspect = {
    ...step("check"),
    station: "check.pose" as const,
    samples: 5,
    rejectFold: false,
  };
  recipe.steps = [
    {
      ...step("outline"),
      station: "mesh.contour",
      spacing: 32,
      pinBoundary: true,
    },
    { ...step("warp"), station: "control.warp", columns: 2, rows: 2 },
    { ...step("bend"), station: "key.bend", offset: [0, asset.height * 2.5] },
    inspect,
  ];
  success(f.execute(save()));
  async function perform(variant: string) {
    const run = f.execute(
      recipeRunRequest({
        ...command(),
        recipeVersion: inspect.rejectFold ? 2 : 1,
      }),
    );
    expect(run.status).toBe("accepted");
    const id = run.result.jobId as string;
    await dispatchRecipeJob(f.store, projectId, id, async (input) => {
      const work = structuredClone(input);
      if (variant === "hide") {
        const check = work.job.source.saved.recipe.steps.at(-1)!;
        if (check.station === "check.pose") check.rejectFold = false;
      }
      const out = executeRecipeStep(work);
      if (work.stepId === "outline") {
        const mesh = out.changes.find((c) => c.type === "replaceMesh")!.after!;
        if (variant === "pin") delete mesh.pinned;
        if (variant === "uv") mesh.uv[0]![0] = 0.3;
      }
      if (work.stepId === "check") {
        const check = out.progress.visits[0]!.check!;
        if (variant === "later")
          check.firstIssue = { sample: 4, face: 0, value: 1 };
        if (variant === "face") check.firstIssue!.face = 23;
        if (variant === "bounds") check.bounds = [1, 1, 1, 1];
        if (variant === "count") check.folded--;
        if (variant === "hide") {
          delete check.firstIssue;
          check.folded = 0;
        }
      }
      return out;
    });
    return read(id);
  }
  const valid = await perform("valid");
  expect(valid.status, valid.error?.message).toBe("succeeded");
  expect(valid.steps.at(-1)!.visits[0]!.check).toMatchObject({
    samples: 5,
    folded: 4,
    collapsed: 0,
    firstIssue: { sample: 3, face: 0, value: 0.5 },
  });
  for (const [variant, field] of Object.entries({
    pin: "changes.mesh.pinned",
    uv: "changes.mesh.uv",
    later: "check.firstIssue.sample",
    face: "check.firstIssue.face",
    bounds: "check.bounds",
    count: "check.folded",
  })) {
    const result = await perform(variant);
    expect(result).toMatchObject({
      status: "failed",
      error: { details: { field, changes: [] } },
    });
    expect(result.result).toBeUndefined();
  }
  inspect.rejectFold = true;
  success(f.execute(save(1)));
  expect((await perform("blocked")).status).toBe("failed");
  expect(await perform("hide")).toMatchObject({
    status: "failed",
    error: { details: { field: "check.firstIssue", changes: [] } },
  });
  expect(
    f.store
      .openProject(projectId)
      .read((tx) =>
        tx.candidateSummaries(false).items.filter((item) => item.recipe),
      ),
  ).toHaveLength(1);
  expect(f.project(projectId).model).toEqual(state.model);
});

it("T14 compares a published batch after manual edits and rejects altered results before reprepare or comparison", async () => {
  const { f, recipe, start, read, scope, state, projectId } = setup();
  recipe.steps = recipe.steps.slice(0, 1);
  const id = start();
  await dispatchRecipeJob(f.store, projectId, id, compute);
  const result = read(id).result!;
  if (!("candidateId" in result)) throw new Error("missing candidate");
  const { draftId, candidateId, draftVersion } = result;
  const project = f.store.openProject(projectId);
  const original = project.read((tx) => tx.candidate(candidateId)!);
  function edited(u: number) {
    const changes = structuredClone(original.changes);
    changes.find((change) => change.type === "replaceMesh")!.after!.uv[0]![0] =
      u;
    return changes;
  }
  const draft = project.read((tx) => tx.draft(draftId)!);
  const source = { draftId, candidateId };
  const input = { ...scope(state), expectedDraftVersion: draftVersion };
  const compare = (id = candidateId) =>
    f.execute(
      request(
        "riloom.project.compareCandidate",
        { draftId, candidateId: id },
        input,
      ),
    );
  const ordinary = f.prepare(projectId, draft);
  expect(ordinary.recipe).toBeUndefined();
  expect(
    success(compare(ordinary.candidateId)).result.comparison,
  ).toMatchObject({
    source: { candidateId: ordinary.candidateId },
  });
  const unlinked = { ...original };
  delete unlinked.recipe;
  project.write((tx) => tx.saveCandidate(unlinked));
  expect(() => compare()).toThrowError(
    expect.objectContaining({ code: "DATA_CORRUPT" }),
  );
  expect(
    f.execute(f.applyRequest(projectId, draft, unlinked)).error?.code,
  ).toBe("DATA_CORRUPT");

  const altered = { ...original, changes: edited(0.25) };
  project.write((tx) => {
    tx.saveCandidate(altered);
    tx.saveDraft({ ...tx.draft(draftId)!, changes: altered.changes });
  });
  expect(
    f.execute(
      candidateReprepareRequest({
        ...input,
        ...source,
        requestId: randomUUID(),
        editorId: "review",
        choices: [],
      }),
    ).error?.code,
  ).toBe("DATA_CORRUPT");

  project.write((tx) => {
    tx.saveCandidate(original);
    tx.saveDraft({ ...tx.draft(draftId)!, changes: original.changes });
  });
  success(
    f.save(projectId, edited(0.12), input, {
      draftId,
      editorId: "test",
      editGeneration: 2,
    }),
  );
  expect(success(compare()).result.comparison).toMatchObject({
    source: { draftVersion: 1, currentDraftVersion: 2 },
    issue: { code: "REVISION_CONFLICT" },
  });
  project.write((tx) => tx.saveCandidate(altered));
  expect(compare).toThrowError(
    expect.objectContaining({ code: "DATA_CORRUPT" }),
  );
  expect(f.project(projectId).revision).toBe(state.revision);
});

it("T14 keeps later picks and trial edits when a step preview arrives late", async () => {
  const { f, projectId, recipe, step, state, start, read } = setup();
  const wick = state.model.drawItems!.find((d) => d.name === "灯芯")!;
  const sail = state.model.drawItems!.find((d) => d.name === "船帆")!;
  const asset = state.model.assets!.find((a) => a.id === wick.assetId)!;
  recipe.parts = [{ id: "wick", label: wick.name, pivot: [0, 0], gain: 1 }];
  recipe.steps = [
    { ...step("grid"), station: "mesh.grid", columns: 2, rows: 2 },
    { ...step("warp"), station: "control.warp", columns: 2, rows: 2 },
    { ...step("bend"), station: "key.bend", offset: [0, asset.height * 2.5] },
    { ...step("check"), station: "check.pose", samples: 5, rejectFold: false },
  ];
  const id = start();
  await dispatchRecipeJob(f.store, projectId, id, compute);
  const job = read(id);
  expect(job.status, job.error?.message).toBe("succeeded");
  const visit = job.steps.at(-1)!.visits[0]!;
  expect(visit.check?.firstIssue?.value).toBe(0.5);
  const axis = visit.parameterId!;
  let delay: Promise<void> | null = null;
  const editor = new Editor(
    async (cmd) => {
      const receipt = f.execute(cmd);
      if (cmd.command === "riloom.authoring.recipe.preview" && delay)
        await delay;
      return receipt;
    },
    f.store.workspaceId,
    {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
  );
  try {
    await editor.open(projectId);
    const session = editor.recipeSession();
    await session.select(id);
    const candidate = session.getSnapshot().comparison!.models!.candidate;
    const wind = () =>
      editor.preview.trial().axes.find((a) => a.id === axis)?.value;
    async function delayed(gesture: () => void) {
      let release!: () => void;
      delay = new Promise<void>((resolve) => {
        release = resolve;
      });
      const loading = session.preview("check", visit);
      try {
        expect(session.getSnapshot().busy).toBe("读取步骤画面");
        gesture();
      } finally {
        release();
        delay = null;
        await loading;
      }
      expect(session.getSnapshot().error).toBe("");
    }
    await session.preview("bend");
    await delayed(() => session.showCandidate());
    expect(session.getSnapshot().inspection).toBeNull();
    await delayed(() => editor.selectDrawing(sail.id));
    expect(editor.getSnapshot().selectedDrawing).toBe(sail.id);
    expect(session.getSnapshot().inspection).toBeNull();
    await delayed(() => editor.preview.adjust(candidate, { [axis]: -0.5 }));
    expect(wind()).toBe(-0.5);
    expect(session.getSnapshot().inspection).toBeNull();
    await delayed(() => editor.preview.move({ zoom: 1.25 }));
    expect(session.getSnapshot().inspection?.stepId).toBe("check");
    expect(editor.getSnapshot().selectedDrawing).toBe(wick.id);
    expect(wind()).toBe(0.5);
    expect(editor.preview.camera().zoom).toBe(1.25);
    expect(f.project(projectId).revision).toBe(state.revision);
    session.dispose();
  } finally {
    editor.dispose();
  }
});

it("T14 follows the current batch after a lost pause response and a resume in another client", async () => {
  const { f, projectId, start, control, read } = setup();
  const jobId = start();
  let lost = false;
  const editor = new Editor(
    async (cmd) => {
      const reply = f.execute(cmd);
      if (cmd.command === "riloom.job.pause" && !lost) {
        expect(reply.result.job).toMatchObject({ status: "paused" });
        lost = true;
        throw new RiloomError("EFFECT_UNRESOLVED", "回执中断");
      }
      return reply;
    },
    f.store.workspaceId,
    {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
  );
  try {
    await editor.open(projectId);
    const session = editor.recipeSession();
    await session.select(jobId);
    await session.control("pause");
    expect(session.getSnapshot().retry).toBe(true);
    success(control("resume", read(jobId)));
    await dispatchRecipeJob(f.store, projectId, jobId, compute);
    const completed = read(jobId);
    expect(completed.status).toBe("succeeded");
    await session.retry();
    const view = session.getSnapshot();
    expect(view.retry).toBe(false);
    expect(view.error).toBe("");
    expect(view.selected).toEqual(completed);
    expect(view.batches[0]?.jobVersion).toBe(completed.jobVersion);
    expect(view.comparison?.source.recipe?.jobId).toBe(jobId);
    expect(read(jobId)).toEqual(completed);
    session.dispose();
  } finally {
    editor.dispose();
  }
});

it.each(["key.swing", "key.bend", "key.opacity"] as const)(
  "T14 rechecks the driver's default only for a selected neutral gesture (%s)",
  async (station) => {
    const { f, state, projectId, recipe, step, command, scope, read, save } =
      setup();
    const axis = {
      id: "wind",
      name: "风",
      unit: "",
      min: -1,
      max: 1,
      value: 0,
      default: 0,
    };
    f.apply(projectId, [{ type: "addParameter", after: axis }]);
    const base = f.project(projectId);
    const mesh = recipe.steps[0]!;
    recipe.steps =
      station === "key.swing"
        ? [
            mesh,
            { ...step("turn"), station: "control.rotate" },
            { ...step("swing"), station, degrees: 12 },
          ]
        : station === "key.bend"
          ? [
              mesh,
              { ...step("cage"), station: "control.warp", columns: 2, rows: 2 },
              { ...step("bend"), station, offset: [8, 0] },
            ]
          : [mesh, { ...step("opacity"), station, low: 0.1, high: 1 }];
    success(f.execute(save()));
    async function batch(project: ProjectState) {
      const args = command(project);
      const jobId = f.execute(
        recipeRunRequest({
          ...args,
          bindings: args.bindings.map((link) => ({
            ...link,
            parameterId: axis.id,
          })),
        }),
      ).result.jobId as string;
      await dispatchRecipeJob(f.store, projectId, jobId, compute);
      const result = read(jobId).result;
      if (!result || !("candidateId" in result))
        throw new Error("expected a published batch");
      return { draftId: result.draftId, candidateId: result.candidateId };
    }
    const source = await batch(base);
    const changed = { ...axis, default: 0.5 };
    f.apply(projectId, [
      { type: "updateParameter", before: axis, after: changed },
    ]);
    const current = f.project(projectId);
    const compare = (args: { draftId: string; candidateId?: string }) =>
      success(
        f.execute(
          request("riloom.project.compareCandidate", args, {
            ...scope(current),
            expectedDraftVersion: 1,
          }),
        ),
      ).result.comparison;
    const prepared = f.execute(
      candidateReprepareRequest({
        ...source,
        ...scope(current),
        requestId: randomUUID(),
        expectedDraftVersion: 1,
        choices: [],
        editorId: "recheck",
      }),
    );
    if (station === "key.opacity") {
      expect(success(prepared).result.candidate).toBeDefined();
      return;
    }
    const conflict = {
      code: "REVISION_CONFLICT",
      details: { objectId: axis.id, field: "default" },
    };
    expect(compare(source)).toMatchObject({ preview: null, issue: conflict });
    expect(compare({ draftId: source.draftId })).toMatchObject({
      preview: null,
      issue: conflict,
    });
    expect(prepared.error).toMatchObject(conflict);
    expect(f.project(projectId).revision).toBe(state.revision + 2);

    // Recreate the earlier batch/1 encoding, including its original seal.
    const project = f.store.openProject(projectId);
    const jobId = project.write((tx) => {
      const c = tx.candidate(source.candidateId)!;
      const record = tx.recipeForCandidate(source.candidateId)!;
      const result = record.job.result!;
      if (!("candidateId" in result)) throw new Error("no candidate");
      for (const change of c.changes)
        if (change.type === "replaceController") delete change.neutralAxis;
      tx.saveCandidate(c);
      tx.saveDraft({ ...tx.draft(c.draftId)!, changes: c.changes });
      result.changesHash = hashValue(c.changes);
      record.checkpointHash = hashValue({
        job: record.job,
        changes: record.changes,
      });
      tx.saveRecipeRecord(record);
      return record.job.jobId;
    });
    const prior = read(jobId);
    const original = project.read((tx) => tx.draft(source.draftId)!);
    const another = f.prepare(projectId, original);
    const restored = success(
      f.execute(
        request(
          "riloom.project.getDraft",
          { draftId: source.draftId },
          { projectId },
        ),
      ),
    ).result.draft as Draft;
    expect(restored.changes).toContainEqual(
      expect.objectContaining({ neutralAxis: axis.id }),
    );
    for (const entry of [
      source,
      { draftId: source.draftId },
      { draftId: source.draftId, candidateId: another.candidateId },
    ]) {
      expect(compare(entry)).toMatchObject({
        preview: null,
        issue: conflict,
      });
      expect(
        f.execute(
          candidateReprepareRequest({
            ...entry,
            ...scope(current),
            requestId: randomUUID(),
            expectedDraftVersion: 1,
            choices: [],
            editorId: "legacy",
          }),
        ).error,
      ).toMatchObject(conflict);
    }
    expect(project.read((tx) => tx.draft(source.draftId))).toEqual(original);
    success(
      f.execute(
        recipePreviewRequest({
          projectId,
          jobId,
          requestId: randomUUID(),
          stepId: station === "key.swing" ? "swing" : "bend",
        }),
      ),
    );
    const edit = {
      projectId,
      requestId: randomUUID(),
      draftId: original.draftId,
      editorId: original.editorId,
      baseRevision: original.baseRevision,
      baseStateHash: original.baseStateHash,
      expectedStorageGeneration: current.storageGeneration,
      expectedDraftVersion: 1,
    };
    const meshId = original.changes.find((c) => c.type === "replaceMesh")!
      .after!.id;
    const appended = success(
      f.execute(
        station === "key.swing"
          ? geometryPrepareRequest({
              ...edit,
              edits: [{ op: "pin", meshId, vertices: [0], fixed: true }],
            })
          : artworkImportRequest({
              ...edit,
              name: "追加绘画",
              format: "psd",
              source: paper,
            }),
      ),
    ).result;
    const next = appended.draft as Draft;
    expect(next.draftVersion).toBe(2);
    expect(
      next.changes.filter(
        (c) => c.type === "replaceController" && c.neutralAxis === axis.id,
      ),
    ).toHaveLength(2);
    expect(
      f.execute(
        candidateReprepareRequest({
          ...scope(current),
          requestId: randomUUID(),
          draftId: next.draftId,
          candidateId: (appended.candidate as Candidate).candidateId,
          expectedDraftVersion: 2,
          choices: [],
          editorId: "appended",
        }),
      ).error,
    ).toMatchObject(conflict);
    expect(read(jobId)).toEqual(prior);

    const fresh = await batch(current);
    const applied = success(
      f.execute(
        request("riloom.project.apply", fresh, {
          ...scope(current),
          expectedDraftVersion: 1,
        }),
      ),
    ).result.project as ProjectState;
    for (const ctrl of evaluatePose(applied.model, {
      [axis.id]: changed.default,
    }).controllers) {
      if (ctrl.mode === "rotate") expect(ctrl.angle).toBe(0);
      else expect(ctrl.nodes[0]).toEqual([0, 0]);
    }
  },
);

it("T14 shows affected mask targets and samples a moving sail after apply, restore and undo", async () => {
  const { f, state, projectId, scope, save, command, read } = setup();
  const sail = state.model.drawItems!.find((d) => d.name === "船帆")!,
    waves = state.model.drawItems!.find((d) => d.name === "水纹")!;
  f.apply(projectId, [
    { type: "setFormat", before: state.model.formatVersion, after: "1.8.0" },
    {
      type: "updateDrawItem",
      before: waves,
      after: {
        ...waves,
        parentId: sail.parentId!,
        drawOrder: 99,
        y: 80,
        objectMask: {
          combineMode: "intersect",
          inputs: [{ sourceId: sail.id }],
        },
      },
    },
  ]);
  const base = f.project(projectId);
  success(f.execute(save()));
  const plan = success(f.execute(recipePlanRequest(command(base)))).result.plan;
  expect(plan).toMatchObject({
    maskTargets: [{ targetId: waves.id, sourceIds: [sail.id] }],
  });
  const jobId = f.execute(recipeRunRequest(command(base))).result
    .jobId as string;
  await dispatchRecipeJob(f.store, projectId, jobId, compute);
  const job = read(jobId);
  expect(job.plan).toEqual(plan);
  const result = job.result!;
  if (!("draftId" in result)) throw new Error("missing candidate");
  const applied = success(
    f.execute(
      request(
        "riloom.project.apply",
        { draftId: result.draftId, candidateId: result.candidateId },
        { ...scope(base), expectedDraftVersion: result.draftVersion },
      ),
    ),
  ).result.project as ProjectState;
  const axis = applied.model.parameters[0]!.id;
  const sample = (value: number) =>
    success(
      f.execute(
        layersSampleRequest({
          requestId: randomUUID(),
          projectId,
          x: 134.5,
          y: 83.5,
          targetId: waves.id,
          pose: { [axis]: value },
        }),
      ),
    ).result;
  expect(sample(-1)).toMatchObject({
    coverage: 0,
    drawingId: null,
    rgba: [0, 0, 0, 0],
  });
  expect(sample(0)).toMatchObject({ coverage: 1, drawingId: waves.id });
  const workspaceId = f.store.workspaceId;
  const backup = success(
    f.execute(
      request("riloom.project.backup", scope(applied), { workspaceId }),
    ),
  ).result.backup as { backupId: string };
  success(
    f.execute(
      request(
        "riloom.project.restore",
        {
          backupId: backup.backupId,
          directory: "wind-reopened.riloom",
          expectedProject: {
            revision: applied.revision,
            stateHash: applied.stateHash,
            storageGeneration: applied.storageGeneration,
          },
        },
        { workspaceId },
      ),
    ),
  );
  f.reopen();
  expect(sample(1)).toMatchObject({ coverage: 1, drawingId: waves.id });
  const current = f.project(projectId);
  expect(current.model).toEqual(applied.model);
  success(
    f.execute(
      request(
        "riloom.project.undo",
        { undoGroupId: current.undoGroupId },
        { ...scope(current), expectedHistoryVersion: current.historyVersion },
      ),
    ),
  );
  expect(f.project(projectId).model).toEqual(base.model);
});
