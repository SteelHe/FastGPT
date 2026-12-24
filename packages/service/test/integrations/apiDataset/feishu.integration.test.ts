import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { getSafeHttpErrorLog } from '@fastgpt/service/common/api/httpError';
import { isNormalizedFeishuError } from '@fastgpt/service/core/dataset/apiDataset/feishuDataset/client/feishuError';
import { FeishuClient } from '@fastgpt/service/core/dataset/apiDataset/feishuDataset/client/FeishuClient';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { FeishuDriveSource } from '@fastgpt/service/core/dataset/apiDataset/feishuDataset/sources/FeishuDriveSource';
import { FeishuWikiSource } from '@fastgpt/service/core/dataset/apiDataset/feishuDataset/sources/FeishuWikiSource';
import {
  buildApiFileRecords,
  buildApiFileTree
} from '@fastgpt/service/core/dataset/apiDataset/tree';

/**
 * 真实飞书集成测试：通过环境变量指定测试应用、一个云盘文件夹和一个知识空间。
 * 测试会在其中创建临时资源并在结束后删除；变量不全时整组跳过，不进入默认单测。
 * 凭据只在本地设置，不要写入仓库。
 */
const appId = process.env.FASTGPT_TEST_FEISHU_APP_ID;
const appSecret = process.env.FASTGPT_TEST_FEISHU_APP_SECRET;
const driveFolderToken = process.env.FASTGPT_TEST_FEISHU_DRIVE_FOLDER_TOKEN;
const wikiSpaceId = process.env.FASTGPT_TEST_FEISHU_WIKI_SPACE_ID;
const enabled = Boolean(appId && appSecret && wikiSpaceId);
// 云盘用例需要一个应用有权限访问的文件夹；未提供时只运行知识库用例
const hasDrive = Boolean(enabled && driveFolderToken);

const parseConfig = getSystemInstanceConfig().performance.parse;
const limits = {
  maxRows: parseConfig.xlsxMaxRows ?? 100000,
  maxColumns: parseConfig.xlsxMaxColumns ?? 1000,
  maxCells: parseConfig.xlsxMaxCells ?? 1000000,
  maxMergedCells: parseConfig.xlsxMaxMergedCells ?? 1000000
};
const logger = getLogger(LogCategories.MODULE.DATASET.API_DATASET);
/** 业务码失败带飞书返回的原因，传输层异常只保留脱敏后的状态信息。 */
const describeCleanupError = (error: unknown) =>
  isNormalizedFeishuError(error)
    ? { code: error.code, message: error.message }
    : getSafeHttpErrorLog(error);
const runId = Date.now().toString(36);
const name = (label: string) => `FastGPT 集成测试-${label}-${runId}`;

