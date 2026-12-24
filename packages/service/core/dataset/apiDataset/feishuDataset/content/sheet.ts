import type { ApiFileReadContentResponseType } from '@fastgpt/global/core/dataset/apiDataset/type';
import { getErrorMessage } from '@fastgpt/global/common/error/utils';
import { getLogger, LogCategories } from '../../../../../common/logger';
import type { FeishuRequester } from '../client/FeishuClient';

const logger = getLogger(LogCategories.MODULE.DATASET.API_DATASET);

export type FeishuSheetLimits = {
  maxRows: number;
  maxColumns: number;
  maxCells: number;
  maxMergedCells: number;
};

export type SheetMergeRange = {
  start_row_index: number;
  start_column_index: number;
  end_row_index: number;
  end_column_index: number;
};

type SheetInfo = {
  sheet_id: string;
  title?: string;
  index?: number;
  resource_type?: string;
  grid_properties?: {
    row_count?: number;
    column_count?: number;
  };
  merges?: SheetMergeRange[];
};

type NormalizedSheetMerge = {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
};

type SheetGridBounds = {
  /** 0 起始最大行索引，-1 表示无可用范围 */
  maxRow: number;
  maxCol: number;
};

const SHEET_ROW_CHUNK_SIZE = 500;

export const escapeHtmlText = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const CELL_TEXT_KEYS = [
  'text',
  'content',
  'value',
  'title',
  'name',
  'file_name',
  'en_name',
  'display',
  'label',
  'link',
  'url'
] as const;

/**
 * 把单元格值转成纯文本；飞书返回结构变化时尽量提取可读文字，取不到则返回空并通知调用方记录一次告警。
 */
const readCellPlainText = (
  value: unknown,
  onUnknownCell?: () => void,
  depth = 0,
  seen?: WeakSet<object>
): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (typeof value !== 'object') {
    onUnknownCell?.();
    return '';
  }
  if (depth >= 5) return '';
  // 纯文本单元格不创建循环引用记录结构，只有遇到对象时才需要
  const seenObjects = seen ?? new WeakSet<object>();
  if (seenObjects.has(value)) return '';
  seenObjects.add(value);

  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const text = readCellPlainText(item, onUnknownCell, depth + 1, seenObjects);
      if (text) parts.push(text);
    }
    return parts.join(' ');
  }

  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of CELL_TEXT_KEYS) {
    if (!(key in record)) continue;
    const text = readCellPlainText(record[key], undefined, depth + 1, seenObjects);
    if (text && !parts.includes(text)) parts.push(text);
  }
  if (parts.length === 0) {
    onUnknownCell?.();
    return '';
  }
  return parts.join(' ');
};

const textToHtmlText = (text: string): string =>
  escapeHtmlText(text).replace(/\r\n|\r|\n/g, '<br/>');

/** 单元格文本容错转换后做 HTML 转义与换行处理，所有内容统一按文本输出，不插入原始 HTML。 */
export const cellValueToHtmlText = (value: unknown, onUnknownCell?: () => void): string =>
  textToHtmlText(readCellPlainText(value, onUnknownCell));

/** 0 起始列索引转 Excel 列字母：0 -> A, 25 -> Z, 26 -> AA。 */
export const columnIndexToLetter = (columnIndex: number): string => {
  if (!Number.isInteger(columnIndex) || columnIndex < 0) {
    throw new RangeError(`Invalid column index: ${columnIndex}`);
  }
  let value = columnIndex + 1;
  let letters = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
};

/** 生成飞书读取区间，如 sheet1!A1:CV500。 */
export const buildSheetRange = ({
  sheetId,
  startRow,
  endRow,
  columnCount
}: {
  sheetId: string;
  startRow: number;
  endRow: number;
  columnCount: number;
}): string => {
  const lastColumn = columnIndexToLetter(Math.max(0, Math.max(1, columnCount) - 1));
  return `${sheetId}!A${startRow}:${lastColumn}${endRow}`;
};

