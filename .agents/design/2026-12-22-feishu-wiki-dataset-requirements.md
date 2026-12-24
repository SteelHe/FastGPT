# 飞书知识库支持 Wiki 文档 / 表格（云盘 + 知识库）—— 需求分析

> 日期：2026-12-22（已按评审结论更新）
> 关联设计：[飞书知识库支持云盘 + Wiki 设计文档](./2026-12-22-feishu-wiki-dataset-design.md)
> 范围：`DatasetTypeEnum.feishu` 同时支持**云盘文件夹**与**飞书知识库（Wiki）**两种数据源；本期支持 **文档（docx）** 与 **电子表格（sheet）**；多维表格（bitable）与幻灯片（slides/PPT）作为未来扩展，不在本期实现。

## 1. 现状与基线

### 1.1 当前实现

- 适配器：`packages/service/core/dataset/apiDataset/feishuDataset/api.ts`
- 配置：`FeishuServerSchema`（`appId`、`appSecret`、`folderToken`，三者均必填）
- 入口表单：`projects/app/src/pageComponents/dataset/ApiDatasetForm.tsx`（仅手填三个字段，目录选择器被注释）
- 通用框架：`packages/service/core/dataset/apiDataset/{service,tree,syncPlan,utils}.ts` + `pro/admin/src/service/core/dataset/dataset/sync.ts`

当前行为：

| 环节 | 现状 |
| --- | --- |
| 列表 | `GET /open-apis/drive/v1/files?folder_token=...`，只保留 `folder` / `docx`，其余类型直接过滤 |
| 正文 | `GET /open-apis/docx/v1/documents/{token}/raw_content` + `GET .../documents/{token}` |
| 预览 | `POST /open-apis/drive/v1/metas/batch_query`，写死 `doc_type: 'docx'` |
| 详情 | 依次探测 `docx`、`folder`，用 970005 表示类型不匹配 |
| 鉴权 | 每个请求拦截器内重新换取 `tenant_access_token`，未缓存 |
| 树模型 | 远端节点只有 `file` / `folder`；带子文档的 `file` 会额外派生 `xxx#dir` 目录；同步遇到未知节点类型默认 fail-closed 抛错 |

### 1.2 通用模型已有的约束

- `apiFileId` 是远端资源身份，用于幂等匹配、父子关系、同步删除对账，**必须稳定且唯一**。
- `APIFileItemType` 仅允许 `file` / `folder`；`isKnownApiFileItem` 只认这两种。
- 导入路径对未知节点 `skip`，定时同步路径对未知节点 `throw`（防止远端树不完整导致误删）。
- 同步以「远端树里不存在的本地 `apiFileId`」作为删除候选；权限/限流/网络错误必须归类为失败而不是 `NOT_FOUND`。
- 更换配置根容器会导致旧根下全部集合成为删除候选（现有机制即如此）。

## 2. 目标与非目标

### 2.1 目标

1. 飞书数据源支持两种来源：**云盘文件夹（drive）** 与 **飞书知识库 Wiki（wiki）**。
2. 本期支持 **docx 文档** 与 **电子表格 sheet** 两种内容类型，**云盘与 Wiki 都支持**。
3. 正文读取、预览、详情、导入、定时同步、删除对账完整打通；docx 保持纯文本，sheet 转为 HTML 表格片段（含合并单元格），不改变现有训练/分块链路。
4. 保持存量飞书知识库配置与数据兼容，无需手工迁移。
5. 为多维表格（bitable）与幻灯片（slides）预留类型分派与配置扩展位，后续接入不改树模型与配置结构。
6. Wiki 中文档节点下挂子文档时，拆成「同名目录 + 正文」，复用 `apiDataset/tree.ts` 的 `hasChild` 文件节点逻辑，不修改通用树模型。

### 2.2 非目标（本期不做）

- 多维表格（bitable）、幻灯片（slides/PPT）：仅做类型过滤，不导入、不展示为可导入文档；未来扩展。
- 思维笔记（mindnote）、附件（file）、旧版文档（doc）正文解析。
- Wiki 外部权限（ACL）同步：`permissionSync` 仍仅支持 custom API。
- 写入/编辑飞书文档、实时事件订阅同步（沿用现有定时同步）。
- 图片/附件抽取与多模态解析（沿用 docx `raw_content` 纯文本能力）。
- 个人空间、我的文档库等非共享知识空间（可作为后续扩展）。
- sheet 单元格样式（加粗、颜色、链接等）的语义化 HTML 标签转换；本期只输出带合并结构的安全 HTML 表格，预留扩展位。

