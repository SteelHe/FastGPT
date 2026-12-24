# 飞书知识库支持云盘 + Wiki（docx / sheet）设计文档

> 日期：2026-12-22
> 关联需求：[飞书知识库 Wiki 需求分析](./2026-12-22-feishu-wiki-dataset-requirements.md)
> 范围：`DatasetTypeEnum.feishu` 同时支持云盘文件夹与飞书知识库（Wiki），本期支持 docx 与电子表格（sheet）；bitable、slides 仅过滤不导入。

## 1. 文档概述

### 1.1 设计目标

1. 飞书数据源支持 `drive`（云盘文件夹）与 `wiki`（知识库空间）两种来源：`sourceType` 区分类型，`folderToken`（云盘，必填）与 `wikiSpaceId`（知识库，选填）分开配置；存量记录无 `sourceType` 按 `drive` 解释，无需迁移。
2. 云盘与 Wiki 均支持 **docx 文档** 与 **电子表格 sheet** 的列表、导入、训练读取、预览、详情与定时同步；Wiki 中同一节点既是文档又挂有子文档时，拆成「同名目录 + 正文」两层，复用通用树逻辑。
3. 正文继续输出 `{ title, rawText }`，不改动训练/分块/检索链路：docx 保持 `raw_content` 纯文本；sheet 转为 HTML 表格片段（处理合并单元格，便于后续扩展更丰富的格式）。
4. 表格结构上限沿用系统实例配置 `performance.parse` 的 XLSX 解析上限（行数、列数、单元格总数、合并单元格总面积），超限时报错；不支持类型在导入与同步采用一致过滤规则，不触发 fail-closed。
5. 删除行为与其他数据源一致：远端列表成功但节点缺失的集合按删除处理（含权限回收）；列表失败或分页异常中止本轮，不删除本地集合。
6. 复用通用 API 知识库树模型（已有 `hasChild` 文件节点的派生目录机制），不修改 Collection Schema、不新增数据库迁移。
7. 表格读取对单元格样式容错：各种样式下都不报错，但只保证无特殊格式单元格内容准确。

### 1.2 非目标

- bitable、slides、mindnote、file、旧版 doc 的正文读取。
- Wiki 权限（ACL）同步。
- 空间/节点可视化选择器（本期沿用飞书手填字段，与现有 Folder Token 交互一致）。
- docx 富文本结构化、图片解析；sheet 单元格样式（加粗、颜色、链接等）的语义化 HTML 标签转换本期不做，仅预留 HTML 结构扩展位。

### 1.3 术语

| 术语 | 定义 |
| --- | --- |
| `sourceType` | 飞书数据源类型：`drive`（云盘文件夹）/ `wiki`（知识库空间），缺省按 `drive` |
| `folderToken` | 云盘文件夹 token，`sourceType=drive` 时的根容器（必填） |
| `wikiSpaceId` | 飞书知识空间 ID，`sourceType=wiki` 时指定根空间（选填；留空时自动解析应用唯一可访问的空间） |
| `node_token` | Wiki 节点 ID，作为 Wiki 节点在 FastGPT 的 `apiFileId` |
| `node_token#dir` | 带子文档的 Wiki 文档（`hasChild` 的 `file` 节点）由通用树派生的同名目录记录 `apiFileId`（`toApiFileDirId`）；仅本地使用，不传给飞书接口 |
| `obj_token` / `obj_type` | Wiki 节点实际挂载的云文档 token 与类型（docx/sheet/bitable/...），正文与预览接口使用 `obj_token` |
| 未支持类型 | 本期不导入的 Wiki 节点/云盘文件：bitable、slides、mindnote、file、doc |

## 2. 关键设计决策

| 决策点 | 方案 | 理由 |
| --- | --- | --- |
| 配置字段 | 新增 `sourceType`；`folderToken` 保留给云盘，新增 `wikiSpaceId` 给知识库（选填） | 两个来源的根标识语义不同；`sourceType` 决定校验规则、列表接口与使用哪个根字段 |
| 存量兼容 | 存量记录没有 `sourceType`，按 `drive` 解释并沿用 `folderToken`；不新增迁移任务 | 旧记录天然满足云盘校验，不需要字段归一化 |
| Wiki 空间解析 | `wikiSpaceId` 非空直接使用；留空时调用 `wiki/v2/spaces` 列出应用可访问空间，恰好一个则使用该空间，0 个或多个报错提示 | 单空间应用无需手填空间 ID；多空间时报错而不是猜测，避免拉错空间导致误删 |
| 云盘正文类型识别 | 适配器内通过 `drive/v1/metas/batch_query` 依次探测 `docx → sheet`，实例内缓存 | 保持 `getFileContent({ apiFileId })` 等 provider 契约不变，不改 `read.ts`、Collection metadata、`pro` 同步入参与 `getPreviewChunks` 入参 |
| Wiki 正文解析 | `wiki/v2/spaces/get_node` 解析 `obj_token/obj_type` | 正文与预览必须用 `obj_token`；`get_node` 是权威类型来源，不做 token 前缀推断 |
| 未支持类型 | 列表阶段过滤；带子节点的未支持节点映射为 `folder` 仅承载层级 | 导入/同步口径一致，避免 `onUnknownNode: 'throw'` 中止同步；子树不丢失 |
| Wiki 文档下挂子文档 | Wiki 节点映射为 `type:'file', hasChild: Boolean(has_child)`，由 `apiDataset/tree.ts` 自动派生同名目录 `{node_token}#dir` + 正文记录，正文与子节点挂在派生目录下 | 通用树、同步、删除保护与前端导入树已支持 `hasChild` 文件（钉钉/语雀同款模型），飞书仅需改适配器映射，详见 5.2.1 |
| 删除行为 | 与其他数据源一致：列表成功但缺失的节点按远端删除处理；列表失败、分页异常中止本轮不删除 | Wiki 列表会过滤无权限节点，按缺失删除是预期行为（权限回收后集合随之清理）；无需为飞书维护额外确认接口 |
| 大表格上限 | 复用系统实例配置 `performance.parse` 的 `xlsxMaxRows`、`xlsxMaxColumns`、`xlsxMaxCells`、`xlsxMaxMergedCells` | 与本地 Excel 文件解析共用上限，可在管理页面调整，不新增环境变量；超限时报错，不做截断 |
| 正文格式 | docx 保持 `raw_content` 纯文本；sheet 每个工作表输出 `<section><h2>标题</h2><table>...</table></section>` HTML 片段，合并单元格用 `rowspan/colspan` 表达，单元格文本转义、换行转 `<br/>` | `rawText` 仍是字符串，不改训练/分块链路；HTML 能无损表达合并单元格并方便后续扩展样式 |
| 表格样式容错 | 单元格统一容错转换，不因单元格样式/复杂结构报错；未识别结构降级为空文本并告警 | 飞书返回结构变化不能导致整表读取失败；准确性只保证无特殊格式单元格 |

## 3. 模块职责与边界

| 子模块 | 职责 | 位置 |
| --- | --- | --- |
| 配置契约 | `FeishuServerSchema` 增加 `sourceType`、`wikiSpaceId`；`drive` 时 `folderToken` 必填，`wiki` 时 `wikiSpaceId` 选填 | `packages/global/core/dataset/apiDataset/type.ts` |
| 配置对外输出 | `filterApiDatasetServerPublicData` 输出 `sourceType/folderToken/wikiSpaceId`，隐藏 `appSecret` | `packages/global/core/dataset/apiDataset/utils.ts` |
| Provider 解析 | `resolveApiDatasetProvider` 按 `sourceType` 解析 `basePath`（drive 取 `folderToken`，wiki 为空） | `packages/service/core/dataset/apiDataset/utils.ts` |
| 飞书适配器 | 云盘/Wiki 列表分流、Wiki 空间解析、节点/类型解析、正文读取、详情/预览、错误映射、token 缓存；按 5.8 的类目录实现 | `packages/service/core/dataset/apiDataset/feishuDataset/{api.ts,client/*,sources/*,content/*}` |
| 表格正文转换 | 工作表枚举、分批读值、合并区域应用、结构上限检查、HTML 表格拼接、单元格样式容错 | `packages/service/core/dataset/apiDataset/feishuDataset/content/sheet.ts` |
| 配置更新保护 | 已创建数据集禁止切换 `sourceType` | `projects/app/src/pages/api/core/dataset/update.ts` |
| 前端 | 数据源切换、`folderToken/wikiSpaceId` 表单、详情展示、文案 | `ApiDatasetForm.tsx`、`dataset/detail/Info/index.tsx`、i18n |
| 文档 | 云盘/Wiki 配置步骤、权限、支持类型 | `document/content/guide/dataset/third-party/lark_dataset*.mdx` |

不负责：通用树/集合/同步算法（复用）、Wiki ACL、bitable/slides。

## 4. 系统结构与流程