const rectanglesOverlap = (a: NormalizedSheetMerge, b: NormalizedSheetMerge) =>
  !(
    a.endRow < b.startRow ||
    b.endRow < a.startRow ||
    a.endCol < b.startCol ||
    b.endCol < a.startCol
  );

/**
 * 规范化合并区域：裁剪到已读取范围，丢弃非法/越界/倒置/重叠区域并返回丢弃数。
 * 合并索引为 0 起始且起止端点均包含。
 */
export const normalizeSheetMerges = (
  merges: readonly unknown[] | undefined,
  bounds: SheetGridBounds
): { merges: NormalizedSheetMerge[]; rejected: number } => {
  const rawMerges = Array.isArray(merges) ? merges : [];
  if (bounds.maxRow < 0 || bounds.maxCol < 0) {
    return { merges: [], rejected: rawMerges.length };
  }

  const normalized: NormalizedSheetMerge[] = [];
  let rejected = 0;

  for (const item of rawMerges) {
    if (!item || typeof item !== 'object') {
      rejected++;
      continue;
    }
    const raw = item as Partial<Record<keyof SheetMergeRange, unknown>>;
    const startRow = Number(raw.start_row_index);
    const startCol = Number(raw.start_column_index);
    const rawEndRow = Number(raw.end_row_index);
    const rawEndCol = Number(raw.end_column_index);
    if (
      !Number.isInteger(startRow) ||
      !Number.isInteger(startCol) ||
      !Number.isInteger(rawEndRow) ||
      !Number.isInteger(rawEndCol) ||
      startRow < 0 ||
      startCol < 0 ||
      rawEndRow < startRow ||
      rawEndCol < startCol ||
      startRow > bounds.maxRow ||
      startCol > bounds.maxCol
    ) {
      rejected++;
      continue;
    }

    const candidate: NormalizedSheetMerge = {
      startRow,
      startCol,
      endRow: Math.min(rawEndRow, bounds.maxRow),
      endCol: Math.min(rawEndCol, bounds.maxCol)
    };
    if (normalized.some((existing) => rectanglesOverlap(existing, candidate))) {
      rejected++;
      continue;
    }
    normalized.push(candidate);
  }

  return { merges: normalized, rejected };
};

/** 在给定范围内把合并区域转成左上角 span 与被覆盖格子集合；位置用数字键 row * (maxCol + 1) + col。 */
export const applySheetMerges = (
  merges: NormalizedSheetMerge[],
  bounds: SheetGridBounds
): {
  spans: Map<number, { rowspan: number; colspan: number }>;
  covered: Set<number>;
} => {
  const spans = new Map<number, { rowspan: number; colspan: number }>();
  const covered = new Set<number>();
  if (bounds.maxRow < 0 || bounds.maxCol < 0) return { spans, covered };
  const stride = bounds.maxCol + 1;

  for (const merge of merges) {
    if (merge.startRow > bounds.maxRow || merge.startCol > bounds.maxCol) continue;
    const endRow = Math.min(merge.endRow, bounds.maxRow);
    const endCol = Math.min(merge.endCol, bounds.maxCol);
    if (endRow < merge.startRow || endCol < merge.startCol) continue;

    const topLeftKey = merge.startRow * stride + merge.startCol;
    if (spans.has(topLeftKey) || covered.has(topLeftKey)) continue;
    spans.set(topLeftKey, {
      rowspan: endRow - merge.startRow + 1,
      colspan: endCol - merge.startCol + 1
    });
    for (let row = merge.startRow; row <= endRow; row++) {
      for (let col = merge.startCol; col <= endCol; col++) {
        if (row === merge.startRow && col === merge.startCol) continue;
        covered.add(row * stride + col);
      }
    }
  }

  return { spans, covered };
};