describe.runIf(enabled).sequential('飞书数据源适配器（真实飞书）', () => {
  /** 本组创建的全部临时资源，结束时逐个删除；单个删除失败只记录，不影响其余清理。 */
  const ownedDrive: { token: string; type: 'folder' | 'docx' | 'sheet' }[] = [];
  const ownedWiki: { objToken: string; objType: 'docx' | 'sheet' }[] = [];

  let admin: FeishuClient;
  let drive: FeishuDriveSource | undefined;
  let wiki: FeishuWikiSource;
  let fixtures: {
    folderToken?: string;
    driveDocxToken?: string;
    driveSheetToken?: string;
    wikiParentNode: string;
    wikiChildDocxNode: string;
    wikiChildSheetNode: string;
  };

  const addDocxParagraph = async (documentId: string, text: string) => {
    await admin.request(
      `/open-apis/docx/v1/documents/${documentId}/blocks/${documentId}/children`,
      {
        children: [{ block_type: 2, text: { elements: [{ text_run: { content: text } }] } }],
        index: 0
      },
      'POST'
    );
  };

  /** 只创建空的电子表格。调用方拿到 token 后先登记到清理列表，再写入内容，避免写入失败时留下无人清理的文件。 */
  const createSpreadsheet = async (title: string, folderToken?: string) => {
    const created = await admin.request<{
      spreadsheet: { spreadsheet_token: string };
      sheets: { sheet_id: string }[];
    }>('/open-apis/sheets/v3/spreadsheets', { title, folder_token: folderToken }, 'POST');

    return {
      spreadsheetToken: created.spreadsheet.spreadsheet_token,
      firstSheetId: created.sheets[0].sheet_id
    };
  };

  /** 写入两行内容，合并首行两个单元格，再追加一个带内容的隐藏工作表。 */
  const populateSpreadsheet = async (spreadsheetToken: string, firstSheetId: string) => {
    await admin.request(
      `/open-apis/sheets/v2/spreadsheets/${spreadsheetToken}/values`,
      {
        valueRange: {
          range: `${firstSheetId}!A1:B2`,
          values: [
            ['合并标题', null],
            ['甲', '乙']
          ]
        }
      },
      'PUT'
    );
    await admin.request(
      `/open-apis/sheets/v2/spreadsheets/${spreadsheetToken}/merge_cells`,
      {
        range: `${firstSheetId}!A1:B1`,
        mergeType: 'MERGE_ALL'
      },
      'POST'
    );
    const added = await admin.request<{
      replies: { addSheet: { properties: { sheetId: string } } }[];
    }>(
      `/open-apis/sheets/v2/spreadsheets/${spreadsheetToken}/sheets_batch_update`,
      { requests: [{ addSheet: { properties: { title: '隐藏表', index: 1 } } }] },
      'POST'
    );
    const hiddenSheetId = added.replies[0].addSheet.properties.sheetId;
    await admin.request(
      `/open-apis/sheets/v2/spreadsheets/${spreadsheetToken}/values_batch_update`,
      {
        valueRanges: [{ range: `${hiddenSheetId}!A1`, values: [['隐藏表内容']] }]
      },
      'PUT'
    );
    await admin.request(
      `/open-apis/sheets/v2/spreadsheets/${spreadsheetToken}/sheets_batch_update`,
      {
        requests: [{ updateSheet: { properties: { sheetId: hiddenSheetId, hidden: true } } }]
      },
      'POST'
    );
  };

  /** 云盘用例的入口：未提供测试文件夹时这些用例会被跳过，不会走到这里。 */
  const getDrive = () => {
    if (!drive || !fixtures.folderToken || !fixtures.driveDocxToken || !fixtures.driveSheetToken) {
      throw new Error('未配置 FASTGPT_TEST_FEISHU_DRIVE_FOLDER_TOKEN');
    }
    return {
      drive,
      folderToken: fixtures.folderToken,
      driveDocxToken: fixtures.driveDocxToken,
      driveSheetToken: fixtures.driveSheetToken
    };
  };

  beforeAll(
    async () => {
      admin = new FeishuClient({ appId: appId!, appSecret: appSecret });
      wiki = new FeishuWikiSource({ client: admin, limits, spaceId: wikiSpaceId! });

      // 知识库：一篇带子节点的文档（子文档 + 子表格），用于验证层级与正文读取
      const createWikiNode = async (objType: 'docx' | 'sheet', title: string, parent?: string) => {
        const node = await admin.request<{ node: { node_token: string; obj_token: string } }>(
          `/open-apis/wiki/v2/spaces/${wikiSpaceId}/nodes`,
          { obj_type: objType, node_type: 'origin', title, parent_node_token: parent },
          'POST'
        );
        ownedWiki.push({ objToken: node.node.obj_token, objType });
        return node.node;
      };
      const parent = await createWikiNode('docx', name('父文档'));
      await addDocxParagraph(parent.obj_token, `知识库父文档正文-${runId}`);
      const childDocx = await createWikiNode('docx', name('子文档'), parent.node_token);
      await addDocxParagraph(childDocx.obj_token, `知识库子文档正文-${runId}`);
      const childSheet = await createWikiNode('sheet', name('子表格'), parent.node_token);
      const childSheetInfo = await admin.request<{ sheets: { sheet_id: string }[] }>(
        `/open-apis/sheets/v3/spreadsheets/${childSheet.obj_token}/sheets/query`,
        {},
        'GET'
      );
      await admin.request(
        `/open-apis/sheets/v2/spreadsheets/${childSheet.obj_token}/values`,
        {
          valueRange: {
            range: `${childSheetInfo.sheets[0].sheet_id}!A1:B2`,
            values: [
              ['项目', '进度'],
              ['知识库', 0.5]
            ]
          }
        },
        'PUT'
      );

      fixtures = {
        wikiParentNode: parent.node_token,
        wikiChildDocxNode: childDocx.node_token,
        wikiChildSheetNode: childSheet.node_token
      };

      if (!hasDrive) return;

      // 云盘：子目录、电子表格；文档接口只能建在应用根目录，通过 token 直接读取
      drive = new FeishuDriveSource({ client: admin, limits, folderToken: driveFolderToken! });
      const folder = await admin.request<{ token: string }>(
        '/open-apis/drive/v1/files/create_folder',
        { folder_token: driveFolderToken, name: name('目录') },
        'POST'
      );
      ownedDrive.push({ token: folder.token, type: 'folder' });
      const driveSheet = await createSpreadsheet(name('云盘表格'), driveFolderToken);
      ownedDrive.push({ token: driveSheet.spreadsheetToken, type: 'sheet' });
      await populateSpreadsheet(driveSheet.spreadsheetToken, driveSheet.firstSheetId);
      const driveDocx = await admin.request<{ document: { document_id: string } }>(
        '/open-apis/docx/v1/documents',
        { title: name('云盘文档') },
        'POST'
      );
      ownedDrive.push({ token: driveDocx.document.document_id, type: 'docx' });
      await addDocxParagraph(driveDocx.document.document_id, `云盘文档正文-${runId}`);

      fixtures = {
        ...fixtures,
        folderToken: folder.token,
        driveDocxToken: driveDocx.document.document_id,
        driveSheetToken: driveSheet.spreadsheetToken
      };
    },
    // 夹具创建包含十几次串行飞书请求，遇到限流退避时需要更长的准备时间
    120000
  );

  afterAll(async () => {
    // 先删子节点再删父节点；删除接口按对象 token 删除并在请求体里指定对象类型
    for (const item of [...ownedWiki].reverse()) {
      try {
        await admin.request(
          `/open-apis/wiki/v2/spaces/${wikiSpaceId}/nodes/${item.objToken}`,
          { obj_type: item.objType },
          'DELETE'
        );
      } catch (error) {
        logger.warn('Feishu integration cleanup failed: wiki node', {
          objType: item.objType,
          error: describeCleanupError(error)
        });
      }
    }
    for (const item of ownedDrive) {
      try {
        await admin.request(
          `/open-apis/drive/v1/files/${item.token}?type=${item.type}`,
          {},
          'DELETE'
        );
      } catch (error) {
        logger.warn('Feishu integration cleanup failed: drive file', {
          type: item.type,
          error: describeCleanupError(error)
        });
      }
    }
  });

  it.runIf(hasDrive)('云盘列表包含新建的子目录和电子表格', async () => {
    const { drive, folderToken, driveSheetToken } = getDrive();
    const items = await drive.listFiles({});
    const ids = items.map((item) => item.id);

    expect(ids).toContain(folderToken);
    expect(ids).toContain(driveSheetToken);
    expect(items.find((item) => item.id === folderToken)).toMatchObject({
      type: 'folder',
      hasChild: true
    });
    expect(items.find((item) => item.id === driveSheetToken)).toMatchObject({
      type: 'file',
      hasChild: false
    });
  });

  it.runIf(hasDrive)('云盘电子表格输出 HTML：合并单元格、多工作表与隐藏表', async () => {
    const { drive, driveSheetToken } = getDrive();
    const content = await drive.getFileContent({ apiFileId: driveSheetToken });

    expect(content.title).toContain('云盘表格');
    expect(content.rawText).toContain('<td colspan="2">合并标题</td>');
    expect(content.rawText).toContain('<td>甲</td><td>乙</td>');
    // 默认工作表 + 追加的隐藏工作表
    expect(content.rawText.match(/<section /g)).toHaveLength(2);
    expect(content.rawText).toContain('隐藏表内容');
    expect(content.rawText).not.toContain('[内容已截断]');
  });

  it.runIf(hasDrive)('云盘文档读取正文和标题', async () => {
    const { drive, driveDocxToken } = getDrive();
    const content = await drive.getFileContent({ apiFileId: driveDocxToken });

    expect(content.rawText).toContain(`云盘文档正文-${runId}`);
    expect(content.title).toContain('云盘文档');
  });

  it.runIf(hasDrive)('云盘详情与预览链接', async () => {
    const { drive, folderToken, driveSheetToken } = getDrive();
    expect(await drive.getFileDetail({ apiFileId: folderToken })).toMatchObject({
      success: true,
      data: { type: 'folder', hasChild: true }
    });
    expect(await drive.getFileDetail({ apiFileId: driveSheetToken })).toMatchObject({
      success: true,
      data: { type: 'file', hasChild: false }
    });
    await expect(drive.getFilePreviewUrl({ apiFileId: driveSheetToken })).resolves.toEqual(
      expect.stringContaining('feishu')
    );
  });

  it('知识库空间 ID 留空时按应用可访问的空间数量解析', async () => {
    const spaces = await admin.request<{ items: { space_id: string }[] }>(
      '/open-apis/wiki/v2/spaces',
      { page_size: 50 },
      'GET'
    );
    const source = new FeishuWikiSource({ client: admin, limits });

    if (spaces.items.length === 1) {
      // 应用只加入了一个空间：自动解析到该空间，能列出本次创建的节点
      const items = await source.listFiles({});
      expect(items.map((item) => item.id)).toContain(fixtures.wikiParentNode);
    } else {
      // 空间不唯一时不做猜测，提示填写空间 ID
      await expect(source.listFiles({})).rejects.toMatchObject({
        success: false,
        code: 'INVALID_PARAMS',
        message: expect.stringContaining('Wiki Space ID')
      });
    }
  });

  it('知识库节点列表：带子页面的文档是可展开的文件', async () => {
    const roots = await wiki.listFiles({});
    const parent = roots.find((item) => item.id === fixtures.wikiParentNode);

    expect(parent).toMatchObject({ type: 'file', hasChild: true, parentId: null });

    const children = await wiki.listFiles({ parentId: fixtures.wikiParentNode });
    expect(children.map((item) => item.id).sort()).toEqual(
      [fixtures.wikiChildDocxNode, fixtures.wikiChildSheetNode].sort()
    );
    expect(children.every((item) => item.type === 'file' && !item.hasChild)).toBe(true);
  });

  it('通用树逻辑为带子页面的文档派生同名目录', async () => {
    const roots = await wiki.listFiles({});
    const seed = roots.find((item) => item.id === fixtures.wikiParentNode);
    if (!seed) throw new Error('未找到测试用的父文档节点');

    const records = buildApiFileRecords(
      await buildApiFileTree({ request: wiki, seeds: [seed], onUnknownNode: 'skip' })
    );

    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'folder',
          apiFileId: `${fixtures.wikiParentNode}#dir`,
          sourceId: fixtures.wikiParentNode
        }),
        expect.objectContaining({
          type: 'file',
          apiFileId: fixtures.wikiParentNode,
          parentDirId: `${fixtures.wikiParentNode}#dir`
        }),
        expect.objectContaining({
          type: 'file',
          apiFileId: fixtures.wikiChildSheetNode,
          parentDirId: `${fixtures.wikiParentNode}#dir`
        })
      ])
    );
  });

  it('知识库正文通过文档对象 token 读取', async () => {
    const sheet = await wiki.getFileContent({ apiFileId: fixtures.wikiChildSheetNode });
    expect(sheet.rawText).toContain('<td>项目</td><td>进度</td>');
    expect(sheet.rawText).toContain('<td>知识库</td><td>0.5</td>');

    const docx = await wiki.getFileContent({ apiFileId: fixtures.wikiChildDocxNode });
    expect(docx.rawText).toContain(`知识库子文档正文-${runId}`);
  });

  it('知识库详情与预览链接', async () => {
    expect(await wiki.getFileDetail({ apiFileId: fixtures.wikiParentNode })).toMatchObject({
      success: true,
      data: { type: 'file', hasChild: true }
    });
    expect(await wiki.getFileDetail({ apiFileId: fixtures.wikiChildDocxNode })).toMatchObject({
      success: true,
      data: { type: 'file', hasChild: false }
    });
    await expect(
      wiki.getFilePreviewUrl({ apiFileId: fixtures.wikiChildDocxNode })
    ).resolves.toEqual(expect.stringContaining('feishu'));
  });
});
