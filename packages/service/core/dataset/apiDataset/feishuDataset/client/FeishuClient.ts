import type { Method } from 'axios';
import { toApiDatasetError } from '@fastgpt/global/core/dataset/apiDataset/utils';
import { axiosWithoutSSRF, createProxyAxios } from '../../../../../common/api/axios';
import { getFeishuBaseUrl } from '../../../../../common/feishu/endpoint';
import { getSafeHttpErrorLog, parseRetryAfterMs } from '../../../../../common/api/httpError';
import { getLogger, LogCategories } from '../../../../../common/logger';
import {
  assertResponseSuccess,
  classifyFeishuError,
  isNormalizedFeishuError,
  type FeishuResponseDataType
} from './feishuError';

export type FeishuHttpResponse = { data: any };

export type FeishuHttpTransport = {
  request: (config: {
    url: string;
    method: Method;
    params?: Record<string, any>;
    data?: any;
    headers?: Record<string, string>;
  }) => Promise<FeishuHttpResponse>;
  post: (url: string, body: Record<string, any>) => Promise<FeishuHttpResponse>;
};

/** 数据源与内容读取只依赖请求能力；单测可直接注入该接口的替身。 */
export type FeishuRequester = Pick<FeishuClient, 'request'>;

const logger = getLogger(LogCategories.MODULE.DATASET.API_DATASET);

/** 单次退避等待的上限：避免飞书返回超长 Retry-After 时长时间占住同步任务。 */
const MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_RETRY_DELAYS_MS = [1000, 5000];

const createDefaultTransport = (baseUrl: string): FeishuHttpTransport => {
  // FEISHU_BASE_URL / 飞书文档接口由部署方配置，可能指向内网代理，不使用 SSRF 拦截器。
  const instance = createProxyAxios({ baseURL: baseUrl, timeout: 60000 }, false);
  return {
    request: (config) => instance.request(config),
    // 与业务请求共用同一个超时，避免 token 端点挂起时一直阻塞同步任务
    post: (url, body) => axiosWithoutSSRF.post(url, body, { timeout: 60000 })
  };
};

/** 读取 429 响应的 Retry-After（秒或 HTTP 日期），没有或无法解析时返回 undefined。 */
const getRetryAfterMs = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object') return undefined;
  const response = (error as { response?: { headers?: Record<string, unknown> } }).response;
  const header = response?.headers?.['retry-after'] ?? response?.headers?.['Retry-After'];
  const delay = parseRetryAfterMs(header);
  return delay === undefined ? undefined : Math.min(delay, MAX_RETRY_DELAY_MS);
};

/**
 * 飞书 HTTP 客户端：负责租户 token 缓存/复用、请求去空、业务码断言和 429 退避重试。
 * 每个实例对应一次数据源请求/同步任务，缓存不跨实例共享。
 */
export class FeishuClient {
  private readonly appId: string;
  private readonly appSecret?: string;
  private readonly baseUrl: string;
  private readonly http: FeishuHttpTransport;
  private readonly retryDelaysMs: number[];
  private tokenCache?: { token: string; expiresAt: number };
  private tokenPromise?: Promise<string>;

  constructor({
    appId,
    appSecret,
    baseUrl,
    http,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS
  }: {
    appId: string;
    appSecret?: string;
    baseUrl?: string;
    http?: FeishuHttpTransport;
    retryDelaysMs?: number[];
  }) {
    this.appId = appId;
    this.appSecret = appSecret;
    this.baseUrl = (baseUrl ?? getFeishuBaseUrl()).replace(/\/+$/, '');
    this.http = http ?? createDefaultTransport(this.baseUrl);
    this.retryDelaysMs = retryDelaysMs;
  }

  private async fetchTenantToken(): Promise<string> {
    const response = await this.http.post(
      `${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        app_id: this.appId,
        app_secret: this.appSecret
      }
    );
    const data = response?.data as
      | (FeishuResponseDataType & { tenant_access_token?: string; expire?: number })
      | undefined;
    assertResponseSuccess(data);
    if (!data || typeof data.tenant_access_token !== 'string' || !data.tenant_access_token.trim()) {
      throw toApiDatasetError({
        code: 'UNAUTHORIZED',
        message:
          'Feishu tenant token response is missing a valid token. Check the App ID, App Secret, and app permissions',
        status: 401
      });
    }
    const expire = typeof data.expire === 'number' && data.expire > 0 ? data.expire : 7200;
    this.tokenCache = {
      token: data.tenant_access_token,
      expiresAt: Date.now() + Math.max(expire - 60, 0) * 1000
    };
    return data.tenant_access_token;
  }

  private async getTenantToken(): Promise<string> {
    if (this.tokenCache && Date.now() < this.tokenCache.expiresAt) {
      return this.tokenCache.token;
    }
    if (this.tokenPromise) return this.tokenPromise;

    this.tokenPromise = (async () => {
      try {
        return await this.fetchTenantToken();
      } catch (error) {
        const classified = classifyFeishuError(error);
        // 鉴权端点的 404 不能被元数据探测当作文件不存在，避免错误删除本地文件。
        if (classified.code === 'NOT_FOUND') {
          throw toApiDatasetError({ code: 'UNKNOWN_ERROR', message: classified.message });
        }
        // 保留原始错误对象（含 status、code、response），由调用方按统一规则归类
        throw error;
      } finally {
        this.tokenPromise = undefined;
      }
    })();
    return this.tokenPromise;
  }

  /**
   * 发起飞书业务请求并返回 data 字段。
   * 业务码失败抛出归一化的失败对象；HTTP/网络错误保留原始异常，仅在最终失败时记录一次脱敏日志。
   * 429（HTTP 或业务码 99991400）最多按 retryDelaysMs 退避重试，响应带 Retry-After 时优先遵守。
   */
  async request<T>(
    url: string,
    data: Record<string, any> = {},
    method: Method = 'GET'
  ): Promise<T> {
    const cleaned: Record<string, any> = {};
    for (const [key, value] of Object.entries(data ?? {})) {
      if (value !== undefined) cleaned[key] = value;
    }

    let attempt = 0;
    while (true) {
      try {
        const token = await this.getTenantToken();
        const response = await this.http.request({
          url,
          method,
          ...(['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)
            ? { data: cleaned }
            : { params: cleaned }),
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json; charset=utf-8'
          }
        });
        assertResponseSuccess(response?.data);
        return response.data.data as T;
      } catch (error) {
        if (
          classifyFeishuError(error).code === 'RATE_LIMIT' &&
          attempt < this.retryDelaysMs.length
        ) {
          // 重试次数必须每次递增，否则带 Retry-After 的持续限流会无限重试
          const configuredDelay = this.retryDelaysMs[attempt++];
          // 优先遵守飞书的 Retry-After；没有时按配置退避
          const delay = getRetryAfterMs(error) ?? configuredDelay;
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        // 业务码失败已带可读原因，不重复记错误日志；传输层异常只记录脱敏后的状态码
        if (!isNormalizedFeishuError(error)) {
          logger.error('Feishu dataset request failed', getSafeHttpErrorLog(error));
        }
        throw error;
      }
    }
  }
}