/** 根据已解析的文本矩阵与有效合并区域计算输出包围盒；整表没有任何文本时返回 undefined。 */
const resolveTextBounds = (
  textMatrix: string[][],
  merges: NormalizedSheetMerge[]
): SheetGridBounds | undefined => {
  let lastRow = -1;
  let lastCol = -1;
  let hasContent = false;

  for (let row = 0; row < textMatrix.length; row++) {
    const cells = textMatrix[row] ?? [];
    for (let col = 0; col < cells.length; col++) {
      if (!cells[col]) continue;
      hasContent = true;
      if (row > lastRow) lastRow = row;
      if (col > lastCol) lastCol = col;
    }
  }

  if (!hasContent) return undefined;

  for (const merge of merges) {
    if (merge.endRow > lastRow) lastRow = merge.endRow;
    if (merge.endCol > lastCol) lastCol = merge.endCol;
  }
  return { maxRow: lastRow, maxCol: lastCol };
};

/** 根据非空单元格与有效合并区域计算输出包围盒；整表没有任何文本时返回 undefined。 */
export const resolveSheetBounds = (
  matrix: unknown[][],
  merges: NormalizedSheetMerge[]
): SheetGridBounds | undefined =>
  resolveTextBounds(
    matrix.map((row) => (Array.isArray(row) ? row.map((cell) => readCellPlainText(cell)) : [])),
    merges
  );

const renderSheetTitle = (title: string) => escapeHtmlText(title).replace(/\r\n|\r|\n/g, '<br/>');

/**
 * 把单个工作表矩阵渲染为 HTML section：处理合并单元格与包围盒裁剪。
 * 纯函数，不发起网络请求；所有标签在返回前闭合。整表为空时返回空字符串。
 */
export const renderSheetSection = ({
  sheetId,
  title,
  matrix,
  merges,
  bounds,
  onUnknownCell,
  onRejectedMerge
}: {
  sheetId: string;
  title: string;
  matrix: unknown[][];
  merges?: SheetMergeRange[];
  bounds?: SheetGridBounds;
  onUnknownCell?: () => void;
  onRejectedMerge?: () => void;
}): string => {
  // 每个单元格只解析一次纯文本，输出范围和 HTML 渲染共用这份文本矩阵
  const textMatrix = matrix.map((row) =>
    Array.isArray(row) ? row.map((cell) => readCellPlainText(cell, onUnknownCell)) : []
  );
  const fallbackMaxCol = textMatrix.reduce((maxCol, row) => Math.max(maxCol, row.length - 1), -1);
  const effectiveBounds = bounds ?? { maxRow: textMatrix.length - 1, maxCol: fallbackMaxCol };
  const normalized = normalizeSheetMerges(merges, effectiveBounds);
  if (normalized.rejected > 0) onRejectedMerge?.();

  const sheetBounds = resolveTextBounds(textMatrix, normalized.merges);
  if (!sheetBounds) return '';

  const stride = sheetBounds.maxCol + 1;
  const { spans, covered } = applySheetMerges(normalized.merges, sheetBounds);
  const rowsHtml: string[] = [];

  for (let row = 0; row <= sheetBounds.maxRow; row++) {
    const cells = textMatrix[row] ?? [];
    let rowHtml = '';
    for (let col = 0; col <= sheetBounds.maxCol; col++) {
      const key = row * stride + col;
      if (covered.has(key)) continue;
      const span = spans.get(key);
      const attrs = span
        ? `${span.rowspan > 1 ? ` rowspan="${span.rowspan}"` : ''}${
            span.colspan > 1 ? ` colspan="${span.colspan}"` : ''
          }`
        : '';
      rowHtml += `<td${attrs}>${textToHtmlText(cells[col] ?? '')}</td>`;
    }
    rowsHtml.push(`<tr>${rowHtml}</tr>`);
  }

  return `<section data-sheet-id="${escapeHtmlText(sheetId)}"><h2>${renderSheetTitle(
    title
  )}</h2><table><tbody>${rowsHtml.join('')}</tbody></table></section>`;
};

const isRangeTooLargeError = (error: unknown): boolean => {
  const message = getErrorMessage(error);
  return /10\s*MB|too large|too many cells|payload|size.*(?:limit|exceed)|exceed.*(?:size|limit)|超限|超出/i.test(
    message
  );
};

