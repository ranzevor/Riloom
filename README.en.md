![Riloom brand mark](docs/assets/riloom-mark.svg)

# Riloom · 形织

**A local-first, programmable workbench for 2D character authoring.**

[![Stage: M2](https://img.shields.io/badge/Stage-M2-7C3AED)](#status)
[![Code: Apache-2.0](https://img.shields.io/badge/Code-Apache--2.0-2563EB)](LICENSE)
[![Docs: CC BY 4.0](https://img.shields.io/badge/Docs-CC%20BY%204.0-2563EB)](LICENSE)

[简体中文](README.md) · [Get started](#quick-start) · [Documentation](docs/README.md) · [Contributing](CONTRIBUTING.md) · [Roadmap](docs/project/roadmap.md)

## Overview

Riloom is designed for character artists, model creators, and automation tool developers. It brings layered artwork, mesh rigging, expressions and outfits, motion and physics, and real-time preview into one authoring project. Its first target ecosystem is Live2D.

The design connects two ways of working. Riloom Studio provides a canvas-centered web workbench, while MCP, CLI, and SDK clients expose the same authoring capabilities to automation tools. Direct editing and station recipes share project data and operation rules, so creators can choose a workflow that suits their work.

<a id="status"></a>
## Project status

The project is developing **M2 artwork and free-form authoring**. Project creation, PNG and layered 8-bit RGB PSD import, PSD preflight and editable clipping, ICC color management, raster masks on layers and nested groups, editable groups and dynamic object masks, full-frame PNG paint round trips, mesh and UV editing, remeshing, rotation and warp controls, multi-axis keyforms, garment opening splits and dynamic occlusion checks, reusable station recipes and batch editing, shared viewport and pose previews, draft saving, candidate comparison and conflict resolution, candidate application, shared undo and redo, reopening, and project backup and recovery are implemented. Studio, MCP, CLI, and SDK clients share one local workspace service.

The first version progresses through the project foundation, free-form authoring, expression and repair workflows, and native integration with standalone delivery. See the [roadmap](docs/project/roadmap.md) for each stage and its completion criteria.

## Designed capabilities

- **Artwork and components** — Import PSD and PNG files, organize layers, masks, and selections, and prepare repainting, assembly, and garment-opening separation.
- **Meshes and rigging** — Edit meshes, UVs, parent controllers, and multi-axis keyforms for asymmetric, non-human, and multi-limbed structures.
- **Expressions and motion** — Compose expressions, outfits, mouth shapes, motion curves, and physics while coordinating tracking and idle animation.
- **Shared preview and repair** — Inspect poses, draw order, and trajectories from the same evaluation result, then locate defects and replay repaired scenes.
- **Composition and automation** — Edit project objects directly or combine authoring operations through station recipes, MCP, CLI, and SDK clients.
- **Standalone delivery** — Export editable projects, offline runtime packages, and outputs for target applications.

The first version targets a local, single-user workspace. See [Product and scope](docs/product/overview.md) for the full capability scope and platform targets.

<a id="quick-start"></a>
## Get started

### Start the workbench

Install **Node.js 24.22.1** and **pnpm 12.10.1**, then run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start -- studio --workspace ./.local/workspace
```

Open the printed launch link in a browser, create a project, and import a PNG or layered PSD using the plus button next to the layer panel. In the [paper boat sample](tests/fixtures/paper-boat.psd), expand the 纸舟 and 船灯 groups and toggle the 灯芯 layer. In the [masked window sample](tests/fixtures/masked-window.psd), toggle the masks on the 外窗 and 内窗 groups or the 蓝光 layer. Select a layer to edit its name, position, visibility, opacity, and order. Parameter and layer edits are saved as a draft automatically. Select “应用草稿” to apply the draft, then close and reopen the workbench to continue editing. The first command starts the workspace service, which is shared by all clients.

Choose “预检 PSD” to preview the layers, follow clipping links and locate unsupported features. In “分组与遮罩”, choose a different base or release clipping. If the file has a usable saved composite, you can preview it, review what you lose and import it as one drawing. [PSD import options](docs/design/studio.md#psd-import) · [Preflight commands](docs/reference/commands-and-tasks.md#psd-commands)

For artwork with embedded ICC profiles, select a layer and open “比较颜色通道” to compare the original channels with the sRGB working copy. If colors fall outside sRGB, inspect the affected layers and pixel bounds, then cancel or choose “裁切到 sRGB 并预览” to preview a clipped copy. [Color handling and import options](docs/reference/commands-and-tasks.md#color-import)

Select the sail (船帆) in the paper boat and open “网格与控制”. Create a mesh and drag its vertices. Under “控制”, add a rotation control or a warp cage. Add a parameter and create a vertex displacement keyform. Select each key to edit its shape, then move the preview slider to inspect the interpolation. Compare the draft with the original and apply it. [Geometry workflow](docs/design/studio.md#geometry-workflow) · [Geometry commands and SDK](docs/reference/commands-and-tasks.md#geometry-commands)

In the [paper boat](tests/fixtures/paper-boat.psd), select the ripples (水纹) and open “分组与遮罩”. Set the vertical position to 80, choose the 纸舟 group and click “移入目标”. Choose the sail (船帆) as the mask source and click “添加来源”. The ripples now appear only inside the sail. If the sail has a swing keyform, drag its preview slider to watch the edge move. [Layer and mask workflow](docs/design/studio.md#layers-workflow) · [Commands and SDK](docs/reference/commands-and-tasks.md#layers-commands)

To try a batch, select the applied sail (船帆), open “工位配方” and add the wick (灯芯). Set the wick’s gain to 0.5. Save the recipe, check the plan and run it. Drag the “摆动” slider to compare the two rotation angles. Open “比较与应用” to review and apply the batch. One undo restores both parts. You can reuse the recipe with different drawings in another project. [Recipe workflow](docs/design/studio.md#recipe-workflow) · [Commands and SDK](docs/reference/commands-and-tasks.md#recipe-commands)

On the main canvas, try “摆动” at 0.75 and zoom in on the sail. Switch between “网格与控制” and “分组与遮罩” to inspect the same pose. Select “暂看原值” to see each version’s own values and “恢复试姿” to return to the preview. From the sail, follow the shared driver to the wick. Panning, zooming and trying poses leave the draft unchanged. [Linked poses and selection](docs/design/studio.md#shared-preview)

Select an applied drawing and open “补画” above the canvas. Mark the editable and protected areas, choose “准备补画”, and download the editable copy and selection preview. Edit the copy in a drawing app and save a new sRGB PNG with the original dimensions and bit depth. In the same paint draft, use “导入补画结果” to compare the assembled image and differences before applying. Protected and unselected pixels retain their original working values. A local solid fill is also available by explicit selection. [Studio workflow](docs/design/studio.md#paint-workflow) · [Commands and SDK](docs/reference/commands-and-tasks.md#paint-and-draft-commands)

To try a garment opening with the [masked window](tests/fixtures/masked-window.psd), apply the import, select 蓝光 as the fabric and open “衣口分层”. Choose 底色 as the middle drawing. Adjust the cut and protected areas, then use “分层预演” to inspect the overlap. Choose “检查并准备分层” to compare the candidate with the original. Apply it or keep the draft for later. [Opening workflow](docs/design/studio.md#opening-workflow) · [Commands and SDK](docs/reference/commands-and-tasks.md#opening-commands)

Open “候选对比” in the top bar to review work from another client. Compare the base revision, current project and incoming candidate, then choose how to resolve each conflict. Check the merged preview, select “重新准备候选” and apply it with “应用新候选”. The original draft stays available. [Collaboration workflow](docs/design/studio.md#candidate-comparison) · [Commands and SDK](docs/reference/commands-and-tasks.md#candidate-commands)

Use “备份与恢复” in the top bar to create, import, and restore project backups. Restoration publishes a new project directory and reopens it. Other clients reopen the project to use the restored storage generation.

```sh
pnpm start -- asset import --workspace ./.local/workspace --project <project-id> --source ./artwork.png
pnpm start -- project list --workspace ./.local/workspace --json
pnpm start -- recipe list --workspace ./.local/workspace --json
pnpm start -- candidate list --workspace ./.local/workspace --project <project-id> --json
pnpm start -- mcp --workspace ./.local/workspace
pnpm start -- stop --workspace ./.local/workspace
```

Configure an MCP client to run the mcp command as a stdio bridge. Closing the bridge leaves the workspace service running. The stop command stops the selected workspace. See [Commands and tasks](docs/reference/commands-and-tasks.md#project-editing-entry) for request envelopes and the draft workflow.

### Read the design

The design documents and project policies are in Simplified Chinese.

1. Read [Product and scope](docs/product/overview.md) for authoring scenarios and first-version goals.
2. Read [Product requirements](docs/product/requirements.md) for expected behavior and acceptance criteria.
3. Use the [documentation index](docs/README.md) to find architecture, interface, interaction, and testing material.

### Check the documentation

Use **Node.js 24 LTS** and run this command from the repository root.

```sh
node scripts/check-docs.mjs
```

The command checks local links, section anchors, JSON, and text format. It exits with code 0 on success and identifies files to correct on failure. See the [contribution guide](CONTRIBUTING.md) for editing and review steps.

## Documentation

| Task | Documentation |
| --- | --- |
| Understand modules and technology choices | [Architecture](docs/architecture/overview.md) · [Architecture decisions](docs/architecture/decisions.md) |
| Look up project data and calling conventions | [Project format](docs/reference/project-format.md) · [Commands and tasks](docs/reference/commands-and-tasks.md) |
| Design authoring and preview interactions | [Authoring and evaluation](docs/reference/authoring-and-evaluation.md) · [Studio interaction](docs/design/studio.md) |
| Integrate applications and deliver work | [Integrations and delivery](docs/reference/integrations-and-delivery.md) |
| Plan security and testing | [Security design](docs/security/design.md) · [Test strategy](docs/testing/strategy.md) |
| Contribute and maintain the project | [Contribution guide](CONTRIBUTING.md) · [Project governance](docs/project/governance.md) |

## Contributing

Submit design proposals and defect reports through repository Issues, and discuss changes through Pull Requests. Read the [contribution guide](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md) before contributing. Contributions use [DCO 1.1](DCO).

Follow the [security reporting process](SECURITY.md) for security issues. Versioning, maintenance, and compatibility policies are described in [project governance](docs/project/governance.md).

## Licensing

| Material | License |
| --- | --- |
| Project-owned source code, scripts, and engineering configuration | Apache-2.0 |
| Project-owned documentation and design data | CC BY 4.0 |
| Project-owned synthetic test assets and minimal examples | CC0 1.0 |

See [LICENSE](LICENSE) for material scopes, complete license texts, and logo permissions. Integration and distribution conditions for target ecosystems are described in [Licensing and distribution](docs/project/licensing.md).
