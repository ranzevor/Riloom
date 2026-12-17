# 命令、事务与后台任务

供 Web、MCP、CLI、SDK 与插件开发者查询命令封套、回执、错误、事件和后台任务行为。

## 1. 一个命令契约

每个 CommandSpec 登记稳定名称、语义版本、输入/输出 Schema、对象范围、副作用类别、幂等策略、资源预算、任务支持和展示元数据。JSON Schema 是类型、工具目录及接口文档的来源，产品文案使用独立的本地化 key。

CommandSpec.version 与请求 commandVersion 均使用完整 SemVer 字符串，例如 "1.0.0"。调用指定注册表中存在的准确版本，回执回显实际执行版本。重投与任务恢复使用原命令版本，执行器版本另行固定。新操作使用不支持的命令版本时，在登记或派发前返回 UNSUPPORTED_VERSION。已有操作先核对固定输入并返回原回执。

命令分为 query、prepare、apply、external 和 maintenance。query 以只读方式访问工程、运行状态与外部目标，读缓存保存可重建的查询结果。prepare 基于固定来源修订保存草稿、候选及产物，apply 通过事务更新既有工程的模型修订。external 执行绑定目标上的授权操作，maintenance 执行资源维护。候选、任务与评审元数据按各自所属事务保存。

计划命令族：

| 名称前缀 | 职责 |
| --- | --- |
| riloom.project | 创建、打开、读取、应用、撤销和重做 |
| riloom.asset | 导入、替换候选、来源和素材查询 |
| riloom.authoring | 注册工位、运行配方、准备候选 |
| riloom.evaluate | 姿态、轨迹、动作和物理求值 |
| riloom.review | 缺陷、评审、返修及复验关联 |
| riloom.job | 开始、查询、暂停、取消、恢复 |
| riloom.target | 连接、绑定、检查、模型安装和获授权控制 |
| riloom.delivery | 准备、转换、核验和组装 |
| riloom.resource | 盘点、重建、回收计划及执行 |

MCP 通过 stdio 公开同名工具、类型化结果、分页资源和进度。发行兼容清单固定支持的协议版本，握手、结果封装和传输取消按所选协议映射。每个持久任务都有应用层 jobId 和查询接口，业务取消通过任务命令提交。工具 hint 用于展示，实际副作用在应用服务校验。

<a id="project-editing-entry"></a>

### 工程编辑入口

当前参数编辑闭环采用命令版本 1.0.0。MCP 工具目录由同一注册表提供输入 Schema，CLI 的 `call --input` 读取完整 JSON 请求，Web 将相同请求发往 `POST /api/v1/commands`。