const listWorksheets = async (client: FeishuRequester, spreadsheetToken: string) => {
  const data = await client.request<{ sheets?: SheetInfo[] }>(
    `/open-apis/sheets/v3/spreadsheets/${encodeURIComponent(spreadsheetToken)}/sheets/query`,
    {},
    'GET'
  );
  if (!data || !Array.isArray(data.sheets)) {
    throw new Error('Feishu worksheet list response is missing or malformed');
  }
  return data.sheets
    .filter((sheet) => sheet?.resource_type === 'sheet')
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
};

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

/**
 * 按系统 XLSX 解析上限检查表格结构（与 readXlsxRawText 的检查口径一致）：
 * 单表行数、单表列数、整个表格的单元格总数、整个表格的合并单元格总面积任一超限即报错。
 * 只统计普通工作表；越界或格式非法的合并区域留给渲染阶段丢弃，不在此报错。
 */
const assertSheetLimits = (sheets: SheetInfo[], limits: FeishuSheetLimits) => {
  let workbookCellCount = 0;
  let workbookMergedCellCount = 0;

  for (const sheet of sheets) {
    const sheetName = sheet.title ?? sheet.sheet_id;
    const rawRowCount = sheet.grid_properties?.row_count;
    const rawColumnCount = sheet.grid_properties?.column_count;
    const rowCount = isPositiveInteger(rawRowCount) ? rawRowCount : undefined;
    const columnCount = isPositiveInteger(rawColumnCount) ? rawColumnCount : undefined;

    if (rowCount !== undefined && rowCount > limits.maxRows) {
      throw new Error(
        `Feishu worksheet "${sheetName}" exceeds the maximum row limit of ${limits.maxRows}`
      );
    }
    if (columnCount !== undefined && columnCount > limits.maxColumns) {
      throw new Error(
        `Feishu worksheet "${sheetName}" exceeds the maximum column limit of ${limits.maxColumns}`
      );
    }

    if (rowCount !== undefined && columnCount !== undefined) {
      workbookCellCount += rowCount * columnCount;
      if (workbookCellCount > limits.maxCells) {
        throw new Error(`Feishu workbook exceeds the maximum cell limit of ${limits.maxCells}`);
      }
    }

    const merges = Array.isArray(sheet.merges) ? sheet.merges : [];
    for (const merge of merges) {
      if (!merge || typeof merge !== 'object') continue;
      const startRow = Number(merge.start_row_index);
      const startCol = Number(merge.start_column_index);
      const endRow = Number(merge.end_row_index);
      const endCol = Number(merge.end_column_index);
      if (
        !Number.isInteger(startRow) ||
        !Number.isInteger(startCol) ||
        !Number.isInteger(endRow) ||
        !Number.isInteger(endCol) ||
        startRow < 0 ||
        startCol < 0 ||
        endRow < startRow ||
        endCol < startCol ||
        (rowCount !== undefined && endRow >= rowCount) ||
        (columnCount !== undefined && endCol >= columnCount)
      ) {
        continue;
      }
      workbookMergedCellCount += (endRow - startRow + 1) * (endCol - startCol + 1);
      if (workbookMergedCellCount > limits.maxMergedCells) {
        throw new Error(
          `Feishu workbook exceeds the maximum merged-cell fill limit of ${limits.maxMergedCells}`
        );
      }
    }
  }
};

