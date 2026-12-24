import type {
  APIFileItemType,
  ApiDatasetDetailResponse,
  ApiDatasetResult
} from '@fastgpt/global/core/dataset/apiDataset/type';
import {
  toApiDatasetError,
  toApiDatasetSuccess
} from '@fastgpt/global/core/dataset/apiDataset/utils';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { classifyFeishuError } from '../client/feishuError';
import type { FeishuRequester } from '../client/FeishuClient';
import type { FeishuSheetLimits } from '../content/sheet';
import { FeishuSource, type FeishuContentTarget } from './FeishuSource';

const SUPPORTED_CONTENT_TYPES = ['docx', 'sheet'] as const;
type SupportedContentType = (typeof SUPPORTED_CONTENT_TYPES)[number];

type WikiNode = {
  node_token: string;
  obj_token?: string;
  obj_type?: string;
  parent_node_token?: string;
  node_type?: string;
  has_child?: boolean;
  title?: string;
  obj_create_time?: string | number;
  obj_edit_time?: string | number;
};

type WikiNodeListResponse = {
  items?: WikiNode[];
  has_more?: boolean;
  page_token?: string;
};

type WikiSpaceListResponse = {
  items?: { space_id: string; space_type?: string; name?: string }[];
  has_more?: boolean;
  page_token?: string;
};

const isSupportedContentType = (value: unknown): value is SupportedContentType =>
  SUPPORTED_CONTENT_TYPES.some((type) => type === value);

/** 秒级时间戳（字符串或数字）转 Date；非有限值回退到纪元时间，与其它数据源的兜底一致。 */
const parseWikiTime = (value: string | number | undefined) => {
  const millis = Number(value) * 1000;
  return Number.isFinite(millis) ? new Date(millis) : new Date(0);
};

/** Wiki 数据源：知识空间解析、节点列表、节点缓存、详情与预览。 */
export class FeishuWikiSource extends FeishuSource {
  private readonly configuredSpaceId?: string;
  private resolvedSpaceId?: string;
  private readonly nodeCache = new Map<string, WikiNode>();

  constructor({
    client,
    limits,
    spaceId
  }: {
    client: FeishuRequester;
    limits: FeishuSheetLimits;
    spaceId?: string;
  }) {
    super({ client, limits });
    this.configuredSpaceId = spaceId?.trim() || undefined;
  }

  /** 显式配置直接使用；留空时列出应用可访问的知识空间，恰好一个才使用，避免拉错空间导致误删。 */
  private resolveSpaceId = async (): Promise<string> => {
    if (this.resolvedSpaceId) return this.resolvedSpaceId;
    if (this.configuredSpaceId) {
      // 空间 ID 是纯数字；文档链接 /wiki/<token> 末尾是节点 token，直接拦截避免透出飞书的
      // “space_id is not int”原始报错
      if (!/^\d+$/.test(this.configuredSpaceId)) {
        throw toApiDatasetError({
          code: 'INVALID_PARAMS',
          status: 400,
          message:
            'Invalid Feishu wiki space ID. Fill in the numeric space ID after /wiki/space/ in the wiki space URL; a token after /wiki/ in a document URL is not a space ID'
        });
      }
      this.resolvedSpaceId = this.configuredSpaceId;
      return this.resolvedSpaceId;
    }

    const spaces = await this.fetchAllPages<NonNullable<WikiSpaceListResponse['items']>[number]>({
      paginationMessage: 'Feishu wiki space list pagination token is missing or repeated',
      requestPage: async (pageToken) => {
        const data = await this.client.request<WikiSpaceListResponse>(
          '/open-apis/wiki/v2/spaces',
          { page_size: 50, page_token: pageToken },
          'GET'
        );
        if (!data || !Array.isArray(data.items)) {
          throw new Error('Feishu wiki space list response is missing or malformed');
        }
        return {
          items: data.items,
          hasMore: Boolean(data.has_more),
          nextPageToken: data.page_token
        };
      }
    });

    if (spaces.length !== 1) {
      throw toApiDatasetError({
        code: 'INVALID_PARAMS',
        status: 400,
        message:
          spaces.length === 0
            ? 'The app has no accessible Lark wiki space. Add the app as a member of a wiki space or specify the wiki space ID'
            : 'The app can access multiple Lark wiki spaces. Specify the wiki space ID'
      });
    }
    this.resolvedSpaceId = spaces[0].space_id;
    return this.resolvedSpaceId;
  };

  private getNodeCached = async (nodeToken: string): Promise<WikiNode> => {
    const cached = this.nodeCache.get(nodeToken);
    if (cached) return cached;

    const data = await this.client.request<{ node?: WikiNode }>(
      '/open-apis/wiki/v2/spaces/get_node',
      { token: nodeToken },
      'GET'
    );
    const node = data?.node;
    if (!node || typeof node !== 'object' || node.node_token !== nodeToken) {
      throw new Error('Feishu wiki node response is missing or malformed');
    }
    this.nodeCache.set(nodeToken, node);
    return node;
  };

