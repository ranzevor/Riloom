import { afterEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  Candidate,
  CandidateComparison,
  Change,
  ConflictChoice,
  Draft,
  ProjectState,
} from "../packages/contracts/dist/index.js";
import {
  candidateReprepareRequest,
  candidateCompareRequest,
} from "../packages/sdk/dist/index.js";
import { fixture, parameter, request, success } from "./helpers.js";

let active: ReturnType<typeof fixture> | undefined;
afterEach(() => {
  active?.dispose();
  active = undefined;
});

function setup() {
  const f = (active = fixture());
  const { projectId } = f.create();
  const read = () => f.project(projectId);
  const save = (base: ProjectState, changes: Change[]) =>
    success(
      f.save(
        projectId,
        changes,
        {},
        {
          editorId: "incoming",
          baseRevision: base.revision,
          baseStateHash: base.stateHash,
        },
      ),
    ).result.draft as Draft;
  function select(draft: Draft, prepared = true) {
    const candidate = prepared ? f.prepare(projectId, draft) : undefined;
    const target = {
      projectId,
      draftId: draft.draftId,
      expectedDraftVersion: draft.draftVersion,
      ...(candidate ? { candidateId: candidate.candidateId } : {}),
    };
    const inspect = (choices: ConflictChoice[] = []) =>
      success(
        f.execute(
          candidateCompareRequest({
            ...target,
            requestId: randomUUID(),
            choices,
            includeModels: true,
          }),
        ),
      ).result.comparison as CandidateComparison;
    const prepare = (choices: ConflictChoice[], current = read()) =>
      candidateReprepareRequest({
        ...target,
        requestId: randomUUID(),
        editorId: "maker",
        choices,
        expectedRevision: current.revision,
        expectedStateHash: current.stateHash,
        expectedStorageGeneration: current.storageGeneration,
      });
    return { candidate, inspect, prepare };
  }
  return { f, projectId, read, save, select };
}
const choose = (
  objectId: string,
  field: string,
  choice: ConflictChoice["choice"],
): ConflictChoice => ({ kind: "parameter", objectId, field, choice });

it("S2 uses net fields across multiple edits, requires every decision, then replays a single undoable candidate after restart", () => {
  const { f, projectId, read, save, select } = setup();
  const p = parameter("pitch"),
    changed = { ...p, name: "候选", unit: "deg", value: 7 };
  f.apply(projectId, [{ type: "addParameter", after: p }]);
  const base = read(),
    manual = { ...p, name: "人工", value: 12, min: -45, max: 40 };
  f.apply(projectId, [{ type: "updateParameter", before: p, after: manual }]);
  const draft = save(base, [
    { type: "updateParameter", before: p, after: changed },
    {
      type: "updateParameter",
      before: changed,
      after: { ...changed, value: 9, max: 40, unit: p.unit, default: 3 },
    },
  ]);
  const { inspect, prepare, candidate } = select(draft);
  const current = read(),
    review = inspect();
  expect(review.preview).toBeNull();
  expect(review.differences.map((d) => [d.field, d.status]).sort()).toEqual([
    ["default", "candidate"],
    ["max", "same"],
    ["min", "current"],
    ["name", "conflict"],
    ["value", "conflict"],
  ]);
  expect(review.differences.find((d) => d.field === "value")).toMatchObject({
    base: 0,
    current: 12,
    candidate: 9,
  });
  const local = choose(p.id, "name", "current"),
    remote = choose(p.id, "value", "candidate");
  expect(f.execute(prepare([local])).error?.code).toBe("REVISION_CONFLICT");
  expect(f.execute(prepare([local, remote, remote])).error?.code).toBe(
    "INVALID_INPUT",
  );
  expect(
    f.execute(prepare([local, remote, choose(p.id, "min", "candidate")])).error
      ?.code,
  ).toBe("INVALID_INPUT");
  expect(read()).toEqual(current);
  const choices = [local, remote],
    send = prepare(choices);
  const receipt = success(f.execute(send)),
    fresh = receipt.result.draft as Draft,
    next = receipt.result.candidate as Candidate;
  expect(fresh.draftId).not.toBe(draft.draftId);
  expect(next.candidateId).not.toBe(candidate!.candidateId);
  expect(next.changes).toEqual(inspect(choices).preview);
  expect(read().model).toEqual(current.model);
  const result = success(f.execute(f.applyRequest(projectId, fresh, next)))
    .result.project as ProjectState;
  expect(result.model.parameters).toEqual([
    { ...manual, value: 9, default: 3 },
  ]);
  f.reopen();
  expect(f.execute(send)).toEqual(receipt);
  expect(() =>
    f.execute({ ...send, arguments: { ...send.arguments, choices: [] } }),
  ).toThrow(/另一组输入/);
  success(
    f.execute(
      request(
        "riloom.project.undo",
        { undoGroupId: result.undoGroupId },
        {
          projectId,
          expectedRevision: result.revision,
          expectedStateHash: result.stateHash,
          expectedHistoryVersion: result.historyVersion,
        },
      ),
    ),
  );
  expect(read().model).toEqual(current.model);
  f.store.openProject(projectId).read((tx) => {
    expect(tx.draft(draft.draftId)).toEqual(draft);
    expect(tx.candidate(candidate!.candidateId)).toEqual(candidate);
  });
});

