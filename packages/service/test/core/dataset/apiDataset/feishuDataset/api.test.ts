import { describe, expect, it, vi, type Mock } from 'vitest';
import { classifyApiDatasetError } from '@fastgpt/global/core/dataset/apiDataset/utils';
import {
  FeishuClient,
  type FeishuHttpTransport,
  type FeishuHttpResponse
} from '@fastgpt/service/core/dataset/apiDataset/feishuDataset/client/FeishuClient';
import { useFeishuDatasetRequest } from '@fastgpt/service/core/dataset/apiDataset/feishuDataset/api';
import { FeishuDriveSource } from '@fastgpt/service/core/dataset/apiDataset/feishuDataset/sources/FeishuDriveSource';
import { FeishuWikiSource } from '@fastgpt/service/core/dataset/apiDataset/feishuDataset/sources/FeishuWikiSource';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';

type Transport = {
  request: Mock<FeishuHttpTransport['request']>;
  post: Mock<FeishuHttpTransport['post']>;
};

const createTransport = (): Transport => ({
  request: vi.fn<FeishuHttpTransport['request']>(),
  post: vi.fn<FeishuHttpTransport['post']>()
});
const ok = (data: unknown) => ({ data: { code: 0, data } });
const failed = (code: number, token = 'token') => ok({ metas: [], failed_list: [{ token, code }] });
const limits = { maxRows: 5000, maxColumns: 100, maxCells: 1_000_000, maxMergedCells: 1_000_000 };

const createClient = (transport: Transport, retryDelaysMs: number[] = []) =>
  new FeishuClient({
    appId: 'app',
    appSecret: 'secret',
    baseUrl: 'https://open.feishu.cn/',
    http: transport,
    retryDelaysMs
  });

// 数据源单测通过真实 FeishuClient + 伪造传输层发请求，连带覆盖 token 缓存与业务码断言
const createFakeClient = () => {
  const transport = createTransport();
  tokenOk(transport);
  const client = new FeishuClient({
    appId: 'app',
    appSecret: 'secret',
    http: transport,
    retryDelaysMs: []
  });
  return { request: transport.request, client };
};

const tokenOk = (transport: Transport, expire = 7200) =>
  transport.post.mockResolvedValue({
    data: { code: 0, tenant_access_token: 'token', expire }
  });

describe('useFeishuDatasetRequest', () => {
  it('按 sourceType 组装云盘或知识库数据源，并沿用系统 XLSX 解析上限', () => {
    const drive = useFeishuDatasetRequest({
      feishuServer: { appId: 'app', appSecret: 'secret', folderToken: 'root' }
    });
    expect(drive).toBeInstanceOf(FeishuDriveSource);

    const wiki = useFeishuDatasetRequest({
      feishuServer: { appId: 'app', sourceType: 'wiki', wikiSpaceId: 'space' }
    });
    expect(wiki).toBeInstanceOf(FeishuWikiSource);

    const parse = getTestInstanceConfig().performance.parse;
    const expectedLimits = {
      maxRows: parse.xlsxMaxRows,
      maxColumns: parse.xlsxMaxColumns,
      maxCells: parse.xlsxMaxCells,
      maxMergedCells: parse.xlsxMaxMergedCells
    };
    expect(drive).toMatchObject({ limits: expectedLimits });
    expect(wiki).toMatchObject({ limits: expectedLimits });
  });

  it('云盘缺少 folderToken 时直接报配置错误', () => {
    expect(() =>
      useFeishuDatasetRequest({
        feishuServer: { appId: 'app', sourceType: 'drive' }
      })
    ).toThrow('folderToken');
  });
});

