import type { FeishuServerType } from '@fastgpt/global/core/dataset/apiDataset/type';
import { getSystemInstanceConfig } from '../../../../common/system/systemInstanceConfig/runtime';
import { FeishuClient } from './client/FeishuClient';
import type { FeishuSheetLimits } from './content/sheet';
import { FeishuDriveSource } from './sources/FeishuDriveSource';
import { FeishuWikiSource } from './sources/FeishuWikiSource';

/**
 * 飞书数据源入口（组合根）：解析配置、读取表格上限、创建客户端，按 sourceType 返回云盘或知识库数据源。
 * 返回的对象即 provider 契约本身；缓存都属于本次实例，不跨请求共享。
 */
export const useFeishuDatasetRequest = ({ feishuServer }: { feishuServer: FeishuServerType }) => {
  const client = new FeishuClient({
    appId: feishuServer.appId,
    appSecret: feishuServer.appSecret
  });
  // 表格结构上限沿用系统解析配置，与本地 XLSX 文件解析保持一致
  const parseConfig = getSystemInstanceConfig().performance.parse;
  const limits: FeishuSheetLimits = {
    maxRows: parseConfig.xlsxMaxRows ?? 100000,
    maxColumns: parseConfig.xlsxMaxColumns ?? 1000,
    maxCells: parseConfig.xlsxMaxCells ?? 1000000,
    maxMergedCells: parseConfig.xlsxMaxMergedCells ?? 1000000
  };

  // 缺省 sourceType 按 drive 解释，兼容只保存了 folderToken 的存量配置
  if (feishuServer.sourceType === 'wiki') {
    return new FeishuWikiSource({ client, limits, spaceId: feishuServer.wikiSpaceId });
  }
  if (!feishuServer.folderToken) {
    throw new Error('Feishu drive dataset configuration is missing folderToken');
  }
  return new FeishuDriveSource({ client, limits, folderToken: feishuServer.folderToken });
};