it("S2 keeps both sources when a draft advances or the project changes again during review", () => {
  const { f, projectId, read, save, select } = setup();
  const old = read(),
    p = parameter(),
    draft = save(old, [{ type: "addParameter", after: p }]);
  const { prepare, inspect } = select(draft);
  const stale = prepare([]);
  f.apply(projectId, [{ type: "addParameter", after: parameter("manual") }]);
  expect(f.execute(stale).error?.code).toBe("REVISION_CONFLICT");
  const next = prepare([]);
  expect(
    f.execute({
      ...next,
      requestId: randomUUID(),
      expectedStorageGeneration: "changed",
    }).error?.code,
  ).toBe("PERMISSION_DENIED");
  expect(
    f.execute({
      ...next,
      requestId: randomUUID(),
      expectedStateHash: old.stateHash,
    }).error?.code,
  ).toBe("REVISION_CONFLICT");
  const edited = success(
    f.save(
      projectId,
      [{ type: "addParameter", after: { ...p, name: "新一版" } }],
      { expectedDraftVersion: draft.draftVersion },
      {
        editorId: draft.editorId,
        draftId: draft.draftId,
        baseRevision: draft.baseRevision,
        baseStateHash: draft.baseStateHash,
        editGeneration: 2,
      },
    ),
  ).result.draft as Draft;
  const current = read();
  expect(f.execute(next).error?.code).toBe("REVISION_CONFLICT");
  expect(inspect()).toMatchObject({
    source: { currentDraftVersion: 2, draftVersion: 1 },
    preview: null,
    models: { candidate: { parameters: [p] } },
  });
  expect(read()).toEqual(current);
  const page = success(
    f.execute(
      request(
        "riloom.project.listCandidates",
        { activeOnly: true, includeDrafts: true },
        { projectId },
      ),
    ),
  ).result;
  expect(page.items).toMatchObject([
    { status: "draft", draftId: draft.draftId, draftVersion: 2 },
  ]);
  const replacement = select(edited, false);
  expect(replacement.inspect().preview).toEqual(edited.changes);
  expect(
    success(f.execute(replacement.prepare([]))).result.candidate,
  ).toMatchObject({ sourceRevision: current.revision });
});

