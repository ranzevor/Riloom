![Riloom 形织标志](docs/assets/riloom-mark.svg)

# Riloom · 形织

**本地优先、可编程的二维角色制作工作台。**

[![Stage: M2](https://img.shields.io/badge/Stage-M2-7C3AED)](#status)
[![Code: Apache-2.0](https://img.shields.io/badge/Code-Apache--2.0-2563EB)](LICENSE)
[![Docs: CC BY 4.0](https://img.shields.io/badge/Docs-CC%20BY%204.0-2563EB)](LICENSE)

[English](README.en.md) · [开始阅读](#quick-start) · [文档](docs/README.md) · [参与贡献](CONTRIBUTING.md) · [路线图](docs/project/roadmap.md)

## 项目概览

Riloom 面向角色美术、模型制作者和自动化工具开发者，将分层素材、网格绑定、表情换装、动作物理和实时预览组织在同一个制作工程中。首个目标生态为 Live2D。

项目设计围绕两类入口展开。Riloom Studio 提供以画布为中心的 Web 工作台，MCP、CLI 和 SDK 为同一套制作能力提供自动化接口。直接编辑与工位配方共用工程数据和操作规则，创作者可以按作品需要选择制作顺序。

<a id="status"></a>
## 当前阶段

当前推进 **M2 素材与自由制作**。已实现工程创建、PNG 与 8 位 RGB 分层 PSD 导入、PSD 预检与可编辑剪贴、ICC 色彩管理、像素与嵌套分组遮罩、自由分组与动态对象遮罩、全画框 PNG 补画往返、网格和 UV 编辑、重布网、旋转与变形笼、多轴关键形、衣口分层与动态遮挡检查、个人工位配方与多部件批量制作、统一制作视口与联动试姿、草稿保存、候选对比与冲突处理、候选应用、共享撤销重做、保存重开及工程备份恢复。Studio、MCP、CLI 和 SDK 共用本地工作区服务。

首版按“工程底座 → 自由制作 → 表现与返修 → 原生适配与独立交付”推进。各阶段的范围和完成条件见[实施路线图](docs/project/roadmap.md)。

## 设计能力

- **素材与组件制作** — 导入 PSD、PNG，组织图层、遮罩和选区，完成补画、拼接及衣口分层。
- **网格与绑定** — 编辑网格、UV、父控制和多轴关键形，支持非对称、非人形及多附肢结构。
- **表情与动作** — 编排表情、衣装、嘴型、动作曲线和物理，协调追踪输入与待机表现。
- **统一预览与返修** — 在同一求值结果上观察姿态、层级和轨迹，定位缺陷并重放修复场景。
- **自由组合与自动化** — 直接操作工程对象，通过工位配方、MCP、CLI 或 SDK 组合制作流程。
- **独立交付** — 输出可编辑工程、离线运行包及目标软件适配产物。

首版工作区采用本地单机、单用户模式。完整功能范围和平台目标见[产品与范围](docs/product/overview.md)。

<a id="quick-start"></a>
## 快速开始

### 启动工作台

安装 **Node.js 24.22.1** 和 **pnpm 12.10.1**，在仓库根目录执行。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start -- studio --workspace ./.local/workspace
```

在浏览器中打开命令输出的启动链接，创建工程，点击“图层”旁的加号导入 PNG 或分层 PSD。可以打开[纸舟示例](tests/fixtures/paper-boat.psd)，展开“纸舟 → 船灯”，切换“灯芯”的显隐。在[双层窗示例](tests/fixtures/masked-window.psd)中，可分别开关“外窗”“内窗”和“蓝光”的像素遮罩。选择图层后可修改名称、位置、显隐、透明度和排序。参数与图层修改自动保存为草稿，选择“应用草稿”后更新工程。关闭并重新打开工作台可继续编辑。工作区服务由首次调用启动，多个入口共用同一实例。

点击“预检 PSD”查看分层预览、剪贴基底和兼容问题。在“分组与遮罩”里可改绑或解除剪贴。若源文件保存了可用的合成图，还可预览整图烘焙，确认编辑性损失后作为一幅绘画导入。[分层与烘焙选择](docs/design/studio.md#psd-import) · [预检命令](docs/reference/commands-and-tasks.md#psd-commands)

带 ICC 配置的素材保留原文件和解码像素。选中图层后，可在“比较颜色通道”中查看原始值与 sRGB 工作副本。遇到超色域素材，先查看受影响的图层和像素范围，再选择取消或“裁切到 sRGB 并预览”。[颜色处理与命令参数](docs/reference/commands-and-tasks.md#color-import)

选择“纸舟”的“船帆”，打开“网格与控制”。创建网格并拖动顶点，在“控制”中添加旋转或变形笼。添加参数后，可为顶点位移创建关键形，逐个定位键位并调整形状。拖动预览滑杆查看插值，对照原稿后应用草稿。[几何制作步骤](docs/design/studio.md#geometry-workflow) · [几何命令和 SDK](docs/reference/commands-and-tasks.md#geometry-commands)

打开[纸舟](tests/fixtures/paper-boat.psd)，选择“水纹”后点“分组与遮罩”。将垂直位置改为 80，目标分组选择“纸舟”，点“移入目标”。选择“船帆”作为遮罩源并点“添加来源”。水纹只在帆面内显示。船帆已有摆动关键形时，拖动预览参数即可观察裁切边缘移动。[图层与遮罩操作](docs/design/studio.md#layers-workflow) · [命令和 SDK](docs/reference/commands-and-tasks.md#layers-commands)

批量制作时，选中已应用的“船帆”，打开“工位配方”，再加入“灯芯”。把灯芯的幅度倍数设为 0.5，保存配方并检查计划。运行后拖动“摆动”滑杆，观察两处旋转角度的差别。选择“比较与应用”后可整批应用，撤销一次还原两处。换工程后也能重新绑定绘画。[配方操作](docs/design/studio.md#recipe-workflow) · [命令和 SDK](docs/reference/commands-and-tasks.md#recipe-commands)

在主画布试调“摆动”到 0.75，放大船帆，切换“网格与控制”和“分组与遮罩”检查同一姿态。点击“暂看原值”对照工程中的参数，点击“恢复试姿”继续查看。点选船帆还可沿父控制和驱动参数定位灯芯。试姿、平移和缩放不产生草稿。[联动试姿与对象定位](docs/design/studio.md#shared-preview)

选中已应用的绘画，打开画布上方的“补画”。标出可编辑区和保护区，选择“准备补画”，下载编辑副本和选区预览。在绘图软件中编辑副本，按原尺寸、位深和 sRGB 另存为 PNG。回到同一份补画草稿，选择“导入补画结果”，对照最终画面和差异后应用。保护区和选区外沿用原工作像素。也可显式选择本地纯色填充。[补画操作](docs/design/studio.md#paint-workflow) · [命令和 SDK](docs/reference/commands-and-tasks.md#paint-and-draft-commands)

试做衣口分层时，可用已应用的[双层窗](tests/fixtures/masked-window.psd)代替角色素材。选中“蓝光”，打开“衣口分层”，以“底色”为中间绘画。调整切线和保护区，切换“分层预演”查看遮挡。选择“检查并准备分层”，对照原稿与合成候选，再应用或保留草稿。[分层操作](docs/design/studio.md#opening-workflow) · [命令和 SDK](docs/reference/commands-and-tasks.md#opening-commands)

与其他入口协作时，在顶栏打开“候选对比”。查看基线、当前工程和候选，逐项选择冲突值。切换画面核对合并结果，选择“重新准备候选”，再选择“应用新候选”。原草稿可继续查看。[协作步骤](docs/design/studio.md#candidate-comparison) · [命令和 SDK](docs/reference/commands-and-tasks.md#candidate-commands)

顶栏“备份与恢复”可创建、导入和恢复工程备份。恢复使用新工程目录，并自动重新打开工程。其他客户端通过重新打开工程接入新的存储世代。

```sh
pnpm start -- asset import --workspace ./.local/workspace --project <project-id> --source ./artwork.png
pnpm start -- project list --workspace ./.local/workspace --json
pnpm start -- recipe list --workspace ./.local/workspace --json
pnpm start -- candidate list --workspace ./.local/workspace --project <project-id> --json
pnpm start -- mcp --workspace ./.local/workspace
pnpm start -- stop --workspace ./.local/workspace
```

MCP 客户端使用 mcp 命令启动 stdio 桥。关闭桥接进程后，工作区服务继续运行；stop 命令停止指定工作区。完整命令封套及草稿流程见[命令与任务](docs/reference/commands-and-tasks.md#project-editing-entry)。

### 阅读设计

1. 从[产品与范围](docs/product/overview.md)了解制作场景和首版目标。
2. 阅读[产品需求](docs/product/requirements.md)，查看具体行为及验收条件。
3. 按[文档导航](docs/README.md)进入架构、接口、交互或测试方案。

### 检查文档

使用 **Node.js 24 LTS**，在仓库根目录执行。

```sh
node scripts/check-docs.mjs
```

命令检查本地链接、章节锚点、JSON 和文本格式，成功时退出码为 0。出现错误时，按输出定位文件并修正。修改与审阅步骤见[贡献指南](CONTRIBUTING.md)。

## 文档导航

| 任务 | 文档 |
| --- | --- |
| 理解模块与技术选择 | [架构总览](docs/architecture/overview.md) · [架构决策](docs/architecture/decisions.md) |
| 查询工程格式与调用接口 | [工程格式](docs/reference/project-format.md) · [命令与任务](docs/reference/commands-and-tasks.md) |
| 设计制作与预览体验 | [制作与求值](docs/reference/authoring-and-evaluation.md) · [Studio 交互](docs/design/studio.md) |
| 对接软件与交付作品 | [软件适配与交付](docs/reference/integrations-and-delivery.md) |
| 制定安全与测试方案 | [安全设计](docs/security/design.md) · [测试方案](docs/testing/strategy.md) |
| 参与开发与维护 | [贡献指南](CONTRIBUTING.md) · [项目治理](docs/project/governance.md) |

## 参与贡献

设计建议和缺陷报告通过仓库 Issues 提交，修改通过 Pull Request 讨论和审阅。开始前请阅读[贡献指南](CONTRIBUTING.md)和[行为准则](CODE_OF_CONDUCT.md)。贡献采用 [DCO 1.1](DCO)。

安全问题按[安全报告流程](SECURITY.md)提交。版本、维护和兼容安排见[项目治理](docs/project/governance.md)。

## 许可

| 材料 | 许可 |
| --- | --- |
| 自有源码、脚本和工程配置 | Apache-2.0 |
| 自有文档和设计数据 | CC BY 4.0 |
| 自有合成测试素材及最小示例 | CC0 1.0 |

各类材料的覆盖范围、完整许可文本和标志授权见 [LICENSE](LICENSE)。目标生态的接入与分发条件见[许可与分发](docs/project/licensing.md)。
