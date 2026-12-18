/**
 * MES 系统 - 质量管理服务层
 * 功能：检验记录 CRUD（含检验项明细事务创建）、不良品 CRUD（含处理方式更新）
 * 检验结果自动判定逻辑：所有检验项 pass → pass；任意 fail → fail；否则 → concession
 *
 * 与工单流转联动：
 *  - 检验不合格：工单自动进入「隔离评审」状态（quarantined）；
 *  - 不良品评审为返工：隔离评审中的工单批准返工，退回「工序执行」（in_progress），返工次数 +1；
 *  - 不良品评审为让步接收：隔离评审中的工单转入「检验确认」（inspecting）；
 *  - 不良品评审为报废：登记报废数量（scrapQty 累加）。
 */

const { prisma } = require('../config/database');
const { runExclusive } = require('../utils/mutex');

/** 允许被检验结果触发隔离的工单状态 */
const QUARANTINE_FROM_STATUSES = ['in_progress', 'inspecting', 'quarantined'];

/**
 * 构造带 HTTP 状态码的业务异常
 * @param {string} message - 错误信息
 * @param {number} statusCode - HTTP 状态码
 * @returns {Error}
 */
function createBusinessError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

/**
 * 根据检验项列表自动判定检验总结果
 * 规则：全部 pass → pass；任意 fail → fail；其余 → concession
 * @param {Array} items - 检验项数组
 * @returns {string} 检验结果：pass | fail | concession
 */
function determineInspectionResult(items) {
  const hasFail = items.some((item) => item.result === 'fail');
  if (hasFail) return 'fail';

  const allPass = items.every((item) => item.result === 'pass');
  if (allPass) return 'pass';

  return 'concession';
}

/**
 * 获取检验记录列表（分页）
 * @param {number} page - 页码
 * @param {number} pageSize - 每页条数
 * @param {string} keyword - 搜索关键字（工单号/产品名称）
 * @param {string} result - 结果过滤
 * @param {string} inspectionType - 检验类型过滤
 * @param {number} workOrderId - 工单 ID 过滤
 * @returns {Promise<{list: Array, total: number}>}
 */
async function getInspections(
  page,
  pageSize,
  keyword,
  result,
  inspectionType,
  workOrderId,
) {
  const where = { AND: [] };

  if (keyword) {
    where.AND.push({
      OR: [
        { workOrder: { orderNo: { contains: keyword } } },
        { workOrder: { productName: { contains: keyword } } },
      ],
    });
  }

  if (result) {
    where.AND.push({ result });
  }

  if (inspectionType) {
    where.AND.push({ inspectionType });
  }

  if (workOrderId) {
    where.AND.push({ workOrderId });
  }

  if (where.AND.length === 0) {
    delete where.AND;
  }

  const [list, total] = await Promise.all([
    prisma.qualityInspection.findMany({
      where,
      skip: (page - 1) * pageSize,
      take: pageSize,
      orderBy: { inspectionTime: 'desc' },
      include: {
        workOrder: {
          select: {
            id: true,
            orderNo: true,
            productName: true,
            productCode: true,
          },
        },
        inspector: {
          select: { id: true, name: true, department: true },
        },
        items: {
          select: {
            id: true,
            itemName: true,
            standardValue: true,
            actualValue: true,
            unit: true,
            result: true,
          },
        },
      },
    }),
    prisma.qualityInspection.count({ where }),
  ]);

  return { list, total };
}

/**
 * 根据 ID 获取检验记录详情（含检验项明细、工单、检验员）
 * @param {number} id - 检验记录 ID
 * @returns {Promise<object>} 检验详情
 * @throws {Error} 检验记录不存在
 */
async function getInspectionById(id) {
  const inspection = await prisma.qualityInspection.findUnique({
    where: { id },
    include: {
      workOrder: {
        select: {
          id: true,
          orderNo: true,
          productName: true,
          productCode: true,
          quantity: true,
          completedQty: true,
          defectQty: true,
        },
      },
      inspector: {
        select: { id: true, name: true, department: true },
      },
      items: {
        orderBy: { id: 'asc' },
      },
    },
  });

  if (!inspection) {
    const error = new Error('检验记录不存在');
    error.statusCode = 404;
    throw error;
  }

  return inspection;
}

/**
 * 创建检验记录（含检验项明细），使用事务
 * 自动判定检验结果：根据各检验项的 result 字段
 * 结果联动：不合格时把执行中/待检验的工单转入「隔离评审」状态
 * @param {object} data - 检验数据（含 items 数组）
 * @param {number} inspectorId - 检验员 ID（从 req.user 获取）
 * @returns {Promise<object>} 创建后的检验记录
 * @throws {Error} 工单不存在
 */
