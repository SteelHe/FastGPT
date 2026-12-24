import type {
  APIFileItemType,
  ApiFileReadContentResponseType,
  ApiDatasetDetailResponse,
  ApiDatasetResult
} from '@fastgpt/global/core/dataset/apiDataset/type';
import { toApiDatasetError } from '@fastgpt/global/core/dataset/apiDataset/utils';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import type { FeishuRequester } from '../client/FeishuClient';
import { getFeishuBusinessError } from '../client/feishuError';
import { readDocxContent } from '../content/docx';
import { readSheetContent, type FeishuSheetLimits } from '../content/sheet';

export type FeishuContentTarget = {
  kind: 'docx' | 'sheet';
  /** docx 用 document token（Wiki 下为 obj_token），sheet 用 spreadsheet token */
  token: string;
  title?: string;
};

/**
 * 飞书数据源抽象基类：承载所有来源共用的 provider 契约编排，以及分页、元数据失败归类、预览链接等公共实现。
 * 子类只负责列表、详情、预览和把 apiFileId 解析为可读内容目标；内容格式实现见 content/*。
 */
export abstract class FeishuSource {
  protected readonly client: FeishuRequester;
  protected readonly limits: FeishuSheetLimits;

  protected constructor({
    client,
    limits
  }: {
    client: FeishuRequester;
    limits: FeishuSheetLimits;
  }) {
    this.client = client;
    this.limits = limits;
  }

  abstract listFiles(params: { parentId?: ParentIdType }): Promise<APIFileItemType[]>;
  abstract getFileDetail(params: {
    apiFileId: string;
  }): Promise<ApiDatasetResult<ApiDatasetDetailResponse>>;
  abstract getFilePreviewUrl(params: { apiFileId: string }): Promise<string>;

  /** 解析 apiFileId 对应的可读内容类型与真实 token；目录或未支持类型抛业务错误 */
  protected abstract resolveContentTarget(apiFileId: string): Promise<FeishuContentTarget>;

  /**
   * 循环拉取分页列表。分页标记缺失或重复时抛错，防止死循环；
   * 单页响应的校验与缺失报错由调用方的 requestPage 负责。
   */
  protected fetchAllPages = async <T>({
    requestPage,
    paginationMessage
  }: {
    requestPage: (
      pageToken?: string
    ) => Promise<{ items: T[]; hasMore: boolean; nextPageToken?: string }>;
    paginationMessage: string;
  }): Promise<T[]> => {
    const items: T[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    while (true) {
      const page = await requestPage(pageToken);
      items.push(...page.items);
      if (!page.hasMore) break;
      if (!page.nextPageToken || seenTokens.has(page.nextPageToken)) {
        throw new Error(paginationMessage);
      }
      seenTokens.add(page.nextPageToken);
      pageToken = page.nextPageToken;
    }
    return items;
  };

  /** 把元数据接口 failed_list 中的飞书业务码归类为统一错误；970005 为类型不匹配或不存在。 */
  protected metaFailureError = (code: number) => {
    if (code === 970005) {
      return toApiDatasetError({
        code: 'NOT_FOUND',
        message: 'File type mismatch or file does not exist',
        status: 404
      });
    }
    if (code === 970003) {
      return toApiDatasetError({
        code: 'UNAUTHORIZED',
        message: 'No permission to read file metadata',
        status: 403
      });
    }
    const mapped = getFeishuBusinessError(code);
    return mapped
      ? toApiDatasetError({
          code: mapped.code,
          message: `Feishu file metadata query failed (${code})`,
          status: mapped.status
        })
      : toApiDatasetError({
          code: 'UNKNOWN_ERROR',
          message: `Feishu file metadata query failed (${code})`
        });
  };

  /** 用解析出的真实文档 token 与类型查询带链接的元数据，云盘与知识库共用。 */
  protected requestPreviewUrl = async (target: FeishuContentTarget): Promise<string> => {
    const data = await this.client.request<{
      metas?: { url?: string }[];
      failed_list?: { token: string; code: number }[];
    }>(
      '/open-apis/drive/v1/metas/batch_query',
      {
        request_docs: [{ doc_token: target.token, doc_type: target.kind }],
        with_url: true
      },
      'POST'
    );
    const failure = data?.failed_list?.find((item) => item.token === target.token);
    if (failure) throw this.metaFailureError(failure.code);
    const url = data?.metas?.[0]?.url;
    if (!url) {
      throw toApiDatasetError({
        code: 'UNKNOWN_ERROR',
        message: 'Feishu file preview URL is missing'
      });
    }
    return url;
  };

  // 与其他 provider 方法一样使用箭头字段：调用方展开请求对象（{ ...request, listFiles }）时不会丢失 this 绑定
  getFileContent = async ({
    apiFileId
  }: {
    apiFileId: string;
    usageId?: string;
  }): Promise<ApiFileReadContentResponseType> => {
    const target = await this.resolveContentTarget(apiFileId);
    const content = { token: target.token, title: target.title };
    return target.kind === 'docx'
      ? readDocxContent(this.client, content)
      : readSheetContent({ client: this.client, ...content, limits: this.limits });
  };

  getFileRawId = (fileId: string) => fileId;
}
