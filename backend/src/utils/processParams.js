/**
 * MES 系统 - 工艺数据采集参数定义与格式化工具
 *
 * 说明：外部采集系统上传的参数名称可能各不相同，这里先自定义一套机加工工艺参数
 *      （key 为存储字段，name/unit 为展示名称，normalMin/normalMax 为正常判定范围，
 *      mockMin/mockMax 为模拟数据生成范围）。接口层允许上传任意数值型参数 key，
 *      未在定义表中的参数也能入库与展示（按 key 原样展示）。
 */

const PROCESS_PARAM_DEFINITIONS = [
  {
    key: 'spindleSpeed',
    name: '主轴转速',
    unit: 'r/min',
    decimals: 0,
    normalMin: 1200,
    normalMax: 1600,
    mockMin: 1320,
    mockMax: 1480,
  },
  {
    key: 'feedRate',
    name: '进给速度',
    unit: 'mm/min',
    decimals: 0,
    normalMin: 180,
    normalMax: 280,
    mockMin: 210,
    mockMax: 260,
  },
  {
    key: 'cuttingDepth',
    name: '切削深度',
    unit: 'mm',
    decimals: 2,
    normalMin: 1.5,
    normalMax: 2.5,
    mockMin: 1.85,
    mockMax: 2.15,
  },
  {
    key: 'coolantPressure',
    name: '冷却液压力',
    unit: 'MPa',
    decimals: 2,
    normalMin: 0.3,
    normalMax: 0.5,
    mockMin: 0.36,
    mockMax: 0.46,
  },
  {
    key: 'spindleLoad',
    name: '主轴负载',
    unit: '%',
    decimals: 1,
    normalMin: 40,
    normalMax: 85,
    mockMin: 55,
    mockMax: 75,
  },
  {
    key: 'machiningTemp',
    name: '加工温度',
    unit: '℃',
    decimals: 1,
    normalMin: 50,
    normalMax: 75,
    mockMin: 55,
    mockMax: 68,
  },
  {
    key: 'cycleTime',
    name: '单件节拍',
    unit: 's',
    decimals: 1,
    normalMin: 25,
    normalMax: 40,
    mockMin: 28,
    mockMax: 35,
  },
];

/** 参数定义索引（key → 定义） */
const PROCESS_PARAM_MAP = PROCESS_PARAM_DEFINITIONS.reduce((map, def) => {
  map[def.key] = def;
  return map;
}, {});

/**
 * 解析数据库中的工艺参数 JSON 字符串
 * @param {unknown} raw - 数据库字段 processParams
 * @returns {Record<string, number>} 参数对象（解析失败返回空对象）
 */
function safeParseProcessParams(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // 非法 JSON 按空对象处理，避免列表接口整体报错
  }
  return {};
}

/**
 * 序列化工艺参数为 JSON 字符串
 * @param {Record<string, number>} params - 参数对象
 * @returns {string} JSON 字符串
 */
function serializeProcessParams(params) {
  const clean = {};
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    Object.keys(params).forEach((key) => {
      const value = Number(params[key]);
      if (key && Number.isFinite(value)) {
        clean[key] = value;
      }
    });
  }
  return JSON.stringify(clean);
}

/**
 * 格式化工艺数据记录（API 输出结构）
 * - processParams(JSON 字符串) → params(对象)
 * - 补充 linked 标识（是否已关联工单）
 * @param {object} record - Prisma 记录（可含 equipment / workOrder 关联）
 * @returns {object|null} 格式化后的记录
 */
function formatProcessDataRecord(record) {
  if (!record) {
    return record;
  }
  const { processParams, ...rest } = record;
  const workOrder = record.workOrder;
  return {
    ...rest,
    workOrderNo: workOrder?.orderNo || record.workOrderNo || '',
    params: safeParseProcessParams(processParams),
    linked: Boolean(record.workOrderId || workOrder),
  };
}

module.exports = {
  PROCESS_PARAM_DEFINITIONS,
  PROCESS_PARAM_MAP,
  safeParseProcessParams,
  serializeProcessParams,
  formatProcessDataRecord,
};