## 3. 飞书开放平台能力

### 3.1 云盘（drive）

- 列表：`GET /open-apis/drive/v1/files?folder_token=...&page_size=200&page_token=...`；返回 `type` 可为 `folder/docx/sheet/bitable/slides/mindnote/file/...`。
- 正文：docx 走 `docx/v1/documents/{token}/raw_content`；sheet 走 `sheets/v3/spreadsheets/{token}/sheets/query` + `sheets/v2/spreadsheets/{token}/values/{range}`。
- 预览/详情：`POST /open-apis/drive/v1/metas/batch_query`（需按真实 `doc_type` 查询，类型不匹配返回 970005）。
- **类型识别问题**：云盘下 `apiFileId` 只是 token，现有 `getFileContent({ apiFileId })` 无法直接知道是 docx 还是 sheet。通过 `drive/v1/metas/batch_query` 依次探测 `docx`、`sheet`（实例内缓存）解决，不依赖 collection metadata。

### 3.2 Wiki（知识库）

- 空间列表：`GET /open-apis/wiki/v2/spaces`（tenant_access_token 只能看到应用有权限访问的知识空间，应用须已加入空间），`page_size` 最大 50，频率限制 100 次/分钟，分页 `has_more/page_token`。用于 `wikiSpaceId` 留空时解析应用唯一可访问的空间。
- 子节点列表：`GET /open-apis/wiki/v2/spaces/{space_id}/nodes?parent_node_token=&page_size=&page_token=`
  - `page_size` 最大 **50**，分页标记 `page_token`。
  - 响应：`node_token`、`obj_token`、`obj_type`、`parent_node_token`、`node_type`（`origin` / `shortcut`）、`origin_node_token`、`has_child`、`title`、`obj_edit_time`、`obj_create_time`。
  - **权限过滤**：无权限节点会被过滤，可能出现 `items` 为空但 `has_more=true`，必须继续翻页并防止死循环。
  - 频率限制：**100 次/分钟**。
- 节点信息：`GET /open-apis/wiki/v2/spaces/get_node?token={node_token}`，返回 `space_id`、`obj_token`、`obj_type`（Wiki 正文接口需要 `obj_token`，不是 `node_token`）。
- 授权：应用需开启知识库相关 scope（查看知识空间节点列表、查看节点信息等），并且**必须被加入目标知识空间为成员/管理员，或成为节点协作者**；否则返回 `131006 permission denied`。`131005` 表示空间/节点不存在，`131006` 表示权限不足，两者都按失败处理；列表请求失败中止本轮同步，不删除本地集合。列表成功但节点缺失（如权限被回收）时与其他数据源一致按远端删除处理。
- 节点映射：
  - `obj_type` 为 `docx` / `sheet` 且有内容 → `file`（`has_child` 透传，带子节点时复用现有 `#dir` 派生目录）；
  - 纯目录节点（无内容对象、仅承载层级）→ `folder`（见 4.2 说明）；
  - `node_type=shortcut` → 以 `node_token` 为 `apiFileId`，通过 `get_node` 解析实际 `obj_token/obj_type`；
  - `bitable` / `slides` / `mindnote` / `file` / 旧版 `doc` 等不支持类型 → 本期过滤，不导入。

### 3.3 电子表格（sheet）读取

- 列工作表：`GET /open-apis/sheets/v3/spreadsheets/{obj_token}/sheets/query`，返回 `sheet_id`、`title`、`index`、是否隐藏、`grid_properties`、`merges`、`resource_type` 等；支持多工作表，按 `index` 排序全部处理（受工作表数量上限约束，见 4.3），只处理 `resource_type === 'sheet'` 的普通工作表，嵌入的多维表格等资源需跳过（实测用 `sheet_id` 调 values 会返回 90215）。
- 读值：`GET /open-apis/sheets/v2/spreadsheets/{obj_token}/values/{range}`（或 `values_batch_get`），按工作表/区间分批读取；合并区域只有左上角返回内容，其余从属格为 `null`，合并范围来自 `sheets/query` 的 `merges`（0 起始索引，起止端点均包含）。
- 限制与处理：单次响应约 10MB；需处理隐藏表、空尾行、公式/日期/数字格式、合并单元格（输出为 HTML 的 `rowspan/colspan`）；大表沿用系统 XLSX 解析配置的上限，超限时报错（见 4.3）。
- 未来扩展（bitable/slides）的接口可行性已在上一版分析中记录：bitable 走 `bitable/v1/apps/{token}/tables` + `fields` + `records/search`；slides 官方暂无读取/导出接口，扩展前需单独验证。