  /** 查询节点信息并把飞书业务码归为统一结果：131005 为不存在，权限与未知错误保持失败。 */
  private queryNode = async (apiFileId: string): Promise<ApiDatasetResult<WikiNode>> => {
    try {
      return toApiDatasetSuccess(await this.getNodeCached(apiFileId));
    } catch (error) {
      return classifyFeishuError(error);
    }
  };

  private unsupportedTypeError = (objType?: string) =>
    toApiDatasetError({
      code: 'INVALID_PARAMS',
      status: 400,
      message: `Unsupported Feishu document type: ${objType ?? 'unknown'}`
    });

  listFiles = async ({ parentId }: { parentId?: ParentIdType }): Promise<APIFileItemType[]> => {
    const spaceId = await this.resolveSpaceId();
    const nodes = await this.fetchAllPages<WikiNode>({
      paginationMessage: 'Feishu wiki node list pagination token is missing or repeated',
      requestPage: async (pageToken) => {
        const data = await this.client.request<WikiNodeListResponse>(
          `/open-apis/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes`,
          {
            // 根节点不传 parent_node_token；space_id 只出现在路径里，不会被当成父节点
            parent_node_token: parentId || undefined,
            page_size: 50,
            page_token: pageToken
          },
          'GET'
        );
        if (!data || !Array.isArray(data.items)) {
          throw new Error('Feishu wiki node list response is missing or malformed');
        }
        // 无权限节点会被接口过滤，可能出现 items 为空但 has_more=true，必须继续翻页
        return {
          items: data.items,
          hasMore: Boolean(data.has_more),
          nextPageToken: data.page_token
        };
      }
    });

    // 快捷方式节点的列表项可能不带目标文档类型，补查节点信息后再映射。
    // 逐个补查而不是并发：节点信息接口与列表接口共用每分钟 100 次的限额，集中请求会触发限流。
    const resolved: WikiNode[] = [];
    for (const node of nodes) {
      if (node.node_type !== 'shortcut' || (node.obj_type && node.obj_token)) {
        resolved.push(node);
        continue;
      }
      try {
        const detail = await this.getNodeCached(node.node_token);
        resolved.push({ ...node, obj_type: detail.obj_type, obj_token: detail.obj_token });
      } catch (error) {
        // 解析失败按失败抛出，不能把读不到的快捷方式当作可忽略节点而让同步误删本地集合
        throw classifyFeishuError(error);
      }
    }

    // 列表项已包含节点完整字段，写入缓存后读取正文、预览和详情无需再查一次节点信息
    for (const node of resolved) {
      if (node?.node_token && node.obj_type && !this.nodeCache.has(node.node_token)) {
        this.nodeCache.set(node.node_token, node);
      }
    }

    return this.mapNodes(resolved);
  };

  /** 按设计 5.2 映射节点：docx/sheet 为可带子节点的文件，未支持类型仅在有子节点时作为目录。 */
  private mapNodes = (nodes: WikiNode[]): APIFileItemType[] => {
    const items: APIFileItemType[] = [];
    for (const node of nodes) {
      const mapped = this.mapNode(node);
      if (mapped) items.push(mapped);
    }
    return items;
  };

  private mapNode = (node: WikiNode): APIFileItemType | undefined => {
    if (!node?.node_token) return undefined;
    const base = {
      id: node.node_token,
      rawId: node.node_token,
      // 根节点的 parent_node_token 是空字符串，统一归一为 null
      parentId: node.parent_node_token || null,
      name: node.title ?? '',
      createTime: parseWikiTime(node.obj_create_time),
      updateTime: parseWikiTime(node.obj_edit_time)
    };

    if (isSupportedContentType(node.obj_type) && node.obj_token) {
      // 文档可以同时挂子节点：保留为 file 并透传 hasChild，由通用树逻辑派生同名目录
      return { ...base, type: 'file', hasChild: Boolean(node.has_child) };
    }
    if (node.has_child) {
      // 暂不支持的类型（多维表格、幻灯片等）只承载层级，不产生正文
      return { ...base, type: 'folder', hasChild: true };
    }
    return undefined;
  };

  getFileDetail = async ({
    apiFileId
  }: {
    apiFileId: string;
  }): Promise<ApiDatasetResult<ApiDatasetDetailResponse>> => {
    const result = await this.queryNode(apiFileId);
    if (!result.success) return result;
    const mapped = this.mapNode(result.data);
    return mapped ? toApiDatasetSuccess(mapped) : this.unsupportedTypeError(result.data.obj_type);
  };

  getFilePreviewUrl = async ({ apiFileId }: { apiFileId: string }): Promise<string> => {
    const target = await this.resolveContentTarget(apiFileId);
    return this.requestPreviewUrl(target);
  };

  protected resolveContentTarget = async (apiFileId: string): Promise<FeishuContentTarget> => {
    const result = await this.queryNode(apiFileId);
    if (!result.success) throw result;
    const node = result.data;
    if (!isSupportedContentType(node.obj_type) || !node.obj_token) {
      throw this.unsupportedTypeError(node.obj_type);
    }
    // 正文与预览接口使用真实文档 token（obj_token），不是节点 token
    return { kind: node.obj_type, token: node.obj_token, title: node.title };
  };
}