async function createInspection(data, inspectorId) {
  return runExclusive(`work-order:${data.workOrderId}`, async () => {
    // 验证工单存在
    const workOrder = await prisma.workOrder.findUnique({
      where: { id: data.workOrderId },
    });
    if (!workOrder) {
      throw createBusinessError('关联工单不存在', 404);
    }

    // 自动判定检验结果
    const result = determineInspectionResult(data.items);

    // 使用事务：创建检验记录 + 检验项明细 + 不合格隔离工单
    return prisma.$transaction(async (tx) => {
      const created = await tx.qualityInspection.create({
        data: {
          workOrderId: data.workOrderId,
          inspectionType: data.inspectionType,
          inspectorId: inspectorId || null,
          result,
          remark: data.remark || '',
          items: {
            create: data.items.map((item) => ({
              itemName: item.itemName,
              standardValue: item.standardValue,
              actualValue: item.actualValue,
              unit: item.unit || '',
              result: item.result || 'pass',
              remark: item.remark || '',
            })),
          },
        },
        include: {
          items: true,
        },
      });

      // 检验不合格：工单隔离，进入异常处理（隔离与评审）
      if (
        result === 'fail' &&
        QUARANTINE_FROM_STATUSES.includes(workOrder.status) &&
        workOrder.status !== 'quarantined'
      ) {
        const updated = await tx.workOrder.updateMany({
          where: { id: workOrder.id, status: workOrder.status },
          data: { status: 'quarantined' },
        });
        if (updated.count > 0) {
          await tx.workOrderStatusLog.create({
            data: {
              workOrderId: workOrder.id,
              fromStatus: workOrder.status,
              toStatus: 'quarantined',
              operatorId: inspectorId || null,
              remark: `检验不合格，隔离评审（检验记录 #${created.id}）`,
            },
          });
        }
      }

      return created;
    });
  });
}

/**
 * 删除检验记录（级联删除检验项明细）
 * @param {number} id - 检验记录 ID
 * @throws {Error} 检验记录不存在
 */
async function deleteInspection(id) {
  const existing = await prisma.qualityInspection.findUnique({ where: { id } });
  if (!existing) {
    const error = new Error('检验记录不存在');
    error.statusCode = 404;
    throw error;
  }

  await prisma.qualityInspection.delete({ where: { id } });
}

/**
 * 获取不良品记录列表（分页）
 * @param {number} page - 页码
 * @param {number} pageSize - 每页条数
 * @param {string} keyword - 搜索关键字（工单号/不良类型）
 * @param {string} defectType - 不良类型过滤
 * @param {string} handlingMethod - 处理方式过滤
 * @param {number} workOrderId - 工单 ID 过滤
 * @returns {Promise<{list: Array, total: number}>}
 */
async function getDefects(
  page,
  pageSize,
  keyword,
  defectType,
  handlingMethod,
  workOrderId,
) {
  const where = { AND: [] };

  if (keyword) {
    where.AND.push({
      OR: [
        { workOrder: { orderNo: { contains: keyword } } },
        { defectType: { contains: keyword } },
        { defectReason: { contains: keyword } },
      ],
    });
  }

  if (defectType) {
    where.AND.push({ defectType: { contains: defectType } });
  }

  if (handlingMethod) {
    where.AND.push({ handlingMethod });
  }

  if (workOrderId) {
    where.AND.push({ workOrderId });
  }

  if (where.AND.length === 0) {
    delete where.AND;
  }

  const [list, total] = await Promise.all([
    prisma.defectRecord.findMany({
      where,
      skip: (page - 1) * pageSize,
      take: pageSize,
      orderBy: { createdAt: 'desc' },
      include: {
        workOrder: {
          select: {
            id: true,
            orderNo: true,
            productName: true,
          },
        },
        equipment: {
          select: { id: true, code: true, name: true },
        },
        handler: {
          select: { id: true, name: true, department: true },
        },
      },
    }),
    prisma.defectRecord.count({ where }),
  ]);

  return { list, total };
}

/**
 * 根据 ID 获取不良品记录详情
 * @param {number} id - 不良品记录 ID
 * @returns {Promise<object>} 不良品详情
 * @throws {Error} 不良品记录不存在
 */
async function getDefectById(id) {
  const defect = await prisma.defectRecord.findUnique({
    where: { id },
    include: {
      workOrder: {
        select: {
          id: true,
          orderNo: true,
          productName: true,
          productCode: true,
        },
      },
      equipment: {
        select: { id: true, code: true, name: true },
      },
      handler: {
        select: { id: true, name: true, department: true },
      },
    },
  });

  if (!defect) {
    const error = new Error('不良品记录不存在');
    error.statusCode = 404;
    throw error;
  }

  return defect;
}

/**
 * 创建不良品记录
 * @param {object} data - 不良品数据
 * @returns {Promise<object>} 创建后的不良品记录
 * @throws {Error} 工单不存在
 */
