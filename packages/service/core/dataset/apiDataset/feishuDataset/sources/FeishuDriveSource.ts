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
import type { FeishuRequester } from '../client/FeishuClient';
import { classifyFeishuError } from '../client/feishuError';
import type { FeishuSheetLimits } from '../content/sheet';
import { FeishuSource, type FeishuContentTarget } from './FeishuSource';

type DriveFileListResponse = {
  files: {
    token: string;
    parent_token?: string;
    name: string;
    type: string;
    modified_time: number;
    created_time: number;
  }[];
  has_more: boolean;
  next_page_token?: string;
};

type DriveFileMeta = {
  docType: 'docx' | 'sheet';
  title: string;
};

type DriveMetaResponse = {
  metas?: { token?: string; title: string; doc_type: string }[];
  failed_list?: { token: string; code: number }[];
};

/** 云盘数据源：列表、docx/sheet 类型探测缓存、详情与预览。 */
export class FeishuDriveSource extends FeishuSource {
  private readonly folderToken: string;
  private readonly driveFileCache = new Map<string, DriveFileMeta>();

  constructor({
    client,
    limits,
    folderToken
  }: {
    client: FeishuRequester;
    limits: FeishuSheetLimits;
    folderToken: string;
  }) {
    super({ client, limits });
    this.folderToken = folderToken;
  }

  /**
   * 查询单个 doc_type 的元数据；970005 转为 NOT_FOUND 供外层继续探测，
   * 权限/未知/网络错误立即作为失败返回。
   */
  private probeMeta = async (
    apiFileId: string,
    docType: 'docx' | 'sheet' | 'folder'
  ): Promise<ApiDatasetResult<{ title: string; doc_type: string }>> => {
    try {
      const data = await this.client.request<DriveMetaResponse>(
        '/open-apis/drive/v1/metas/batch_query',
        { request_docs: [{ doc_token: apiFileId, doc_type: docType }] },
        'POST'
      );
      const failure = data?.failed_list?.find((item) => item.token === apiFileId);
      if (failure) return this.metaFailureError(failure.code);

      const meta = data?.metas?.[0];
      if (!meta || meta.doc_type !== docType || typeof meta.title !== 'string') {
        return toApiDatasetError({
          code: 'UNKNOWN_ERROR',
          message: 'Feishu file metadata response is missing or malformed'
        });
      }
      return toApiDatasetSuccess(meta);
    } catch (error) {
      const classified = classifyFeishuError(error);
      if (classified.code !== 'NOT_FOUND') return classified;
      // 只有带 404 状态的 NOT_FOUND（HTTP 404 或飞书明确的「不存在」业务码）才继续探测；
      // 鉴权端点等其它 not found 不能当作文件不存在。
      return classified.status === 404
        ? classified
        : toApiDatasetError({ code: 'UNKNOWN_ERROR', message: classified.message });
    }
  };

  private resolveDriveFile = async (
    apiFileId: string
  ): Promise<ApiDatasetResult<DriveFileMeta>> => {
    const cached = this.driveFileCache.get(apiFileId);
    if (cached) return toApiDatasetSuccess(cached);

    for (const docType of ['docx', 'sheet'] as const) {
      const result = await this.probeMeta(apiFileId, docType);
      if (result.success) {
        const meta: DriveFileMeta = { docType, title: result.data.title };
        this.driveFileCache.set(apiFileId, meta);
        return toApiDatasetSuccess(meta);
      }
      if (result.code === 'NOT_FOUND') continue;
      return result;
    }

    return toApiDatasetError({ code: 'NOT_FOUND', message: 'File does not exist', status: 404 });
  };

  listFiles = async ({ parentId }: { parentId?: ParentIdType }): Promise<APIFileItemType[]> => {
    const allFiles = await this.fetchAllPages<DriveFileListResponse['files'][number]>({
      paginationMessage: 'Feishu file list pagination token is missing or repeated',
      requestPage: async (pageToken) => {
        const data = await this.client.request<DriveFileListResponse>(
          '/open-apis/drive/v1/files',
          {
            folder_token: parentId || this.folderToken,
            page_size: 200,
            page_token: pageToken
          },
          'GET'
        );
        if (!data || !Array.isArray(data.files)) {
          throw new Error('Feishu file list response is missing or malformed');
        }
        return {
          items: data.files,
          hasMore: Boolean(data.has_more),
          nextPageToken: data.next_page_token
        };
      }
    });

    return allFiles
      .filter((file) => ['folder', 'docx', 'sheet'].includes(file.type))
      .map((file) => ({
        id: file.token,
        rawId: file.token,
        parentId: file.parent_token,
        name: file.name,
        type: file.type === 'folder' ? ('folder' as const) : ('file' as const),
        hasChild: file.type === 'folder',
        updateTime: new Date(file.modified_time * 1000),
        createTime: new Date(file.created_time * 1000)
      }));
  };

  getFileDetail = async ({
    apiFileId
  }: {
    apiFileId: string;
  }): Promise<ApiDatasetResult<ApiDatasetDetailResponse>> => {
    for (const docType of ['docx', 'sheet', 'folder'] as const) {
      const result = await this.probeMeta(apiFileId, docType);
      if (!result.success) {
        if (result.code === 'NOT_FOUND') continue;
        return result;
      }
      return toApiDatasetSuccess({
        rawId: apiFileId,
        name: result.data.title,
        parentId: null,
        id: apiFileId,
        type: docType === 'folder' ? 'folder' : 'file',
        hasChild: docType === 'folder',
        updateTime: new Date(),
        createTime: new Date()
      });
    }
    return toApiDatasetError({ code: 'NOT_FOUND', message: 'File does not exist', status: 404 });
  };

  getFilePreviewUrl = async ({ apiFileId }: { apiFileId: string }): Promise<string> => {
    const target = await this.resolveContentTarget(apiFileId);
    return this.requestPreviewUrl(target);
  };

  protected resolveContentTarget = async (apiFileId: string): Promise<FeishuContentTarget> => {
    const result = await this.resolveDriveFile(apiFileId);
    if (!result.success) throw result;
    return {
      kind: result.data.docType,
      token: apiFileId,
      title: result.data.title
    };
  };
}