## 4. 功能需求

### 4.1 数据源配置与兼容

1. `FeishuServerSchema` 调整：
   - 新增 `sourceType?: 'drive' | 'wiki'`：数据源类型，**缺省按 `'drive'` 解释**，兼容存量记录。
   - `folderToken`（云盘）与新增的 **`wikiSpaceId`（知识库）分开配置**，不合并：
     - `sourceType='drive'`：`folderToken` 必填，填云盘文件夹 token；
     - `sourceType='wiki'`：`wikiSpaceId` 选填，填知识空间 ID（`space_id`，如 `6946843325487906839`）；留空时自动调用空间列表接口解析应用可访问的唯一空间（0 个或多个时报错提示，不自动挑选）。
   - 校验：`drive`（含 `sourceType` 缺省）时 `folderToken` 必填；`wiki` 时 `wikiSpaceId` 选填；`sourceType` 仅允许 `drive | wiki`。
   - **存量兼容**：存量记录没有 `sourceType`，按 `drive` 解释且已有 `folderToken`，无需迁移，不做字段归一化。
2. 同步更新 `filterApiDatasetServerPublicData` 白名单，输出 `sourceType/folderToken/wikiSpaceId`，避免新字段在详情接口被丢弃后保存时被覆盖。
3. 同步更新 `packages/global/core/dataset/type.ts` 及 OpenAPI 相关 schema。
4. 前端 `ApiDatasetForm`：
   - 增加「云盘 / 知识库」数据源切换；
   - 云盘模式：`folderToken` 必填（文件夹 token）；
   - 知识库模式：`wikiSpaceId` 选填（知识空间 ID，留空自动解析应用唯一可访问空间）；
   - 明确提示支持类型（docx、sheet）与所需应用权限。
5. **已导入过集合的飞书知识库，禁止直接切换 `sourceType` 或切换到不兼容的根容器**（否则同步会按远端缺失删除全部旧集合）；需要换源时引导新建知识库或二次确认清空。
6. 更新飞书知识库使用文档：云盘/知识库两种模式、Wiki 授权步骤（将应用加入知识空间/节点协作者）、所需 scope 列表、支持与暂不支持类型说明。

### 4.2 列表与树

1. `listFiles` 按 `sourceType` 分流：
   - `drive`：`/drive/v1/files`，类型过滤由 `folder/docx` 扩展为 `folder/docx/sheet`（**云盘同步同步扩展**）；`bitable/slides` 等仍过滤。
   - `wiki`：`/wiki/v2/spaces/{space_id}/nodes`，`space_id` 取 `wikiSpaceId`；留空时先调用 `/wiki/v2/spaces` 列出应用可访问空间，恰好 1 个则使用该空间，0 个或多个报错提示（不自动挑选）；`parent_node_token = parentId`，`page_size=50`，循环 `has_more/page_token`；根节点时 `parent_node_token` 为空。
2. 统一输出 `APIFileItemType`：`id/rawId = node_token`（云盘为 token），`parentId` 为远端父级，`type` 按 3.2 映射，**`hasChild` 必须透传**（docx/sheet 的 `has_child=true` 也要返回 `type:'file', hasChild:true`，不能只按 folder 判断），时间取 `obj_edit_time/obj_create_time`（字符串秒级时间戳转 Date）。
3. **不支持类型过滤**：导入与定时同步必须采用一致口径，避免同步 fail-closed 抛错。
   - 叶子节点（bitable/slides/mindnote/file 等）直接不返回；
   - 带子节点的未支持类型节点：本期映射为 `folder`（仅承载层级、不产生正文），保证其子树可继续遍历；未来支持该类型时需兼容这类历史目录记录（参考现有钉钉旧目录迁移机制处理类型升级）。