```mermaid
flowchart TD
  Form[ApiDatasetForm 配置 sourceType + folderToken / wikiSpaceId] --> Dataset[(Dataset.apiDatasetServer)]
  Dataset --> Update[dataset/update: sourceType 不可变校验]
  Dataset --> Provider[useFeishuDatasetRequest]
  Provider -->|drive| DriveList[drive/v1/files]
  Provider -->|wiki| WikiSpace{wikiSpaceId 为空?}
  WikiSpace -->|否| WikiList[wiki/v2/spaces/:spaceId/nodes]
  WikiSpace -->|是| SpaceList[wiki/v2/spaces 解析唯一空间] --> WikiList
  DriveList --> Tree[buildApiFileTree / buildApiFileRecords]
  WikiList --> Tree
  Tree --> Import[createApiDatasetCollection]
  Tree --> Sync[pro apiDatasetProcessor 结构差量]
  Import --> Collections[(dataset_collections)]
  Sync --> Collections
  Collections --> Read[syncCollection / datasetParse]
  Read --> Content[getFileContent]
  Content -->|docx| Docx[docx/v1 raw_content]
  Content -->|sheet| Sheet[sheets/v3 query + sheets/v2 values]
  Content --> SheetUtil[content/sheet.ts：HTML/合并单元格/多表/样式容错]
```

### 4.1 配置解析流程

1. 表单提交 `{ appId, appSecret, sourceType, folderToken, wikiSpaceId }`；前端按 `sourceType` 只提交对应字段。
2. `FeishuServerSchema` 校验并保留可选字段；**不在共享 schema 内注入 `sourceType` 默认值**（避免更新 patch 解析时把默认值写回覆盖已有 Wiki 配置，沿用 `permissionSync` 的注释约定）。
3. 校验规则：`sourceType=wiki` 时 `wikiSpaceId` 选填；`drive`（含缺省）时 `folderToken` 必填。
4. 消费方统一按 `sourceType = server.sourceType ?? 'drive'` 解释，按来源取 `folderToken` 或 `wikiSpaceId`。调用点：`useFeishuDatasetRequest`、`resolveApiDatasetProvider`、`filterApiDatasetServerPublicData`、`update.ts` 的 sourceType 变更校验。不引入合并字段或字段归一化 helper。

### 4.2 配置契约与兼容

```ts
export const FeishuSourceTypeSchema = strictEnum(['drive', 'wiki'] as const, {
  reason: '飞书数据源类型决定列表接口与根标识语义，非法值须拒绝'
});

/** 只声明字段类型，供局部 patch 使用：patch 允许只提交变更字段 */
const FeishuServerBaseSchema = z.object({
  appId: z.string(),
  appSecret: z.string().optional(),
  sourceType: FeishuSourceTypeSchema.optional(),
  folderToken: z.string().optional(),
  wikiSpaceId: z.string().optional()
});

/** 完整配置叠加条件必填；ApiDatasetServerSchema.superRefine 中也用它校验合并后的 feishuServer */
export const FeishuServerSchema = FeishuServerBaseSchema.superRefine((value, ctx) => {
  if (value.sourceType === 'wiki') return;
  if (!value.folderToken) {
    ctx.addIssue({ code: 'custom', path: ['folderToken'], message: 'folderToken is required' });
  }
});
```

局部更新用 `ApiDatasetServerPatchSchema` 的 `feishuServer` 引用不带 `superRefine` 的 `FeishuServerBaseSchema`。如果 patch 也做条件必填，已有的知识库配置在只更新 `appSecret`、不带 `sourceType` 时会在合并前被误判为云盘并拒绝。完整校验统一放在 `update.ts` 合并锁后配置之后执行。

- `folderToken` 与 `wikiSpaceId` 同时存在时只使用与 `sourceType` 匹配的那个，另一个忽略；前端只提交匹配字段。
- `filterApiDatasetServerPublicData` 输出：`{ appId, appSecret: '', sourceType, folderToken, wikiSpaceId }`。
- 存量数据：旧记录没有 `sourceType`，按 `drive` 解释且已有 `folderToken`，校验直接通过，无需迁移，也不需要读取时归一化。
- `sourceType` 不可变：`dataset/update.ts` 在合并 patch 后，比较锁后配置与有效配置的 `sourceType`；若已有飞书配置且发生变化，抛 `ApiRequestInputParseError`（`path: ['apiDatasetServer','feishuServer','sourceType']`）。`folderToken` 或 `wikiSpaceId` 的变更沿用现有根容器变更机制（会触发同步对账删除旧根，属于既有行为，不在本次改动）。
- `update.ts` 在合并 patch 后用完整 `ApiDatasetServerSchema` 校验生效配置，因此条件必填对局部更新同样生效：已有云盘配置不能通过局部更新把 `folderToken` 清空。不修改 `DatasetSchema` 顶层 deprecated 的 `feishuServer` 字段（历史兼容字段与 `apiDatasetServer.feishuServer` 无关）。

### 4.3 前端

`ApiDatasetForm.tsx`：

1. `type === DatasetTypeEnum.feishu` 时：
   - 新建时单选默认显示云盘，不往表单里写入 `sourceType`（未触碰单选时创建请求不带该字段，由读取方按 `drive` 解释）；编辑时若历史数据缺省同样按 `drive` 展示；
   - 数据源切换（单选：云盘 / 知识库），编辑已有数据集时禁用切换并提示不可变更；
   - 按 `sourceType` 显示对应根字段（两个字段分开）：
     - `drive`：显示 `Folder Token`（必填校验），提交 `folderToken`；
     - `wiki`：显示 `Wiki Space ID`（选填，不校验必填，placeholder 说明「留空时自动使用应用可访问的唯一知识空间，应用加入多个空间时需填写」），提交 `wikiSpaceId`；
   - 只提交与当前 `sourceType` 匹配的字段，另一字段不展示；
   - 提示文案说明本期支持 docx 与电子表格，Wiki 需将应用加入知识空间/节点协作者。
2. 继续不启用 Feishu 目录选择器（`getCatalog` 仅返回带子节点目录，且 Wiki 根是 space_id，误选节点会写入不兼容字段）。
3. `dataset/detail/Info/index.tsx` 按 `sourceType` 展示来源名称与对应根字段（`folderToken` 或 `wikiSpaceId`，留空显示「自动解析」）。
4. i18n：`packages/web/i18n/*/dataset.json`（`LocaleList` 全部 6 种语言：`en`、`zh-CN`、`zh-Hant`、`ko-KR`、`tr-TR`、`ar`）新增数据源、字段名与提示文案；审计字段标签同步补充 `packages/web/i18n/*/account_team.json` 与 `packages/web/support/user/audit/processors/datasetProcessors.ts`。

## 5. 飞书适配器设计

### 5.1 公共请求与 token 缓存

- 保持 `createProxyAxios(..., false)` 与 `assertResponseSuccess` 骨架；`useFeishuDatasetRequest` 内部闭包维护：

```ts
let tokenCache: { token: string; expiresAt: number } | undefined;
let tokenPromise: Promise<string> | undefined;
```

  - `tenant_access_token/internal` 响应含 `expire`（秒）；缓存到 `expire - 60s`；并发请求复用同一 `tokenPromise`。
  - 仅缓存本适配器实例生命周期：同步任务一次实例内所有分页、正文读取共用；请求级新实例重新换取，不引入跨请求共享状态。
- 错误映射扩展 `assertResponseSuccess`：将飞书业务码转为 `{ code, message, status }`，供 `classifyApiDatasetError` 归类：

| 飞书 code / HTTP | 语义 | 归类 |
| --- | --- | --- |
| `970003`、`131006`、`1310213`、`1254040` | 无权限 | `UNAUTHORIZED`（403） |
| `970005` | token 与 doc_type 不匹配或不存在 | 由类型探测逻辑消费，探测耗尽后才 `NOT_FOUND` |
| `131005`、`1310214` | Wiki 节点/空间、表格不存在 | `NOT_FOUND`（404） |
| `131001`、`131007`、`1315201`、`1315203` | 服务内部错误 | `SERVER_ERROR`（503） |
| `131002` | 参数错误 | `INVALID_PARAMS`（400） |
| `99991663` | tenant token 无效/过期 | `UNAUTHORIZED`（401） |
| `99991400`、HTTP 429 | 限流 | `RATE_LIMIT`（429） |
| `1069701` / `1069704` | 现有 token 错误映射 | 保持现状（401 / 503） |

  具体错误码以官方文档核对为准；原则是**权限/未知错误绝不归类为 `NOT_FOUND`**。

### 5.2 `listFiles` 分流

```ts
const listFiles = ({ parentId }: { parentId?: ParentIdType }): Promise<APIFileItemType[]> =>
  sourceType === 'wiki' ? listWikiNodes(parentId) : listDriveFiles(parentId);
```

#### 云盘（drive）

- 沿用 `GET /open-apis/drive/v1/files`，`folder_token = parentId || folderToken`，`page_size=200`，分页递归。
- 类型过滤由 `['folder','docx']` 改为 `['folder','docx','sheet']`；bitable/slides/mindnote/file 等过滤。
- 映射保持现状：`type = folder ? 'folder' : 'file'`，`hasChild = type === 'folder'`，`id/rawId = token`，时间戳秒转 Date。
- 存量开启 `syncAll` 的云盘知识库下次同步将新增导入 sheet，属于已确认行为变化。

#### Wiki（wiki）

**空间解析**（`wikiSpaceId` 选填）：