describe('FeishuClient', () => {
  it('缓存租户 token：多个请求只换取一次，并按方法放置参数', async () => {
    const transport = createTransport();
    tokenOk(transport);
    transport.request.mockResolvedValue(ok({}));
    const client = createClient(transport);

    await client.request('/open-apis/a', { page_size: 50, page_token: undefined }, 'GET');
    await client.request('/open-apis/b', { with_url: true }, 'POST');

    expect(transport.post).toHaveBeenCalledTimes(1);
    expect(transport.post).toHaveBeenCalledWith(
      'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
      { app_id: 'app', app_secret: 'secret' }
    );
    expect(transport.request.mock.calls.map(([config]) => config)).toEqual([
      {
        url: '/open-apis/a',
        method: 'GET',
        params: { page_size: 50 },
        headers: {
          Authorization: 'Bearer token',
          'Content-Type': 'application/json; charset=utf-8'
        }
      },
      {
        url: '/open-apis/b',
        method: 'POST',
        data: { with_url: true },
        headers: {
          Authorization: 'Bearer token',
          'Content-Type': 'application/json; charset=utf-8'
        }
      }
    ]);
  });

  it('DELETE 请求把参数放在请求体里', async () => {
    // 飞书删除知识库节点的接口要求在请求体里传 obj_type
    const transport = createTransport();
    tokenOk(transport);
    transport.request.mockResolvedValueOnce(ok({}));

    await createClient(transport).request('/a', { obj_type: 'docx' }, 'DELETE');

    expect(transport.request.mock.calls[0][0]).toMatchObject({
      url: '/a',
      method: 'DELETE',
      data: { obj_type: 'docx' }
    });
  });

  it('并发请求复用同一次 token 换取', async () => {
    const transport = createTransport();
    let resolveToken!: (value: FeishuHttpResponse) => void;
    transport.post.mockReturnValue(
      new Promise((resolve) => {
        resolveToken = resolve;
      })
    );
    transport.request.mockResolvedValue(ok({}));
    const client = createClient(transport);

    const first = client.request('/a');
    const second = client.request('/b');
    resolveToken({ data: { code: 0, tenant_access_token: 'token', expire: 7200 } });
    await Promise.all([first, second]);

    expect(transport.post).toHaveBeenCalledTimes(1);
  });

  it('token 到期后重新换取', async () => {
    const transport = createTransport();
    // expire=60 时按「提前 60 秒过期」计算，缓存立即失效
    tokenOk(transport, 60);
    transport.request.mockResolvedValue(ok({}));
    const client = createClient(transport);

    await client.request('/a');
    await client.request('/b');

    expect(transport.post).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ code: 10003, msg: 'app secret invalid' }, 'UNKNOWN_ERROR', 'app secret invalid'],
    [{ code: 131005, msg: 'node not found' }, 'NOT_FOUND', 'node not found'],
    [{ code: 131006, msg: 'permission denied' }, 'UNAUTHORIZED', 'permission denied'],
    [{ code: 970003, msg: 'no access' }, 'UNAUTHORIZED', 'no access'],
    [{ code: 99991400, msg: 'rate limited' }, 'RATE_LIMIT', 'rate limited'],
    [{ code: 131007, msg: 'internal error' }, 'SERVER_ERROR', 'internal error'],
    // 权限类错误必须保持失败：被归为「不存在」会让同步删除本地集合
    [{ code: 1310213, msg: 'no permission' }, 'UNAUTHORIZED', 'no permission'],
    [{ code: 1254040, msg: 'forbidden' }, 'UNAUTHORIZED', 'forbidden'],
    [{ code: 99991663, msg: 'tenant token invalid' }, 'UNAUTHORIZED', 'tenant token invalid'],
    [{ code: 1310214, msg: 'sheet not found' }, 'NOT_FOUND', 'sheet not found'],
    [{ code: 131002, msg: 'param invalid' }, 'INVALID_PARAMS', 'param invalid'],
    [{ code: 1069701, msg: 'tenant token invalid' }, 'UNAUTHORIZED', 'tenant token invalid'],
    [{ code: 1234, msg: 'unknown' }, 'UNKNOWN_ERROR', 'unknown'],
    [undefined, 'UNKNOWN_ERROR', 'Server error']
  ])('业务失败 %j 归类为 %s', async (data, code, message) => {
    const transport = createTransport();
    tokenOk(transport);
    transport.request.mockResolvedValue({ data });
    await expect(createClient(transport).request('/a')).rejects.toMatchObject({
      success: false,
      code,
      message
    });
  });

  it.each([
    [{ code: 10003, msg: 'app secret invalid' }, 'UNKNOWN_ERROR', 'app secret invalid'],
    [null, 'UNKNOWN_ERROR', 'Server error']
  ])('token 响应 %j 保留原因', async (data, code, message) => {
    const transport = createTransport();
    transport.post.mockResolvedValue({ data });
    await expect(createClient(transport).request('/a')).rejects.toMatchObject({
      success: false,
      code,
      message
    });
  });

  it.each([undefined, '', '  ', 123])('业务成功但 Token=%j 时返回鉴权错误', async (token) => {
    const transport = createTransport();
    transport.post.mockResolvedValue({ data: { code: 0, tenant_access_token: token } });
    await expect(createClient(transport).request('/a')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: expect.stringContaining('valid token')
    });
  });

  it('token 端点的 HTTP 404 不能作为文件删除依据', async () => {
    const transport = createTransport();
    transport.post.mockRejectedValue({
      response: { status: 404, data: { msg: 'tenant token endpoint not found' } }
    });
    await expect(createClient(transport).request('/a')).rejects.toMatchObject({
      success: false,
      code: 'UNKNOWN_ERROR',
      message: 'tenant token endpoint not found'
    });
    expect(transport.request).not.toHaveBeenCalled();
  });

  it('限流响应带 Retry-After 时按其等待', async () => {
    vi.useFakeTimers();
    try {
      const transport = createTransport();
      tokenOk(transport);
      transport.request
        .mockRejectedValueOnce({ response: { status: 429, headers: { 'retry-after': '2' } } })
        .mockResolvedValueOnce(ok({ value: 1 }));
      const pending = createClient(transport, [0]).request('/a');

      await vi.advanceTimersByTimeAsync(1999);
      expect(transport.request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ value: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('带 Retry-After 的持续限流也会在重试次数用尽后停止', async () => {
    vi.useFakeTimers();
    try {
      const transport = createTransport();
      tokenOk(transport);
      // Retry-After 为 0 时若不递增重试计数会变成无等待的紧循环
      transport.request.mockRejectedValue({
        response: { status: 429, headers: { 'retry-after': '0' } }
      });
      const client = createClient(transport, [0, 0]);

      const pending = client.request('/a').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10);

      expect(transport.request).toHaveBeenCalledTimes(3);
      await expect(pending).resolves.toMatchObject({ response: { status: 429 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('HTTP 429 有限次退避重试，成功后返回结果', async () => {
    const transport = createTransport();
    tokenOk(transport);
    transport.request
      .mockRejectedValueOnce({ response: { status: 429 } })
      .mockRejectedValueOnce({ response: { status: 429 } })
      .mockResolvedValueOnce(ok({ value: 1 }));
    await expect(createClient(transport, [0, 0]).request('/a')).resolves.toEqual({ value: 1 });
    expect(transport.request).toHaveBeenCalledTimes(3);
  });

  it('HTTP 429 重试耗尽后保留原始限流错误', async () => {
    const transport = createTransport();
    tokenOk(transport);
    const error = { response: { status: 429 } };
    transport.request.mockRejectedValue(error);
    await expect(createClient(transport, [0, 0]).request('/a')).rejects.toBe(error);
    expect(transport.request).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['字符串', 'failed', 'UNKNOWN_ERROR'],
    ['空错误', null, 'UNKNOWN_ERROR'],
    ['HTTP 错误', { response: { status: 503 } }, 'SERVER_ERROR'],
    ['网络错误', { code: 'ECONNRESET' }, 'NETWORK_ERROR']
  ])('请求失败保留 %s 的原始错误，调用方可按统一规则归类', async (_, error, code) => {
    const transport = createTransport();
    tokenOk(transport);
    transport.request.mockRejectedValueOnce(error);
    const client = createClient(transport);
    const rejected = await client.request('/a').catch((caught: unknown) => caught);

    expect(rejected).toEqual(error);
    expect(classifyApiDatasetError(rejected)).toMatchObject({ success: false, code });
  });
});

describe('FeishuDriveSource', () => {
  it.each([undefined, 'subfolder'])(
    '分页携带父 token %s，保留 folder/docx/sheet 并过滤不支持的类型',
    async (parentId) => {
      const { client, request } = createFakeClient();
      const files = ['folder', 'image', 'docx', 'sheet'].map((type) => ({
        token: type,
        parent_token: 'parent',
        name: type,
        type,
        modified_time: 1700000000,
        created_time: 1600000000
      }));
      request
        .mockResolvedValueOnce(
          ok({ files: files.slice(0, 2), has_more: true, next_page_token: 'page2' })
        )
        .mockResolvedValueOnce(ok({ files: files.slice(2), has_more: false }));

      const source = new FeishuDriveSource({ client, limits, folderToken: 'root' });
      const items = await source.listFiles({ parentId });
      expect(items.map((item) => item.id)).toEqual(['folder', 'docx', 'sheet']);
      expect(items).toEqual([
        expect.objectContaining({
          id: 'folder',
          rawId: 'folder',
          parentId: 'parent',
          type: 'folder',
          hasChild: true,
          updateTime: new Date(1700000000000),
          createTime: new Date(1600000000000)
        }),
        expect.objectContaining({ id: 'docx', type: 'file', hasChild: false }),
        expect.objectContaining({ id: 'sheet', type: 'file', hasChild: false })
      ]);
      expect(request.mock.calls.map(([config]) => [config.url, config.params])).toEqual([
        ['/open-apis/drive/v1/files', { folder_token: parentId ?? 'root', page_size: 200 }],
        [
          '/open-apis/drive/v1/files',
          { folder_token: parentId ?? 'root', page_size: 200, page_token: 'page2' }
        ]
      ]);
    }
  );

  it.each([
    ['缺失', undefined],
    ['空对象', {}],
    ['类型错误', { files: 'not-array' }]
  ])('列表响应%s时返回具体错误', async (_, data) => {
    const { client, request } = createFakeClient();
    request.mockResolvedValueOnce(ok(data));
    const source = new FeishuDriveSource({ client, limits, folderToken: 'root' });
    await expect(source.listFiles({})).rejects.toThrow(
      'Feishu file list response is missing or malformed'
    );
  });

  it('还有下一页但分页标记缺失或重复时抛错，避免死循环', async () => {
    for (const pages of [
      [{ files: [], has_more: true }],
      [
        { files: [], has_more: true, next_page_token: 'same' },
        { files: [], has_more: true, next_page_token: 'same' }
      ]
    ]) {
      const { client, request } = createFakeClient();
      pages.forEach((page) => request.mockResolvedValueOnce(ok(page)));
      const source = new FeishuDriveSource({ client, limits, folderToken: 'root' });
      await expect(source.listFiles({})).rejects.toThrow('pagination token is missing or repeated');
    }
  });

  const driveSource = () => {
    const { client, request } = createFakeClient();
    return { request, source: new FeishuDriveSource({ client, limits, folderToken: 'root' }) };
  };

  const PROBE_ORDER = ['docx', 'sheet', 'folder'] as const;

  it.each(PROBE_ORDER)('把 %s 元数据转换为统一详情', async (docType) => {
    const { source, request } = driveSource();
    const earlier = PROBE_ORDER.slice(0, PROBE_ORDER.indexOf(docType));
    earlier.forEach(() => request.mockResolvedValueOnce(failed(970005)));
    request.mockResolvedValueOnce(ok({ metas: [{ title: 'Title', doc_type: docType }] }));

    expect(await source.getFileDetail({ apiFileId: 'token' })).toEqual({
      success: true,
      data: {
        id: 'token',
        rawId: 'token',
        name: 'Title',
        parentId: null,
        type: docType === 'folder' ? 'folder' : 'file',
        hasChild: docType === 'folder',
        updateTime: expect.any(Date),
        createTime: expect.any(Date)
      }
    });
    expect(request.mock.calls.map(([config]) => config.data.request_docs)).toEqual(
      [...earlier, docType].map((type) => [{ doc_token: 'token', doc_type: type }])
    );
    expect(
      request.mock.calls.every(([config]) => config.url === '/open-apis/drive/v1/metas/batch_query')
    ).toBe(true);
  });

  it.each(['970005', '404'])('三种类型都明确返回 %s 时才返回 NOT_FOUND', async (failure) => {
    const { source, request } = driveSource();
    if (failure === '970005') request.mockResolvedValue(failed(970005));
    else request.mockRejectedValue({ response: { status: 404 } });
    expect(await source.getFileDetail({ apiFileId: 'token' })).toEqual({
      success: false,
      code: 'NOT_FOUND',
      message: 'File does not exist',
      status: 404
    });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each([
    [failed(970003).data.data, 'UNAUTHORIZED'],
    [failed(970002).data.data, 'UNKNOWN_ERROR'],
    [failed(999999).data.data, 'UNKNOWN_ERROR'],
    [failed(970005, 'another-token').data.data, 'UNKNOWN_ERROR'],
    [{ metas: [] }, 'UNKNOWN_ERROR'],
    [{}, 'UNKNOWN_ERROR'],
    [undefined, 'UNKNOWN_ERROR'],
    [{ metas: [{ title: 'wrong-type', doc_type: 'image' }] }, 'UNKNOWN_ERROR'],
    [{ metas: [{ doc_type: 'folder' }] }, 'UNKNOWN_ERROR']
  ])('任一探测阶段的权限、未知业务错误或不完整结果 %# 都阻止删除', async (response, code) => {
    for (const stage of [0, 1, 2]) {
      const { source, request } = driveSource();
      for (let i = 0; i < stage; i++) {
        request.mockResolvedValueOnce(failed(970005));
      }
      request.mockResolvedValueOnce(ok(response));
      expect(await source.getFileDetail({ apiFileId: 'token' })).toMatchObject({
        success: false,
        code
      });
      expect(request).toHaveBeenCalledTimes(stage + 1);
    }
  });

  it.each([
    [503, 'SERVER_ERROR'],
    [429, 'RATE_LIMIT'],
    [403, 'UNAUTHORIZED'],
    [401, 'UNAUTHORIZED']
  ])('任意探测阶段的 HTTP %i 都返回失败且停止继续探测', async (status, code) => {
    for (const stage of [0, 1, 2]) {
      const { source, request } = driveSource();
      for (let i = 0; i < stage; i++) {
        request.mockResolvedValueOnce(failed(970005));
      }
      request.mockRejectedValueOnce({ response: { status } });
      expect(await source.getFileDetail({ apiFileId: 'token' })).toMatchObject({
        success: false,
        code,
        status
      });
      expect(request).toHaveBeenCalledTimes(stage + 1);
    }
  });

  it('读取 docx 正文时并行请求正文和标题', async () => {
    const { source, request } = driveSource();
    request
      .mockResolvedValueOnce(ok({ metas: [{ title: 'Title', doc_type: 'docx' }] }))
      .mockResolvedValueOnce(ok({ content: 'body' }))
      .mockResolvedValueOnce(ok({ document: { title: 'Doc Title' } }));

    await expect(source.getFileContent({ apiFileId: 'doc' })).resolves.toEqual({
      title: 'Doc Title',
      rawText: 'body'
    });
    expect(request.mock.calls.map(([config]) => config.url)).toEqual([
      '/open-apis/drive/v1/metas/batch_query',
      '/open-apis/docx/v1/documents/doc/raw_content',
      '/open-apis/docx/v1/documents/doc'
    ]);
  });

  it('docx 接口没有标题时回退元数据标题', async () => {
    const { source, request } = driveSource();
    request
      .mockResolvedValueOnce(ok({ metas: [{ title: 'Meta Title', doc_type: 'docx' }] }))
      .mockResolvedValueOnce(ok({ content: 'body' }))
      .mockResolvedValueOnce(ok({ document: {} }));

    await expect(source.getFileContent({ apiFileId: 'doc' })).resolves.toEqual({
      title: 'Meta Title',
      rawText: 'body'
    });
  });

  it('云盘表格按 sheet 类型读取，并复用类型探测缓存', async () => {
    const { source, request } = driveSource();
    request
      // 预览：docx 不匹配 → sheet 命中 → 再用真实类型查询带链接的元数据
      .mockResolvedValueOnce(failed(970005, 'sheet'))
      .mockResolvedValueOnce(ok({ metas: [{ title: 'Sheet', doc_type: 'sheet' }] }))
      .mockResolvedValueOnce(ok({ metas: [{ url: 'https://x/sheet' }] }))
      // 正文：类型已缓存，直接读工作表列表
      .mockResolvedValueOnce(ok({ sheets: [] }));

    await expect(source.getFilePreviewUrl({ apiFileId: 'sheet' })).resolves.toBe('https://x/sheet');
    await expect(source.getFileContent({ apiFileId: 'sheet' })).resolves.toEqual({
      title: 'Sheet',
      rawText: ''
    });
    expect(request.mock.calls.map(([config]) => [config.url, config.method])).toEqual([
      ['/open-apis/drive/v1/metas/batch_query', 'POST'],
      ['/open-apis/drive/v1/metas/batch_query', 'POST'],
      ['/open-apis/drive/v1/metas/batch_query', 'POST'],
      ['/open-apis/sheets/v3/spreadsheets/sheet/sheets/query', 'GET']
    ]);
    expect(request.mock.calls[2][0].data).toEqual({
      request_docs: [{ doc_token: 'sheet', doc_type: 'sheet' }],
      with_url: true
    });
  });

  it('预览时 docx 与 sheet 类型都不支持则返回不存在', async () => {
    const { source, request } = driveSource();
    request.mockResolvedValueOnce(failed(970005, 'x')).mockResolvedValueOnce(failed(970005, 'x'));
    await expect(source.getFilePreviewUrl({ apiFileId: 'x' })).rejects.toMatchObject({
      success: false,
      code: 'NOT_FOUND'
    });
  });

  it('预览时元数据没有返回链接则返回失败', async () => {
    const { source, request } = driveSource();
    request
      .mockResolvedValueOnce(ok({ metas: [{ title: 'Doc', doc_type: 'docx' }] }))
      .mockResolvedValueOnce(ok({ metas: [] }));
    await expect(source.getFilePreviewUrl({ apiFileId: 'x' })).rejects.toMatchObject({
      success: false,
      code: 'UNKNOWN_ERROR'
    });
    expect(request.mock.calls[1][0].data).toEqual({
      request_docs: [{ doc_token: 'x', doc_type: 'docx' }],
      with_url: true
    });
  });

  it('保留原始 token', () => {
    const { client } = createFakeClient();
    const source = new FeishuDriveSource({ client, limits, folderToken: 'root' });
    expect(source.getFileRawId('token')).toBe('token');
  });
});

describe('FeishuWikiSource', () => {
  const wikiSource = (spaceId?: string) => {
    const { client, request } = createFakeClient();
    return {
      request,
      source: new FeishuWikiSource({ client, limits, spaceId })
    };
  };
  const node = (overrides: Record<string, unknown>) => ({
    node_token: 'n1',
    obj_token: 'o1',
    obj_type: 'docx',
    title: 'Node',
    has_child: false,
    obj_edit_time: '1700000000',
    obj_create_time: '1600000000',
    ...overrides
  });

  it('显式配置数字空间 ID 时去掉空白并直接使用，不请求空间列表', async () => {
    const { source, request } = wikiSource(' 12345 ');
    request.mockResolvedValueOnce(ok({ items: [] }));
    await source.listFiles({});
    expect(request.mock.calls[0][0].url).toBe('/open-apis/wiki/v2/spaces/12345/nodes');
    expect(request.mock.calls.some(([config]) => config.url === '/open-apis/wiki/v2/spaces')).toBe(
      false
    );
  });

  it('配置的知识空间 ID 不是纯数字时直接报错且不请求飞书', async () => {
    const { source, request } = wikiSource('HBMTwCKdKi9cuVkrJXqcDrnqn8z');
    await expect(source.listFiles({})).rejects.toMatchObject({
      success: false,
      code: 'INVALID_PARAMS',
      status: 400,
      message: expect.stringContaining('/wiki/space/')
    });
    await expect(source.listFiles({})).rejects.toMatchObject({
      message: expect.stringContaining('not a space ID')
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('留空时解析唯一可访问空间并缓存', async () => {
    const { source, request } = wikiSource();
    request
      .mockResolvedValueOnce(
        ok({ items: [{ space_id: '12345' }], has_more: true, page_token: 'p2' })
      )
      .mockResolvedValueOnce(ok({ items: [], has_more: false }))
      .mockResolvedValueOnce(ok({ items: [] }))
      .mockResolvedValueOnce(ok({ items: [] }));

    await source.listFiles({});
    await source.listFiles({ parentId: 'n1' });

    expect(request.mock.calls.map(([config]) => [config.url, config.params])).toEqual([
      ['/open-apis/wiki/v2/spaces', { page_size: 50 }],
      ['/open-apis/wiki/v2/spaces', { page_size: 50, page_token: 'p2' }],
      ['/open-apis/wiki/v2/spaces/12345/nodes', { page_size: 50 }],
      ['/open-apis/wiki/v2/spaces/12345/nodes', { parent_node_token: 'n1', page_size: 50 }]
    ]);
  });

  it.each([
    [[], 'no accessible Lark wiki space'],
    [[{ space_id: 'a' }, { space_id: 'b' }], 'multiple Lark wiki spaces']
  ])('可访问空间数不唯一时（%j 个）报错提示', async (items, message) => {
    const { source, request } = wikiSource();
    request.mockResolvedValueOnce(ok({ items }));
    await expect(source.listFiles({})).rejects.toMatchObject({
      success: false,
      code: 'INVALID_PARAMS',
      message: expect.stringContaining(message)
    });
  });

  it('空间列表响应缺失时报错', async () => {
    const { source, request } = wikiSource();
    request.mockResolvedValueOnce(ok(undefined));
    await expect(source.listFiles({})).rejects.toThrow(
      'Feishu wiki space list response is missing or malformed'
    );
    expect(request.mock.calls[0][0].url).toBe('/open-apis/wiki/v2/spaces');
  });

  it('空间列表分页标记重复时抛错', async () => {
    const { source, request } = wikiSource();
    request
      .mockResolvedValueOnce(ok({ items: [], has_more: true, page_token: 'p' }))
      .mockResolvedValueOnce(ok({ items: [], has_more: true, page_token: 'p' }));
    await expect(source.listFiles({})).rejects.toThrow('pagination token is missing or repeated');
  });

  it('无权限节点被过滤出现空页时继续翻页；分页标记重复时抛错', async () => {
    const { source, request } = wikiSource('123');
    request
      .mockResolvedValueOnce(ok({ items: [], has_more: true, page_token: 'p2' }))
      .mockResolvedValueOnce(ok({ items: [node({})], has_more: false }));
    expect((await source.listFiles({})).map((item) => item.id)).toEqual(['n1']);

    request
      .mockResolvedValueOnce(ok({ items: [], has_more: true, page_token: 'p3' }))
      .mockResolvedValueOnce(ok({ items: [], has_more: true, page_token: 'p3' }));
    await expect(source.listFiles({})).rejects.toThrow('pagination token is missing or repeated');
  });

  it('快捷方式节点缺少文档类型时补查节点信息再映射', async () => {
    const { source, request } = wikiSource('123');
    request
      .mockResolvedValueOnce(
        ok({
          items: [
            node({
              node_token: 'sc',
              obj_type: undefined,
              obj_token: undefined,
              node_type: 'shortcut'
            })
          ],
          has_more: false
        })
      )
      .mockResolvedValueOnce(
        ok({
          node: node({
            node_token: 'sc',
            obj_type: 'docx',
            obj_token: 'target-doc',
            node_type: 'shortcut'
          })
        })
      );

    expect(await source.listFiles({})).toEqual([
      expect.objectContaining({ id: 'sc', type: 'file', hasChild: false })
    ]);
    expect(request.mock.calls[1][0]).toMatchObject({
      url: '/open-apis/wiki/v2/spaces/get_node',
      params: { token: 'sc' }
    });
  });

  it('快捷方式补查节点信息失败时整体失败，不会被当作可忽略节点', async () => {
    const { source, request } = wikiSource('123');
    request
      .mockResolvedValueOnce(
        ok({
          items: [node({ node_token: 'sc', obj_type: undefined, node_type: 'shortcut' })],
          has_more: false
        })
      )
      .mockRejectedValueOnce({
        success: false,
        code: 'UNAUTHORIZED',
        message: 'permission denied',
        status: 403
      });

    await expect(source.listFiles({})).rejects.toMatchObject({
      success: false,
      code: 'UNAUTHORIZED'
    });
  });

  it('节点映射：docx/sheet 为可带子节点的文件，未支持类型仅在有子节点时作为目录', async () => {
    const { source, request } = wikiSource('123');
    request.mockResolvedValueOnce(
      ok({
        items: [
          // 根节点的 parent_node_token 是空字符串，应归一为 null
          node({ node_token: 'doc', obj_type: 'docx', has_child: true, parent_node_token: '' }),
          node({ node_token: 'sheet', obj_type: 'sheet', parent_node_token: 'doc' }),
          node({ node_token: 'bitable', obj_type: 'bitable', has_child: true }),
          node({ node_token: 'slides', obj_type: 'slides', has_child: false }),
          node({ node_token: 'noobj', obj_type: 'docx', obj_token: '' })
        ],
        has_more: false
      })
    );

    expect(await source.listFiles({})).toEqual([
      expect.objectContaining({
        id: 'doc',
        rawId: 'doc',
        type: 'file',
        hasChild: true,
        name: 'Node',
        parentId: null,
        updateTime: new Date(1700000000000),
        createTime: new Date(1600000000000)
      }),
      expect.objectContaining({ id: 'sheet', type: 'file', hasChild: false, parentId: 'doc' }),
      expect.objectContaining({ id: 'bitable', type: 'folder', hasChild: true })
    ]);
  });

  it('时间字段非法时回退纪元时间', async () => {
    const { source, request } = wikiSource('123');
    request.mockResolvedValueOnce(
      ok({ items: [node({ obj_edit_time: 'invalid', obj_create_time: undefined })] })
    );
    expect((await source.listFiles({}))[0].updateTime).toEqual(new Date(0));
  });

  it.each([
    ['docx', true, 'file', true],
    ['sheet', false, 'file', false]
  ] as const)('%s 节点详情透传 hasChild=%s', async (obj_type, has_child, type, hasChild) => {
    const { source, request } = wikiSource('123');
    request.mockResolvedValueOnce(
      ok({ node: node({ obj_type, has_child, parent_node_token: 'parent' }) })
    );
    expect(await source.getFileDetail({ apiFileId: 'n1' })).toEqual({
      success: true,
      data: expect.objectContaining({
        id: 'n1',
        rawId: 'n1',
        type,
        hasChild,
        parentId: 'parent',
        name: 'Node'
      })
    });
    expect(request.mock.calls[0][0]).toMatchObject({
      url: '/open-apis/wiki/v2/spaces/get_node',
      method: 'GET',
      params: { token: 'n1' }
    });
  });

  it.each([
    ['bitable', { has_child: true }, 'folder'],
    ['bitable', { has_child: false }, 'INVALID_PARAMS']
  ])('未支持类型 %s（has_child=%j）的详情', async (obj_type, extra, expected) => {
    const { source, request } = wikiSource('123');
    request.mockResolvedValueOnce(ok({ node: node({ obj_type, ...extra }) }));
    const result = await source.getFileDetail({ apiFileId: 'n1' });
    if (expected === 'folder') {
      expect(result).toMatchObject({ success: true, data: { type: 'folder', hasChild: true } });
    } else {
      expect(result).toMatchObject({ success: false, code: expected });
    }
  });

  it.each([
    ['131005', { success: false, code: 'NOT_FOUND', message: 'node not found', status: 404 }],
    ['131006', { success: false, code: 'UNAUTHORIZED', message: 'permission denied', status: 403 }]
  ])('节点查询业务错误 %s 保持失败分类', async (_, error) => {
    const { source, request } = wikiSource('123');
    request.mockRejectedValueOnce(error);
    expect(await source.getFileDetail({ apiFileId: 'n1' })).toEqual(error);
  });

  it('节点信息响应缺失时报错', async () => {
    const { source, request } = wikiSource('123');
    request.mockResolvedValueOnce(ok({}));
    await expect(source.getFileDetail({ apiFileId: 'n1' })).resolves.toMatchObject({
      success: false,
      code: 'UNKNOWN_ERROR'
    });
  });

  it('正文读取使用 obj_token 而不是节点 token', async () => {
    const { source, request } = wikiSource('123');
    request
      .mockResolvedValueOnce(ok({ node: node({ obj_token: 'real-doc', title: 'Wiki Doc' }) }))
      .mockResolvedValueOnce(ok({ content: 'body' }))
      .mockResolvedValueOnce(ok({ document: { title: 'Wiki Doc' } }));

    await expect(source.getFileContent({ apiFileId: 'n1' })).resolves.toEqual({
      title: 'Wiki Doc',
      rawText: 'body'
    });
    expect(request.mock.calls.map(([config]) => config.url)).toEqual([
      '/open-apis/wiki/v2/spaces/get_node',
      '/open-apis/docx/v1/documents/real-doc/raw_content',
      '/open-apis/docx/v1/documents/real-doc'
    ]);
  });

  it('列表返回的节点写入缓存，读取正文时不再查询节点信息', async () => {
    const { source, request } = wikiSource('123');
    request
      .mockResolvedValueOnce(ok({ items: [node({ obj_token: 'real-doc', title: 'Wiki Doc' })] }))
      .mockResolvedValueOnce(ok({ content: 'body' }))
      .mockResolvedValueOnce(ok({ document: { title: 'Wiki Doc' } }));

    await source.listFiles({});
    await expect(source.getFileContent({ apiFileId: 'n1' })).resolves.toEqual({
      title: 'Wiki Doc',
      rawText: 'body'
    });
    expect(request.mock.calls.map(([config]) => config.url)).toEqual([
      '/open-apis/wiki/v2/spaces/123/nodes',
      '/open-apis/docx/v1/documents/real-doc/raw_content',
      '/open-apis/docx/v1/documents/real-doc'
    ]);
  });

  it('预览使用 obj_token 与 obj_type 查询链接', async () => {
    const { source, request } = wikiSource('123');
    request
      .mockResolvedValueOnce(ok({ node: node({ obj_token: 'real-sheet', obj_type: 'sheet' }) }))
      .mockResolvedValueOnce(ok({ metas: [{ url: 'https://x/wiki-sheet' }] }));

    await expect(source.getFilePreviewUrl({ apiFileId: 'n1' })).resolves.toBe(
      'https://x/wiki-sheet'
    );
    expect(request.mock.calls[1][0]).toMatchObject({
      url: '/open-apis/drive/v1/metas/batch_query',
      method: 'POST',
      data: {
        request_docs: [{ doc_token: 'real-sheet', doc_type: 'sheet' }],
        with_url: true
      }
    });
  });

  it('保留原始 token', () => {
    const { client } = createFakeClient();
    const source = new FeishuWikiSource({ client, limits, spaceId: 'space' });
    expect(source.getFileRawId('n1')).toBe('n1');
  });
});