4. 快捷方式（shortcut）需要解析到真实对象；同一对象通过多个节点出现时按节点各自导入（`node_token` 唯一），是否存在重复内容在文档中说明。
5. **纯目录节点**：指 Wiki 中不挂载任何文档对象、仅用于分组层级的节点。展示上作为 `folder` 出现在目录树中，仅用于承载子节点；不生成正文集合、不参与训练、不作为可导入文件计数。若真实租户中不存在此类节点（所有节点都带 `obj_type`），则该规则不触发，P0 验证时确认即可。
6. **文档下挂子文档的层级**：Wiki 节点 `obj_type ∈ docx/sheet` 且 `has_child=true` 时，FastGPT 展示为「同名目录 + 正文」两层：同名目录用通用 `apiDataset/tree.ts` 的 `toApiFileDirId(node_token,'file') = node_token#dir` 生成，正文记录 `apiFileId=node_token` 挂在同名目录内，子节点也挂在同名目录下。现有飞书适配器的 `listFiles`/`getFileDetail` 把 `hasChild` 写死为 `folder`，需按 Wiki `has_child` 透传；通用树、同步、删除保护、前端导入树不改（钉钉/语雀同款模型）。派生目录 id 不传给飞书接口，子级列表用 `parentId=node_token` 作为 `parent_node_token`。

### 4.3 正文读取

- 类型分派：
  - Wiki：通过 `get_node(node_token)` 解析 `obj_token/obj_type`（请求内缓存）；
  - 云盘：通过 `drive/v1/metas/batch_query` 依次探测 `docx`、`sheet`（实例内缓存），不依赖 collection metadata。
- 正文输出保持现有 `{ title, rawText }` 返回结构，不改变训练与分块链路：
  - docx：保持 `raw_content` 纯文本（标题取 `documents/{id}`）；
  - sheet：支持多工作表，每张 `resource_type === 'sheet'` 工作表输出 HTML 片段 `<section data-sheet-id="..."><h2>工作表标题</h2><table><tbody><tr><td>...</td></tr></tbody></table></section>`，按 `index` 排序、多个工作表以 `\n` 分隔；单元格文本做 HTML 转义、换行转 `<br/>`；隐藏表照常读取、空表跳过；只处理 `resource_type === 'sheet'` 的工作表。
  - 合并单元格：使用 `sheets/query` 返回的 `merges` 转为 `rowspan/colspan`，从属格不输出（不再输出重复空单元格），合并区域裁剪到读取范围内；纵向合并如 O1 目标 3 行（`rowspan=3`）、横向合并如 A1:H1（`colspan=8`）能正确还原。
- **表格样式容错（系统需求）**：表格支持各种样式的读取，不能报错，但只保证无特殊格式（纯文本、数字）单元格内容的准确性。单元格一律按文本容错转换后转义输出，不输出原始 HTML；未知结构降级为空并告警。实现约束见设计文档 5.5 节。
- **表格结构上限复用系统 XLSX 解析配置**（`getSystemInstanceConfig().performance.parse`，管理页面可调，与本地 Excel 文件解析共用）：
  - 单表行数上限 `xlsxMaxRows`、列数上限 `xlsxMaxColumns`；
  - 整个表格单元格总数上限 `xlsxMaxCells`（各工作表行 × 列之和）；
  - 整个表格合并单元格总面积上限 `xlsxMaxMergedCells`；
  - 任一超限时抛出英文错误、整个表格读取失败（不做截断），由现有单集合失败流程处理；只统计普通工作表，越界或非法合并区域不计入。
- 空内容文档：需明确是否创建集合与训练处理，避免产生永远失败的任务（建议空表不创建正文集合或创建后标记空内容，实现前确认）。

### 4.4 详情、预览、路径

1. `getFileDetail`：
   - 云盘：类型探测从 `docx/folder` 扩展为 `docx/sheet/folder`（注意 970005 类型不匹配语义，避免误判删除）；
   - Wiki：`get_node(token=apiFileId)` 解析 `obj_type`，返回真实 `parentId`（`parent_node_token`）与时间，`hasChild` 取 `Boolean(node.has_child)`（与列表口径一致）。
2. `getFilePreviewUrl`：
   - 云盘：按实际 `doc_type`（docx/sheet）调 `metas/batch_query`；
   - Wiki：先解析 `obj_token/obj_type` 再取链接，或直接拼接租户 Wiki 链接；需确认私有化/自定义域名下 `metas` 可用性。
3. `getFileRawId` 保持返回原始 `apiFileId`。

### 4.5 同步与错误语义

1. `pro/admin` 定时同步复用通用树/差量逻辑；适配器扩展后应自动支持重命名、移动、删除；需回归验证。
2. 补充飞书错误码分类（编码前按官方错误码表核对）：
   - Wiki：`131005` 节点/空间不存在 → `NOT_FOUND`（仅明确资源不存在场景）；`131006` 权限不足 → `UNAUTHORIZED`；`131007` 内部错误 → `SERVER_ERROR`；
   - sheets：`1310213` 权限 / `1310214` 不存在，`1310249` 已删除（需确认是否可作删除依据，默认按失败处理）；
   - 通用：token 过期 `99991663`、限流 `99991400` 等映射为可重试/鉴权错误。