const readSheetMatrix = async ({
  client,
  spreadsheetToken,
  sheet,
  rowsLimit,
  colsLimit
}: {
  client: FeishuRequester;
  spreadsheetToken: string;
  sheet: SheetInfo;
  rowsLimit: number;
  colsLimit: number;
}): Promise<unknown[][]> => {
  const matrix: unknown[][] = [];
  const knownRowCount =
    typeof sheet.grid_properties?.row_count === 'number' && sheet.grid_properties.row_count > 0;
  let startRow = 1;
  let chunkSize = Math.min(SHEET_ROW_CHUNK_SIZE, rowsLimit);

  while (startRow <= rowsLimit) {
    const endRow = Math.min(startRow + chunkSize - 1, rowsLimit);
    const requestedRows = endRow - startRow + 1;
    const range = buildSheetRange({
      sheetId: sheet.sheet_id,
      startRow,
      endRow,
      columnCount: colsLimit
    });
    let data: { valueRange?: { values?: unknown[][] } };
    try {
      data = await client.request<{ valueRange?: { values?: unknown[][] } }>(
        `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(
          spreadsheetToken
        )}/values/${encodeURIComponent(range)}`,
        {
          valueRenderOption: 'ToString',
          dateTimeRenderOption: 'FormattedString'
        },
        'GET'
      );
    } catch (error) {
      if (chunkSize > 1 && isRangeTooLargeError(error)) {
        chunkSize = Math.max(1, Math.floor(chunkSize / 2));
        continue;
      }
      throw error;
    }

    const values = data?.valueRange?.values;
    if (values !== undefined && !Array.isArray(values)) {
      throw new Error('Feishu sheet data response is missing or malformed');
    }
    const chunkRows = Array.isArray(values) ? values : [];
    for (const row of chunkRows) {
      matrix.push(Array.isArray(row) ? row : []);
    }
    // 已知行数时按请求区间对齐行号：接口可能裁掉块尾的空行，这里补空行，
    // 否则后续块的内容会整体前移，合并区域也会作用到错误的行上
    while (matrix.length < endRow) matrix.push([]);
    startRow = endRow + 1;
    // 已知行数时按元数据读到上限，不因某块返回行数不足而提前结束（接口可能裁掉整块空行）；
    // 缺少元数据时以「返回行数不足一块」作为表格末尾的信号
    if (!knownRowCount && chunkRows.length < requestedRows) break;
  }

  return matrix;
};

/**
 * 读取整份电子表格并输出 HTML 片段。
 * 支持多工作表（按 index 排序）、跳过非 sheet 资源、合并单元格 rowspan/colspan、单元格容错转义；
 * 读取前按系统 XLSX 解析上限检查行数、列数、单元格总数与合并单元格总面积，超限时报错。
 */
export const readSheetContent = async ({
  client,
  token,
  title,
  limits
}: {
  client: FeishuRequester;
  token: string;
  title?: string;
  limits: FeishuSheetLimits;
}): Promise<ApiFileReadContentResponseType> => {
  const sheets = await listWorksheets(client, token);
  assertSheetLimits(sheets, limits);
  const sections: string[] = [];

  for (const sheet of sheets) {
    const rowCount = sheet.grid_properties?.row_count;
    const columnCount = sheet.grid_properties?.column_count;
    const rowsLimit = typeof rowCount === 'number' && rowCount > 0 ? rowCount : limits.maxRows;
    const colsLimit =
      typeof columnCount === 'number' && columnCount > 0 ? columnCount : limits.maxColumns;

    const matrix = await readSheetMatrix({
      client,
      spreadsheetToken: token,
      sheet,
      rowsLimit,
      colsLimit
    });

    let unknownCellCount = 0;
    let rejectedMergeCount = 0;
    const html = renderSheetSection({
      sheetId: sheet.sheet_id,
      title: sheet.title ?? '',
      matrix,
      merges: sheet.merges,
      bounds: { maxRow: rowsLimit - 1, maxCol: colsLimit - 1 },
      onUnknownCell: () => {
        unknownCellCount++;
      },
      onRejectedMerge: () => {
        rejectedMergeCount++;
      }
    });

    if (unknownCellCount > 0) {
      logger.warn('Feishu sheet has unsupported cell structure', {
        title,
        sheetId: sheet.sheet_id,
        count: unknownCellCount
      });
    }
    if (rejectedMergeCount > 0) {
      logger.warn('Feishu sheet has invalid or overlapping merge ranges', {
        title,
        sheetId: sheet.sheet_id,
        count: rejectedMergeCount
      });
    }

    if (html) sections.push(html);
  }

  return { title, rawText: sections.join('\n') };
};
