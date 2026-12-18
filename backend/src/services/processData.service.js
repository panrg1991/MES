/**
 * MES 系统 - 工艺数据采集服务层
 *
 * 业务口径：
 *  ① 外部采集系统上传的数据不带工单号，按「设备 + 采集时间」自动关联工单：
 *     - 设备一致（equipmentId / equipmentCode 匹配设备台账）；
 *     - 采集时间落在工单实际执行时段内：actualStart <= collectedAt <= (actualEnd ?? 当前时间)；
 *     - 多条候选时取最近开工（actualStart 最晚）的工单；
 *     - 采集时间早于开工时间、设备不一致或尚未开工的工单均不关联。
 *  ② 工单完工时会回填该工单执行时段内尚未关联的采集记录，保证管理记录完整。
 *  ③ 提供重新关联接口，处理「采集数据先到、工单后维护」的历史数据。
 */

const { prisma } = require('../config/database');
const {
  PROCESS_PARAM_DEFINITIONS,
  formatProcessDataRecord,
  serializeProcessParams,
} = require('../utils/processParams');

/** 列表/详情统一关联查询字段 */
const PROCESS_DATA_INCLUDE = {
  equipment: { select: { id: true, code: true, name: true, status: true } },
  workOrder: {
    select: {
      id: true,
      orderNo: true,
      productName: true,
      productCode: true,
      status: true,
    },
  },
};

/**
 * 构造带状态码的业务异常
 * @param {string} message - 错误信息
 * @param {number} statusCode - HTTP 状态码
 * @returns {Error}
 */
function createBusinessError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

/** 两位补零 */
function pad2(num) {
  return String(num).padStart(2, '0');
}

/**
 * 生成工件编号（上传未携带时自动补齐）：WP-YYYYMMDDHHmmss-XXXX
 * @param {Date} date - 采集时间
 * @returns {string} 工件编号
 */
function generateWorkpieceNo(date) {
  const stamp =
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  const suffix = String(Math.floor(1000 + Math.random() * 9000));
  return `WP-${stamp}-${suffix}`;
}

/**
 * 解析设备：优先 equipmentId，其次 equipmentCode
 * @param {object} data - { equipmentId?, equipmentCode? }
 * @param {object} [client] - Prisma 客户端
 * @returns {Promise<object>} 设备记录
 * @throws {Error} 设备不存在（400）
 */
async function resolveEquipment(data, client = prisma) {
  if (data.equipmentId !== undefined && data.equipmentId !== null) {
    const equipment = await client.equipment.findUnique({
      where: { id: Number(data.equipmentId) },
    });
    if (!equipment) {
      throw createBusinessError(`设备 ID ${data.equipmentId} 不存在`, 400);
    }
    return equipment;
  }
  const code = String(data.equipmentCode || '').trim();
  if (!code) {
    throw createBusinessError('设备 ID 与设备编码至少填写一项', 400);
  }
  const equipment = await client.equipment.findUnique({
    where: { code },
  });
  if (!equipment) {
    throw createBusinessError(
      `设备编码「${code}」未在设备台账中维护，无法关联采集数据`,
      400,
    );
  }
  return equipment;
}

/**
 * 按「设备 + 采集时间」匹配工单
 * 规则：同设备；工单已开工（actualStart 非空）；采集时间落在 [actualStart, actualEnd] 内
 *      （actualEnd 为空表示仍在执行中，不设上界）；多条候选取 actualStart 最晚的工单。
 * @param {object} params - { equipmentId, collectedAt }
 * @param {object} [client] - Prisma 客户端
 * @returns {Promise<object|null>} 命中的工单
 */
async function matchWorkOrderForProcessData({ equipmentId, collectedAt }, client = prisma) {
  if (!equipmentId) {
    return null;
  }
  const time = new Date(collectedAt);
  if (Number.isNaN(time.getTime())) {
    return null;
  }
  return client.workOrder.findFirst({
    where: {
      equipmentId,
      actualStart: { not: null, lte: time },
      OR: [{ actualEnd: null }, { actualEnd: { gte: time } }],
    },
    orderBy: [{ actualStart: 'desc' }, { id: 'desc' }],
  });
}