3. 删除语义与其他数据源一致：列表请求成功但本地集合节点缺失时按删除处理（含权限被回收、节点在同步期间被移动）；列表请求失败（权限、限流重试后仍失败、网络错误）或分页异常时中止本轮，不删除本地集合。`wikiSpaceId` 留空且解析到 0 个或多个空间、或空间列表请求失败，同样按列表失败中止本轮。
4. 节点类型变化（file ↔ folder）沿用现有冲突报错；同一节点 `obj_type` 变化（如 docx → sheet）通过动态解析正文兼容。
5. 限流与性能：
   - 当前每个 HTTP 请求都会重新换取 `tenant_access_token`，多类型正文会放大请求数，建议在适配器实例内缓存 token（按过期时间提前刷新）；
   - Wiki 节点列表和空间列表均为 100 次/分钟、每页最多 50 条，大空间（数千节点）全量拉树可能超时/触发限流，需要退避重试（429）并评估最大节点数；
   - sheet 读取按区间分批，结构上限沿用系统 XLSX 解析配置。

## 5. 代码影响清单

| 位置 | 改动 |
| --- | --- |
| `packages/global/core/dataset/apiDataset/type.ts` | `FeishuServerSchema` 新增 `sourceType`、`wikiSpaceId`；`folderToken` 云盘必填、`wikiSpaceId` Wiki 选填 |
| `packages/global/core/dataset/apiDataset/utils.ts` | `filterApiDatasetServerPublicData` 白名单输出 `sourceType/folderToken/wikiSpaceId` |
| `packages/global/core/dataset/type.ts` / `openapi/` | 数据集创建/更新/详情 schema 同步 |
| `packages/service/core/dataset/apiDataset/feishuDataset/api.ts` | 对外组合根 `useFeishuDatasetRequest`（保持 provider 契约，并合并配置解析与系统解析上限读取）；内部按设计 5.8 拆为 `client/FeishuClient.ts`、`client/feishuError.ts`、`sources/FeishuSource.ts`（抽象基类，统一 `getFileContent` 分派）、`sources/FeishuDriveSource.ts`、`sources/FeishuWikiSource.ts`（含空间解析）、`content/docx.ts`、`content/sheet.ts` |
| `packages/service/core/dataset/apiDataset/feishuDataset/sources/*` | 新增：云盘/Wiki 列表、Wiki 空间解析、节点解析（docx/sheet 透传 `hasChild`、带子文档文档节点映射）、详情/预览、类型探测、实例内缓存 |
| `packages/service/core/dataset/apiDataset/feishuDataset/content/*` | 新增 `docx.ts` 与 `sheet.ts`（一格式一文件）：读值、结构上限检查（复用系统 XLSX 解析配置）、合并单元格处理、HTML 表格输出、单元格样式容错；纯函数同文件导出 |
| `packages/service/core/dataset/apiDataset/utils.ts` | `resolveApiDatasetProvider` 的 `basePath` 按 `sourceType` 取 `folderToken`（Wiki 为空） |
| `packages/service/core/dataset/apiDataset/{service,tree,syncPlan}.ts` | 无改动；复用 `hasChild` 文件节点逻辑（同名派生目录 + 正文），回归验证 |
| `packages/service/env.ts` | 无改动（不新增飞书表格上限环境变量，复用系统实例配置） |
| `pro/admin/src/service/core/dataset/dataset/sync.ts` | 无改动，回归验证 |
| `projects/app/src/pageComponents/dataset/ApiDatasetForm.tsx` | 数据源切换、`folderToken/wikiSpaceId` 表单与校验、提示 |
| `packages/web/i18n/*/dataset.json` | 新增文案（`LocaleList` 全部 6 种语言） |
| `document/content/guide/dataset/third-party/lark_dataset*.mdx` | 权限、配置、支持类型说明 |
| `packages/service/test/core/dataset/apiDataset/feishuDataset/api.test.ts` 等 | 单测与真实飞书集成测试 |

## 6. 验收场景

典型场景：用户在飞书知识空间建立「产品资料」目录，包含 docx 文档、电子表格及子目录；同时在云盘文件夹中放置 docx 与电子表格；在 FastGPT 分别配置云盘与 Wiki 两种飞书知识库。

