/**
 * 单元测试：src/utils/excel.js
 * ---------------------------------------------------------------------------
 * 重点覆盖公式注入防护：以 = + - @ 或 Tab/CR 开头的文本必须转为普通文本，
 * 数值列仍应保持数值类型。
 */

const ExcelJS = require('exceljs');
const {
  createWorkbookWriter,
  writeSheet,
  sanitizeFormulaText,
} = require('../../src/utils/excel');

describe('excel - 公式注入防护', () => {
  test('sanitizeFormulaText 为危险前缀添加单引号', () => {
    expect(sanitizeFormulaText('=1+1')).toBe("'=1+1");
    expect(sanitizeFormulaText('+cmd')).toBe("'+cmd");
    expect(sanitizeFormulaText('-2')).toBe("'-2");
    expect(sanitizeFormulaText('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(sanitizeFormulaText('\t=1+1')).toBe("'\t=1+1");
    expect(sanitizeFormulaText('\r=1+1')).toBe("'\r=1+1");
    expect(sanitizeFormulaText('正常文本')).toBe('正常文本');
  });

  test('writeSheet 输出中危险文本被清洗且不改变数值类型', async () => {
    const { workbook, toBuffer } = createWorkbookWriter();
    writeSheet(workbook, {
      sheetName: '测试',
      title: '导出测试',
      columns: [
        { header: '文本列', key: 'text', type: 'text' },
        { header: '数值列', key: 'num', type: 'number' },
      ],
      rows: [
        { text: '=1+1', num: -5 },
        { text: '+cmd', num: 12.5 },
        { text: '普通文本', num: 0 },
      ],
    });
    await workbook.commit();
    const buffer = await toBuffer();

    const loaded = new ExcelJS.Workbook();
    await loaded.xlsx.load(buffer);
    const sheet = loaded.getWorksheet('测试');
    expect(sheet).toBeDefined();

    // 标题行=1，表头行=2，数据从第 3 行开始
    expect(sheet.getCell(3, 1).value).toBe("'=1+1");
    expect(sheet.getCell(4, 1).value).toBe("'+cmd");
    expect(sheet.getCell(5, 1).value).toBe('普通文本');
    expect(sheet.getCell(3, 2).value).toBe(-5);
    expect(sheet.getCell(4, 2).value).toBe(12.5);
    expect(sheet.getCell(5, 2).value).toBe(0);
  });
});