- `wikiSpaceId` 非空：去掉首尾空白后必须是纯数字（知识空间页面地址 `/wiki/space/` 之后的部分），直接作为 `space_id`，不发空间列表请求；非纯数字（例如文档链接 `/wiki/<token>` 里的节点 token）直接返回 `INVALID_PARAMS`（400）并提示在空间地址中查找数字 ID，不再请求飞书。前端输入框做同样的即时校验，留空仍表示自动解析。
- `wikiSpaceId` 为空：调用 `GET /open-apis/wiki/v2/spaces?page_size=50`（tenant_access_token 只能看到应用有权限访问的知识空间），循环 `has_more/page_token`，与节点分页同样防止 `page_token` 缺失/重复死循环。
  - 恰好 1 个空间：使用该 `space_id`，适配器实例内缓存，后续子树列表不再重复请求。
  - 0 个空间：失败，`INVALID_PARAMS`，message 提示「应用当前没有可访问的知识空间，请将应用添加为知识空间成员或填写 Wiki Space ID」。
  - 多于 1 个空间：失败，`INVALID_PARAMS`，message 提示「应用可访问多个知识空间，请填写 Wiki Space ID」。不自动挑选，避免拉错空间导致误删。
  - 空间列表请求本身失败（权限、限流、网络）：按列表失败处理，中止本轮同步，不删除。
- 空间列表接口限流 100 次/分钟、`page_size` 最大 50；返回项的 `space_type`（团队/个人空间）与解析口径以 P0 真实租户验证为准。
- 2026-12-23 实测记录：测试应用仅加入 1 个团队空间时，`GET /wiki/v2/spaces?page_size=50` 返回 1 项（`space_type=team`，`visibility=private`，`has_more=false`），留空 `wikiSpaceId` 可解析到该空间；根节点列表返回字段包含 `node_token`、`obj_token`、`obj_type`、`node_type`、`has_child`、`parent_node_token`、`obj_create_time`、`obj_edit_time`、`url` 等，首批 5 个节点均有 `obj_token`（未出现纯目录节点）。多空间与 0 空间场景待补充实测。

**节点列表**：

- `GET /open-apis/wiki/v2/spaces/${spaceId}/nodes`，`page_size=50`；`parentId` 存在时传 `parent_node_token`，根节点不传（根空间 ID 通过 path 传入，不会把 `space_id` 当 `parentId`）。
- 分页：循环 `has_more` 与 `page_token`；**允许 `items` 为空但 `has_more=true`**；记录已见 `page_token`，若 `has_more=true` 但 `page_token` 缺失或重复则抛错（防止死循环）。
- 节点映射：

| 条件 | 输出 |
| --- | --- |
| `obj_type` ∈ `docx/sheet` 且 `obj_token` 存在 | `type: 'file'`，`hasChild: Boolean(has_child)`，`id/rawId = node_token`，`parentId = parent_node_token ?? null`，`name = title` |
| 未支持类型且 `has_child=true`（含纯目录节点、bitable/slides 等容器） | `type: 'folder'`，`hasChild: true`，`id/rawId = node_token`，用于承载子树，不产生正文 |
| 未支持类型且 `has_child=false` | 过滤，不返回 |
| `node_type === 'shortcut'` | 列表按返回的 `obj_type` 走上面分支；`obj_type` 缺失时调用 `get_node` 解析（P0 验证 shortcut 返回字段）；正文读取时再解析真实 `obj_token` |

- 时间：`obj_edit_time` / `obj_create_time` 为秒级字符串，`Number(value) * 1000` 转 Date；非有限值回退 `new Date(0)`。
- 纯目录节点：若接口返回缺少 `obj_token` 的节点，按上表映射为 `folder`；若真实租户不存在此类节点，该分支不触发。仅创建目录集合承载层级，不创建正文集合、不参与训练。
- 同一原文档通过多个节点/快捷方式出现时，按 `node_token` 各自生成集合（内容重复，文档说明）。

#### 5.2.1 Wiki 文档下挂子文档的层级（复用 `apiDataset/tree.ts`）

Wiki 允许一个文档节点既提供正文又挂子节点，而 FastGPT 一个 collection 不能同时是目录和正文。通用树逻辑已经支持「带子文档的文件」：`ApiFileTreeSeed.hasChild=true` 的 `type:'file'` 节点会被 `buildApiFileTree` 递归展开，并由 `buildApiFileRecords` 摊平成「同名派生目录（`{id}#dir`）+ 正文文件」两条记录；钉钉（`dingtalkDataset/api.ts`）与语雀已按此模型运行。飞书 Wiki 直接复用，不改树模型。

**现有飞书代码的阻塞点与修改清单**

当前飞书适配器只有云盘实现，`hasChild` 写死为 `type === 'folder'`，Wiki 路径需要按下列点改造：

| 位置 | 现状 | 修改 |
| --- | --- | --- |
| `feishuDataset/api.ts` `listFiles`（新增 Wiki 分支） | `hasChild: file.type === 'folder'`，文件节点永远不可展开 | docx/sheet 映射 `type:'file', hasChild: Boolean(node.has_child)`；未支持类型且 `has_child=true` 映射 `folder`；`id/rawId = node_token`，`parentId = parent_node_token ?? null` |
| 子树展开 | 无（飞书原实现所有文件都是叶子） | 不需要改调用方：`buildApiFileTree` 对 `hasChild` 节点调用 `request.listFiles({ parentId: node_token })`；Wiki 分支把 `parentId` 作为 `parent_node_token` 传入 `/wiki/v2/spaces/{spaceId}/nodes`。派生目录 id `{node_token}#dir` 永远不传给 provider |
| `getFileDetail`（Wiki 分支） | 按 `type === 'folder'` 推导 `hasChild`（飞书现有代码只返回云盘结果） | Wiki 分支返回 `hasChild: Boolean(node.has_child)`（docx/sheet 与带子节点的未支持类型）；云盘分支保持 `docx/sheet` 为 `file/hasChild:false`、`folder` 为 `folder/hasChild:true` |
| `getFileContent` / `getFilePreviewUrl` | 以 `apiFileId` 作为文档 token | 仅对正文/source 节点（`node_token`）调用 `get_node`；派生目录是本地 folder 记录，不会进入正文读取；可加防御：收到 `#dir` 直接报错，不请求飞书 |
| `apiDataset/tree.ts`、`service.ts`、`syncPlan.ts`、`folder.ts`、`utils.ts`、`pro` 同步、前端导入树 | 已支持 `file + hasChild`（钉钉/语雀路径） | **无需改动**，回归即可。参考：`toApiFileDirId`、`buildApiFileRecords` 的「同名目录 + 正文」生成、`createApiFileFolders` 写入 `metadata.apiFileSourceId`、`selectApiFileSyncDeletes` 的派生目录保护、`sync.ts` 的 `preserveDir` 与 `resolveConfiguredRootSeed` |

**生成的记录与本地层级**

以 Wiki 节点 `N`（`title = 部门新人入职`，`has_child=true`）挂在父目录 `P` 下为例，`buildApiFileRecords` 产出（与现有通用逻辑一致）：

| 记录 | `type` | `apiFileId` | `sourceId` | 本地父目录 `parentDirId` | 远端父 `apiFileParentId` | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| 派生目录 | `folder` | `N#dir` | `N` | `P` 的本地目录 | `P`（`parent_node_token`） | 名称同为 `部门新人入职`，`metadata.apiFileSourceId=N`，`syncChildren` 默认 `true` |
| 正文 | `apiFile` | `N` | `N` | `N#dir`（挂在同名派生目录内） | `P` | 正文读取用 `node_token=N` → `get_node` → `obj_token` |
| 子节点 `C` | 按类型 | `C`（file）或 `C#dir`（folder） | `C` | `N#dir` | `N`（`parent_node_token`） | `listFiles({ parentId: N })` 获取 |

本地展示效果（沿用 `buildApiFileTree` 的目录树）：

```text
部门新人入职/              ← 派生目录（folder，apiFileId=N#dir，无正文、不训练）
├── 部门新人入职            ← 正文（apiFile=node_token N）
└── 子节点 C ...            ← 飞书里挂在 N 下的子节点
```

**生命周期与边界**

- 子节点清空后（远端 `has_child=false`）：`buildApiFileRecords` 不再为 `N` 生成目录记录；若该派生目录未暂停子级同步（`syncChildren=true`），目录记录成为删除候选并清理，正文记录 `N` 回到与兄弟节点平级。若派生目录被用户暂停子级同步（`syncChildren=false`），同步逻辑设置 `preserveDir=true` 保留目录，正文继续留在目录内。
- 重命名/移动：派生目录与正文同名同父，按现有 `apiFileId` 匹配同步名称与父子关系，无额外逻辑。
- 删除：远端节点消失时（列表成功且缺失）正文与派生目录一起进入删除流程；`selectApiFileSyncDeletes` 在派生目录仍有存活子节点或正文补建中时保留它，避免误删父目录。
- 部分导入：祖先链中出现带子文档的文件节点时，通用导入种子会把它作为自动祖先目录（`isAutoAncestor`，`syncChildren=false`），只有显式选中的节点才创建正文；`listFiles` 校验祖先链仍以 `node_token` 调用。
- 冲突保护：`buildApiFileRecords` 会检查派生的 `N#dir` 与真实 provider id 冲突并抛错；飞书 `node_token` 不含 `#`，实际不会触发。
- 云盘无此场景：云盘文档不能挂子节点，云盘分支继续保持 `hasChild` 只对 `folder` 为 `true`。