async function createDefect(data) {
  // 验证工单存在
  const workOrder = await prisma.workOrder.findUnique({
    where: { id: data.workOrderId },
  });
  if (!workOrder) {
    const error = new Error('关联工单不存在');
    error.statusCode = 404;
    throw error;
  }

  // 如果关联设备，验证设备存在
  if (data.equipmentId) {
    const equipment = await prisma.equipment.findUnique({
      where: { id: data.equipmentId },
    });
    if (!equipment) {
      const error = new Error('关联设备不存在');
      error.statusCode = 404;
      throw error;
    }
  }

  const defect = await prisma.defectRecord.create({
    data: {
      workOrderId: data.workOrderId,
      equipmentId: data.equipmentId || null,
      defectType: data.defectType,
      defectReason: data.defectReason || '',
      quantity: data.quantity,
      handlingMethod: null,
      remark: data.remark || '',
    },
  });

  return defect;
}

/**
 * 处理不良品（更新处理方式 + 联动工单流转）
 *  - 返工（rework）：隔离评审/待检验工单批准返工 → 回到工序执行（in_progress），返工次数 +1
 *  - 让步（concession）：隔离评审工单转入检验确认（inspecting），可按合格确认完工
 *  - 报废（scrap）：登记报废数量（工单 scrapQty 累加）
 * @param {number} id - 不良品记录 ID
 * @param {object} data - 更新数据（handlingMethod, remark）
 * @param {number} handlerId - 处理人 ID（从 req.user 获取）
 * @returns {Promise<object>} 更新后的不良品记录
 * @throws {Error} 不良品记录不存在 / 已处理
 */
async function updateDefect(id, data, handlerId) {
  const initial = await prisma.defectRecord.findUnique({ where: { id } });
  if (!initial) {
    throw createBusinessError('不良品记录不存在', 404);
  }

  return runExclusive(`work-order:${initial.workOrderId}`, async () => {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.defectRecord.findUnique({ where: { id } });
      if (!existing) {
        throw createBusinessError('不良品记录不存在', 404);
      }
      if (existing.handlingMethod) {
        throw createBusinessError('该不良品已处理，不可重复处理', 400);
      }

      const updateData = {};
      if (data.handlingMethod !== undefined) {
        updateData.handlingMethod = data.handlingMethod;
      }
      if (data.remark !== undefined) {
        updateData.remark = data.remark;
      }
      updateData.handledBy = handlerId || null;
      updateData.handledAt = new Date();

      const defect = await tx.defectRecord.update({
        where: { id },
        data: updateData,
      });

      const workOrder = await tx.workOrder.findUnique({
        where: { id: existing.workOrderId },
      });
      if (workOrder) {
        const method = data.handlingMethod;

        if (method === 'scrap') {
          // 决定报废：登记报废数量
          await tx.workOrder.update({
            where: { id: workOrder.id },
            data: { scrapQty: { increment: existing.quantity } },
          });
        }

        if (
          method === 'rework' &&
          (workOrder.status === 'quarantined' || workOrder.status === 'inspecting')
        ) {
          // 批准返工：退回工序执行，返工次数 +1
          const fromStatus = workOrder.status;
          const updated = await tx.workOrder.updateMany({
            where: { id: workOrder.id, status: fromStatus },
            data: {
              status: 'in_progress',
              reworkCount: { increment: 1 },
              actualStart: workOrder.actualStart || new Date(),
            },
          });
          if (updated.count > 0) {
            await tx.workOrderStatusLog.create({
              data: {
                workOrderId: workOrder.id,
                fromStatus,
                toStatus: 'in_progress',
                operatorId: handlerId || null,
                remark: `批准返工，退回工序执行：${existing.defectType} × ${existing.quantity}${
                  data.remark ? `（${data.remark}）` : ''
                }`,
              },
            });
          }
        }

        if (method === 'concession' && workOrder.status === 'quarantined') {
          // 让步接收：转回检验确认，后续可按合格确认完工
          const updated = await tx.workOrder.updateMany({
            where: { id: workOrder.id, status: 'quarantined' },
            data: { status: 'inspecting' },
          });
          if (updated.count > 0) {
            await tx.workOrderStatusLog.create({
              data: {
                workOrderId: workOrder.id,
                fromStatus: 'quarantined',
                toStatus: 'inspecting',
                operatorId: handlerId || null,
                remark: `让步接收，转检验确认：${existing.defectType} × ${existing.quantity}`,
              },
            });
          }
        }
      }

      return defect;
    });
  });
}

/**
 * 删除不良品记录
 * @param {number} id - 不良品记录 ID
 * @throws {Error} 不良品记录不存在
 */
async function deleteDefect(id) {
  const existing = await prisma.defectRecord.findUnique({ where: { id } });
  if (!existing) {
    const error = new Error('不良品记录不存在');
    error.statusCode = 404;
    throw error;
  }

  await prisma.defectRecord.delete({ where: { id } });
}

module.exports = {
  getInspections,
  getInspectionById,
  createInspection,
  deleteInspection,
  getDefects,
  getDefectById,
  createDefect,
  updateDefect,
  deleteDefect,
};