/**
 * 上传单条采集数据（自动关联工单）
 * @param {object} data - 校验后的上传数据
 * @returns {Promise<object>} 入库后的记录（API 格式）
 */
async function uploadProcessData(data) {
  const equipment = await resolveEquipment(data);
  const collectedAt = new Date(data.collectedAt);
  if (Number.isNaN(collectedAt.getTime())) {
    throw createBusinessError('采集时间格式不正确', 400);
  }
  if (data.params === undefined || data.params === null) {
    throw createBusinessError('工艺参数不能为空', 400);
  }

  const matchedOrder = await matchWorkOrderForProcessData({
    equipmentId: equipment.id,
    collectedAt,
  });

  const workpieceNo =
    typeof data.workpieceNo === 'string' && data.workpieceNo.trim() !== ''
      ? data.workpieceNo.trim()
      : generateWorkpieceNo(collectedAt);

  const created = await prisma.processData.create({
    data: {
      equipmentId: equipment.id,
      equipmentCode: equipment.code,
      workOrderId: matchedOrder ? matchedOrder.id : null,
      workOrderNo: matchedOrder ? matchedOrder.orderNo : '',
      collectedAt,
      workpieceNo,
      dataStatus: data.dataStatus || 'normal',
      processParams: serializeProcessParams(data.params),
      source: data.source || 'external',
      remark: data.remark || '',
    },
    include: PROCESS_DATA_INCLUDE,
  });

  return formatProcessDataRecord(created);
}

/**
 * 批量上传采集数据（外部采集系统接口）
 * @param {Array<object>} records - 采集记录数组
 * @returns {Promise<{total:number, linkedCount:number, unlinkedCount:number, list:Array}>}
 */
async function uploadProcessDataBatch(records) {
  const list = [];
  for (const record of records) {
    // eslint-disable-next-line no-await-in-loop
    const created = await uploadProcessData(record);
    list.push(created);
  }
  const linkedCount = list.filter((item) => item.linked).length;
  return {
    total: list.length,
    linkedCount,
    unlinkedCount: list.length - linkedCount,
    list,
  };
}

/**
 * 工艺数据列表（分页 + 多条件筛选）
 * @param {object} query - 已校验查询参数
 * @returns {Promise<{list: Array, total: number}>}
 */
async function getProcessDataList(query) {
  const {
    page,
    pageSize,
    keyword,
    equipmentId,
    workOrderId,
    dataStatus,
    linked,
    startDate,
    endDate,
  } = query;

  const where = { AND: [] };

  if (keyword) {
    where.OR = [
      { workpieceNo: { contains: keyword } },
      { equipmentCode: { contains: keyword } },
      { equipment: { is: { code: { contains: keyword } } } },
      { equipment: { is: { name: { contains: keyword } } } },
      { workOrder: { is: { orderNo: { contains: keyword } } } },
      { workOrder: { is: { productName: { contains: keyword } } } },
      { workOrder: { is: { productCode: { contains: keyword } } } },
    ];
  }

  if (equipmentId !== undefined) {
    where.AND.push({ equipmentId });
  }
  if (workOrderId !== undefined) {
    where.AND.push({ workOrderId });
  }
  if (dataStatus) {
    where.AND.push({ dataStatus });
  }
  if (linked !== undefined) {
    where.AND.push({ workOrderId: linked ? { not: null } : null });
  }
  if (startDate || endDate) {
    const collectedAt = {};
    if (startDate) collectedAt.gte = startDate;
    if (endDate) collectedAt.lte = endDate;
    where.AND.push({ collectedAt });
  }
  if (where.AND.length === 0) {
    delete where.AND;
  }

  const [list, total] = await Promise.all([
    prisma.processData.findMany({
      where,
      skip: (page - 1) * pageSize,
      take: pageSize,
      orderBy: [{ collectedAt: 'desc' }, { id: 'desc' }],
      include: PROCESS_DATA_INCLUDE,
    }),
    prisma.processData.count({ where }),
  ]);

  return {
    list: list.map(formatProcessDataRecord),
    total,
  };
}