| 命令 | 输入和结果 |
| --- | --- |
| `riloom.workspace.get` | 工作区作用域，返回工作区、服务世代和可用命令 |
| `riloom.project.list` | 工作区作用域，接受 limit 和 cursor，返回工程列表 |
| `riloom.project.create` | name、directory、canvas，返回 projectId、初始修订及状态身份 |
| `riloom.project.get` | 工程作用域，result.project 返回模型、修订、事件游标与历史位置 |
| `riloom.project.saveDraft` | 完整草稿、固定基线、编辑代次及 expectedDraftVersion，result.draft 返回已保存草稿 |
| `riloom.project.getDraft` | draftId，result.draft 和 result.base 返回草稿与对应基线模型 |
| `riloom.project.listDrafts` | limit 和 cursor，返回保存的草稿列表 |
| `riloom.project.prepareDraft` | draftId 和 expectedDraftVersion，result.candidate 返回固定版本候选 |
| `riloom.project.listCandidates` | 分页读取[候选来源](#candidate-commands)和对应草稿状态 |
| `riloom.project.compareCandidate` | 对照基线、工程和提案，返回差异、选择诊断和可应用的预览 |
| `riloom.project.reprepareCandidate` | 核对来源、逐项选择和当前工程前提，另存独立草稿和候选 |
| `riloom.project.apply` | candidateId、draftId、草稿与工程前提，原子提交模型、草稿终结和回执 |
| `riloom.project.discardDraft` | draftId 和 expectedDraftVersion，终结草稿 |
| `riloom.project.undo`、`riloom.project.redo` | undoGroupId、工程前提和 expectedHistoryVersion，导航共享历史 |
| `riloom.project.getOperation`、`riloom.workspace.getOperation` | 原 requestId，在对应作用域查询原操作 |

每个请求包含 requestId、command、commandVersion、arguments，并按作用域提供 workspaceId 或 projectId。工具调用参数省略 command，由 MCP 工具名确定。工作区命令也可省略 workspaceId，MCP 桥使用当前已连接工作区的身份。查询返回当前读视图，写入结果按原请求保存在对应数据库中。

Parameter 字段为 id、name、unit、min、default、max、value。id 稳定且在工程内唯一，名称允许重复；默认值与当前值位于闭区间 [min,max]，数值必须有限。ChangeSet 支持 addParameter、updateParameter、removeParameter。更新和删除提供完整 before，新增提供完整 after，逆操作保留参数顺序。空草稿可保存，有效模型变化由准备和应用步骤检查。

创建目录为工作区内单级 `.riloom` 目录名。已有非空目录返回 RESOURCE_BUSY。创建意图持久化后，完整初始化结果由重启接续登记；初始化完成前中断的请求保存失败回执，可用新请求重新创建。每次模型应用形成一个完整撤销组。

Studio 自动保存最多保留一个在途请求，后续输入在前次保存确认后提交。应用结果未知时保留原请求进行核对，确认前暂停该草稿的编辑。其他入口修改模型时保留当前草稿。“保留编辑并重新准备”可将互不冲突的改动另存为新草稿。出现冲突时先[比较并选择](#candidate-commands)。

浏览器使用启动链接中的一次性短期凭据建立会话。服务校验回环 Host、同源 Origin、会话 Cookie 和写请求的 CSRF 值。SSE 以 projectId 和 after 订阅，重连优先使用 Last-Event-ID；事件包含工程身份、序号、修订和操作身份。IPC 校验操作系统提供的对端身份，再完成绑定工作区与服务世代的授权握手。

### PNG 素材与绘画

riloom.asset.import 使用工程作用域和命令版本 1.1.0，输入 name、pngBase64 与 expectedDraftVersion。可指定 draftId、editorId、baseRevision 和 baseStateHash，以追加到已有编辑草稿。省略 draftId 时建立独立草稿。返回 asset、drawing、draft、candidate 及像素统计，绘画通过 riloom.project.apply 应用。

同请求重投返回原导入结果。草稿版本变化或来源不符时返回 REVISION_CONFLICT。导入保持原 PNG 及完整解码通道，初始绘画按原尺寸居中放置。

每份草稿最多包含 256 项更改，导入生成的格式升级、素材和绘画更改计入同一上限。超限返回 INVALID_INPUT，原草稿和已登记资源保持有效；应用当前草稿后可继续导入。

riloom.asset.read 输入已登记的 blob 引用，可附 offset 和 length。length 最大为 4 MiB，返回当前段的 Base64 data、offset、bytes 和 nextOffset。读取下一段时使用 nextOffset，直到等于 bytes。读取需要当前工程会话授权，内容与登记不符时返回 DATA_CORRUPT。

当前 PNG 输入上限为 16 MiB、800 万像素，接受 8/16 位 sRGB、灰度和索引图像及透明度。无色彩配置按 sRGB 解释。颜色块的优先级和支持范围见[颜色处理](#color-import)。原文件与解码像素分别保存，16 位通道使用小端字节序。

ChangeSet 增加 addAsset、removeAsset、addDrawItem、updateDrawItem 和 removeDrawItem。绘画字段为 id、name、assetId、x、y、visible、opacity、drawOrder、orderToken。排序按 drawOrder 升序，再按 orderToken 的 UTF-8 字节序确定同层顺序。更新提供完整 before/after，原子应用及逆操作沿用工程编辑契约。

<a id="psd-commands"></a>

### 分层 PSD 导入

`riloom.asset.inspectPsd` 是工程作用域的只读查询，命令版本 1.0.0。请求在 arguments 中提供 `name` 和 `psdBase64`。Studio、CLI、MCP 和 [SDK](../../packages/sdk/src/index.ts) 使用同一预检，不登记素材或草稿。SDK 用 `psdInspectRequest` 构造查询，`artworkImportRequest` 构造导入请求，两者都接收原文件字节 `source`。

未指定草稿时按目标工程当前格式和空草稿预检。追加导入时，预检可与导入共用 arguments 中的 `draftId`、`editorId`、`baseRevision` 和 `baseStateHash`，在请求顶层传 `expectedDraftVersion`。服务按相应基线和已保存的变更计算当前格式及剩余容量。指定的草稿已更新时返回 `REVISION_CONFLICT`，重新读取草稿后再预检。预检不预留容量，导入时重新核对。

| result.inspection | 含义 |
| --- | --- |
| `sourceHash`、`width`、`height`、`profile` | 原文件 SHA-256、原画框与颜色来源 |
| `layers`、`issues` | 逐层列出 `psdLayer`、父序号、层序、位置、尺寸、混合、显隐、透明度、遮罩、剪贴标记和问题。剪贴层的 `clipBase` 是基底源序号，可为 0。顶层 `issues` 统计全部问题数 |
| `editable`、`editableChanges`、`editableReason` | 分层可用性、这次分层导入新增的变更总数（含必要的格式升级），以及超过剩余容量的原因。已满足最低格式时不重复计入升级 |
| `bake` | `scope` 固定为 `document`，`available` 表明合成图可用且当前草稿能容纳烘焙变更，`reason` 解释不可用原因，`losses` 列出不能继续单独编辑的内容 |
| `editablePreview`、`mergedPreview` | 可用时分别返回分层与原文件合成图的缩略图，包含宽高和自上而下紧排的直通 sRGB RGBA8 `rgbaBase64`，长边最多 384 像素 |
| `gamut` | 按 `mode` 和源图层定位超色域范围。预览仅模拟裁切，正式转换仍按[色域选择](#color-import)处理 |

导入默认 `psdMode=editable`。可传 `expectedSourceHash` 核对预检时的完整摘要对象，文件不一致返回 `REVISION_CONFLICT`。不能等价分层时返回 `UNSUPPORTED_FEATURE`，错误详情包含对应源序号与原因。只有明确传入 `psdMode=bake` 才使用文档合成图。结果的 `psdMode` 标明实际路径，`assets[0].psdComposite.originals` 可用于[读取烘焙前的图层和遮罩](project-format.md#psd-clipping)。两种模式都只准备候选。

`riloom.asset.importPsd` 使用工程作用域和命令版本 1.2.0，继续接受 1.0.0 与 1.1.0 请求及其重投。命令接收 `name`、`psdBase64` 和请求顶层的 `expectedDraftVersion`。草稿身份、重投、基线和应用规则与 PNG 导入相同。结果包含原文件所在的文档分组、各子分组（`groups`）、逐层素材（`assets`）、绘画（`drawings`）、`draft` 和 `candidate`。分层模式下每个绘画保留来源图层的坐标和同级层序。可以在 CLI 中预检并导入纸舟示例。

```sh
pnpm start -- asset inspect --workspace ./.local/workspace --project <project-id> --source tests/fixtures/paper-boat.psd
pnpm start -- asset import --workspace ./.local/workspace --project <project-id> --source tests/fixtures/paper-boat.psd --psd-mode editable
```

对预检显示 `bake.available=true` 的文件，可在核对保存画面与损失后选择 `--psd-mode bake`。可选的 `--source-hash` 传入 `sourceHash.digest` 的 64 位小写十六进制字符串。使用 `--request-id` 和相同参数可重投原导入。

当前支持方形像素、8 位 RGB 分层 PSD，可以带 RGB ICC 配置。像素层须有正尺寸画框，工作像素采用 sRGB。原文件上限为 16 MiB，画框限 800 万像素，解码的像素层和遮罩平面合计限 800 万像素。根分组、子分组、每个像素层的素材与绘画，以及必要的格式升级，计入草稿已有的 256 项上限。空分组随文档保存。普通分组支持局部透明度，完全不透明的穿透分组可容纳当前支持的普通图层。像素层及嵌套组的位图遮罩随工程保存。支持同组内的连续普通剪贴。缺少基底、基底关闭剪贴成组混合、矢量或复合遮罩、非零羽化、特殊混合与效果会返回所在图层的诊断。含专色通道的输入返回 `UNSUPPORTED_FEATURE`。含普通合成透明度的 RGB PSD 可导入。

整图烘焙要求 PSD 只有一份版本信息记录，`hasRealMergedData` 字节为 1、合成数据完整，且 RGB 通道数与图层记录的合成透明度标志一致。不采用缩略图或未声明的占位数据。损坏的图层、遮罩、颜色配置和超限输入仍会被拒绝。没有保存合成图的正常分层 PSD 仍可分层导入。

含遮罩的绘画和分组在返回结果中携带 `mask`。可向 `riloom.asset.read` 传入 `mask.coverage` 来读取独立灰度字节。遮罩的定位与合成方式见[工程格式](project-format.md#compositing-and-masks)。[双层窗 PSD](../../tests/fixtures/masked-window.psd)

<a id="color-import"></a>

### 颜色处理与超色域选择

两个导入命令均接受 `arguments.gamutPolicy`，默认 `reject`。保留 1.0.0 请求及原版本回执。工作区服务在写事务外执行图像解码与转换。初次导入和保存草稿时的素材复核共用两个 Worker 名额，每份源文件处理上限为 20 秒。已有基线或当前草稿中的相同素材描述可以复用。需要复核时，服务按源文件分组，逐份读取，发布前再次核对授权、存储世代、草稿、来源及资源引用。

并发已满返回 `RESOURCE_BUSY`，计算超时或 ICC 解压超过 16 MiB 返回 `RESOURCE_LIMIT`。收到明确的忙碌失败回执后，等空位释放，再用新 `requestId` 和当前草稿前提请求。响应未知时先用原 `requestId` 核对。重投已失败的原请求会读回同一失败。

PNG 按 [PNG 第三版颜色块优先级](https://www.w3.org/TR/png-3/#color-chunk-precendence)选择 cICP、iCCP、sRGB、cHRM 和 gAMA。iCCP 接受与图像类型匹配的 RGB 或灰度 ICC v2/v4，索引图像使用 RGB 配置。PSD 中的 ICC 作用于文档内所有像素层。即使特殊混合、合成图缺失或草稿容量不足导致没有可生成的预览，也要先校验嵌入的 ICC，不能据此提示不适用的烘焙选项。损坏的选定配置返回 `INVALID_INPUT`，不能用较低优先级的配置替代。

cICP 支持全量程、矩阵系数 0、原色代码 1、9 或 12，传递函数代码 1、6、8、13、14 或 15。其他传递函数和量程返回 `UNSUPPORTED_FEATURE`。无更高优先级的颜色块时，沿用已有的标准 sRGB 色度和伽马标记解释。其他原色或伽马需要完整的 cHRM 与 gAMA。服务将这些显式的颜色参数构造成 ICC 输入，具体存储见[颜色与像素保留](project-format.md#color-management)。

1. 超出工作色域时，失败回执的 `error.code` 为 `UNSUPPORTED_FEATURE`，`details.feature` 为 `out-of-gamut`。`details.asset` 标明素材，`ranges` 逐层返回名称、PSD 来源序号、越界像素数、线性 RGB 最小值与最大值，以及以该层左上角为原点的像素包围框。此次请求不发布素材或变更草稿。
2. 制作者确认后，使用同一份输入字节和草稿前提，以新 `requestId` 和 `gamutPolicy: "clip-srgb"` 准备候选。CLI 在 `asset import` 后增加 `--gamut-policy clip-srgb`。SDK 用 `artworkImportRequest` 传入 `format`、`source` 字节、`name`、`gamutPolicy` 和请求、工程、存储世代及草稿前提，交给 `client.execute`。MCP 使用对应导入工具的同名参数。
3. 同请求同输入重投沿用原结果，改变策略复用原请求标识返回 `REQUEST_ID_REUSED`。响应中断先核对原请求。检查返回的 `asset.working` 或 `assets[].working`，通过 `riloom.asset.read` 分别读取原文件、原始通道、配置及工作像素。最后通过 `riloom.project.apply` 应用所选草稿。

### 工程备份命令

备份操作使用工作区作用域，便于在工程数据损坏时读取备份并恢复登记。全部命令版本为 1.0.0。

| 命令 | 输入 | 返回 |
| --- | --- | --- |
| `riloom.project.backup` | projectId、expectedRevision、expectedStateHash、expectedStorageGeneration | result.backup |
| `riloom.project.listBackups` | 可选 projectId、limit、cursor | 当前工作区的备份列表 |
| `riloom.project.importBackup` | 显式选择的本地备份 directory | 导入后的 result.backup |
| `riloom.project.prepareRestore` | backupId | result.plan，包含备份和当前恢复前提 |
| `riloom.project.restore` | backupId、新 directory、prepareRestore 返回的 expectedProject | 新存储世代的 result.project |
| `riloom.project.open` | projectId | result.project，同时为当前会话刷新该工程的存储授权 |

expectedProject 包含当前登记的 storageGeneration。当前工程可读时另含 revision 和 stateHash。工程数据损坏时只包含登记世代。工作区没有该工程登记时省略。恢复执行前重新核对这些条件，恢复目录须为工作区内的新 .riloom 目录。

恢复保留 projectId，分配新的 storageGeneration，并原子接替当前工作区登记。工作台在恢复成功后重新打开工程。其他客户端先调用 project.open，再为后续工程写入提供顶层 expectedStorageGeneration。旧世代写入返回 PERMISSION_DENIED，省略存储世代的恢复后写入返回 EFFECT_UNRESOLVED。重复请求先读取已有回执，原成功结果继续可查。

CLI 提供 `backup create --project`、`backup list`、`backup import --source` 和 `backup restore --backup --directory`。所有命令继续使用 `--workspace` 指定工作区。恢复命令先读取当前恢复前提，再提交固定请求。
## 2. 写入封套与回执

### 对象作用域与并发前提

Web、MCP、CLI 与 SDK 按实际操作对象选择前提，并交由应用服务校验。

| 操作范围 | 提供方 | 前提与并发保护 | 回执与可观察结果 |
| --- | --- | --- | --- |
| 工作区创建与登记 | 应用服务、工作区存储 | workspaceId、requestId、目标目录归属和持久创建意图 | 完整工程登记与回执，创建成功后返回 projectId |
| 候选准备 | 应用服务、制作执行器 | projectId、requestId、固定来源修订及其状态身份 | 候选、来源修订和可查询任务，应用时核对当前工程前提 |
| 既有工程模型编辑 | 应用服务、工程存储 | projectId、requestId、expectedRevision、expectedStateHash | 一个事务内的变更、逆操作、前后修订、回执与事件 |
| 草稿保存、应用与丢弃 | 应用服务、工程存储 | projectId、draftId、requestId、expectedDraftVersion，应用另带工程前提 | 持久草稿版本、编辑代次和状态，见[草稿契约](#draft-persistence) |
| 历史导航与手势聚合 | 应用服务、工程存储 | 工程前提、expectedHistoryVersion，操作已有组时携带组身份 | 同一事务内的模型结果、historyVersion、组和游标，见[历史契约](#undo-history) |
| 已有任务的取消与恢复 | 任务调度器 | jobId、本次控制命令的 requestId 和 expectedJobVersion，另关联原任务 | 可查询的任务版本，受理与实际停止分别表达 |
| 资源回收 | 应用服务、工程存储 | 工程归属、requestId、回收计划、预期修订、当前保留引用及资源占用 | 已执行项、保留项和具体失败对象，按[资源生命周期](project-format.md#resource-lifecycle)协调发布与删除 |
| 外部目标控制 | 目标适配器、应用服务 | 目标绑定身份、控制世代和原请求身份 | 操作回执与目标回读，结果按原操作核对 |
| 模型安装与更新 | 目标适配器、应用服务、工作区存储 | workspaceId、requestId、已授权安装目标、预期目录内容和固定安装计划 | 原操作与任务、安装后回读、旧包保留引用及阶段结果，见[安装契约](integrations-and-delivery.md#model-installation) |

工程创建以 workspaceId 定位请求，使用目标目录归属、唯一登记和持久意图协调初始化。expectedRevision 与 expectedStateHash 用于既有工程模型编辑。准备候选时固定来源修订，应用候选时再核对工程当前修订。

工程修订、状态身份、草稿版本、历史版本或任务版本与预期不符时返回 REVISION_CONFLICT，错误详情指明对应对象和当前前提。

下例为合成契约示意；实际请求的标识、修订和摘要由调用方生成或从工程读取：

~~~json
{
  "requestId": "op-019-example",
  "command": "riloom.project.apply",
  "commandVersion": "1.0.0",
  "projectId": "project-example",
  "expectedRevision": 12,
  "expectedStateHash": { "algorithm": "sha256", "digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
  "arguments": { "candidateId": "candidate-example" }
}
~~~

工程命令的去重键为 (projectId, requestId)，记录位于对应 project.sqlite。工作区级命令使用 (workspaceId, requestId) 和 workspace.sqlite。每个键对应固定 command、commandVersion、作用域、前提和输入摘要。工程编辑必填 expectedRevision 和 expectedStateHash，草稿控制使用 expectedDraftVersion，历史导航另核对 expectedHistoryVersion，任务控制使用 expectedJobVersion，外部操作使用目标绑定身份和控制世代。

写入回执的公共字段为 operationId、requestId、command、commandVersion、scope、status、inputHash、result、artifactRefs 和对应事件游标。scope 标明实际操作对象。工程模型编辑增加 beforeRevision、afterRevision 与 stateHash，创建完成后返回新 projectId、initialRevision 与 stateHash，候选准备完成后返回 candidateId 及来源修订和状态身份。任务受理返回 jobId 和 jobVersion，后续任务结果按 jobId 查询。各类回执按所属作用域的 Schema 校验。

请求身份通过对应数据库的唯一约束认领。同步工程编辑的认领、变更与回执在同一写事务内完成。工作区创建在登记 creating 意图的事务中认领。后台任务在同一事务中建立操作、job 和 status=accepted 的受理回执，提交后再派发。并发重投等待认领事务提交或回滚，提交后读取原操作，回滚后才可重新竞争认领。等待超时的调用继续使用原请求身份核对结果。

重试查询先于陈旧修订判断。同请求同输入返回原回执，同请求异输入返回 REQUEST_ID_REUSED，新请求旧修订返回 REVISION_CONFLICT。已受理的任务重投仍返回原 jobId 和受理回执。受理后、派发前中断时，调度器按原 jobId 接续。

HTTP、MCP、CLI 和 SDK 使用同一个受验封套与回执。不以新 requestId 自动重试结果未知的写入。工程操作去重记录至少与该工程的可恢复历史同寿命。备份恢复按[恢复屏障与身份接替](project-format.md#backup-recovery)处理旧任务和授权，再开放对应写入。

候选必须绑定完整来源身份、生成器版本、输入、保护约束及 ChangeSet。应用前再次核对来源和所有对象，不跨修订盲目重放操作。多操作编辑在内存副本上完成校验，写入事务中重新检查前提，再一次提交。失败时工程修订、对象和事件均不产生成功编辑。

<a id="draft-persistence"></a>

### 草稿保存与应用

草稿记录 projectId、draftId、editorId、baseRevision、baseStateHash、draftVersion、editGeneration、draftStatus、ChangeSet、按手势分组的草稿操作与逆操作、草稿历史游标及素材引用。editorId 绑定发起编辑会话，新建编辑会话默认使用独立 draftId。显式打开同一 draftId 时按其版本保存，读取其他会话草稿后也可另存新草稿。草稿保存属于 prepare，丢弃属于 maintenance，应用属于 apply。

创建使用 expectedDraftVersion=0，成功后的 draftVersion 从 1 开始，状态为 editing，并保留可用基线修订和素材。草稿的后续保存、应用与丢弃要求 draftStatus=editing。保存与丢弃使用当前 expectedDraftVersion，由同一工程事务比较版本、保存内容与引用、递增 draftVersion，并提交回执和事件。editGeneration 使用安全整数，以读到的确认代次为起点递增，新保存严格推进代次，重复发送使用原 requestId。草稿可以保存旧模型基线上的编辑，模型应用前按当前工程前提重新校验。

每个编辑会话为其当前草稿保留一个在途保存请求，后续输入更新本地 editGeneration，待前次回执确认后保存最新完整编辑内容。保存回执的 result 包含 editorId、draftId、draftVersion、draftStatus 和已确认 editGeneration，以 requestId、editorId、draftId 与代次关联本次确认。较旧回执完成原请求的核对，界面保存状态由当前本地代次与已确认代次比较得出。版本冲突保留本地编辑和服务端版本，读取差异后重新准备或另存新草稿。

交由模型应用的草稿版本暂停该编辑会话对原草稿的后续保存，新增预览输入在原结果确认后另存新草稿。应用固定的草稿版本时，候选绑定 draftId 与 draftVersion，项目应用事务同时核对草稿版本和模型前提，提交模型、逆操作与回执，并把该版本标记为 applied。丢弃标记为 discarded。两种终结均递增草稿版本，保留终结标记和请求去重记录。后续编辑建立新草稿，终结草稿的重新保存返回 REVISION_CONFLICT 和终结版本，迟到保存按原身份返回回执或版本冲突。

<a id="candidate-commands"></a>

### 候选对比与重新准备

命令使用工程作用域和版本 `1.0.0`。Studio 的[候选对比](../design/studio.md#candidate-comparison)、MCP 同名工具、CLI 与 [SDK](../../packages/sdk/src/candidates.ts)使用同一份来源和选择。

| 命令 | CLI | SDK 请求构造器 |
| --- | --- | --- |
| `riloom.project.listCandidates` | `candidate list` | `candidateListRequest` |
| `riloom.project.compareCandidate` | `candidate compare` | `candidateCompareRequest` |
| `riloom.project.reprepareCandidate` | `candidate reprepare` | `candidateReprepareRequest` |
| `riloom.project.apply` | `candidate apply` | `candidateApplyRequest` |

1. 列表按候选 ID 续页，接受 limit 和 cursor。activeOnly 为 true 时仅列出仍在编辑且版本相符的来源。includeDrafts 为 true 时还会列出当前版本没有候选的编辑中草稿。两项默认关闭。items 给出 candidateId（未准备时省略）、draftId、draftVersion、currentDraftVersion、draftStatus、editorId、kind、sourceRevision、changeCount、status 和 recordVersion。total 为筛选后的总数。翻页保持相同筛选、存储世代和页大小。candidate.prepared 事件的 collectionVersion 对应默认候选集合，含草稿页面使用自己的集合版本，仅在相同筛选范围内比较版本。
2. 比较传 draftId，指定 candidateId 可固定某一候选，省略它则读取已保存的草稿。expectedDraftVersion 可固定要看的版本。result.comparison 含 source、revision、stateHash、storageGeneration、differences、preview 和可选的 issue。includeModels 为 true 时附带 models.base、models.current 和 models.candidate。旧版本与终结版本只供对照。
3. 差异以 kind、objectId、field 标识，给出 base、current、candidate 三个值，缺失为 null。status 为 current 时保留当前值，candidate 时采用候选值，same 表示双方一致，conflict 要求明确选择。新增、删除、素材、网格和控制的完整对象用 object 表示。删除与调序相遇，或双方新增同一标识但落点不同，也按 object 选择。positions 给出 base、current 和 candidate 在各自列表内从 0 起算的位置，缺失为 null。独立插入其他对象导致的下标平移不视为调序。嵌套遮罩像素来源相同时，可分别选择 mask.disabled、mask.density 等属性。几何操作依照原手势顺序复验。
4. 将选择作为 choices 数组传给比较或重新准备。每项复制差异的三个标识，并将 choice 设为 current 或 candidate。候选独有的改动也可选择 current 跳过。重复或不适用的选择返回 INVALID_INPUT。比较时可在封套中带上已读的工程前提，防止把旧选择套用到后续修订。preview 为 null 时核对 issue 和对象，非空数组是相对于当前工程的有序 ChangeSet，空数组表示已与当前工程一致。
5. 重新准备传 draftId、原 candidateId（若有）、editorId 和完整 choices。封套必填 expectedDraftVersion、expectedRevision、expectedStateHash、expectedStorageGeneration，分别取自所选来源版本和本次比较的工程前提。服务在写事务中重算差异和几何来源，检查素材引用与对象关系。缺少冲突选择或修订、草稿版本变化时返回 REVISION_CONFLICT。选择无效或引用不完整时不发布新草稿。补画与衣口分层分别使用[补画复用](#paint-and-draft-commands)和[分层复验](#opening-commands)。
6. 成功后 result 包含 source、draft 和 candidate，原版本保持可读。结果与当前工程相同时 unchanged 为 true，draft 和 candidate 均为 null。应用新候选使用返回的 draftId、candidateId、draftVersion 和新候选的 sourceRevision、sourceStateHash，带上同一 storageGeneration。应用单独提交，产生一次工程撤销。若应用时又遇到冲突，可继续比较这份新候选。

CLI 用 --workspace 和 --project 指定工作区和工程。比较可直接传 --draft 与 --candidate。各动作可用 `--input <文件>` 或 `--input -` 读取一个 JSON 对象，写操作需要该输入。版本前提和业务参数与 SDK 一样放在同一层。命令行必须提供 --project。requestId 可通过 --request-id 或 JSON 指定。两处都提供同一字段时，值须一致。

~~~sh
pnpm start -- candidate list --workspace ./.local/workspace --project <project-id> --json
pnpm start -- candidate compare --workspace ./.local/workspace --project <project-id> --draft <draft-id> --candidate <candidate-id> --json
~~~

示例中，参数 pitch 的名称取自当前工程，值取自提案。以下为 choices 数组，标识须与实际差异一致。

~~~json
[
  { "kind": "parameter", "objectId": "pitch", "field": "name", "choice": "current" },
  { "kind": "parameter", "objectId": "pitch", "field": "value", "choice": "candidate" }
]
~~~

<a id="undo-history"></a>

### 撤销重做与手势聚合

工程采用跨 Web、MCP、CLI、SDK 共享的线性撤销历史。模型操作日志持续追加，撤销组及历史游标作为独立元数据保存。每组记录 undoGroupId、editorId、gestureId、有序操作引用及封口状态，工程保存单调 historyVersion。组创建、追加、封口和历史游标变更在各自提交事务中将该版本递增一次。

普通模型编辑自动形成一个已封口组。采用连续聚合时提供已登记的 editorId、gestureId 与 expectedHistoryVersion，将同一手势紧接的模型提交聚合到当前未封口组。请求携带 undoGroupId 时核对该组仍可聚合，新组身份由服务返回。手势结束、不属于该组的模型编辑或服务重启时封口已有组。跨入口编辑发生在两次提交之间时，后续提交使用新的组，原手势关联保持可查。显式聚合、封口和历史导航核对 historyVersion，普通独立编辑沿用既有工程前提。

撤销或重做请求明确选择当前可撤销或可重做组，并提供 expectedHistoryVersion 及工程前提。撤销在事务中封口目标组，按逆序验证并执行整组逆操作。重做复用原组的正向操作和已登记素材。模型修订、操作日志、历史游标、historyVersion、回执与事件共同提交，冲突时保留原状态并返回当前历史前提。

撤销和重做作为历史导航移动游标。新普通模型编辑建立当前分支并使游标后的重做组退出可用集合，原历史记录按既定保留策略保存。模型编辑回执的 result 返回实际 undoGroupId 与 historyVersion，并保留既有模型修订字段，重复请求复用原回执。

<a id="queries-and-events"></a>

## 3. 查询与事件

- 读列表遵循[列表版本与游标](#collection-pagination)，按实际集合维护续页前提。
- GET /api/v1/projects/:id、POST /api/v1/commands、GET /api/v1/projects/:projectId/operations/:id、GET /api/v1/jobs/:id、GET /api/v1/events 构成 HTTP 主入口。工程操作另可按 GET /api/v1/projects/:projectId/operations?requestId=… 查询。创建响应丢失时，用 GET /api/v1/workspaces/:workspaceId/operations?requestId=… 查询原创建操作。
- 每个工程事件流使用自身单调序号，并携带 projectId、revision、operationId 和事件类型。业务提交与该工程事件同数据库事务登记。工作区登记事件使用独立流；跨工程订阅携带每个流的游标，不承诺跨数据库的全局提交顺序。
- 工程状态重建查询在同一 SQLite 读事务内取得模型状态、revision 和对应流的 eventCursor。客户端从该游标之后订阅，服务按持久序号连续读取事件，实时通知用于唤醒续读。读取与订阅之间发生的编辑进入重放范围，重放赶上实时进度后仍从同一事件序列续读。工作区流分别取得其状态与游标。
- 事件至少一次传递，客户端按流和序号去重。游标超出保留窗口时重新取得一致的状态与游标，再从新游标续接。
- 画面拖动和播放时间可以使用不持久的高频预览通道；保存关键点仍提交受保护编辑。慢客户端合并预览帧，不丢失工程编辑事件。
- 大素材与报告按已登记 ArtifactRef 分块获取；接口默认返回引用，不把整幅图像塞入工具文本。

<a id="collection-pagination"></a>

### 列表版本与游标

每个列表响应包含作用域、集合名称、collectionVersion、items 和 nextCursor。条目带覆盖其持久表示的单调 recordVersion，既有对象版本能覆盖完整条目时复用该版本，其余使用实际变更序号。实时采样通过所属运行通道提供，界面计时由登记的时间字段计算。CommandSpec 声明可用的登记字段筛选与排序，以稳定对象 ID 补足同值顺序。

所有持久条目表示变化均推进 recordVersion。成员增删、可筛选字段或可排序字段变化另在所属数据库事务中递增 collectionVersion，单纯展示值更新沿用当前集合版本。覆盖完整集合前提的既有单调版本可复用，例如模型修订或 historyVersion。候选、草稿、任务、评审和历史集合分别维护自己的前提。跨数据库聚合返回分来源的列表响应，按来源续页并校验各自版本与游标。

游标绑定当前服务世代、授权作用域、集合、collectionVersion、规范化筛选与排序、页大小及末项排序键，服务校验其完整性。每页重验当前权限，并在同一读事务中核对版本、读取条目及其版本、生成续页游标。格式或完整性校验错误返回 INVALID_INPUT，服务世代、集合或查询前提变化返回 CURSOR_INVALIDATED 并给出当前集合版本。

调用方从首页重建该次查询。自动重查共享本次查询期限与重试预算，版本持续变化且预算耗尽时，以 CURSOR_INVALIDATED 结束本轮整体读取并返回最后观察到的版本。完成集合读取的条件是同一查询前提下读到 nextCursor 为空。

集合事件携带实际 collectionVersion 和 recordVersion。客户端以查询世代、作用域和集合版本接纳页面，按条目版本接纳值更新。旧查询的迟到响应失效，成员或排序前提变化后重读相关列表。单纯展示值更新保留当前续页前提。

<a id="local-ipc"></a>

### 本地 IPC、Worker 与 CLI

端点由持锁实例以平台排他创建方式建立，显式设置当前用户访问控制。已有端点先核对对端与锁归属，再决定连接或重新建立。发现记录由工作区服务在持有系统排他句柄期间发布，包含 workspaceId、规范化工作区引用、endpoint、协议版本、服务进程标识及启动世代。客户端核对发现记录的归属和访问权限，将操作系统提供的实际对端身份与存活的锁持有实例对应，再在握手中核对工作区及启动世代。仅凭 PID、端点名称或启动随机数字符串不建立授权。

首次客户端授权通过受保护的本地启动交接取得短期单次引导凭据。服务核验后签发会话能力，绑定 clientId、workspaceId、启动世代、允许的工程与命令类别、期限，以及工程当前 storageGeneration。引导材料与会话能力均不写入发现记录、工程或日志。已有客户端重连时重新校验当前授权，服务重启、授权撤销或工程恢复接替均使旧能力失效。每次请求及排队步骤产生副作用前重新校验当前授权与目标世代。权限不足返回 PERMISSION_DENIED，并拒绝登记与派发。M1 分平台选定并验证对端核对和引导交接机制，CLI/MCP 自动连接沿用同一授权路径。

本地 IPC 使用 riloom.ipc/1 握手和长度前缀 UTF-8 JSON 帧（32 位无符号小端长度，单帧最多 24 MiB）；大对象通过登记的文件引用获取。消息区分 request/response/event，响应关联 requestId，通知不伪装为请求。协议版本不相容时在接收命令前拒绝。MCP stdio 遵循协商后的 MCP 协议，不使用这套内部帧格式。

SDK 在 hello 中声明 `responseFiles: "riloom.response-file/1"`，服务在 ready 中确认。单帧能容纳的结果直接返回。较大的响应按原消息编码成 UTF-8 JSON 内存文件，服务只向发起请求的连接返回 fileId、bytes 和 sha256。SDK 通过 `response.read` 按 fileId 和原始字节 offset 顺序读取，每段原始数据最多 1 MiB，分别用原始 DEFLATE 压缩并以 Base64 传送。长度和 SHA-256 均按解压后的原文计算。每段都要核对会话及相关工程的存储世代。读完、连接关闭或空闲 30 秒后释放文件。引用不写入工程或命令回执。SDK 核对长度、摘要和原消息标识后返回完整结果，CLI 与 MCP 共用该读取流程。

协商响应文件后，SDK 为工程应用、撤销、重做与候选重新准备留出 120 秒等待首响应。其他请求和每段读取各自的等待时间为 30 秒。查询恢复操作的工作区回执时，响应文件同样绑定恢复所涉及的工程。传输中断后按原 requestId 重投相同写请求，或用 `riloom.project.getOperation` 查询已提交的回执。旧客户端未协商分段时，如果新的工程写操作无法在单帧返回结果，服务在提交前回滚该操作，返回 RESOURCE_LIMIT。已提交的大回执需由支持分段的客户端读取。

Worker 使用独立 riloom.worker/1 协议：hello、start、progress、checkpoint、artifact、result、cancel 和 stopped。每条消息绑定 jobId、stepId 与 leaseEpoch；单帧最多 1 MiB。宿主收到 cancel 的受理响应后继续等待实际停止及资源回收。诊断写 stderr，不污染协议输出。

CLI 的 --json 仅向 stdout 输出契约结果，诊断写 stderr；提交异步任务返回 jobId 和 accepted，--wait 等待实际终态或批次进入已暂停状态。退出码为 0（已完成查询/同步操作或已受理异步提交）、2（输入错误）、3（冲突）、4（运行条件缺失）、5（执行失败）、130（取消）。机器消费者同时读取结果状态，异步提交的 0 不被记录为任务已完成。

<a id="paint-and-draft-commands"></a>

### 补画与草稿命令

以下命令首版语义版本为 1.0.0，沿用工程作用域、请求认领、后台任务和回执封套，具体制作语义见[补画往返](authoring-and-evaluation.md#paint-roundtrip)和[默认编辑](../design/studio.md#default-edit-flow)。

| 命令 | 类别与必要输入 | 结果 |
| --- | --- | --- |
| riloom.authoring.paint.prepare | prepare，固定 sourceRevision/sourceStateHash、drawItemId、E/P 选区及输出配置 | 新 draftId、draftVersion=1、完整准备及 editImageRef/selectionPreviewRef |
| riloom.authoring.paint.register | prepare，draftId、expectedDraftVersion、pngBase64，可带 upload | 当前段 nextOffset，完整文件登记后返回 returnAssetRef |
| riloom.authoring.paint.receive | prepare，draftId、expectedDraftVersion、固定 returnAssetRef | 新 draftVersion、Candidate 和最终素材/差异引用 |
| riloom.authoring.paint.run | external，draftId、expectedDraftVersion、提供方绑定、已授权输入与预算 | 原 jobId，完成后按回导事务登记草稿版本与 Candidate |
| riloom.job.get | query，jobId | job 的状态、版本、期限和结果 |
| riloom.job.cancel、riloom.job.resume | maintenance，jobId、expectedJobVersion | 取消意图、恢复后的队列状态或已有终态 |
| riloom.project.prepareDraft | prepare，draftId、expectedDraftVersion 及已保存基线身份 | 绑定该完整草稿版本的 candidateId、差异与诊断，模型修订保持 |
| riloom.project.apply | apply，candidateId 与工程前提，草稿候选另带 draftId、expectedDraftVersion | 模型修订、草稿终结版本、撤销组与原回执 |

补画返回文件先登记为不可变素材引用，回导输入固定该引用，重投时按原请求核对，外部文件再次修改时使用新引用与新请求。prepareDraft 与回导均核对 editing 状态及当前 expectedDraftVersion。prepareDraft 只读取指定的已保存版本，新增输入保存到后续草稿。回导发布、候选登记和草稿版本推进共同提交，失败返回诊断，模型修订保持。提供方发送与费用按既有外部任务合同执行，最终发布再次核对草稿版本及终结状态。

#### 固定选区与文件

`prepare.arguments` 指定 editorId、sourceRevision、sourceStateHash、drawItemId，以及 selection 或 reuse 二者之一。selection 的 editable 和 protected 都是多边形数组，每个多边形至少三个点。以下选区作用于 4×3 的源画框，保护区覆盖右上方的一个可编辑纹素。

```json
{
  "editable": [
    [{"x":1,"y":1},{"x":3,"y":1},{"x":3,"y":2},{"x":1,"y":2}],
    [{"x":2,"y":2},{"x":3,"y":2},{"x":3,"y":3},{"x":2,"y":3}]
  ],
  "protected": [
    [{"x":2,"y":1},{"x":3,"y":1},{"x":3,"y":2},{"x":2,"y":2}]
  ]
}
```

每组最多 512 个轮廓、合计 4096 个顶点。坐标可带小数，须在画框边界以内，按像素中心采样。单组选区各边跨行数向上取整后合计最多 800 万。保护后须至少保留一个可编辑纹素。省略 output 时按工作像素确定 `format`（rgba8 或 rgba16le），其余字段为 `colorSpace=srgb`、`alpha=straight`、`mapping=identity`。返回图要求静态 RGBA PNG，尺寸、位深与登记值一致，按[颜色契约](project-format.md#color-management)解释为 sRGB。回导不做色域裁切。

从 `riloom.asset.read` 分段取得编辑副本、选区预览、结果和差异。返回文件最大 64 MiB，沿用 800 万像素上限。每次 register 最多传入 4 MiB 原始字节的 Base64。超过一段时依序发送，除末段外每段均为 4 MiB。每段使用独立 requestId、相同的草稿版本和 `upload.ref`（完整文件的 SHA-256 引用），`upload.offset` 从 0 开始。服务核对整图长度与摘要后才返回引用。中途断线按原请求重投，草稿版本推进后清除该版本未完成的分段。

将完整的 returnAssetRef 交给 receive。成功时 result 包含 draft、candidate、asset、finalImageRef、differenceRef 和 paintResult。changedPixels、protectedChanges、outsideChanges 分别统计实际修改、保护区内变化和其余选区外变化，逐通道比较包括透明像素的 RGB。失败回执的 result 为空，已登记文件仍能从 `riloom.project.getDraft` 的 returnAssetRefs 读取。该查询还提供候选、任务及 sourceChanges。来源条件一致时，在当前修订调用 prepare，传入 `reuse={draftId,draftVersion,returnAssetRef}` 复用原准备。返回引用可省略。若要复用同一张返回图，随后对新草稿调用 receive。条件变化时用新的 selection 准备。

#### 可选本地提供方

run 的 provider 为 `{id:"local-solid",version:"1.0.0",color:{r,g,b,a}}`，每个分量取 0 至 255 的整数。authorizedInputs 只含本次准备的 editImageRef。budget 设置 maxPixels、maxCost 和 timeoutMs，分别为至少覆盖本次画框的像素数（上限 800 万）、0 和 1 至 20000 毫秒。输入仅交给本地适配器，全画框填充后由宿主执行同一回导算法。16 位填充分量为 8 位值乘 257。

受理回执 status 为 accepted。jobId 和 jobVersion 位于 result 中，按 jobId 查询实际状态。单步任务与导入共用两个 Worker 名额。取消和丢弃先持久记录取消意图，释放 Worker 后进入 cancelled。若模型修订在计算期间改变，仍在编辑的同版本草稿保留已生成的返回图，任务报告 REVISION_CONFLICT。失败任务可在原期限、输入与授权仍有效时显式恢复，最多尝试三次。服务重启时接续本地待办任务并更新执行世代。备份接替存储后先核对新世代，旧结果不能发布。

#### CLI 与 SDK

把上面的选区 JSON 作为 `--input`。每一步使用服务返回的真实标识和当前版本。导出只创建新文件，`--part` 可选 edit、selection、final、difference。

```sh
pnpm start -- paint prepare --workspace ./.local/workspace --project <project-id> --drawing <drawing-id> --input ./selection.json --json
pnpm start -- paint export --workspace ./.local/workspace --project <project-id> --draft <draft-id> --part edit --output ./edit.png --json
pnpm start -- paint receive --workspace ./.local/workspace --project <project-id> --draft <draft-id> --draft-version 1 --source ./return.png --json
pnpm start -- paint apply --workspace ./.local/workspace --project <project-id> --draft <draft-id> --draft-version 2 --candidate <candidate-id> --json
```

`paint receive` 先登记再回导，`paint register` 只登记。也可用 `paint run` 代替回导，指定同样的工程、草稿、版本和 `--color ff0000ff --allow-edit-image --max-pixels 12 --timeout-ms 20000 --wait`。示例预算覆盖 4×3 图像。使用 `job get --job <job-id>` 查询，`job cancel` 或 `job resume` 另传 `--job-version`。`paint discard` 只终结指定版本的补画草稿。传入普通编辑草稿时返回 `INVALID_INPUT`，保留原草稿及版本。

写入可指定 `--request-id`，响应未知时保留原输入和请求身份。补画准备的成功与失败回执均以 `paintSource` 记录原请求的 sourceRevision、sourceStateHash 和请求提供的 expectedStorageGeneration。`paint prepare` 重用请求标识时先用 `riloom.project.getOperation` 查询原回执，再按原前提提交本次绘画和选区。工程修订已推进时仍可取回原结果。更换绘画或选区却沿用原标识会返回 `REQUEST_ID_REUSED`。若要基于当前修订另建准备，请使用新标识。

SDK 的 paintPrepareRequest、paintReceiveRequest、paintRunRequest 构造请求，交给 RiloomClient.execute。registerPaintReturn 固定源字节并处理大文件分段，readArtifact 校验完整内容。waitForPaintJob 等待终态，中止等待只停止客户端轮询。停止工作需调用任务取消命令。MCP 工具与服务命令同名，共用[补画契约](../../packages/contracts/src/paint.ts)。

<a id="layers-commands"></a>

### 分组与动态对象遮罩

Studio 的[图层编辑](../design/studio.md#layers-workflow)与服务共用[编辑操作](../../packages/authoring/src/layers.ts)。MCP 直接使用下表的工程命令及版本 `1.1.0`，保留 `1.0.0` 请求及原版本回执。[SDK](../../packages/sdk/src/layers.ts) 和 CLI 使用相同的工程标识和请求身份。

| 命令 | CLI | SDK |
| --- | --- | --- |
| `riloom.authoring.layers.prepare` | `layers prepare` | `layersPrepareRequest` |
| `riloom.evaluate.layers` | `layers sample` | `layersSampleRequest` |

准备命令的请求封套包含 projectId、expectedStorageGeneration、expectedDraftVersion。arguments 包含 draftId、editorId、baseRevision、baseStateHash 和 edits。新稿从版本 0 开始。追加时沿用草稿、编辑者及基线身份。各项操作按输入顺序解析，最终对象关系一起校验。草稿连同前缀、格式升级在内最多 256 项变更。成功返回 draft、candidate 以及含 formatVersion、drawItems、groups 的 preview。用原请求标识及原输入重试可取得原回执。显式[应用候选](#candidate-commands)后才推进修订。

| op | 输入和效果 |
| --- | --- |
| `createGroup` | 新的 id 和 name，可选 parentId 和 members。省略父级或传 null 建在顶层。members 为要移入的图层标识，可省略以保留空组 |
| `move` | ids 从后至前排列，parentId 为目标分组或 null。可选 beforeId 指向未被移动的目标同级，插在它后方，省略则移到该组最前方 |
| `ungroup` | id 指定普通组，子项移回原位置，组的合成边界被移除。文档根组保留原 PSD 引用 |
| `setLayer` | id 及至少一个属性。可设 name、visible、opacity、drawOrder，绘画另有 x、y，分组另有 compositeMode。穿透模式要求 opacity 为 1 |
| `setClipping` | id 是绘画或分组，baseId 是同级未剪贴基底，传 null 解除。跨组移动时一并选择所有相关对象或先解除关联。详见[剪贴层序](project-format.md#psd-clipping) |
| `setPixelMask` | id 和 enabled，切换现有 PSD 灰度通道 |
| `setObjectMask` | id 是目标，mask 为[对象遮罩](project-format.md#object-masks)或 null。传 null 移除对象关系，PSD 通道不变 |

点采样的 arguments 包含工程像素坐标 x、y，支持可选的 pose 及 targetId。默认使用已应用修订，可同时指定 draftId 和 draftVersion 查询编辑版本。结果返回来源 revision、stateHash、实际姿态、sRGB 直通 rgba（0 至 1）和点选 drawingId，空白时为 null。指定 targetId 后额外返回该目标的对象遮罩因子 coverage，未启用时为 1。被剪贴的目标另返回基底标识 clipBaseId 和基底的局部覆盖率 clipCoverage。坐标使用画布左上原点，取像素中心时每轴加 0.5。

~~~sh
pnpm start -- layers prepare --workspace ./.local/workspace --project <project-id> --input layers.json --request-id <request-id>
pnpm start -- layers sample --workspace ./.local/workspace --project <project-id> --input point.json
~~~

CLI 输入文件使用对应 SDK 的输入对象，projectId、requestId 由命令行提供。以下示例将纸舟的水纹移到帆面上方。sail 和 ripples 是工程里的绘画，取自同一份 project.model。

~~~ts
const { model, storageGeneration, revision, stateHash } = project;
const prepared = await client.execute(layersPrepareRequest({
  requestId: crypto.randomUUID(), projectId: model.projectId,
  draftId: crypto.randomUUID(), editorId: "layers",
  expectedStorageGeneration: storageGeneration, expectedDraftVersion: 0,
  baseRevision: revision, baseStateHash: stateHash,
  edits: [
    { op: "move", ids: [ripples.id], parentId: sail.parentId ?? null },
    { op: "setLayer", id: ripples.id, y: 80 },
    { op: "setObjectMask", id: ripples.id,
      mask: { combineMode: "intersect", inputs: [{ sourceId: sail.id }] } },
  ],
}));
~~~

来源缺失、循环或非法分组会拒绝整批准备，返回错误对象，依赖问题给出 chain。修复输入后换用新请求。比较时先按目标及来源标识对齐，反相、启停和作用范围可独立选择，调序、双方将同一新来源插入不同相对位置，或合并会清空来源列表时，比较整份列表。每个目标可以有多个来源选择，草稿容量按实际变更项计算。应用前复验最终引用和层级。配方计划的可选 maskTargets 列出受工位影响的 targetId 和 sourceIds。

<a id="geometry-commands"></a>

### 几何准备与姿态预览

命令版本为 `1.0.0`。[SDK](../../packages/sdk/src/geometry.ts) 提供 geometryPrepareRequest 和 poseRequest，MCP 使用同名命令及注册表中的输入 Schema。Studio 在本地预览后按[工程编辑入口](#project-editing-entry)保存完整前缀，几何准备命令则把保存和生成候选放在同一事务中。

| 命令 | 输入和结果 |
| --- | --- |
| `riloom.authoring.geometry.prepare` | projectId、expectedStorageGeneration、expectedDraftVersion 放入请求封套。arguments 包含 draftId、editorId、baseRevision、baseStateHash、edits。首次准备使用版本 0。继续编辑时沿用相同来源、编辑者、草稿标识和当前草稿版本。成功返回 draft、candidate、preview，模型修订保持 |
| `riloom.evaluate.pose` | arguments 可提供 pose，按参数 ID 指定预览值。缺省读取当前工程，同时指定 draftId 和 draftVersion 则读取固定版本的草稿。返回来源 revision、stateHash 和 geometry，内含算法身份、解析后的 pose、控制以及每个网格的世界顶点、UV、连接、透明度和层号 |

edits 的操作按输入顺序执行，前一步的结果是下一步的来源。一个草稿最多容纳 256 项更改，已有编辑和格式升级计入上限。请求重投使用原 requestId，改变编辑内容后使用新标识。应用时将 candidateId 和 draftId 发给 `riloom.project.apply`，同时核对候选对应的工程修订、状态身份、存储世代和草稿版本。

| op | 制作输入 |
| --- | --- |
| grid | drawItemId、meshId、columns、rows。行列按顶点数计算，各至少 2 |
| contour | drawItemId、meshId、outline、spacing、pinBoundary。outline 按素材画框内的像素坐标沿一圈边界排列，spacing 为目标最长边的像素数，pinBoundary 指定是否固定生成的边界顶点 |
| pin | meshId、vertices、fixed。用顶点序号列表固定或解除局部保护 |
| replaceMesh、replaceController | mesh 或 controller 完整值，用于创建或修改。保留对象标识及绘画关系 |
| moveHandle | id、target、从零开始的 index、world 二元组及 pose。target 选 vertices、nodes、translation 或 pivot。可用 keyIndex 写入选中键位，用 attachments 消除 Warp 反算歧义 |
| setKeyform | id、target、keyform，传 null 移除这一属性的关键形。坐标、稀疏连接和支持域按[关键形算法](authoring-and-evaluation.md#deformation-algorithms)校验 |
| captureKey | id、target、pose、keyId。在预览姿态插入键位。规则模式补齐新增坐标涉及的全部组合，稀疏模式使用 keyId 标识新点并拆分关联单纯形 |
| reparent | id、parent，传 null 解除绑定。可附 preserve，提供 pose 和可选 attachments，要求受影响顶点保持所选姿态 |
| remesh | meshId、sources、triangles、可选 preservationMode。每项来源为 vertex 序号或 triangle 序号与 weights 三元组。默认 exact，只有 sampled 接收且要求 sampling，包含 poses 及可选 steps、positionTolerance、uvTolerance |
| remove | id。仍有子对象时先处理父控制关系 |

CLI 使用 `geometry prepare --project <工程标识> --input <输入路径> --request-id <请求标识>`。JSON 输入包含上述 arguments 各字段和 expectedStorageGeneration、expectedDraftVersion。使用 `geometry pose --project <工程标识>` 查看当前世界顶点，或用 `--input` 指定包含 pose、draftId 和 draftVersion 的 JSON 对象。各命令均提供 `--workspace`，可加 `--json` 读取机器回执。下面的 SDK 示例从已经读到的 ProjectState 和选中绘画开始。

~~~ts
const { model, revision, stateHash, storageGeneration } = state;
const request = geometryPrepareRequest({
  requestId: crypto.randomUUID(),
  projectId: model.projectId,
  expectedStorageGeneration: storageGeneration,
  expectedDraftVersion: 0,
  draftId: crypto.randomUUID(),
  editorId: "model-editor",
  baseRevision: revision,
  baseStateHash: stateHash,
  edits: [{
    op: "grid",
    drawItemId: drawing.id,
    meshId: crypto.randomUUID(),
    columns: 3,
    rows: 3,
  }],
});
const prepared = await client.execute(request);
~~~

几何检查失败时事务不发布新草稿或候选，失败回执的 result.changes 为空。查看 error.details 中的对象、面片、祖先控制或最大误差。精确证明失败后可调整输入，或明确选定采样范围与容差后再准备。应用冲突保留已准备的草稿。重新取得工程状态，核对相关对象后在新基线上准备。

<a id="opening-commands"></a>

### 衣口分层与动态遮挡

[衣口命令](../../packages/contracts/src/opening.ts)使用命令版本 1.0.0、工程作用域和当前 expectedStorageGeneration。CLI 使用 `opening prepare|review|apply|discard --project <id> --input <file> --request-id <id>`。所有命令均传入 `--workspace`。文件为平铺的 JSON 对象，包含存储世代、对应前提和下表的业务参数，projectId 和 requestId 由命令行提供。读取使用 `opening get --project <id> --draft <draftId>`。

| 命令 | 参数及结果 |
| --- | --- |
| `riloom.authoring.opening.prepare` | editorId、sourceRevision、sourceStateHash 和 recipe。返回 draft、candidate、backImageRef、frontImageRef 及 sourceChanges。两个 PNG 可按引用分段读取。相同请求重投返回原候选 |
| `riloom.project.getDraft` | draftId。衣口草稿返回 base、draft、candidate 与相对当前工程的 sourceChanges。draft.opening 含配方、分层计数和 check.samples |
| `riloom.evaluate.pose` | draftId、draftVersion 和 pose。读指定草稿的世界顶点、UV、控制及层号 |
| `riloom.authoring.opening.review` | draftId、candidateId 和 visualReview，封套传 expectedDraftVersion。可选 unreviewed、accepted、needs-revision。返回更新后的草稿与候选版本，工程修订不变 |
| `riloom.project.apply` | draftId、candidateId，封套传最新 expectedDraftVersion、来源 expectedRevision 与 expectedStateHash。一次应用整个候选 |
| `riloom.project.discardDraft` | draftId 和封套的 expectedDraftVersion，终结所选草稿。已应用的分层通过工程撤销恢复 |

[SDK 助手](../../packages/sdk/src/opening.ts)构造同一请求。以下示例的 state 来自 project.get，fabric 和 body 是同一修订中的两幅绘画，衣料画框宽 48、高 32。切线沿 X 轴前进，前沿取切线下方。

```ts
const scope = {
  projectId: state.model.projectId,
  expectedStorageGeneration: state.storageGeneration,
};
const prepared = await client.execute(openingPrepareRequest({
  ...scope, requestId: crypto.randomUUID(), editorId: "tailor",
  sourceRevision: state.revision, sourceStateHash: state.stateHash,
  recipe: {
    fabricId: fabric.id, bodyId: body.id,
    backOrder: body.drawOrder - 1, frontOrder: body.drawOrder + 1,
    cut: {
      axis: "x", front: "positive",
      points: [{x: 0, y: 14}, {x: 24, y: 18}, {x: 48, y: 14}],
    },
  },
}));
```

recipe 可加 frontProtection 和 backProtection，每项为多边形顶点数组。共同遵循[纹素归属与采样规则](authoring-and-evaluation.md#opening-sampling)。联合运动可传 `sampling: {poses: [{turn: 0, lift: 0}, {turn: 18, lift: 1}], steps: 2, tolerance: 0.25, maxSamples: 256, landmarks: [{kind: "defect", at: 0.3}]}`。参数键使用工程中的 ID。landmarks.kind 可选 defect、extremum 和 step。steps 默认为 1，未设 tolerance 时保留固定采样，maxSamples 默认和上限均为 4096。

check.samples 按后沿、中间绘画、前沿的顺序给出 orders、sequence 和 visible。sequence 是三者在隔离组合成中的相对序号。visible 记录绘画和各级组的显隐与透明度开关。穿层时诊断含对象、轨迹位置、pose、层号与次序。采样不完整时 complete 为 false，uncovered 列出未覆盖的位置，超出可展开容量时另给 uncoveredRange。requiredAtLeast 表示目前可以确定的样本数下界。必检时刻碰撞时应在诊断区间增加轨迹锚点。显式参数不存在或越界时拒绝准备。失败的准备不产生可应用的变更。

确认视觉结果时，向 openingReviewRequest 传入 scope、独立 requestId、draftId、candidateId、expectedDraftVersion 和 visualReview。应用时使用 openingApplyRequest，传入相同目标、新请求身份、评审后的草稿版本、expectedRevision 和 expectedStateHash。应用后，前后沿可分别成为下一工位的输入。

重新准备使用当前来源修订和状态身份，以 `reuse: {draftId, draftVersion}` 代替 recipe。依赖变化时返回 REVISION_CONFLICT 和 sourceChanges。当前轨迹参数和必须保留的原分层轨迹参数分别检查，check.replayAxes 列出复验所需参数。调整已应用的配对分层时，复制原 recipe 并加 `repair: {draftId, backId}`，保留原 fabricId 和 bodyId。服务复用两侧当前对象，重新切分完整衣料，沿 check.ranges 中保留的原轨迹复验当前关键形与原有姿态。在新增检查之外重放的样本带 replay 标记。以上两条路径均创建独立候选，视觉评审从 unreviewed 开始。

<a id="recipe-commands"></a>

### 工位配方与多部件批次

Studio、MCP、CLI 和 SDK 使用同一组 1.0.0 命令。下表中的动作名加在 `riloom.authoring.recipe.` 后。CLI 采用 `recipe <动作>`，指定 --workspace，工程级动作另传 --project。个人配方可供工作区内的其他工程复用。

| 动作 | SDK 构造函数 | 作用域及输入 | 结果 |
| --- | --- | --- | --- |
| stations | recipeStationsRequest | 工作区，可传 protocolVersion 为 `riloom.station/1` | 插件身份、许可、协议、资源上限、工位版本、输入输出 Schema 和所需对象 |
| list | recipeListRequest | 工作区，可传 limit、cursor | 个人配方摘要与各自的 recordVersion |
| get | recipeGetRequest | 工作区，recipeId | recipe、recordVersion |
| save | recipeSaveRequest | 工作区，recipe、expectedVersion | 保存后的定义和版本。新建传 0，更新传所读版本 |
| delete | recipeDeleteRequest | 工作区，recipeId、expectedVersion | 删除后的记录版本与集合版本 |
| plan | recipePlanRequest | 工程，指定配方版本、实际绑定和工程前提 | source、plan，含部件操作顺序、disabled、skipped、minimumVertices、samples 和 sharedControls |
| run | recipeRunRequest | 工程，与 plan 相同，使用新 requestId | accepted 回执含 jobId、jobVersion 和初始 job |
| preview | recipePreviewRequest | 工程，jobId、stepId | 成功批次执行到指定步骤后的 model、progress 和 sourceRevision，供试调与检查 |
| runs | recipeRunsRequest | 工程，可传 limit、cursor | 批次状态、配方版本、基线修订、完成步数、总步数和结果引用 |

[配方](../../packages/contracts/src/recipe.ts)使用 `riloom.recipe/1`，步骤声明工位名、精确版本、唯一 id、enabled 和 dependsOn。parts 省略时处理所有部件，提供时仅处理指定部件。前置关系决定顺序，独立步骤按配方顺序处理。条件 when 只允许 always、with-mesh、without-mesh，按执行到该步时的网格状态判定。停用和条件跳过只影响该步，后续步骤仍要满足各自的对象前提。没有可执行操作时返回 INVALID_INPUT。版本不兼容时返回 UNSUPPORTED_VERSION。每个工位的参数见[内建工位](authoring-and-evaluation.md#recipe-stations)。

plan 和 run 需要 recipeId、recipeVersion、editorId、bindings，以及封套中的 expectedStorageGeneration、expectedRevision 和 expectedStateHash。每个绑定指定 partId、drawingId，可选 parameterId 和 parentId。配方的 source.projectId 指定默认来源工程。分批重绑时，source.bindings 中尚未重绑的条目可带单独的 projectId，标明该条目仍属于哪个工程。同一工程内的绘画只能绑定一个部件，跨工程同名或同标识均不视为已确认。plan 和 run 的 bindings 只接受当前工程的完整绑定，不传单条 projectId，重名对象由制作者消歧。保存配方和创建批次分别校验版本。若预检后工程或配方变化，重新读取并核对来源。

以下 SDK 示例假定 client 已连接，project 是已应用两幅绘画的 ProjectState，drawingIds 是这两幅绘画的标识。已有配方可从 get 读取并直接复用返回的 recordVersion。

~~~ts
import {
  defaultRecipeBudget, recipeProtocol, stationVersion, recipeSaveRequest,
  recipePlanRequest, recipeRunRequest, waitForRecipeJob, type StationRecipe,
} from "@riloom/sdk";

const parts = drawingIds.map((drawingId, i) => ({
  id: "part" + i,
  label: project.model.drawItems!.find(d => d.id === drawingId)!.name,
  pivot: [0.5, 1] as [number, number],
  gain: i === 0 ? 1 : 0.5,
}));
const step = (id: string, ...dependsOn: string[]) =>
  ({ id, version: stationVersion, enabled: true, dependsOn });
const recipe: StationRecipe = {
  protocolVersion: recipeProtocol, id: crypto.randomUUID(),
  name: "部件摆动", driverName: "风", parts, budget: defaultRecipeBudget,
  steps: [
    { ...step("grid"), station: "mesh.grid", columns: 3, rows: 3, when: "without-mesh" },
    { ...step("pivot", "grid"), station: "control.rotate" },
    { ...step("swing", "pivot"), station: "key.swing", degrees: 12 },
    { ...step("inspect", "swing"), station: "check.pose", samples: 9, rejectFold: true },
  ],
};
const saved = await client.execute(recipeSaveRequest({
  workspaceId: client.workspaceId, requestId: crypto.randomUUID(), recipe, expectedVersion: 0,
}));
if (saved.error) throw new Error(saved.error.message);
const input = {
  projectId: project.model.projectId, expectedRevision: project.revision,
  expectedStorageGeneration: project.storageGeneration, expectedStateHash: project.stateHash,
  editorId: "maker", recipeId: recipe.id, recipeVersion: Number(saved.result.recordVersion),
  bindings: parts.map((p, i) => ({ partId: p.id, drawingId: drawingIds[i]! })),
};
const plan = await client.execute(recipePlanRequest({ ...input, requestId: crypto.randomUUID() }));
if (plan.error) throw new Error(plan.error.message);
const run = recipeRunRequest({ ...input, requestId: crypto.randomUUID() });
const receipt = await client.execute(run);
if (receipt.error) throw new Error(receipt.error.message);
const batch = await waitForRecipeJob(client, input.projectId, String(receipt.result.jobId));
~~~

CLI 的 --input 接收与 [SDK 构造函数](../../packages/sdk/src/recipe.ts)相同的扁平 JSON，支持文件或标准输入 `-`。工作区和工程标识来自对应选项。get、delete、plan 和 run 可用 --recipe 传入 recipeId，save 使用 recipe.id。--request-id 用于指定请求身份。请求结果不明时用原 requestId 及完全相同的输入核对。下例的标准输入分别提供保存参数与运行参数。

~~~sh
pnpm start -- recipe stations --workspace ./.local/workspace --json
pnpm start -- recipe save --workspace ./.local/workspace --input - --json
pnpm start -- recipe run --workspace ./.local/workspace --project <project-id> --input - --wait --json
pnpm start -- recipe runs --workspace ./.local/workspace --project <project-id> --json
pnpm start -- recipe preview --workspace ./.local/workspace --project <project-id> --job <job-id> --step <step-id> --json
pnpm start -- job get --workspace ./.local/workspace --project <project-id> --job <job-id> --json
~~~

每份配方最多 32 个部件和 32 个步骤。默认预算为 256 项部件操作、65,536 个网格顶点、1,024 次采样、120,000 毫秒。可分别用 maxOperations、maxVertices、maxSamples 和 timeoutMs 调整，上限为 256、131,072、4,096 和 600,000。计划先按已有网格、规则网格和轮廓最少顶点数核对下界，执行时核对实际顶点数。最终变更仍受单份草稿 256 项限制。超出预算返回 RESOURCE_LIMIT。

通过 `riloom.job.get`、jobGetRequest 或 CLI 的 job get 取得 jobVersion。暂停、取消和恢复分别使用 `riloom.job.pause`、`riloom.job.cancel`、`riloom.job.resume`，传入 jobId，封套携带当前存储世代和 expectedJobVersion。SDK 使用 jobControlRequest，CLI 使用 job pause、job cancel、job resume 和 --job-version。暂停只适用于配方。过期版本返回 REVISION_CONFLICT，先查询再决定操作。waitForRecipeJob 与 --wait 在成功、失败、取消或暂停后返回，通过 job.status 区分。关闭客户端不取消批次。

批次使用 `riloom.batch/1`，原期限从受理起算，排队、暂停和重启期间继续计算。最多领取三次执行租约，最后一次运行不能再暂停。每次恢复保留完整步骤和使用过的预算，当前未完成步骤从头计算。已取消任务保持终态。重投原请求会取得当时的回执，调度以当前存储世代和实际任务状态为准。先前的暂停回执不能终止已经恢复的工作线程。控制请求确认后，Studio 重新读取当前批次及其结果，列表和详情按任务版本更新。失败记录指明步骤，部件或字段可定位时随诊断返回。调整设置后可新建批次。

成功制作后 job.result 给出 draftId、draftVersion、candidateId 和完整操作的 changesHash，沿用[候选对比与应用](#candidate-commands)。仅检查或全部绑定保持原状时返回 `{ unchanged: true }`。job.steps 保存逐部件结果，检查器以 CheckResult 提供范围和异常信息。应用服务按计划核对工位的 Candidate 变更及来源。布网不会附加其他父级，插入和改绑不得改变原网格表面，新增关键形不得改写其他属性。检查器不能提交模型修改。服务根据部件原图、轮廓与间距核对网格、UV 和固定点，按全部计划样本复验姿态范围、翻转和压平次数、首次异常以及遇错停止的判据。[存储与恢复](project-format.md#recipe-storage)说明个人配方、批次和备份的边界。

### 编辑操作族

ChangeSet 包含 add/remove/update 对象、replaceMesh、setKeyform、setCurve、setPhysics、setVariantGroup 和 reparent 等有类型操作。每个操作给对象 ID、字段前提和完整新值；重布网把顶点、UV、索引及关键形映射作为一个不可拆的变更组。删除先计算引用闭包；需要级联时在候选差异中列清。逆操作保存原值和前提，应用后验证全部引用与层级不变量。

## 4. 错误与取消

| 机器代码 | 语义 | 调用方动作 |
| --- | --- | --- |
| INVALID_INPUT | 输入不符合契约 | 修正具体字段 |
| PERMISSION_DENIED | 会话、作用域或当前服务/存储世代未获授权 | 按当前工作区和工程重新取得相应授权 |
| REVISION_CONFLICT | 工程、草稿、历史或任务前提与预期不符 | 保留当前输入，读取对应对象与差异后重新准备 |
| CURSOR_INVALIDATED | 列表集合或查询前提已变化 | 按当前集合版本从首页重建查询 |
| REQUEST_ID_REUSED | 原请求身份对应不同输入 | 核对调用逻辑，不覆盖原回执 |
| UNSUPPORTED_VERSION | 注册表不支持指定命令版本 | 查询支持的准确版本，重新准备请求 |
| UNSUPPORTED_FEATURE | 适配器不能表达指定能力 | 查看对象和具体特性，选择兼容处理 |
| RESOURCE_LIMIT | 当前预算不足以完整执行 | 调整预算或任务范围后创建新候选 |
| RESOURCE_BUSY | 素材处理名额已满，或资源删除结果正在核对 | 导入或草稿校验确认失败后，等空位释放并用新请求标识重试。删除结果未知时查询原维护操作，核对完成后重试访问 |
| RESOURCE_GONE | 旧引用指向已按计划回收的资源 | 重建可重建产物或重新导入对应素材 |
| TARGET_CHANGED | 外部目标绑定身份、控制世代或安装目录内容与预期不符 | 核对当前目标、控制归属或安装内容，重新绑定或准备安装计划 |
| TARGET_BUSY | 目标正在使用或安装文件被占用 | 释放占用后核对原操作及当前目标，准备后续请求 |
| EFFECT_UNRESOLVED | 外部效果或备份截止后的原操作需要核对 | 查询外部目标或原操作 |
| CANCELLED | 取消已生效，执行停止且自有资源已回收 | 查看已提交步骤、保留产物与外部效果 |
| DATA_CORRUPT | 存储完整性校验失败 | 进入只读恢复流程 |

UI 将这些信息转换为对象名称、具体原因和可执行动作，错误码、堆栈及文件路径保留在技术详情与受限日志。应用错误与 MCP/HTTP 传输错误分别表达。

取消受理回执表示取消意图已持久保存，实际停止状态按 jobId 查询。本地任务的最终发布与取消登记按所属数据库的事务提交顺序判定。最终发布事务核对取消世代，将结果引用、最终步骤结果及 succeeded 终态与该步骤产生的候选或工程编辑一起提交。

取消先提交时，最终发布被拒绝，任务停止并完成资源回收后进入 cancelled。最终发布先提交时，任务保持 succeeded，后到取消只返回已有终态。取消命令携带陈旧 expectedJobVersion 时按 REVISION_CONFLICT 处理，调用方读取当前任务。多步骤任务取消后保留此前已提交步骤的回执、产物和外部效果，只停止剩余步骤。

## 5. 持久任务与步骤

~~~mermaid
stateDiagram-v2
  [*] --> queued
  queued --> reconciling: 备份恢复且含外部步骤
  failed --> reconciling: 备份恢复且允许续作
  queued --> running
  running --> succeeded
  running --> failed
  running --> reconciling
  running --> cancelling
  queued --> paused: 配方暂停
  running --> pausing: 配方暂停
  pausing --> paused
  pausing --> cancelling
  paused --> queued: 显式恢复
  paused --> cancelled
  queued --> cancelled
  cancelling --> cancelled
  cancelling --> reconciling
  reconciling --> succeeded: 无取消意图且全部步骤成功
  reconciling --> queued: 显式恢复且效果与费用前提有效、无取消意图
  reconciling --> failed
  reconciling --> cancelled
  failed --> queued: 显式恢复且前提有效、无取消意图
~~~

任务记录 jobId、rootOperationId、输入身份、执行器语义版本、步骤 DAG、期限、预算、尝试次数、leaseEpoch、检查点及取消世代。步骤结果写入后发布检查点，禁止指针先于结果存在。

从 cancelling 进入 reconciling 的任务保留取消意图。核对原外部效果后进入 cancelled 或 failed，核对过程只补充实际结果。无取消意图的任务按实际步骤结果完成。仍有后续步骤时，在效果、费用及原执行前提有效后允许显式恢复。取消前已持久完成的任务返回原成功结果，恢复读取当前终态与取消世代。

- 无外部副作用的步骤可按固定输入和版本重算；输入相同且产物完整的成功步骤直接复用。
- 恢复者使用条件更新领取新 leaseEpoch，宿主接收结果时拒绝旧 epoch。租约超时与旧进程退出分别确认。
- 同存储服务中断后，执行中的外部步骤先进入 reconciling。固定原目标及 operationId 进行核对。备份恢复还需对含外部步骤的可恢复任务设置[恢复屏障](project-format.md#backup-recovery)，完成事实与授权核对后再允许显式恢复。
- 取消先持久记录并停止派发，再请求自有 Worker 退出；超过宽限期终止自有进程树。迟到结果可补充外部事实，不能重新启动已取消任务。
- 外部 API 没有去重或查询能力时，保留未决状态与具体核对入口，禁止自动重发具有重复副作用的动作。
- 任务恢复继承原期限、已用预算、在途费用预留与重试次数。指数退避有总上限，所有层的重试预算归任务调度器统一管理。
- 客户端断开不改变任务目标；用户的取消与恢复通过显式命令提交。

Worker 启动参数采用固定可执行文件和参数数组。stdout 为协议帧，stderr 为日志；大小、频率、超时及产物路径均受宿主管理。

## 6. 插件接口

<a id="plugin-results"></a>

插件按已协商的 capabilityKind 声明输入/输出 Schema。宿主按实际扩展点检查结果类型、来源和引用，文件产物另核对专属输出目录、内容身份与工程不变量。

| 扩展点 | 返回类型与宿主处理 |
| --- | --- |
| 导入器、制作工位 | Candidate，包含完整 ChangeSet、来源、素材和诊断，按候选事务应用 |
| 检查器 | CheckResult，包含判据、对象、姿态/时刻和诊断，可引用另行校验的修复候选，由应用服务登记检查项 |
| 导出器 | DeliveryResult，包含 profile、文件清单、产物引用及转换诊断，经交付校验登记 |
| 追踪源 | TrackingStream，连续提供已授权输入的参数帧，由运行求值消费 |

工程修订由候选的显式应用推进，检查与交付结果分别登记到所属元数据域，追踪流更新运行输入。

任务型插件取得本次只读输入引用和专属输出目录，返回对应类型的结果、可选产物及任务检查点，复用 Worker 的任务身份与退出契约。类型不符、坏引用或越界产物使本次能力调用失败，并给出具体字段诊断。

### 追踪流、背压与断连

流消息沿用长度前缀 JSON 分帧与 stdout/stderr 分离约定，单帧最多 1 MiB。流启动登记 sourceId、输入目录、时钟锚点、deliveryMode、maxPendingFrames、maxBackpressureMs 与 sampleTimeoutMs，宿主分配 streamId 与 controlEpoch。缓冲上限为正整数，两类超时为正数并使用宿主单调时钟。输入目录说明每个 inputId 的单位、范围和 continuous/discrete 类型。

每个 sample 包含 streamId、controlEpoch、sequence、time 和本次授权输入集合的完整 values。time 是相对本流单调时钟零点的非负有限秒数，并按接收序号单调不减，锚点将其对齐到模型时间。sequence 为从 1 开始的安全整数。宿主校验输入授权、Schema、有限数值、时间顺序和序号，启用已授权的录制配置时按实际消费顺序登记模型时间与参数帧。

- latest 模式用于全为 continuous 的输入集合，宿主将待消费帧合并为最新完整帧，并记录实际消费序号。接收序号严格递增，消费序号允许跨过已合并帧。
- ordered 模式按连续序号保留完整帧，适用于包含 discrete 输入的集合。队列达到容量时暂停继续读取并向源施加背压，等待达到 maxBackpressureMs 或本流资源预算耗尽时以 RESOURCE_LIMIT 停止该流，返回最后完整消费位置。
- 显式停止、协议错误、预算停止、进程退出、断连、采样超时或卸载时停止接收该流，释放其输入拥有权并重新求值当前有效贡献。停止与资源释放均可查询。
- 重连验证当前授权，建立新的 streamId、controlEpoch 与时钟锚点，接收完整首帧后接入求值。播放时钟重定位时重建输入世代与锚点。旧流迟到帧按世代拒绝，恢复轨迹使用记录的原消费顺序。

声明式配方仅支持有类型参数、显式 DAG、已注册工位、有限条件和预算；禁止 shell 字符串与动态 eval。代码插件首次安装展示来源、版本、可用权限与许可；工程文件中的插件名称只形成依赖请求。旧任务恢复固定执行器语义版本，相容性由明确迁移规则提供。