### 5.3 文件类型解析

#### 云盘

`resolveDriveFile(apiFileId, { withUrl? })`：调用 `POST /open-apis/drive/v1/metas/batch_query`，`request_docs` 依次探测 `docx`、`sheet`（需要链接时同时带 `with_url: true`）：

- 命中 `metas[0]` 且 `doc_type` 匹配 → 返回 `{ docType, title, url? }`；
- `failed_list` 中 `970005` → 探测下一种类型；
- `970003` 权限、其他业务码、网络/HTTP 错误 → 立即返回失败，不继续探测（沿用现有 getFileDetail 规则：鉴权端点的 404 也不当不存在）；
- 两种类型均为 `970005` → 视为不存在/不支持，返回 `NOT_FOUND`（detail 探测会继续探测 `folder`）。
- 适配器实例内 `Map<apiFileId, { docType, title }>` 缓存，避免同实例内 detail/preview/content 重复探测。
- 不通过 token 前缀猜测类型。

调用量评估：`metas/batch_query` 限流 1000 次/分钟、50 次/秒，单文档新增 1 次（docx）/最多 2 次（sheet）探测，可接受。

#### Wiki

`resolveWikiNode(nodeToken)`：`GET /open-apis/wiki/v2/spaces/get_node?token=${nodeToken}`，返回 `data.node`；实例内缓存 `Map<nodeToken, node>`。

- 错误：`131005` → `NOT_FOUND`；`131006` → `UNAUTHORIZED`；`131007`/`131001` → `SERVER_ERROR`。
- 得到 `obj_token`、`obj_type`、`title`、`parent_node_token`、`has_child`、`node_type` 等；正文/预览只用 `obj_token/obj_type`。

### 5.4 `getFileContent` 分派

```ts
const getFileContent = async ({ apiFileId }) => {
  if (sourceType === 'wiki') {
    const node = await resolveWikiNode(apiFileId);
    if (node.obj_type === 'docx') return readDocxContent(node.obj_token, node.title);
    if (node.obj_type === 'sheet') return readSheetContent(node.obj_token, node.title);
    throw unsupportedTypeError(node.obj_type); // 已导入节点被改成未支持类型
  }
  const file = await resolveDriveFile(apiFileId);
  if (file.docType === 'docx') return readDocxContent(apiFileId, file.title);
  if (file.docType === 'sheet') return readSheetContent(apiFileId, file.title);
  throw unsupportedTypeError(file.docType);
};
```

- **docx**：保持现有 `raw_content` + `GET docx/v1/documents/{obj_token}` 并行读取，标题取 document.title；Wiki 下 document API 使用 `obj_token`。
- **sheet**：交给 `content/sheet.ts` 的 `readSheetContent` 读取并渲染 HTML，标题使用解析阶段得到的 `title`（元数据或节点标题），避免额外请求。
- 未支持类型（正常不会进入，因为列表已过滤；仅远端类型变更后已导入集合触发）：抛出带明确文案的错误，训练/同步按单集合失败处理，不触发删除。

### 5.5 电子表格正文读取（`content/sheet.ts`）

输入：`{ client, token, title, limits: { maxRows, maxColumns, maxCells, maxMergedCells } }`（上限取自系统实例配置 `performance.parse`）。输出为 HTML 字符串，存入 `rawText`（`getFileContent` 返回结构不变）。

1. **工作表枚举**：`GET /open-apis/sheets/v3/spreadsheets/${token}/sheets/query` 获取全部工作表，按 `index` 升序处理。
   - **支持多工作表**：每张 `resource_type === 'sheet'` 的工作表独立读取并输出一个 `<section>`，按 `index` 顺序拼接；不是只取第一张表。
   - 只处理 `resource_type === 'sheet'` 的普通工作表：电子表格里可嵌入多维表格等资源（实测 `resource_type: 'bitable'`，无 `grid_properties`，用 `sheet_id` 调用 values 接口返回 `90215 not found sheetId`），必须跳过，否则整张表读取失败；被跳过的非 sheet 资源不占工作表数量。
   - 不限制工作表个数，所有普通工作表都读取；隐藏表和空表在读取后按规则处理，内嵌的多维表格被跳过且不参与上限统计。
   - 包含隐藏表（不静默丢弃数据）；隐藏行列照常读取；空表在读取后跳过输出。每张表的 `merges` 数组一并取出备用（不再额外请求合并区域接口）。
2. **读取单元格矩阵**：逐工作表读取：
   - 行数与列数：有 `grid_properties.row_count/column_count` 时按网格大小读取（已通过上限检查）；缺少元数据时分别以 `limits.maxRows/maxColumns` 作为读取范围，响应不足一块即结束。
   - 按行分块 `GET /open-apis/sheets/v2/spreadsheets/${token}/values/${encodeURIComponent(range)}`，参数 `valueRenderOption=ToString`、`dateTimeRenderOption=FormattedString`，range 形如 `${sheet_id}!A${startRow}:${colLetter}${endRow}`；块大小内部常量（如 500 行），响应超限/10MB 类错误时减半重试（有下限）。
   - 把分块结果合并为从 A1 起的二维矩阵，缺失的行列按空值处理。实测 `ToString` 下纯数字单元格仍返回 JSON number（如 `0.1`），字符串返回 string，日期占位/文本原样为字符串，需按类型统一转文字。
3. **单元格文本转换与转义**（容错 + 安全）：
   - 统一经 `cellValueToHtmlText(value)`：`null/undefined` → `''`；字符串原样；数字、布尔转文字；富文本、链接、提及、附件等对象/数组尽量递归取出其中的可读文字，取不到则为空；未知结构输出空字符串并记录一次 `logger.warn`（按表/按类型限频，避免刷屏）。不对单元格结构做严格校验，飞书新增返回结构时不能导致整表读取失败。
   - 每个单元格只解析一次纯文本：在渲染入口先生成文本矩阵，输出范围和 HTML 渲染共用，不再重复解析；循环引用记录的 `WeakSet` 只在遇到对象结构时创建；合并区域的覆盖关系用数字键（`row * (maxCol + 1) + col`）记录。
   - 输出前做 HTML 转义：`&` → `&amp;`、`<` → `&lt;`、`>` → `&gt;`、`"` → `&quot;`、`'` → `&#39;`；文本中的换行（`\n`/`\r\n`）转为 `<br/>`。单元格内容一律当作文本处理，不输出原始 HTML，防止富文本/未知结构注入标签。
   - 预留扩展点：HTML 渲染集中在一个函数中，后续可在此把加粗、颜色、链接等样式对象映射为 `<b>`/`<a>` 等标签，不改合并逻辑。本期只输出文本。
4. **合并单元格处理**：
   - 数据来源为步骤 1 取到的 `sheet.merges`：`start_row_index/start_column_index/end_row_index/end_column_index` 为 0 起始索引，起始与结束索引均**包含端点**（实测 `A1:H1` 为 `start_column_index:0, end_column_index:7`；`A5:A7` 为 `start_row_index:4, end_row_index:6`）。读取值接口只在合并区域左上角返回内容，其余从属格为 `null`。
   - 先规范化：把合并区域裁剪到已读取的行/列范围；丢弃越界、倒置（`end < start`）的区域；按数组顺序处理，若一个合并区域与已生效合并区域有任意格子重叠则丢弃并记录一次 `logger.warn`，绝不抛错。
   - 在矩阵上建立一个与读取矩阵同尺寸的覆盖图：每个有效合并的左上角标记 `{ rowspan, colspan }`（从裁剪后的起止索引计算），其余格子标记为被覆盖。左上角单元格的值保留（空值也保留合并结构，渲染为空单元格）。
   - 计算裁剪后的包围盒：`lastRow = max(非空单元格行号, 有效合并 end_row_index)`，`lastCol = max(非空单元格列号, 有效合并 end_column_index)`；没有任何非空单元格且没有左上角非空的合并区域时视为空表跳过。只输出 `0..lastRow` × `0..lastCol` 的矩形范围，尾部全空且不属于任何合并的行列不再输出。
5. **HTML 输出结构**（确定性，便于单测断言）：

