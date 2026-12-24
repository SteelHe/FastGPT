import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  FeishuClient,
  type FeishuHttpTransport
} from '@fastgpt/service/core/dataset/apiDataset/feishuDataset/client/FeishuClient';
import {
  applySheetMerges,
  buildSheetRange,
  cellValueToHtmlText,
  columnIndexToLetter,
  escapeHtmlText,
  normalizeSheetMerges,
  readSheetContent,
  renderSheetSection,
  resolveSheetBounds,
  type SheetMergeRange
} from '@fastgpt/service/core/dataset/apiDataset/feishuDataset/content/sheet';

const limits = { maxRows: 5000, maxColumns: 100, maxCells: 1_000_000, maxMergedCells: 1_000_000 };

const merge = (
  startRow: number,
  startCol: number,
  endRow: number,
  endCol: number
): SheetMergeRange => ({
  start_row_index: startRow,
  start_column_index: startCol,
  end_row_index: endRow,
  end_column_index: endCol
});

describe('单元格文本转换', () => {
  it('转义 HTML 特殊字符', () => {
    expect(escapeHtmlText(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;'
    );
  });

  it.each([
    [null, ''],
    [undefined, ''],
    ['', ''],
    ['文本', '文本'],
    [0.1, '0.1'],
    [123456789, '123456789'],
    [true, 'true'],
    ['第一行\n第二行', '第一行<br/>第二行'],
    [{ type: 'text', text: '富文本' }, '富文本'],
    [{ link: 'https://x.com', text: '链接' }, '链接 https://x.com'],
    [[{ text: '第一段' }, { text: '第二段' }], '第一段 第二段'],
    ['<script>alert(1)</script>', '&lt;script&gt;alert(1)&lt;/script&gt;']
  ])('单元格值 %j 转换为 %j', (value, expected) => {
    expect(cellValueToHtmlText(value)).toBe(expected);
  });

  it('未识别结构输出空文本并通知调用方，不抛错', () => {
    const onUnknownCell = vi.fn();
    const circular: Record<string, unknown> = { foo: 'bar' };
    circular.self = circular;

    expect(cellValueToHtmlText({ foo: 'bar' }, onUnknownCell)).toBe('');
    expect(cellValueToHtmlText(Symbol('x'), onUnknownCell)).toBe('');
    expect(cellValueToHtmlText(circular, onUnknownCell)).toBe('');
    expect(onUnknownCell).toHaveBeenCalledTimes(3);
  });
});

describe('列号与读取区间', () => {
  it.each([
    [0, 'A'],
    [25, 'Z'],
    [26, 'AA'],
    [27, 'AB'],
    [51, 'AZ'],
    [52, 'BA'],
    [99, 'CV']
  ])('列索引 %i 转为 %s', (index, letter) => {
    expect(columnIndexToLetter(index)).toBe(letter);
  });

  it.each([-1, 1.5, Number.NaN])('非法列索引 %j 抛错', (index) => {
    expect(() => columnIndexToLetter(index)).toThrow(RangeError);
  });

  it('生成从 A 列开始的读取区间', () => {
    expect(buildSheetRange({ sheetId: 'sheetId', startRow: 1, endRow: 500, columnCount: 22 })).toBe(
      'sheetId!A1:V500'
    );
    expect(
      buildSheetRange({ sheetId: 'sheetId', startRow: 501, endRow: 600, columnCount: 1 })
    ).toBe('sheetId!A501:A600');
  });
});

describe('合并单元格', () => {
  const bounds = { maxRow: 12, maxCol: 7 };

  it('裁剪到读取范围，丢弃越界、倒置与重叠区域', () => {
    const result = normalizeSheetMerges(
      [
        merge(0, 0, 0, 7),
        // 超出已读取行数，裁剪到第 12 行
        merge(10, 0, 20, 0),
        // 起点越界
        merge(13, 0, 14, 0),
        // 倒置
        merge(3, 2, 1, 2),
        // 与第一块重叠
        merge(0, 3, 0, 4),
        { start_row_index: 'x' },
        null
      ],
      bounds
    );

    expect(result.merges).toEqual([
      { startRow: 0, startCol: 0, endRow: 0, endCol: 7 },
      { startRow: 10, startCol: 0, endRow: 12, endCol: 0 }
    ]);
    expect(result.rejected).toBe(5);
  });

  it('读取范围为空时丢弃全部合并区域', () => {
    expect(normalizeSheetMerges([merge(0, 0, 1, 1)], { maxRow: -1, maxCol: -1 })).toEqual({
      merges: [],
      rejected: 1
    });
  });

  it('把合并区域转成左上角 span 与被覆盖格子', () => {
    const { spans, covered } = applySheetMerges(
      [
        { startRow: 0, startCol: 0, endRow: 0, endCol: 1 },
        { startRow: 1, startCol: 2, endRow: 2, endCol: 2 }
      ],
      { maxRow: 5, maxCol: 5 }
    );

    // 位置键为 row * (maxCol + 1) + col，bounds.maxCol = 5
    expect(Object.fromEntries(spans)).toEqual({
      0: { rowspan: 1, colspan: 2 },
      8: { rowspan: 2, colspan: 1 }
    });
    expect([...covered]).toEqual([1, 14]);
  });
});

describe('输出范围', () => {
  it('整表为空时没有输出范围', () => {
    expect(resolveSheetBounds([[null], [null, undefined]], [])).toBeUndefined();
    expect(resolveSheetBounds([], [])).toBeUndefined();
  });

  it('裁掉尾部全空行列，合并区域可以扩展范围', () => {
    expect(
      resolveSheetBounds(
        [
          ['a', null],
          [null, null, null]
        ],
        []
      )
    ).toEqual({
      maxRow: 0,
      maxCol: 0
    });
    expect(
      resolveSheetBounds([['a']], [{ startRow: 0, startCol: 0, endRow: 2, endCol: 3 }])
    ).toEqual({ maxRow: 2, maxCol: 3 });
  });
});

describe('工作表 HTML 渲染', () => {
  it('横向与纵向合并输出 colspan/rowspan，被覆盖的格子不重复输出', () => {
    // 取自真实「部门OKR」表的节选：A1:H1 横向合并，A3:A4 纵向合并，E3:F3 横向合并
    const matrix = [
      ['部门 OKR 与进度管理', null, null, null, null, null, null, null],
      ['部门：xxx部门', null, null, null, 'XXXX/XX/XX', null, null, null],
      ['关键目标（O）', '关键结果（KR）', '负责人', '完成进度', '本周周报', null, null, null],
      [null, null, null, null, '进展', '风险', null, null],
      ['O1：填写目标1', 'KR1', '@相关同学', 0.1, '进展 1', '风险 1', null, null],
      [null, 'KR2', '@相关同学', 0.2, null, null, null, null]
    ];
    const merges = [
      merge(0, 0, 0, 7),
      merge(1, 0, 1, 3),
      merge(1, 4, 1, 5),
      merge(1, 6, 1, 7),
      merge(2, 0, 3, 0),
      merge(2, 1, 3, 1),
      merge(2, 2, 3, 2),
      merge(2, 3, 3, 3),
      merge(2, 4, 2, 5),
      merge(2, 6, 2, 7),
      merge(4, 0, 5, 0)
    ];

    const html = renderSheetSection({
      sheetId: 'ee1ae3',
      title: '部门OKR',
      matrix,
      merges
    });

    expect(html).toBe(
      '<section data-sheet-id="ee1ae3"><h2>部门OKR</h2><table><tbody>' +
        '<tr><td colspan="8">部门 OKR 与进度管理</td></tr>' +
        '<tr><td colspan="4">部门：xxx部门</td><td colspan="2">XXXX/XX/XX</td><td colspan="2"></td></tr>' +
        '<tr><td rowspan="2">关键目标（O）</td><td rowspan="2">关键结果（KR）</td><td rowspan="2">负责人</td>' +
        '<td rowspan="2">完成进度</td><td colspan="2">本周周报</td><td colspan="2"></td></tr>' +
        '<tr><td>进展</td><td>风险</td><td></td><td></td></tr>' +
        '<tr><td rowspan="2">O1：填写目标1</td><td>KR1</td><td>@相关同学</td><td>0.1</td><td>进展 1</td><td>风险 1</td><td></td><td></td></tr>' +
        '<tr><td>KR2</td><td>@相关同学</td><td>0.2</td><td></td><td></td><td></td><td></td></tr>' +
        '</tbody></table></section>'
    );
  });

  it('单元格内容一律按文本输出，标题也做转义', () => {
    const html = renderSheetSection({
      sheetId: 'a"b',
      title: '<b>标题</b>',
      matrix: [['<img src=x onerror=1>', 'a\nb']],
      merges: []
    });
    expect(html).toBe(
      '<section data-sheet-id="a&quot;b"><h2>&lt;b&gt;标题&lt;/b&gt;</h2><table><tbody>' +
        '<tr><td>&lt;img src=x onerror=1&gt;</td><td>a<br/>b</td></tr>' +
        '</tbody></table></section>'
    );
  });

  it('整表为空时输出空字符串', () => {
    expect(renderSheetSection({ sheetId: 's', title: 'T', matrix: [[null], []], merges: [] })).toBe(
      ''
    );
  });

  it('非法合并区域被丢弃并通知调用方，不抛错', () => {
    const onRejectedMerge = vi.fn();
    const html = renderSheetSection({
      sheetId: 's',
      title: 'T',
      matrix: [
        ['a', 'b'],
        ['c', 'd'],
        ['e', 'f']
      ],
      merges: [merge(0, 0, 2, 0), merge(9, 9, 10, 10)],
      onRejectedMerge
    });
    expect(onRejectedMerge).toHaveBeenCalledTimes(1);
    expect(html).toBe(
      '<section data-sheet-id="s"><h2>T</h2><table><tbody>' +
        '<tr><td rowspan="3">a</td><td>b</td></tr><tr><td>d</td></tr><tr><td>f</td></tr>' +
        '</tbody></table></section>'
    );
  });
});

describe('readSheetContent', () => {
  const ok = (data: unknown) => ({ data: { code: 0, data } });
  // 通过真实 FeishuClient + 伪造传输层读取，响应按请求 URL 路由
  const createReader = (impl?: (url: string) => unknown) => {
    const transport = {
      request: vi.fn<FeishuHttpTransport['request']>(),
      post: vi.fn<FeishuHttpTransport['post']>()
    };
    transport.post.mockResolvedValue({
      data: { code: 0, tenant_access_token: 'token', expire: 7200 }
    });
    if (impl) transport.request.mockImplementation(async (config) => ok(await impl(config.url)));
    const client = new FeishuClient({
      appId: 'app',
      appSecret: 'secret',
      http: transport,
      retryDelaysMs: []
    });
    return { request: transport.request, client };
  };
  const callsByUrl = (request: Mock<FeishuHttpTransport['request']>, urlPart: string) =>
    request.mock.calls.filter(([config]) => config.url.includes(urlPart));
  const sheetsResponse = (sheets: unknown[]) => ({ sheets });
  const valuesResponse = (values: unknown[][]) => ({ valueRange: { values } });

  it('按 index 输出多个工作表，跳过嵌入的非表格资源', async () => {
    const { client, request } = createReader(async (url: string) => {
      if (url.endsWith('/sheets/query')) {
        return sheetsResponse([
          { sheet_id: 's2', title: '第二张', index: 1, resource_type: 'sheet' },
          { sheet_id: 'bt', title: '看板', index: 2, resource_type: 'bitable' },
          { sheet_id: 's1', title: '第一张', index: 0, resource_type: 'sheet', hidden: true }
        ]);
      }
      if (url.includes('/values/s1!')) return valuesResponse([['a', 'b']]);
      if (url.includes('/values/s2!')) return valuesResponse([['c']]);
      throw new Error(`unexpected request: ${url}`);
    });

    const result = await readSheetContent({ client, token: 'sheet', title: '标题', limits });

    expect(result.title).toBe('标题');
    expect(result.rawText.split('\n')).toEqual([
      '<section data-sheet-id="s1"><h2>第一张</h2><table><tbody><tr><td>a</td><td>b</td></tr></tbody></table></section>',
      '<section data-sheet-id="s2"><h2>第二张</h2><table><tbody><tr><td>c</td></tr></tbody></table></section>'
    ]);
    expect(callsByUrl(request, '/values/bt!')).toHaveLength(0);
  });

  it('读取值时使用 ToString 与格式化日期参数', async () => {
    const { client, request } = createReader(async (url: string) =>
      url.endsWith('/sheets/query')
        ? sheetsResponse([{ sheet_id: 's1', title: 'T', index: 0, resource_type: 'sheet' }])
        : valuesResponse([['a']])
    );

    await readSheetContent({ client, token: 'sheet', limits });

    expect(request.mock.calls[1][0]).toMatchObject({
      url: '/open-apis/sheets/v2/spreadsheets/sheet/values/' + encodeURIComponent('s1!A1:CV500'),
      method: 'GET',
      params: { valueRenderOption: 'ToString', dateTimeRenderOption: 'FormattedString' }
    });
  });

  it('已知行列数时分块读取，某块返回行数不足时后续块仍落在真实行号上', async () => {
    const { client, request } = createReader(async (url: string) => {
      if (url.endsWith('/sheets/query')) {
        return sheetsResponse([
          {
            sheet_id: 's1',
            title: 'T',
            index: 0,
            resource_type: 'sheet',
            grid_properties: { row_count: 1200, column_count: 1 },
            // 第 600、601 行纵向合并，值在第 600 行
            merges: [merge(599, 0, 600, 0)]
          }
        ]);
      }
      // 与真实接口一致：只返回请求区间内的行，并裁掉块尾的空行
      const [, start, end] = decodeURIComponent(url).match(/A(\d+):A(\d+)$/) ?? [];
      const rows = Array.from({ length: Number(end) - Number(start) + 1 }, (_, i) => {
        const rowNumber = Number(start) + i;
        return [rowNumber === 1 ? '表头' : rowNumber === 600 ? '第600行' : null];
      });
      while (rows.length > 0 && rows[rows.length - 1][0] === null) rows.pop();
      return valuesResponse(rows);
    });

    const result = await readSheetContent({ client, token: 'sheet', limits });
    const mergedAt = result.rawText.indexOf('<td rowspan="2">第600行</td>');

    expect(
      callsByUrl(request, '/values/').map(([config]) =>
        decodeURIComponent(config.url.split('/values/')[1])
      )
    ).toEqual(['s1!A1:A500', 's1!A501:A1000', 's1!A1001:A1200']);
    // 第一块只返回了 1 行，补空行后合并单元格仍在第 600 行
    expect(mergedAt).toBeGreaterThan(0);
    // 合并单元格前面有 599 个完整的行，加上它自己所在行的开标签共 600 个 <tr>
    expect(result.rawText.slice(0, mergedAt).split('<tr>').length - 1).toBe(600);
  });

  const limitSheet = (overrides: Record<string, unknown> = {}) => ({
    sheet_id: 's1',
    title: '周报',
    index: 0,
    resource_type: 'sheet',
    grid_properties: { row_count: 10, column_count: 1 },
    ...overrides
  });
  const expectLimitError = async (
    sheets: unknown[],
    limitOverrides: Partial<typeof limits>,
    message: string
  ) => {
    const { client, request } = createReader(async (url: string) => {
      if (url.endsWith('/sheets/query')) return sheetsResponse(sheets);
      return valuesResponse([[null]]);
    });
    await expect(
      readSheetContent({ client, token: 'sheet', limits: { ...limits, ...limitOverrides } })
    ).rejects.toThrow(message);
    expect(callsByUrl(request, '/values/')).toHaveLength(0);
  };

  it('单表行数超过上限时报错且不读取单元格', async () => {
    await expectLimitError(
      [limitSheet({ grid_properties: { row_count: 6, column_count: 1 } })],
      { maxRows: 5 },
      'Feishu worksheet "周报" exceeds the maximum row limit of 5'
    );
  });

  it('单表列数超过上限时报错且不读取单元格', async () => {
    await expectLimitError(
      [limitSheet({ grid_properties: { row_count: 10, column_count: 101 } })],
      { maxColumns: 100 },
      'Feishu worksheet "周报" exceeds the maximum column limit of 100'
    );
  });

  it('所有工作表单元格总数超过上限时报错', async () => {
    const sheet = (index: number) =>
      limitSheet({
        sheet_id: 's' + index,
        title: 'T' + index,
        index,
        grid_properties: { row_count: 10, column_count: 6 }
      });
    await expectLimitError(
      [sheet(0), sheet(1)],
      { maxCells: 100 },
      'Feishu workbook exceeds the maximum cell limit of 100'
    );
  });

  it('所有工作表合并单元格总面积超过上限时报错', async () => {
    const sheet = (index: number) =>
      limitSheet({
        sheet_id: 's' + index,
        title: 'T' + index,
        index,
        grid_properties: { row_count: 10, column_count: 6 },
        merges: [merge(0, 0, 1, 2), merge(4, 0, 5, 2)]
      });
    // 每张表两块 2×3 合并，共 12 个合并单元格；上限 10 时报错
    await expectLimitError(
      [sheet(0)],
      { maxMergedCells: 10 },
      'Feishu workbook exceeds the maximum merged-cell fill limit of 10'
    );
  });

  it('越界或非法的合并区域不计入合并单元格上限，也不报错', async () => {
    const { client } = createReader(async (url: string) => {
      if (url.endsWith('/sheets/query')) {
        return sheetsResponse([
          limitSheet({
            merges: [merge(0, 0, 20, 0), merge(0, 0, 1, 1), merge(2, 2, 1, 2)]
          })
        ]);
      }
      return valuesResponse([[null]]);
    });

    const result = await readSheetContent({
      client,
      token: 'sheet',
      limits: { ...limits, maxMergedCells: 4 }
    });
    expect(result.rawText).toBe('');
  });

  it('行列数未知时以返回行数不足一块作为表格末尾', async () => {
    const { client, request } = createReader(async (url: string) => {
      if (url.endsWith('/sheets/query')) {
        return sheetsResponse([{ sheet_id: 's1', title: 'T', index: 0, resource_type: 'sheet' }]);
      }
      return valuesResponse([['a'], ['b']]);
    });

    const result = await readSheetContent({ client, token: 'sheet', limits });

    expect(callsByUrl(request, '/values/')).toHaveLength(1);
    expect(result.rawText.match(/<tr>/g)).toHaveLength(2);
  });

  it('响应过大时减半重试', async () => {
    const { client, request } = createReader(async (url: string) => {
      if (url.endsWith('/sheets/query')) {
        return sheetsResponse([
          {
            sheet_id: 's1',
            title: 'T',
            index: 0,
            resource_type: 'sheet',
            grid_properties: { row_count: 500, column_count: 2 }
          }
        ]);
      }
      if (url.includes('A1%3AB500')) throw new Error('Response size exceeds 10MB');
      return valuesResponse([['ok']]);
    });

    const result = await readSheetContent({ client, token: 'sheet', limits });

    // 首块过大 → 减半重试成功 → 按元数据继续读完剩余行
    expect(
      callsByUrl(request, '/values/').map(([config]) =>
        decodeURIComponent(config.url.split('/values/')[1])
      )
    ).toEqual(['s1!A1:B500', 's1!A1:B250', 's1!A251:B500']);
    expect(result.rawText.match(/<td>ok<\/td>/g)).toHaveLength(2);
  });

  it('非响应过大错误不做减半重试', async () => {
    const { client, request } = createReader(async (url: string) => {
      if (url.endsWith('/sheets/query')) {
        return sheetsResponse([{ sheet_id: 's1', title: 'T', index: 0, resource_type: 'sheet' }]);
      }
      throw { success: false, code: 'UNAUTHORIZED', message: 'no permission' };
    });

    await expect(readSheetContent({ client, token: 'sheet', limits })).rejects.toMatchObject({
      code: 'UNAUTHORIZED'
    });
    expect(callsByUrl(request, '/values/')).toHaveLength(1);
  });

  it('所有工作表为空时正文为空字符串', async () => {
    const { client } = createReader(async (url: string) =>
      url.endsWith('/sheets/query')
        ? sheetsResponse([{ sheet_id: 's1', title: 'T', index: 0, resource_type: 'sheet' }])
        : valuesResponse([[null, null]])
    );

    expect(await readSheetContent({ client, token: 'sheet', title: 'T', limits })).toEqual({
      title: 'T',
      rawText: ''
    });
  });

  it('工作表列表响应缺失时报错', async () => {
    const { client, request } = createReader();
    request.mockResolvedValueOnce(ok({}));
    await expect(readSheetContent({ client, token: 'sheet', limits })).rejects.toThrow(
      'Feishu worksheet list response is missing or malformed'
    );
  });
});
