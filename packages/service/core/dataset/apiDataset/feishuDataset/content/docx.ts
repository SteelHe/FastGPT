import type { ApiFileReadContentResponseType } from '@fastgpt/global/core/dataset/apiDataset/type';
import type { FeishuRequester } from '../client/FeishuClient';

/**
 * 读取飞书 docx 正文：标题取 document.title，正文取 raw_content；
 * document 接口没有标题时回退调用方解析出的节点/元数据标题。
 */
export const readDocxContent = async (
  client: FeishuRequester,
  { token, title }: { token: string; title?: string }
): Promise<ApiFileReadContentResponseType> => {
  const [{ content }, { document }] = await Promise.all([
    client.request<{ content: string }>(
      `/open-apis/docx/v1/documents/${encodeURIComponent(token)}/raw_content`,
      {},
      'GET'
    ),
    client.request<{ document?: { title?: string } }>(
      `/open-apis/docx/v1/documents/${encodeURIComponent(token)}`,
      {},
      'GET'
    )
  ]);

  if (typeof content !== 'string') {
    throw new Error('Feishu document content response is missing or malformed');
  }

  return {
    title: document?.title ?? title,
    rawText: content
  };
};