```html
<section data-sheet-id="{sheet_id}"><h2>{转义后的 sheet.title}</h2><table><tbody><tr><td>...</td><td colspan="2" rowspan="3">...</td></tr></tbody></table></section>
```

   - 每个工作表一个 `<section>`，多个 `<section>` 之间用一个 `\n` 分隔；统一使用 `<tbody>` 与 `<td>`（不做表头启发式判断）。
   - 遍历输出矩形：被其他合并单元格覆盖的格子直接跳过不输出；合并左上角单元格输出 `<td rowspan="R" colspan="C">`，`R`/`C` 等于 1 时省略对应属性，只有大于 1 才写；普通单元格输出 `<td>{cellValueToHtmlText}</td>`，空值输出 `<td></td>`。
   - 示例（实测「部门OKR」表节选，已按合并区域消除从属格）：
     - 第 1 行：`<tr><td colspan="8">部门 OKR 与进度管理</td></tr>`
     - 第 3 行：`<tr><td rowspan="2">关键目标（O）</td><td rowspan="2">关键结果（KR）</td><td rowspan="2">负责人</td><td rowspan="2">完成进度</td><td colspan="2">本周周报</td><td colspan="2">本周周报</td></tr>`
     - 第 4 行：`<tr><td>进展</td><td>风险</td><td>进展</td><td>风险</td></tr>`（A~D 列被上方 `rowspan=2` 覆盖，不再输出）
     - 第 5 行：`<tr><td rowspan="3">O1：填写目标1</td><td>KR1：填写关键结果1</td>...</tr>`；第 6、7 行首列不再输出。
6. **结构上限检查**（复用系统 XLSX 解析配置，检查方式与本地 Excel 解析一致）：
   - 取值：`getSystemInstanceConfig().performance.parse` 的 `xlsxMaxRows`、`xlsxMaxColumns`、`xlsxMaxCells`、`xlsxMaxMergedCells`（默认 100000 / 1000 / 1000000 / 1000000，在管理页面调整）。
   - 时机：拿到工作表列表后、读取任何单元格之前，只依据 `sheets/query` 返回的 `grid_properties` 与 `merges` 计算（只统计 `resource_type === sheet` 的工作表）。
   - 检查项：任一工作表行数超过 `maxRows`、列数超过 `maxColumns`，或所有工作表行 × 列之和超过 `maxCells`，或所有有效合并区域面积之和超过 `maxMergedCells`，即抛出英文错误，整个表格读取失败（例如 `Feishu worksheet "周报" exceeds the maximum row limit of 100000`）。不做截断，也不追加截断提示。
   - 越界或格式非法的合并区域不计入合并面积，并留给渲染阶段丢弃（保留「各种样式都不报错」约定）；网格行列数包含已格式化的空白行列，检查结果偏保守。
   - 隐藏表/隐藏行列、未知结构降级不算报错；接口级失败（无权限、不存在、限流、网络错误）仍按错误映射返回失败。
7. **空正文**：所有工作表均为空（或被过滤）时返回 `rawText: ''`，与空 docx 一致，由现有训练流程处理失败状态。
8. **纯函数拆分**：`content/sheet.ts` 同文件导出 `cellValueToHtmlText`、`escapeHtmlText`、`normalizeSheetMerges`、`applySheetMerges`、`resolveSheetBounds`、`renderSheetSection`、`columnIndexToLetter`、`buildSheetRange` 等纯函数用于单测；`readSheetContent({ client, token, title, limits })` 负责本格式的 API 调用与编排，单测纯函数不依赖网络（结构见 5.8）。
   - 准确性边界：只保证无特殊格式的纯文本与数字单元格内容准确；其他样式只保证读取成功且不产生非法 HTML，不保证与飞书显示一致。docx 仍使用现有 `raw_content` 纯文本，不在此范围。

### 5.6 `getFileDetail`

- 云盘：探测顺序 `docx → sheet → folder`；`docx/sheet` 返回 `type: 'file', hasChild: false`，`folder` 返回 `type: 'folder', hasChild: true`；三种都明确 `970005`/404 才返回 `NOT_FOUND`；权限、未知错误、网络错误保持原规则立即失败，防止误删。
- Wiki：`get_node(apiFileId)`：
  - `obj_type` ∈ `docx/sheet` → `type: 'file', hasChild: Boolean(node.has_child)`；
  - 未支持类型且 `has_child` → `type: 'folder', hasChild: true`（与列表口径一致）；
  - 未支持类型且无子节点 → 返回 `INVALID_PARAMS`，message 说明暂不支持该文档类型；
  - `131005` → `NOT_FOUND`，`131006` → `UNAUTHORIZED`。
  - 返回 `parentId = parent_node_token ?? null`、`name = title`、时间由 `obj_*_time` 转换。
- 纯目录节点若 `get_node` 不返回对象，详情按接口实际错误归类（P0 验证）；不影响列表/导入。

### 5.7 `getFilePreviewUrl`

- 云盘：`resolveDriveFile(apiFileId, { withUrl: true })` 一次探测同时拿类型与 `metas[0].url`；`folder`/未支持类型报错。
- Wiki：`get_node` → `metas/batch_query`（`doc_token = obj_token`、`doc_type = obj_type`、`with_url: true`）取 `url`；`obj_type` 非 docx/sheet 时报错。若私有化基址不支持该组合，P0 验证后回退为基于节点 token 的拼接方案（需确认租户域名来源）。

### 5.8 代码目录与函数设计（面向对象）

采纳简化方案：**去掉 Reader 接口/类和单独的编排 Service**，数据源类（`FeishuSource` 子类）直接实现现有 provider 契约；`content/` 下按内容格式一格式一文件。飞书适配器整体为「客户端 → 数据源抽象基类 → 云盘/Wiki 实现 → 内容格式函数」，依赖通过构造函数注入；`api.ts` 同时作为组合根与配置解析入口（配置字段少，不再单拆 `config.ts`/`types.ts`），保持 `useFeishuDatasetRequest` 导出名和返回方法签名不变。无模块级可变状态，缓存（token、空间、节点、类型探测）都属于一次适配器实例，生命周期与 `getApiDatasetRequest` 返回的请求对象一致。

职责划分取舍：网络/编排中的「这个 `apiFileId` 属于哪种格式、用哪个 token、调哪个格式实现、传什么 budget」归数据源；每种格式自己的接口调用与解析（docx 的两个请求、sheet 的 query + 分块 values + 合并 + HTML）紧贴该格式放在 `content/<format>.ts`，由云盘和 Wiki 两个 source 共用，避免在两端复制分块/重试/合并逻辑。`content/` 里的函数无状态，不是类，也不需要额外接口。

#### 目录结构

```text
packages/service/core/dataset/apiDataset/feishuDataset/
├── api.ts                      # 组合根：useFeishuDatasetRequest({ feishuServer }) -> 解析配置与 env 上限 -> new DriveSource | WikiSource
├── client/
│   ├── FeishuClient.ts         # HTTP 传输、tenant token 缓存/复用、429 退避重试、业务码断言 + 响应 DTO 类型
│   └── feishuError.ts          # 无状态错误分类：assertResponseSuccess、mapFeishuError（5.1 错误码表）
├── sources/
│   ├── FeishuSource.ts         # 抽象基类：provider 方法、getFileContent 分派、公共分页/元数据失败归类/预览链接；导出 FeishuContentTarget
│   ├── FeishuDriveSource.ts    # 云盘实现：列表、类型探测缓存、详情、预览、resolveContentTarget
│   └── FeishuWikiSource.ts     # Wiki 实现：空间解析（显式/列空间，含缓存）、节点列表、get_node 缓存、详情、预览、resolveContentTarget、hasChild 映射
└── content/
    ├── docx.ts                 # readDocxContent(client, { token, title })：docx raw_content + document title
    └── sheet.ts                # readSheetContent({ client, token, title, limits }) + 导出的纯函数；导出 FeishuSheetLimits 类型
```

类型不再单列 `types.ts`：`FeishuContentTarget` 定义在 `sources/FeishuSource.ts`；`FeishuSheetLimits` 随 `content/sheet.ts` 导出；`FeishuDriveSource`/`FeishuWikiSource` 的构造参数在各自类内声明。数据源与内容函数只依赖 `client/FeishuClient.ts` 导出的请求接口类型 `FeishuRequester`（`Pick<FeishuClient, 'request'>`），单测可以直接注入替身。`content/*` 只接收 `{ token, title }` 与 limits，不反向依赖 sources，依赖方向保持 `api.ts → sources → content → client`。

说明：原 `feishuDataset/sheet.ts` 不再拆成多个小文件，统一放在 `content/sheet.ts` 内，内部按「入口读取 → 单元格转换与转义 → 合并规范化/应用 → 包围盒/HTML 序列化 → 结构上限检查」分节注释；纯函数直接导出供单测。原 `api.ts` 中的 `useFeishuDatasetRequest` 保留导出名和返回对象的方法签名。

#### 核心接口与类职责

```ts
// sources/FeishuSource.ts：抽象基类承载所有来源共用的 provider 编排与目标类型
export type FeishuContentTarget = {
  kind: 'docx' | 'sheet';
  /** docx 用 document token（Wiki 下为 obj_token），sheet 用 spreadsheet token */
  token: string;
  title?: string;
};

export abstract class FeishuSource {
  protected constructor(
    protected readonly client: FeishuClient,
    protected readonly limits: FeishuSheetLimits
  ) {}

  abstract listFiles(params: { parentId?: ParentIdType }): Promise<APIFileItemType[]>;
  abstract getFileDetail(params: { apiFileId: string }): Promise<ApiDatasetResult<ApiDatasetDetailResponse>>;
  abstract getFilePreviewUrl(params: { apiFileId: string }): Promise<string>;
  /** 解析 apiFileId 对应的可读内容类型与真实 token/title；folder/未支持类型抛业务错误 */
  protected abstract resolveContentTarget(apiFileId: string): Promise<FeishuContentTarget>;

  async getFileContent({ apiFileId }: { apiFileId: string; usageId?: string }) {
    const target = await this.resolveContentTarget(apiFileId);
    if (target.kind === 'docx') {
      return readDocxContent(this.client, { token: target.token, title: target.title });
    }
    return readSheetContent(
      this.client,
      { token: target.token, title: target.title },
      this.limits
    );
  }

  getFileRawId = (fileId: string) => fileId;
}

// content/sheet.ts 导出：export type FeishuSheetLimits = { maxRows: number; maxColumns: number; maxCells: number; maxMergedCells: number };
// content/* 只接收 { token, title? } 与 limits，不 import sources 模块
```

