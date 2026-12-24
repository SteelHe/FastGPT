import type {
  ApiDatasetErrorCode,
  ApiDatasetResult
} from '@fastgpt/global/core/dataset/apiDataset/type';
import {
  classifyApiDatasetError,
  toApiDatasetError
} from '@fastgpt/global/core/dataset/apiDataset/utils';
import { getErrorMessage } from '@fastgpt/global/common/error/utils';
import { getLogger, LogCategories } from '../../../../../common/logger';

export type FeishuResponseDataType = {
  code?: number;
  msg?: string;
  data?: any;
};

type ApiDatasetFailure = Extract<ApiDatasetResult<never>, { success: false }>;

const logger = getLogger(LogCategories.MODULE.DATASET.API_DATASET);

/**
 * 飞书业务码到统一数据源错误分类的映射。
 * 权限类与未知错误绝不能归类为 NOT_FOUND，避免同步把不可见节点当作已删除。
 * 970005 由元数据探测逻辑单独消费，不在此表直接映射。
 */
const FEISHU_BUSINESS_ERROR_MAP: Record<number, { code: ApiDatasetErrorCode; status: number }> = {
  970003: { code: 'UNAUTHORIZED', status: 403 },
  131006: { code: 'UNAUTHORIZED', status: 403 },
  1310213: { code: 'UNAUTHORIZED', status: 403 },
  1254040: { code: 'UNAUTHORIZED', status: 403 },
  131005: { code: 'NOT_FOUND', status: 404 },
  1310214: { code: 'NOT_FOUND', status: 404 },
  131001: { code: 'SERVER_ERROR', status: 503 },
  131007: { code: 'SERVER_ERROR', status: 503 },
  1315201: { code: 'SERVER_ERROR', status: 503 },
  1315203: { code: 'SERVER_ERROR', status: 503 },
  131002: { code: 'INVALID_PARAMS', status: 400 },
  99991663: { code: 'UNAUTHORIZED', status: 401 },
  99991400: { code: 'RATE_LIMIT', status: 429 },
  1069701: { code: 'UNAUTHORIZED', status: 401 },
  1069704: { code: 'SERVER_ERROR', status: 503 }
};

export const getFeishuBusinessError = (code: number) => FEISHU_BUSINESS_ERROR_MAP[code];

export const isNormalizedFeishuError = (error: unknown): error is ApiDatasetFailure =>
  typeof error === 'object' &&
  error !== null &&
  (error as { success?: unknown }).success === false &&
  typeof (error as { code?: unknown }).code === 'string' &&
  typeof (error as { message?: unknown }).message === 'string';

/** 业务码明确失败时抛出已归一化错误对象；缺失响应体保留可读的固定文案。 */
export const assertResponseSuccess = (data?: FeishuResponseDataType) => {
  if (!data || typeof data !== 'object') {
    logger.warn('Feishu dataset response data is empty');
    throw toApiDatasetError({ code: 'UNKNOWN_ERROR', message: 'Server error' });
  }
  if (data.code !== 0) {
    const mapped = typeof data.code === 'number' ? getFeishuBusinessError(data.code) : undefined;
    throw toApiDatasetError({
      code: mapped?.code ?? 'UNKNOWN_ERROR',
      message: data.msg || 'Feishu API error',
      status: mapped?.status
    });
  }
};

/** 从原始 axios / 业务错误中提取飞书数字业务码。 */
const getFeishuBusinessCode = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, any>;
  const responseData = record.response?.data;
  const bodyCode =
    typeof responseData === 'object' && responseData !== null ? responseData.code : undefined;
  if (typeof bodyCode === 'number') return bodyCode;
  return typeof record.code === 'number' ? record.code : undefined;
};

/**
 * 将飞书请求错误归一为 ApiDatasetResult 失败对象。
 * HTTP 状态仍由通用分类器处理；飞书业务码优先按 5.1 映射表归类。
 */
export const classifyFeishuError = (error: unknown): ApiDatasetFailure => {
  if (isNormalizedFeishuError(error)) return error;
  if (typeof error === 'string') {
    return toApiDatasetError({ code: 'UNKNOWN_ERROR', message: error });
  }

  const businessCode = getFeishuBusinessCode(error);
  if (businessCode !== undefined) {
    const mapped = getFeishuBusinessError(businessCode);
    if (mapped) {
      return toApiDatasetError({
        code: mapped.code,
        message: getErrorMessage(error, 'Feishu API error') || 'Feishu API error',
        status: mapped.status
      });
    }
  }

  return classifyApiDatasetError(error);
};
