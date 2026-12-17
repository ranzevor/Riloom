import { useEffect, useRef, type ChangeEvent } from "react";
import { PsdImportDialog, PsdSource } from "./psd-import.js";
import { layerTree, type LayerNode } from "@riloom/core";
import { RiloomError } from "@riloom/contracts";
import type { Editor, EditorState } from "./editor.js";
import { GamutDialog, ColorProperties } from "./color-panel.js";

function MaskControl({
  name,
  enabled,
  busy,
  onChange,
}: {
  name: string;
  enabled: boolean;
  busy: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <label className="checkbox-label">
      <input
        type="checkbox"
        aria-label={name + "的像素遮罩"}
        checked={enabled}
        disabled={busy}
        onChange={(event) => onChange(event.target.checked)}
      />
      像素遮罩
    </label>
  );
}

function LayerRows({
  nodes,
  editor,
  selected,
  busy,
}: {
  nodes: LayerNode[];
  editor: Editor;
  selected: string | null;
  busy: boolean;
}) {
  return [...nodes].reverse().map((node) =>
    "children" in node ? (
      <details className="layer-group" key={node.id} open>
        <summary
          className={selected === node.id ? "selected" : ""}
          onClick={() => editor.selectGroup(node.id)}
        >
          {node.clipBaseId && (
            <span aria-hidden="true" title="剪贴分组">
              ↳{" "}
            </span>
          )}
          {node.name}
        </summary>
        <div className="layer-children">
          {node.mask && (
            <MaskControl
              name={node.name}
              enabled={!node.mask.disabled}
              busy={busy}
              onChange={(enabled) => editor.setMaskEnabled(node.id, enabled)}
            />
          )}
          <LayerRows
            nodes={node.children}
            editor={editor}
            selected={selected}
            busy={busy}
          />
        </div>
      </details>
    ) : (
      <div className="layer-row" key={node.id}>
        <button
          aria-label={(node.visible ? "隐藏 " : "显示 ") + node.name}
          disabled={busy}
          onClick={() =>
            editor.updateDrawing(node.id, { visible: !node.visible })
          }
        >
          {node.visible ? "◉" : "○"}
        </button>
        <button
          className={selected === node.id ? "selected" : ""}
          onClick={() => editor.selectDrawing(node.id)}
        >
          {node.clipBaseId && (
            <span aria-hidden="true" title="剪贴图层">
              ↳
            </span>
          )}
          {node.name}
        </button>
      </div>
    ),
  );
}
export function DrawingPanel({
  editor,
  state,
  busy,
}: {
  editor: Editor;
  state: EditorState;
  busy: boolean;
}) {
  const tree = useRef<HTMLElement>(null);
  const target = editor.preview.target();
  const selected = target?.kind === "group" ? target.id : state.selectedDrawing;
  useEffect(() => {
    const el = tree.current?.querySelector<HTMLElement>(".selected");
    if (!el) return;
    let ancestor = el.parentElement;
    while (ancestor && ancestor !== tree.current) {
      if (
        ancestor instanceof HTMLDetailsElement &&
        ancestor.firstElementChild !== el
      )
        ancestor.open = true;
      ancestor = ancestor.parentElement;
    }
    el.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const input = useRef<HTMLInputElement>(null);
  const inspect = useRef<HTMLInputElement>(null);
  function pick(event: ChangeEvent<HTMLInputElement>, review = false) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    if (file.size > 16 * 1024 * 1024) {
      editor.showError(new Error("图像文件须在 16 MiB 以内"));
      return;
    }
    const psd =
      /\.psd$/i.test(file.name) || file.type === "image/vnd.adobe.photoshop";
    if (review && !psd) {
      editor.showError(new Error("请选择要预检的 PSD 文件"));
      return;
    }
    void editor.importArtwork(
      file.name.replace(/\.(?:png|psd)$/i, ""),
      () =>
        new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = reader.onabort = () =>
            reject(new RiloomError("INVALID_INPUT", "图像文件读取失败"));
          reader.onload = () => resolve(String(reader.result).split(",")[1]!);
          reader.readAsDataURL(file);
        }),
      psd ? "psd" : "png",
      review,
    );
  }

  return (
    <>
      <div className="panel-heading parameter-heading">
        <h2>图层</h2>
        <button
          className="psd-inspect"
          disabled={!state.project || busy || editor.importPending}
          onClick={() => inspect.current?.click()}
        >
          预检 PSD
        </button>
        <button
          aria-label="导入 PSD 或 PNG"
          title="导入 PSD 或 PNG"
          disabled={!state.project || busy || editor.importPending}
          onClick={() => input.current?.click()}
        >
          ＋
        </button>
      </div>
      <input
        ref={input}
        type="file"
        accept=".psd,.png,image/png,image/vnd.adobe.photoshop"
        aria-label="PSD 或 PNG 文件"
        className="file-input"
        onChange={(event) => pick(event)}
      />
      <input
        type="file"
        className="file-input"
        ref={inspect}
        accept=".psd,image/vnd.adobe.photoshop"
        aria-label="待预检的 PSD 文件"
        onChange={(event) => pick(event, true)}
      />
      {state.psdReview && (
        <PsdImportDialog editor={editor} review={state.psdReview} />
      )}
      {state.gamutChoice && (
        <GamutDialog editor={editor} choice={state.gamutChoice} />
      )}
      {editor.importPending &&
        !state.psdReview &&
        !state.gamutChoice &&
        !state.loading && (
          <button
            disabled={
              state.loading ||
              state.applying ||
              state.rechecking ||
              state.recovering
            }
            onClick={() => void editor.retryImport()}
          >
            核对导入结果
          </button>
        )}
      <nav ref={tree} aria-label="图层列表">
        <LayerRows
          nodes={layerTree(state.drawItems, state.groups)}
          editor={editor}
          selected={selected}
          busy={busy}
        />
      </nav>
    </>
  );
}
export function DrawingProperties({
  editor,
  state,
  busy,
}: {
  editor: Editor;
  state: EditorState;
  busy: boolean;
}) {
  const item = state.drawItems.find(
    (drawing) => drawing.id === state.selectedDrawing,
  );
  if (!item) return null;
  const source = state.assets.find((asset) => asset.id === item.assetId);
  return (
    <>
      <div className="panel-heading">
        <h2>图层属性</h2>
      </div>
      <fieldset disabled={busy}>
        <label>
          名称
          <input
            value={item.name}
            maxLength={120}
            onChange={(event) =>
              editor.updateDrawing(item.id, { name: event.target.value })
            }
          />
        </label>
        {(["x", "y"] as const).map((key) => (
          <label key={key}>
            {key === "x" ? "水平位置" : "垂直位置"}
            <input
              type="number"
              step="any"
              value={Number.isFinite(item[key]) ? item[key] : ""}
              onChange={(event) =>
                editor.updateDrawing(item.id, {
                  [key]:
                    event.target.value === ""
                      ? NaN
                      : Number(event.target.value),
                })
              }
            />
          </label>
        ))}
        <label>
          不透明度
          <input
            aria-label="图层不透明度"
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={item.opacity}
            onChange={(event) =>
              editor.updateDrawing(item.id, {
                opacity: Number(event.target.value),
              })
            }
          />
          <output>{Math.round(item.opacity * 100)}%</output>
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={item.visible}
            onChange={(event) =>
              editor.updateDrawing(item.id, { visible: event.target.checked })
            }
          />
          显示图层
        </label>
        {item.mask && (
          <MaskControl
            name={item.name}
            enabled={!item.mask.disabled}
            busy={busy}
            onChange={(enabled) => editor.setMaskEnabled(item.id, enabled)}
          />
        )}
        <p className="hint">
          {source?.width} × {source?.height} · {source?.bitDepth} 位
        </p>
        {item.clipBaseId && (
          <p className="hint">
            剪贴至「
            {
              [...state.drawItems, ...state.groups].find(
                (n) => n.id === item.clipBaseId,
              )?.name
            }
            」，可在“分组与遮罩”调整。
          </p>
        )}
        {source?.psdComposite && state.project && (
          <PsdSource
            editor={editor}
            source={source}
            projectId={state.project.model.projectId}
          />
        )}
        {source?.working && state.project && (
          <ColorProperties
            key={source.id}
            editor={editor}
            asset={source}
            working={source.working}
            projectId={state.project.model.projectId}
          />
        )}
        <div className="layer-order">
          <button onClick={() => editor.moveDrawing(item.id, 1)}>上移</button>
          <button onClick={() => editor.moveDrawing(item.id, -1)}>下移</button>
        </div>
        <button
          className="danger"
          onClick={() => editor.removeDrawing(item.id)}
        >
          删除图层
        </button>
      </fieldset>
    </>
  );
}