| 类/模块 | 职责（单一职责） | 构造注入 / 入参 | 关键方法 / 状态 |
| --- | --- | --- | --- |
| `FeishuClient` | 只关心与飞书 HTTP 通信：创建 axios 客户端、按实例缓存 `tenant_access_token`（并发复用同一 promise、到期前刷新）、业务码成功校验、429 有限次退避重试 | `{ appId, appSecret, baseUrl?, http? }` | `request<T>(url, data?, method?)`（`data` 去掉 `undefined` 后按方法放入 `params` 或请求体，`DELETE` 也走请求体）；私有 `getTenantToken()`；不感知 dataset/provider 概念 |
| `client/feishuError.ts` | 无状态函数：业务码 → `ApiDatasetErrorCode`（5.1 表），把 HTTP/网络错误归一为 `ApiDatasetResult` 或抛出的分类错误 | 无 | `assertResponseSuccess(data)`、`mapFeishuError(error)` |
| `FeishuSource`（抽象基类） | 实现 provider 契约中与来源无关的部分：`getFileContent`（解析 target → 分派 `content/docx.ts` / `content/sheet.ts`）、`getFileRawId`；公共方法 `fetchAllPages`（分页循环与分页标记防死循环）、`metaFailureError`（元数据 failed_list 归类）、`requestPreviewUrl`（用真实文档 token + 类型查询带链接的元数据，链接缺失报错）；声明子类必须实现的列表/详情/预览/目标解析；类内声明 `FeishuContentTarget` | `{ client, limits }` | 抽象 `listFiles`、`getFileDetail`、`getFilePreviewUrl`、`resolveContentTarget`；具体 `getFileContent`、`getFileRawId`、`fetchAllPages`、`metaFailureError`、`requestPreviewUrl` |
| `FeishuDriveSource extends FeishuSource` | 云盘实现：`listFiles` 用 `fetchAllPages` + `folder/docx/sheet` 过滤；`resolveDriveFile` 依次探测 `docx → sheet` 并在实例内缓存 `Map<apiFileId, {docType, title}>`；`getFileDetail` 探测 `docx → sheet → folder`；`getFilePreviewUrl` 先 `resolveContentTarget` 再 `requestPreviewUrl`（首次预览多一次元数据请求）；`resolveContentTarget` 返回 `{kind, token: apiFileId, title}` | `{ client, limits, folderToken }` | 覆盖 `listFiles`、`getFileDetail`、`getFilePreviewUrl`、`resolveContentTarget`；私有 `resolveDriveFile`、`probeMeta` |
| `FeishuWikiSource extends FeishuSource` | Wiki 实现：内部方法 `resolveSpaceId()` 解析并缓存 `space_id`（显式 `wikiSpaceId` 直接返回；留空调用 `wiki/v2/spaces` 分页，恰好 1 个使用、0 个/多个抛 `INVALID_PARAMS`）；`listFiles` 用解析后的空间调 `nodes` 分页并根据 5.2/5.2.1 映射（docx/sheet `file + hasChild`；未支持带子节点 `folder`；叶子过滤；shortcut 解析），列表返回的节点（带 obj_type）写入 `nodeCache`；`getFileDetail` 复用 `mapNode` 的结果；`getFilePreviewUrl` 走公共 `requestPreviewUrl`；`resolveContentTarget` 返回 `{kind: obj_type, token: obj_token, title}` | `{ client, limits, spaceId? }` | 覆盖列表/详情/预览/目标解析；私有 `resolveSpaceId()`（缓存字段 `resolvedSpaceId?`）、`getNodeCached(token)`、`mapNode`、`unsupportedTypeError` |
| `content/docx.ts` | 格式函数（无状态）：读取 docx，并行请求 `raw_content` 与 document 元数据，返回 `{ title, rawText }`；标题缺失时回退 `title` 入参 | `(client, { token, title? })` | `readDocxContent(client, target)` |
| `content/sheet.ts` | 格式函数（无状态）：`readSheetContent({ client, token, title?, limits })` 完成 `sheets/query` 过滤 `resource_type==='sheet'`、按 index 排序、结构上限检查（行/列/单元格/合并面积）、分块 values（超限减半重试）、合并单元格、包围盒裁剪、HTML 渲染；同文件导出类型 `FeishuSheetLimits` 与纯函数 `cellValueToHtmlText`、`escapeHtmlText`、`normalizeSheetMerges`、`applySheetMerges`、`resolveSheetBounds`、`renderSheetSection`、`columnIndexToLetter`、`buildSheetRange` | `({ client, token, title?, limits })`；纯函数无依赖 | `readSheetContent` 及上述纯函数；后续样式扩展集中改 `cellValueToHtmlText`/`renderSheetSection` |
| `api.ts` `useFeishuDatasetRequest` | 组合根 + 配置解析（合并原 `config.ts`）：读取 `feishuServer`，`sourceType = feishuServer.sourceType ?? 'drive'`；按来源取 `folderToken`/`wikiSpaceId`（`drive` 缺 `folderToken` 抛配置错误）；从 `serviceEnv` 组装 `limits`；`new FeishuClient` 后返回 `new FeishuDriveSource(...)` 或 `new FeishuWikiSource(...)`；source 实例本身就是 provider 对象 | `{ feishuServer }` | 保持现有导出与返回形状；provider 的全部方法（含基类的 `getFileContent`）都是箭头函数字段，调用方展开请求对象时不会丢失 `this` |

#### 组合、扩展与测试边界

- **组合根示例（方向）**：
  - `const client = new FeishuClient({ appId: feishuServer.appId, appSecret: feishuServer.appSecret ?? '', baseUrl: getFeishuBaseUrl() })`；
  - 从 `getSystemInstanceConfig().performance.parse` 读取 `xlsxMaxRows/xlsxMaxColumns/xlsxMaxCells/xlsxMaxMergedCells` 组装 `limits`；
  - `(feishuServer.sourceType ?? 'drive') === 'wiki'`：返回 `new FeishuWikiSource({ client, limits, spaceId: feishuServer.wikiSpaceId })`；否则返回 `new FeishuDriveSource({ client, limits, folderToken: feishuServer.folderToken })`；
  - `useFeishuDatasetRequest` 直接返回该 source 实例；`getApiDatasetRequest` 无需改动。
- **缓存与生命周期**：token/空间/节点/类型探测全部是实例字段，随 `getApiDatasetRequest` 每次调用新建；导入、同步、正文读取在一次任务内复用同一实例的 token 与探测缓存，不引入跨请求共享状态。
- **扩展点**：
  - 新增内容格式（bitable/slides）：新增 `content/bitable.ts` 导出读函数，在 `FeishuContentTarget.kind` 与 `FeishuSource.getFileContent` 的分派中加分支，再由 Drive/Wiki 的 `resolveContentTarget` 返回对应 kind；不动列表/树/表格逻辑；
  - 新增数据源类型：继承 `FeishuSource` 实现列表/详情/预览/目标解析，在 `api.ts` 组合根按 `sourceType` 增加分支；
  - 表格样式扩展：改 `content/sheet.ts` 的 `cellValueToHtmlText`/`renderSheetSection`，合并、预算、分块读取不受影响；
  - 现有单测可注入伪造 `FeishuClient`（或 mock `http.request`）构造 Drive/Wiki source，`content/sheet.ts` 的纯函数直接单测，不需要 `vi.mock` 整个模块。
- **错误边界**：`FeishuClient` 只抛分类错误/原始传输错误；`FeishuSource` 子类的 `getFileDetail` 转成 `ApiDatasetResult`；列表和正文继续沿用现有「失败抛出、同步中止/单集合失败」语义；`resolveContentTarget` 的未支持类型错误与现有 `getFileContent` 抛错一致。**所有会返回给调用方的报错文案统一使用英文**，不加多语言词条（数据源报错直接以纯文本返回，没有可挂载的 i18n 机制；日志文案同样为英文）。

## 6. 同步与边界行为

- 导入与定时同步复用现有 `buildApiFileTree` / `buildApiFileRecords` / `buildApiFileSyncPlan`：
  - Wiki 的 `file + hasChild` 节点由通用逻辑派生 `node_token#dir` 同名目录承载正文与子节点（详见 5.2.1）；飞书适配器必须保证 Wiki 分支 docx/sheet 透传 `hasChild: Boolean(node.has_child)`（现有飞书代码写死为 `type === 'folder'`，需改造），`listFiles` 子级调用传入的是 `node_token`，与 Wiki `parent_node_token` 接口一致；派生目录 id 不传回飞书。
  - 未支持节点不进入 `APIFileItemType`，因此不会触发 `onUnknownNode: 'throw'`。
  - 未来支持 bitable/slides 时，原映射为 `folder` 的历史节点会与 `file` 类型冲突，届时按现有钉钉旧目录迁移模式（`planLegacyApiFileFolders`）做一次性目录→正文转换。