it.each([true, false])(
  "S2 resolves deletion versus modification explicitly without empty history (incoming removal %s)",
  (removed) => {
    const { f, projectId, read, save, select } = setup();
    const p = parameter("fold"),
      q = parameter("tail"),
      newer = { ...p, value: 8 };
    f.apply(projectId, [
      { type: "addParameter", after: p },
      { type: "addParameter", after: q },
    ]);
    const base = read(),
      remove = { type: "removeParameter" as const, before: p },
      edit = { type: "updateParameter" as const, before: p, after: newer };
    f.apply(projectId, [removed ? edit : remove]);
    const { prepare, inspect } = select(save(base, [removed ? remove : edit]));
    const current = read();
    expect(inspect()).toMatchObject({
      preview: null,
      issue: { code: "REVISION_CONFLICT" },
    });
    const keep = prepare([choose(p.id, "object", "current")]);
    expect(success(f.execute(keep)).result).toMatchObject({
      draft: null,
      candidate: null,
      unchanged: true,
    });
    expect(read()).toEqual(current);
    const result = success(
      f.execute(prepare([choose(p.id, "object", "candidate")])),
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
    expect(read().model.parameters).toEqual(removed ? [q] : [newer, q]);
  },
);

it("S2 preserves independent PSD mask properties and prevents partial publication of an invalid composition", () => {
  const { f, projectId, read, save, select } = setup();
  const imported = success(
    f.execute(
      request(
        "riloom.asset.importPsd",
        {
          name: "双层窗",
          psdBase64: readFileSync(
            new URL("./fixtures/masked-window.psd", import.meta.url),
          ).toString("base64"),
        },
        { projectId, expectedDraftVersion: 0 },
      ),
    ),
  ).result;
  success(
    f.execute(
      f.applyRequest(
        projectId,
        imported.draft as Draft,
        imported.candidate as Candidate,
      ),
    ),
  );
  const base = read(),
    drawing = base.model.drawItems!.find((o) => o.name === "蓝光")!;
  const manual = {
    ...drawing,
    x: 10,
    mask: { ...drawing.mask!, disabled: true },
  };
  f.apply(projectId, [
    { type: "updateDrawItem", before: drawing, after: manual },
  ]);
  const incoming = {
    ...drawing,
    x: 12,
    mask: { ...drawing.mask!, density: 0.3 },
  };
  const { prepare, inspect } = select(
    save(base, [{ type: "updateDrawItem", before: drawing, after: incoming }]),
  );
  const choices: ConflictChoice[] = [
    { kind: "drawing", objectId: drawing.id, field: "x", choice: "current" },
  ];
  expect(
    inspect()
      .differences.filter((d) => d.status === "conflict")
      .map((d) => d.field),
  ).toEqual(["x"]);
  const result = success(f.execute(prepare(choices))).result;
  success(
    f.execute(
      f.applyRequest(
        projectId,
        result.draft as Draft,
        result.candidate as Candidate,
      ),
    ),
  );
  const merged = read();
  expect(merged.model.drawItems).toContainEqual({
    ...manual,
    mask: { ...manual.mask, density: 0.3 },
  });
  const item = merged.model.drawItems!.find((o) => o.id === drawing.id)!;
  const asset = merged.model.assets!.find((a) => a.id === item.assetId)!;
  const deletion = select(
    save(merged, [
      { type: "removeDrawItem", before: item },
      { type: "removeAsset", before: asset },
    ]),
  );
  f.apply(projectId, [
    { type: "updateDrawItem", before: item, after: { ...item, y: item.y + 1 } },
  ]);
  const current = read();
  const decision: ConflictChoice = {
    kind: "drawing",
    objectId: drawing.id,
    field: "object",
    choice: "current",
  };
  expect(deletion.inspect([decision])).toMatchObject({
    preview: null,
    issue: {
      code: "INVALID_INPUT",
      details: { objectId: item.id, assetId: asset.id },
    },
  });
  expect(f.execute(deletion.prepare([decision])).status).toBe("failed");
  expect(read()).toEqual(current);
  expect(
    deletion.inspect([
      decision,
      { kind: "asset", objectId: asset.id, field: "object", choice: "current" },
    ]).preview,
  ).toEqual([]);
});

it("S2 advances candidate pagination on membership changes while preserving it across unrelated saves", () => {
  const { f, projectId, read, save, select } = setup();
  const base = read();
  for (const id of ["A", "B"])
    select(save(base, [{ type: "addParameter", after: parameter(id) }]));
  const page = (args: Record<string, unknown> = {}) =>
    success(
      f.execute(
        request(
          "riloom.project.listCandidates",
          { limit: 1, activeOnly: true, ...args },
          { projectId },
        ),
      ),
    ).result;
  const first = page();
  const different = save(base, [
    { type: "addParameter", after: parameter("other") },
  ]);
  const next = page({ cursor: first.nextCursor });
  expect(next.items).not.toEqual(first.items);
  expect(next.collectionVersion).toBe(first.collectionVersion);
  expect(() => page({ cursor: first.nextCursor, includeDrafts: true })).toThrow(
    /列表已经变化/,
  );
  select(different);
  expect(() => page({ cursor: first.nextCursor })).toThrow(/列表已经变化/);
  expect(page().total).toBe(3);
});

// Removing an object and moving it are competing changes even when every
// editable property still has its original value.
it.each(["delete", "move", "insert", "insert-and-edit"] as const)(
  "S2 lets the maker choose object placement for %s",
  (kind) => {
    const { f, projectId, read, save, select } = setup();
    const a = parameter("A"),
      b = parameter("B"),
      x = parameter("X");
    f.apply(projectId, [
      { type: "addParameter", after: a },
      { type: "addParameter", after: b },
    ]);
    const base = read();
    const remove: Change[] = [{ type: "removeParameter", before: a }];
    const move: Change[] = [...remove, { type: "addParameter", after: a }];
    const inserted = kind.startsWith("insert");
    const incoming: Change[] = inserted
      ? [
          {
            type: "addParameter",
            after: { ...x, value: kind === "insert" ? 0 : 8 },
          },
        ]
      : kind === "move"
        ? move
        : remove;
    f.apply(
      projectId,
      inserted
        ? [{ type: "addParameter", after: x, index: 0 }]
        : kind === "move"
          ? remove
          : move,
    );
    const { inspect, prepare } = select(save(base, incoming));
    const { differences, preview } = inspect();
    expect(preview).toBeNull();
    const object = inserted ? x : a;
    expect(differences).toContainEqual(
      expect.objectContaining({
        status: "conflict",
        field: "object",
        objectId: object.id,
        positions: {
          base: inserted ? null : 0,
          current: inserted ? 0 : kind === "move" ? null : 1,
          candidate: inserted ? 2 : kind === "move" ? 1 : null,
        },
      }),
    );
    expect(inspect([choose(object.id, "object", "current")]).preview).toEqual(
      [],
    );
    const before = read();
    const result = success(
      f.execute(prepare([choose(object.id, "object", "candidate")])),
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
    const expected = inserted
      ? [a, b, { ...x, value: kind === "insert" ? 0 : 8 }]
      : kind === "move"
        ? [b, a]
        : [b];
    expect(read().model.parameters).toEqual(expected);
    const live = read();
    success(
      f.execute(
        request(
          "riloom.project.undo",
          { undoGroupId: live.undoGroupId },
          {
            projectId,
            expectedRevision: live.revision,
            expectedStateHash: live.stateHash,
            expectedHistoryVersion: live.historyVersion,
          },
        ),
      ),
    );
    expect(read().model).toEqual(before.model);
  },
);

it("S2 ignores index shifts caused only by unrelated insertions", () => {
  const { f, projectId, read, save, select } = setup();
  const a = parameter("A"),
    b = parameter("B");
  f.apply(projectId, [
    { type: "addParameter", after: a },
    { type: "addParameter", after: b },
  ]);
  const base = read();
  f.apply(projectId, [
    { type: "addParameter", after: parameter("X"), index: 0 },
  ]);
  const changes = [{ type: "removeParameter" as const, before: a }];
  expect(select(save(base, changes)).inspect().preview).toEqual(changes);
});