/**
 * 按 ID 获取工艺数据详情
 * @param {number} id - 记录 ID
 * @returns {Promise<object>}
 */
async function getProcessDataById(id) {
  const record = await prisma.processData.findUnique({
    where: { id },
    include: PROCESS_DATA_INCLUDE,
  });
  if (!record) {
    throw createBusinessError('工艺数据记录不存在', 404);
  }
  return formatProcessDataRecord(record);
}

/**
 * 工艺数据汇总统计
 * @returns {Promise<{total:number, linked:number, unlinked:number, abnormal:number, normal:number, equipmentCount:number}>}
 */
async function getProcessDataStats() {
  const [total, linked, abnormal, equipmentGroups] = await Promise.all([
    prisma.processData.count(),
    prisma.processData.count({ where: { workOrderId: { not: null } } }),
    prisma.processData.count({ where: { dataStatus: 'abnormal' } }),
    prisma.processData.groupBy({ by: ['equipmentId'] }),
  ]);
  return {
    total,
    linked,
    unlinked: total - linked,
    abnormal,
    normal: total - abnormal,
    equipmentCount: equipmentGroups.length,
  };
}

/**
 * 获取工艺参数定义清单（前端动态列 / 上传表单使用）
 * @returns {Array}
 */
function getProcessParamDefinitions() {
  return PROCESS_PARAM_DEFINITIONS;
}

/**
 * 重新关联未关联工单的历史采集数据（按设备 + 时间窗口匹配）
 * @returns {Promise<{scanned:number, linked:number, unlinked:number}>}
 */
async function reassociateProcessData() {
  const pending = await prisma.processData.findMany({
    where: { workOrderId: null },
    orderBy: [{ collectedAt: 'asc' }, { id: 'asc' }],
    take: 1000,
  });
  let linked = 0;
  for (const record of pending) {
    // eslint-disable-next-line no-await-in-loop
    const matched = await matchWorkOrderForProcessData({
      equipmentId: record.equipmentId,
      collectedAt: record.collectedAt,
    });
    if (matched) {
      // eslint-disable-next-line no-await-in-loop
      await prisma.processData.update({
        where: { id: record.id },
        data: { workOrderId: matched.id, workOrderNo: matched.orderNo },
      });
      linked += 1;
    }
  }
  return {
    scanned: pending.length,
    linked,
    unlinked: pending.length - linked,
  };
}

/**
 * 工单完工时回填：把设备与执行时段内尚未关联的采集数据挂到该工单
 * @param {object} order - 已完工工单（含 id/orderNo/equipmentId/actualStart/actualEnd）
 * @returns {Promise<number>} 回填条数
 */
async function linkUnlinkedProcessDataForWorkOrder(order) {
  if (!order || !order.equipmentId || !order.actualStart) {
    return 0;
  }
  const end = order.actualEnd || new Date();
  const result = await prisma.processData.updateMany({
    where: {
      workOrderId: null,
      equipmentId: order.equipmentId,
      collectedAt: { gte: order.actualStart, lte: end },
    },
    data: {
      workOrderId: order.id,
      workOrderNo: order.orderNo,
    },
  });
  return result.count;
}

/**
 * 生成一条模拟工艺参数（异常数据会有一个参数超出正常范围）
 * @param {boolean} abnormal - 是否生成异常数据
 * @returns {{ params: Record<string, number>, remark: string }}
 */