- `resolveApiDatasetProvider` 对飞书返回 `basePath`：
  - `drive`：`folderToken`（沿用现有 `folderToken` 作为 startId 的语义）；
  - `wiki`：`undefined`（根列表由 provider 内部使用解析后的 `space_id` 发起；若把 `space_id` 当 `parentId` 传入会被误当成 `parent_node_token`）。`wikiSpaceId` 留空时的空间解析在适配器内部完成。
- 删除语义：与其他数据源一致，远端列表成功但本地集合的 `apiFileId` 缺失时按删除处理。Wiki 下包括应用对节点/空间权限被回收导致列表过滤、同步期间节点被移动等情况（被移动的节点下一轮同步会重新作为新文件导入并重新训练）。列表请求失败（权限、限流重试后仍失败、网络错误）或分页异常（`page_token` 缺失/重复）时中止本轮，不删除本地集合。
- 根容器切换：已有集合时切换 `folderToken` 或 `wikiSpaceId` 仍会按远端缺失触发删除；本期仅在文档提示，不新增保护（`sourceType` 切换已禁止）。
- 单集合正文读取失败（权限、限流、类型变更）沿用现有行为：计入 updateFailed，不删除集合。
- 性能与限流：Wiki 列表 100 次/分钟、每页 50 条，大空间全量拉树耗时较长；`FeishuClient` 对 429（HTTP 状态或业务码 `99991400`）最多重试 2 次，响应带 `Retry-After` 时按它等待（单次最长 30 秒），否则依次等待 1 秒、5 秒；仍失败则中止本轮（不删除）。导入接口为同步执行，超大空间（数千节点）耗时需在 P0 实测评估。
- 日志：新增 `logger.warn/info` 覆盖合并区域丢弃、单元格未知结构、Wiki 空间解析（使用了哪个空间/解析失败原因）、单元格未知结构、类型探测失败等关键分支，不打印 token/secret。

## 7. 兼容性影响

| 项 | 影响 |
| --- | --- |
| 存量飞书知识库 | 无需迁移；无 `sourceType` 按 `drive` 解释，沿用 `folderToken` |
| 回滚到旧版本 | 新版写入的知识库配置没有 `folderToken`，旧版本会把它当作未配置外部知识库：不报错，但来源配置在界面上不可见、同步停止；重新升级后配置恢复。回滚前需要确认没有已创建的知识库类型数据集 |
| 存量云盘知识库开启 `syncAll` | 下次同步开始导入云盘中的 sheet（已确认） |
| 云盘列表/详情/预览 | 新增 sheet 支持；docx 行为与文案不变 |
| 其他 provider（custom/yuque/dingtalk） | 无改动；provider 契约不变 |
| `pro` 子模块 | 无改动；同步复用通用 `hasChild` 文件逻辑，仅回归验证 |
| 表格正文格式 | 新增的 sheet 集合 `rawText` 为 HTML 表格片段（含 `rowspan/colspan`）；docx 仍为 `raw_content` 纯文本；无存量 sheet 集合，不影响已有数据；训练/分块仍按字符串处理 |
| Wiki 文档下挂子文档 | 层级拆为「同名派生目录 `{node_token}#dir` + 正文」，派生目录为 folder 类型；不影响云盘知识库 |
| 公开 API | `apiDatasetServer.feishuServer` 响应新增 `sourceType`、`wikiSpaceId`；`folderToken` 在云盘类型下仍必填，原有只带 `folderToken` 的请求兼容 |
| 文档 | 更新飞书知识库接入说明与权限要求 |

## 8. 测试设计

### 8.1 单元测试

`packages/service/test/core/dataset/apiDataset/feishuDataset/api.test.ts`（扩展现有 mock 风格）：

- 配置校验：`drive`（含 `sourceType` 缺省）缺 `folderToken` 校验失败；`drive + folderToken` 通过；`wiki` 不带 `wikiSpaceId` 通过；`wiki + wikiSpaceId` 通过；`filterApiDatasetServerPublicData` 输出 `sourceType/folderToken/wikiSpaceId` 且隐藏 `appSecret`。
- 云盘列表：`folder/docx/sheet` 保留，`bitable/slides/image` 过滤；分页。
- Wiki 空间解析：`wikiSpaceId` 非空直接使用且不请求空间列表；留空且空间列表恰好 1 个时使用并缓存；0 个报错提示；多于 1 个报错提示；空间列表分页（空 items + has_more）；`page_token` 缺失/重复抛错；空间列表请求失败中止。
- Wiki 列表：`page_size=50`、根节点不传 `parent_node_token`、子节点传 `parent_node_token`；空 `items` + `has_more=true` 继续翻页；`page_token` 重复/缺失抛错；节点映射（docx/sheet → file，`hasChild` 透传 true/false；未支持带子节点 → folder；未支持叶子过滤；shortcut；时间转换）。
- Wiki 层级映射：docx/sheet 且 `has_child=true` 返回 `type:'file', hasChild:true`；验证与通用 `buildApiFileTree`/`buildApiFileRecords` 串联后生成 `node_token#dir` 目录 + 正文记录，子级 `listFiles` 使用 `node_token` 作为 `parent_node_token`、不使用 `#dir`；`getFileDetail` Wiki 分支返回 `hasChild` 与列表一致；无子节点时不生成派生目录（行为由通用逻辑单测覆盖即可，飞书单测断言映射结果）。
- 类型解析：云盘 docx/sheet 探测与 970005 回退、970003 权限不继续探测、实例缓存；Wiki `get_node` 成功与 131005/131006 映射。
- 正文：docx（云盘/Wiki，验证使用 `obj_token`）；sheet 输出 HTML：支持多工作表并按 `index` 排序拼接、隐藏表读取、空表跳过、转义字符（`<>&"'`）与换行 `<br/>`、合并单元格（横向/纵向/块合并、rowspan/colspan 属性、从属格不输出、空值合并、跨读取边界裁剪、越界/倒置/重叠合并防御不抛错）、尾空行列裁剪、结构上限检查（单表行数、单表列数、累计单元格数、累计合并单元格面积任一超限时报错且不读取单元格；非 sheet 资源不计入）、分块读取、分块超限减半重试（按实现）、错误映射；未支持类型报错。
- 代码结构单测（5.8）：`FeishuClient` token 缓存/并发复用/过期刷新/429 重试；`FeishuWikiSource` 的空间解析（显式 `wikiSpaceId` 不请求列表；留空时 0/1/多空间判定与 `resolvedSpaceId` 缓存）与节点映射；`FeishuDriveSource`/`FeishuWikiSource` 可注入伪造 client 构造，基类 `FeishuSource.getFileContent` 按 `resolveContentTarget` 的 kind 分派 `content/docx.ts` / `content/sheet.ts`；`content/sheet.ts` 纯函数独立单测，不 mock 网络。
- 详情：云盘三类型探测与失败分类；Wiki 类型/目录/不支持/不存在/无权限、hasChild。
- 预览：云盘 docx/sheet `metas` 正确 `doc_type` 与 `with_url`；Wiki 先 `get_node` 再按 `obj_token/obj_type` 请求。
- token 缓存：同实例多次请求只换取一次 token；过期后刷新；并发复用同一 promise。

`packages/service/test/core/dataset/apiDataset/feishuDatasetInternal.test.ts`、新增 sheet 单测与适配器类单测：HTML 纯函数边界（转义、列号转换、合并规范化/应用、包围盒裁剪、多表拼接按 `index` 排序、结构上限检查：行/列/单元格/合并面积各自超限报错且不读取单元格、越界或非法合并区域不计入合并面积）；单元格样式容错用例（文本、数字、公式结果、日期、富文本、链接、提及、附件、空值、未知结构）全部不抛错且输出合法 HTML，仅对文本和数字单元格断言内容准确。类单测：`FeishuClient`、`FeishuDriveSource`、`FeishuWikiSource`（含内部 `resolveSpaceId`）通过构造注入伪造 client 测试；`content/sheet.ts` 纯函数直接导入测试。

`pro/admin/test/service/core/dataset/dataset/sync.test.ts`：使用现有 `hasChild` 文件节点回归用例（同步已有钉钉覆盖）确认 Wiki 经同一通用路径导入/同步/删除时不需要额外分支；删除语义回归（列表成功但节点缺失按删除处理；列表失败中止不删除）。

`packages/global/test/core/dataset/apiDataset/{type,utils}.test.ts`：schema 条件必填（drive 必填 folderToken、wiki 可省略 wikiSpaceId）、`sourceType` 缺省按 drive 校验、public data 过滤。

### 8.2 验收场景

用户在飞书云盘文件夹放置 1 个 docx 与 1 个电子表格，在飞书知识空间建立包含 docx、电子表格、多维表格、幻灯片及子目录的层级；在 FastGPT 分别创建两个飞书知识库：