- 云盘与 Wiki 导入后目录层级与飞书一致，docx 与 sheet 均生成集合并可训练成功；
- Wiki 中文档节点下挂子文档时，本地显示为「同名目录 + 正文 + 子节点」，正文可训练；文档删除时同名目录一并清理；
- 能检索到电子表格中的单元格文本；sheet 正文为 HTML 表格片段，多工作表按 `index` 顺序输出；合并单元格（横向/纵向）通过 `rowspan/colspan` 正确还原，从属格不重复输出；任一工作表行数/列数、整个表格单元格总数或合并面积超过系统 XLSX 解析配置时读取报错；
- 修改标题/移动节点/删除节点后，定时同步能正确重命名、移动、删除本地集合；
- 回收应用对某节点的权限后触发同步：对应本地集合被删除，其余集合不受影响；
- Wiki 知识库不填 `wikiSpaceId` 且应用仅加入一个空间时可正常导入；应用加入多个空间且未填写时报错提示填写；
- 含特殊样式（公式、日期、合并单元格、链接等）的电子表格读取成功不报错，无特殊格式的单元格内容准确；
- 存量云盘 docx 知识库升级后配置可读、列表/导入/同步/预览行为兼容；云盘下新增的 sheet 可按整库/目录同步规则导入；
- Wiki 中的 bitable/slides/mindnote 等暂不支持节点不导致导入或同步失败，其下子节点（若存在）层级仍可保持。

单测重点：配置条件必填（云盘必填 `folderToken`、Wiki 可省略 `wikiSpaceId`）、Wiki 空间自动解析（0/1/多空间）、Wiki 分页（含空 items + has_more）、节点类型映射与过滤、`hasChild` 透传与派生目录映射（复用通用树单测）、shortcut 解析、sheet 转 HTML（合并单元格 `rowspan/colspan`、转义、结构上限超限报错）、样式容错、错误码分类（权限 vs 不存在）、详情/预览、云盘 docx/sheet 类型分派。真实飞书集成测试通过环境变量指定测试应用与已有文件夹/空间，测试创建临时资源、结束时清理，并覆盖合并单元格与带子文档节点。

## 7. 建议分期

1. **P0 技术验证（编码前）**：在目标飞书租户验证 Wiki 授权与 `get_node`、空间列表接口在应用加入 0/1/多个空间时的返回、目录节点/快捷方式及带子文档文档节点语义、sheet 大表读取与隐藏表及合并单元格/特殊样式表现。
2. **P1 核心交付**：配置与兼容层（`sourceType/folderToken/wikiSpaceId`）+ 云盘/Wiki 浏览、导入、同步（含文档下挂子文档的派生目录层级）+ docx/sheet 正文（sheet 为 HTML 表格片段）与预览 + 错误处理与限流 + 环境变量上限 + 文档与测试（含真实飞书集成测试）。
3. **P2 未来扩展**：bitable、slides（slides 需先解决官方无读取接口的问题）、其他类型；沿用本期预留的类型分派与未支持类型目录升级机制。

## 8. 已确认结论

1. 本期仅支持 docx 与电子表格；多维表格、PPT 作为未来扩展。
2. 云盘与 Wiki 配置字段分开：`sourceType` 区分类型，云盘 `folderToken` 必填，知识库 `wikiSpaceId` 选填（留空自动解析应用唯一可访问空间）。
3. 云盘同步同步扩展支持 sheet。
4. 表格结构上限复用系统 XLSX 解析配置（行数、列数、单元格总数、合并单元格总面积），超限时报错，不做截断。
5. 正文格式：docx 保持 `raw_content` 纯文本；sheet 输出 HTML 表格片段（含合并单元格 `rowspan/colspan`），`rawText` 仍为字符串，不改变现有训练/分块链路。
6. 权限同步不在本期范围。
7. 删除行为与其他数据源一致：Wiki 无权限节点被列表过滤后按远端缺失删除；列表失败或分页异常中止本轮，不删除。
8. 表格读取不得因单元格样式报错，只保证无特殊格式（纯文本、数字）单元格内容准确；单元格内容安全转义，不输出原始 HTML。
9. 新增真实飞书集成测试：环境变量指定测试应用与已有文件夹/空间，测试先创建临时资源、结束时清理。
10. Wiki 文档下挂子文档时拆成「同名目录 + 正文」，复用 `apiDataset/tree.ts` 的 `hasChild` 文件节点逻辑；飞书适配器需对 Wiki docx/sheet 透传 `hasChild`。
11. 表格支持多工作表，按 `index` 排序处理；结构上限沿用系统实例配置 `performance.parse` 的 XLSX 解析上限，任一超限时读取报错。