function buildMockParams(abnormal) {
  const params = {};
  PROCESS_PARAM_DEFINITIONS.forEach((def) => {
    const value = def.mockMin + Math.random() * (def.mockMax - def.mockMin);
    params[def.key] = Number(value.toFixed(def.decimals));
  });

  if (!abnormal) {
    return { params, remark: '模拟采集数据' };
  }

  const target =
    PROCESS_PARAM_DEFINITIONS[
      Math.floor(Math.random() * PROCESS_PARAM_DEFINITIONS.length)
    ];
  const span = target.normalMax - target.normalMin;
  const highSpike = Math.random() < 0.5;
  const abnormalValue = highSpike
    ? target.normalMax + span * (0.15 + Math.random() * 0.2)
    : target.normalMin - span * (0.15 + Math.random() * 0.2);
  params[target.key] = Number(abnormalValue.toFixed(target.decimals));
  return {
    params,
    remark: `模拟异常采集数据：${target.name}超限`,
  };
}

/**
 * 生成模拟采集数据（用于联调/演示，生成后走正常上传与自动关联流程）
 * @param {object} [options] - { count?, equipmentCodes?, startTime?, endTime? }
 * @returns {Promise<{total:number, linkedCount:number, unlinkedCount:number, list:Array}>}
 */
async function generateMockProcessData(options = {}) {
  const count = options.count || 12;
  const now = new Date();
  const endTime = options.endTime ? new Date(options.endTime) : now;
  const startTime = options.startTime
    ? new Date(options.startTime)
    : new Date(endTime.getTime() - 3 * 60 * 60 * 1000);

  if (endTime <= startTime) {
    throw createBusinessError('模拟采集时间范围不合法：结束时间必须晚于开始时间', 400);
  }

  let equipments;
  if (Array.isArray(options.equipmentCodes) && options.equipmentCodes.length > 0) {
    equipments = await prisma.equipment.findMany({
      where: { code: { in: options.equipmentCodes } },
      orderBy: { id: 'asc' },
    });
    const foundCodes = new Set(equipments.map((eq) => eq.code));
    const missing = options.equipmentCodes.filter((code) => !foundCodes.has(code));
    if (missing.length > 0) {
      throw createBusinessError(`设备编码不存在：${missing.join('、')}`, 400);
    }
  } else {
    equipments = await prisma.equipment.findMany({
      where: { status: { in: ['running', 'idle'] }, workshopId: { not: null } },
      orderBy: { id: 'asc' },
      take: 10,
    });
    if (equipments.length === 0) {
      equipments = await prisma.equipment.findMany({
        orderBy: { id: 'asc' },
        take: 10,
      });
    }
    if (equipments.length === 0) {
      throw createBusinessError('设备台账为空，无法生成模拟采集数据', 400);
    }
  }

  const span = endTime.getTime() - startTime.getTime();
  const list = [];
  for (let i = 0; i < count; i += 1) {
    const equipment = equipments[Math.floor(Math.random() * equipments.length)];
    const collectedAt = new Date(startTime.getTime() + Math.floor(Math.random() * span));
    const abnormal = Math.random() < 0.15;
    const { params, remark } = buildMockParams(abnormal);
    const stamp =
      `${collectedAt.getFullYear()}${pad2(collectedAt.getMonth() + 1)}${pad2(collectedAt.getDate())}` +
      `-${pad2(collectedAt.getHours())}${pad2(collectedAt.getMinutes())}${pad2(collectedAt.getSeconds())}`;
    const workpieceNo = `WP-${stamp}-${String(i + 1).padStart(3, '0')}`;

    // eslint-disable-next-line no-await-in-loop
    const created = await uploadProcessData({
      equipmentId: equipment.id,
      collectedAt,
      workpieceNo,
      params,
      dataStatus: abnormal ? 'abnormal' : 'normal',
      source: 'mock',
      remark,
    });
    list.push(created);
  }

  const linkedCount = list.filter((item) => item.linked).length;
  return {
    total: list.length,
    linkedCount,
    unlinkedCount: list.length - linkedCount,
    list,
  };
}

module.exports = {
  PROCESS_DATA_INCLUDE,
  matchWorkOrderForProcessData,
  uploadProcessData,
  uploadProcessDataBatch,
  getProcessDataList,
  getProcessDataById,
  getProcessDataStats,
  getProcessParamDefinitions,
  reassociateProcessData,
  linkUnlinkedProcessDataForWorkOrder,
  generateMockProcessData,
};