1. 云盘知识库导入后包含 docx 与 sheet 两个正文集合（bitable/slides 不出现），训练成功且可检索表格单元格文本；
2. Wiki 知识库导入后目录层级与飞书一致，docx/sheet 可训练，多维表格/幻灯片被过滤且其下子目录（若有）仍可见；文档下挂子文档时本地显示为「同名目录 + 正文 + 子节点」，正文可训练；删除文档时同名目录一并清理，子节点清空时目录收起；
3. 修改标题、移动节点、删除节点后定时同步正确更新，删除的集合被清理；
4. 回收应用对某 Wiki 节点的权限后触发同步：对应本地集合被删除，其余集合不受影响；
5. 存量云盘知识库升级后配置详情显示 `folderToken/sourceType`，导入、同步、预览正常；切换到知识库来源被拒绝；
6. Wiki 知识库不填写 `Wiki Space ID` 且应用只加入一个空间时能正常导入；应用加入多个空间且未填写时保存后列表报错提示填写；不填写时配置详情显示「自动解析」；
7. 含公式、日期、合并单元格、链接等特殊样式的电子表格读取成功不报错；无特殊格式的表格内容与飞书显示一致；输出为 HTML 表格片段，合并单元格以 `rowspan/colspan` 正确还原（实测「部门OKR」表 A1:H1 为 `colspan=8`、O1~O3 纵向合并为 `rowspan=3`），从属格不再重复输出空单元格；
8. 含多个工作表的电子表格（含隐藏表和空表）按 `index` 顺序输出多个 `<section>`；任一工作表行数/列数、整个表格单元格总数或合并单元格总面积超过系统 XLSX 解析上限时，读取报错并进入单集合失败流程（训练失败、同步不删除集合）。

### 8.3 真实飞书集成测试

用环境变量指定真实飞书应用与已有容器，测试过程中创建临时资源、结束时清理。只在本地 shell 设置环境变量，不写入仓库；接口基址沿用现有 `FEISHU_BASE_URL`。

| 变量 | 用途 |
| --- | --- |
| `FASTGPT_TEST_FEISHU_APP_ID` | 自建应用 App ID |
| `FASTGPT_TEST_FEISHU_APP_SECRET` | 自建应用 App Secret |
| `FASTGPT_TEST_FEISHU_DRIVE_FOLDER_TOKEN` | 已存在的云盘文件夹，测试在其下创建临时内容 |
| `FASTGPT_TEST_FEISHU_WIKI_SPACE_ID` | 已存在的知识空间，应用须已是空间成员 |

- 位置：`packages/service/test/integrations/apiDataset/feishu.integration.test.ts`，并登记到 `packages/service/test/integrations/README.md`。
- 运行：`FASTGPT_TEST_FEISHU_APP_ID`、`FASTGPT_TEST_FEISHU_APP_SECRET`、`FASTGPT_TEST_FEISHU_WIKI_SPACE_ID` 缺任意一个时整组跳过；未提供 `FASTGPT_TEST_FEISHU_DRIVE_FOLDER_TOKEN` 时只跳过云盘用例。不影响默认单测；单独运行时指定文件路径，批量运行时用 `FASTGPT_TEST_MODE=integration pnpm test`（沿用仓库现有集成测试约定）。
- 只测飞书适配器，不使用单测里对网络请求的 mock。
- 测试流程（2026-12-23 已在真实飞书实现并运行）：
  1. 准备：资源创建成功后先登记到清理列表，再写入内容，保证准备中途失败时也能清理。
     - 云盘（需要文件夹 token）：在指定文件夹下新建一个子目录、一个电子表格（写入两行、合并首行两个单元格、追加一个带内容的隐藏工作表）；在应用根目录新建一个带段落的文档，通过 token 直接读取。
     - 知识库：新建一篇父文档（写入段落），下面挂一个子文档和一个子表格（写入两行）。
  2. 用例（串行执行，单次运行约 16 次 Wiki 接口调用）：
     - 知识库空间 ID 留空时按应用可访问的空间数量解析：恰有一个空间时能列出本次创建的节点，不唯一时返回提示填写空间 ID 的错误；
     - 知识库节点列表：带子页面的文档映射为 `type:'file', hasChild:true`，子节点可列出；
     - 通用树逻辑为带子页面的文档派生 `节点#dir` 同名目录，正文与子节点都挂在该目录下；
     - 知识库正文通过文档对象 token（`obj_token`）读取文档与表格；
     - 知识库详情与预览链接；
     - 云盘列表、电子表格 HTML（合并单元格、多工作表、隐藏表）、文档正文、详情与预览。
  3. 清理：`afterAll` 中逐个删除本次创建的资源，先删子节点再删父节点；每个资源单独处理异常，失败只记录日志。
- 实测的飞书接口（与设计阶段的假设不一致处已按实测修正）：
  - 新建电子表格 `POST /sheets/v3/spreadsheets`（可用 `folder_token` 指定文件夹）；写入 `PUT /sheets/v2/spreadsheets/{token}/values`，区间必须用 `sheet_id` 而不是工作表标题；合并单元格 `POST .../merge_cells`，请求体为 `{ range: 'sheetId!A1:B1', mergeType: 'MERGE_ALL' }`；增删工作表与设置隐藏 `POST .../sheets_batch_update`。
  - 新建文档 `POST /docx/v1/documents`，写入段落 `POST /docx/v1/documents/{id}/blocks/{id}/children`。
  - 新建知识库节点 `POST /wiki/v2/spaces/{space_id}/nodes`（`obj_type` 为 `docx` 或 `sheet`）；删除节点 `DELETE /wiki/v2/spaces/{space_id}/nodes/{obj_token}`，路径参数是文档对象 token，请求体为 `{ obj_type }`，删除是异步任务。
  - 删除云盘文件 `DELETE /drive/v1/files/{token}?type=folder|docx|sheet`。
  - 知识库根节点的 `parent_node_token` 是空字符串而不是缺失，适配器统一归一为 `null`。
  - 电子表格内嵌的多维表格在 `sheets/query` 中以 `resource_type: 'bitable'` 出现，用它的 `sheet_id` 读取值会返回 `90215 not found sheetId`，读取时必须跳过。
- 运行结果（2026-12-23）：知识库部分 5 个用例在真实租户通过，运行后知识空间与云盘根目录无残留；云盘部分 4 个用例因尚未提供测试文件夹 token 未运行。分页（需要超过 50 个节点）、内嵌多维表格和特殊样式表格的真实夹具未纳入自动化，仍按 8.4 人工验证。

### 8.4 P0 真实租户验证项

- Wiki 授权（应用加入空间/节点协作者）、`get_node` 返回字段（shortcut、纯目录节点、`has_child`）。
- 文档下挂子文档：节点 `has_child` 取值与子节点列表 `parent_node_token=node_token` 的返回；文档节点下既有正文又有子节点（含层级）的 mapping；`getFileDetail` 的 `hasChild` 与列表一致。
- 空间列表接口 `/wiki/v2/spaces` 在应用加入 0 个/1 个/多个空间时的返回形态（items、`space_type`、`has_more`、空列表行为），确认 `wikiSpaceId` 留空自动解析口径。
- `sheets/v3` query 返回的 `grid_properties` 与隐藏表字段；`values` 接口的 `valueRenderOption=ToString` 行为与 10MB 限制；合并单元格 `merges` 的 0 起始索引口径与端点包含性（实测 A1:H1 为 `end_column_index=7`，据此按包含端点处理）；`values` 合并区域从属格返回 `null`；富文本、链接、日期等样式的实际返回结构；大表读取耗时。
- Wiki 节点列表在无权限节点存在时的返回形态（空 items + has_more）。
- 私有化 `FEISHU_BASE_URL` 下 `metas/batch_query` 对 sheet 与 Wiki 对象的 `with_url` 返回。

## 9. 实施顺序

1. 全局契约：`FeishuServerSchema`（`sourceType/folderToken/wikiSpaceId` 条件校验）、`filterApiDatasetServerPublicData`、`resolveApiDatasetProvider` + 单测。
2. 适配器骨架（5.8）：`FeishuClient`/错误映射 → 抽象基类 `FeishuSource` + `FeishuDriveSource`/`FeishuWikiSource`（内含空间解析）→ `content/docx.ts` → `content/sheet.ts`（HTML、合并单元格、多 sheet 上限与预算、样式容错）→ `api.ts` 组合根（含配置解析）+ 单测。
3. 详细行为接入：Wiki 空间解析（`wikiSpaceId` 留空列空间）→ 云盘 docx/sheet 列表与类型解析 → Wiki 列表与 `get_node`（`hasChild` 透传、带子文档文档节点按通用树派生目录的映射）+ 单测 → 正文分派 → 详情/预览 + env 上限变量。
4. 真实飞书集成测试（`feishu.integration.test.ts` + README），覆盖多 sheet、合并单元格 HTML 输出与带子文档节点层级。
5. `update.ts` sourceType 不可变校验 + API 测试。
6. 前端表单/详情/文案/文档更新。
7. 回归：飞书现有测试、pro sync 测试（含 `hasChild` 文件路径）、相关 typecheck。
