/**
 * MES 系统 - 生产管理服务层
 * 功能：工单 CRUD、分页查询、状态流转、报工录入、进度自动更新
 *
 * 并发控制：工单的状态流转、编辑、报工均按 `work-order:<id>` 串行执行，
 * 保证「查询校验 + 写入」原子化（单进程部署前提，见 utils/mutex.js）。
 */

const { prisma } = require('../config/database');
const { runExclusive } = require('../utils/mutex');
const {
  PROCESS_PARAM_DEFINITIONS,
  formatProcessDataRecord,
} = require('../utils/processParams');

/**
 * 工单状态流转规则（状态机）
 * key: 当前状态, value: 允许流转的目标状态列表
 *
 * 主流程：pending → dispatched → in_progress → inspecting → completed
 * 异常处理：inspecting/in_progress 检验不合格 → quarantined（隔离评审）
 *          → in_progress（批准返工，重新走工序执行与检验）/ closed（报废关闭）
 * 兼容保留：pending → in_progress 直接开工（仍执行开工准备检查）、
 *          in_progress → completed 直接完工（仍校验检验确认结果）
 */
const STATUS_TRANSITIONS = {
  pending: ['dispatched', 'in_progress', 'closed'],
  dispatched: ['in_progress', 'closed'],
  in_progress: ['paused', 'inspecting', 'completed', 'closed'],
  paused: ['in_progress', 'closed'],
  inspecting: ['completed', 'in_progress', 'quarantined', 'closed'],
  quarantined: ['in_progress', 'inspecting', 'closed'],
  completed: ['closed'],
  closed: [],
};

/** 检验合格/让步后允许完工的检验结果 */
const QUALIFIED_RESULTS = ['pass', 'concession'];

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
 * 数值安全转换（兼容 Prisma Decimal / number / string）
 * @param {*} value - 待转换值
 * @returns {number}
 */
function toNumber(value) {
  if (value === null || value === undefined) return 0;
  return Number(typeof value === 'object' && typeof value.toString === 'function' ? value.toString() : value);
}

/**
 * 开工准备检查（物料 · 工艺 · 设备状态）
 * 口径：存在启用 BOM 时按「BOM 单耗 × 计划数量」校验物料库存；
 *      无 BOM 时仅提示不拦截（兼容未维护 BOM 的工单）；
 *      已派工设备处于故障/停机状态时拦截开工。
 * @param {object} order - 工单
 * @param {number|null} equipmentId - 派工设备 ID
 * @returns {Promise<{ok: boolean, errors: string[], warnings: string[]}>}
 */
async function evaluateStartReadiness(order, equipmentId) {
  const errors = [];
  const warnings = [];

  // 物料 / 工艺（BOM）
  const bom = await prisma.bOM.findFirst({
    where: { productCode: order.productCode, status: true },
    orderBy: { id: 'desc' },
    include: {
      items: {
        include: {
          material: { include: { inventory: true } },
        },
      },
    },
  });

  if (!bom) {
    const anyBom = await prisma.bOM.findFirst({
      where: { productCode: order.productCode },
    });
    if (anyBom) {
      errors.push(`工艺/BOM 未启用：产品「${order.productCode}」的 BOM 均为停用状态`);
    } else {
      warnings.push('未配置 BOM，跳过物料库存校验');
    }
  } else {
    for (const item of bom.items) {
      const required = toNumber(item.quantity) * order.quantity;
      const available = item.material?.inventory
        ? toNumber(item.material.inventory.quantity)
        : 0;
      if (available < required) {
        errors.push(
          `物料「${item.material?.name || item.materialId}」库存不足：需求 ${required}，可用 ${available}`,
        );
      }
    }
  }

  // 设备状态
  if (equipmentId) {
    const equipment = await prisma.equipment.findUnique({
      where: { id: equipmentId },
    });
    if (!equipment) {
      errors.push('派工设备不存在');
    } else if (equipment.status === 'fault' || equipment.status === 'stopped') {
      errors.push(
        `设备「${equipment.name}」当前${equipment.status === 'fault' ? '故障' : '停机'}，无法开工`,
      );
    }
  } else {
    warnings.push('未指定派工设备');
  }

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * 校验任务派工信息（班组 · 工位 · 设备）
 * @param {object} existing - 现有工单
 * @param {object} options - 本次派工入参（team/workstation/equipmentId）
 * @returns {Promise<{team: string, workstation: string, equipmentId: number}>}
 */
async function resolveDispatchFields(existing, options) {
  const team =
    options.team !== undefined ? String(options.team).trim() : existing.team;
  const workstation =
    options.workstation !== undefined
      ? String(options.workstation).trim()
      : existing.workstation;
  const rawEquipment =
    options.equipmentId !== undefined
      ? options.equipmentId
      : existing.equipmentId;
  const equipmentId =
    rawEquipment === null || rawEquipment === undefined || rawEquipment === ''
      ? null
      : Number(rawEquipment);

  if (!team) {
    throw createBusinessError('请填写派工班组', 400);
  }
  if (!workstation) {
    throw createBusinessError('请填写派工工位', 400);
  }
  if (!equipmentId || !Number.isInteger(equipmentId) || equipmentId <= 0) {
    throw createBusinessError('请选择派工设备', 400);
  }

  const equipment = await prisma.equipment.findUnique({
    where: { id: equipmentId },
  });
  if (!equipment) {
    throw createBusinessError('派工设备不存在', 404);
  }
  if (equipment.status === 'fault' || equipment.status === 'stopped') {
    throw createBusinessError(
      `设备「${equipment.name}」当前${equipment.status === 'fault' ? '故障' : '停机'}，无法派工`,
      400,
    );
  }

  return { team, workstation, equipmentId };
}

/**
 * 校验检验确认结果是否允许完工
 * 规则：必须存在检验记录，且最新检验为合格/让步接收；
 *      或最新检验不合格但已有让步接收处理的不良品记录。
 * @param {number} workOrderId - 工单 ID
 * @returns {Promise<void>}
 */
async function assertQualityConfirmed(workOrderId) {
  const latestInspection = await prisma.qualityInspection.findFirst({
    where: { workOrderId },
    orderBy: [{ inspectionTime: 'desc' }, { id: 'desc' }],
  });
  if (!latestInspection) {
    throw createBusinessError('尚无检验确认记录，请先完成检验确认后再合格完工', 400);
  }
  if (QUALIFIED_RESULTS.includes(latestInspection.result)) {
    return;
  }
  const concessionDefect = await prisma.defectRecord.findFirst({
    where: { workOrderId, handlingMethod: 'concession' },
  });
  if (latestInspection.result === 'fail' && concessionDefect) {
    return;
  }
  throw createBusinessError(
    '最新检验结果为不合格，需完成隔离评审（返工并重新检验，或办理让步接收/报废）后再确认完工',
    400,
  );
}

/**
 * 生成工单编号：WO-YYYYMMDD-XXX
 *
 * 口径说明：
 *  ① 取「当天已有工单号的最大序号 + 1」，而不是 count+1 —— 删除历史工单后不会复用编号；
 *  ② 并发场景仍可能撞号，由 createWorkOrder 捕获唯一约束冲突后重试（最多 3 次）。
 *
 * @returns {Promise<string>} 工单编号
 */
async function generateOrderNo() {
  const today = new Date();
  const dateStr =
    today.getFullYear().toString() +
    String(today.getMonth() + 1).padStart(2, '0') +
    String(today.getDate()).padStart(2, '0');

  const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const endOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);

  const rows = await prisma.workOrder.findMany({
    where: {
      createdAt: { gte: startOfDay, lt: endOfDay },
    },
    select: { orderNo: true },
  });

  const prefix = `WO-${dateStr}-`;
  let maxSeq = 0;
  for (const row of rows) {
    if (!row.orderNo.startsWith(prefix)) continue;
    const seq = Number.parseInt(row.orderNo.slice(prefix.length), 10);
    if (Number.isInteger(seq) && seq > maxSeq) {
      maxSeq = seq;
    }
  }

  return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`;
}

/**
 * 获取工单列表（分页）
 * @param {number} page - 页码
 * @param {number} pageSize - 每页条数
 * @param {string} keyword - 搜索关键字（工单号/产品名称/产品编码）
 * @param {string} status - 状态过滤
 * @param {string} priority - 优先级过滤
 * @returns {Promise<{list: Array, total: number}>}
 */
async function getWorkOrders(page, pageSize, keyword, status, priority) {
  const where = { AND: [] };

  if (keyword) {
    where.AND.push({
      OR: [
        { orderNo: { contains: keyword } },
        { productName: { contains: keyword } },
        { productCode: { contains: keyword } },
      ],
    });
  }

  if (status) {
    where.AND.push({ status });
  }

  if (priority) {
    where.AND.push({ priority });
  }

  if (where.AND.length === 0) {
    delete where.AND;
  }

  const [list, total] = await Promise.all([
    prisma.workOrder.findMany({
      where,
      skip: (page - 1) * pageSize,
      take: pageSize,
      orderBy: { createdAt: 'desc' },
      include: {
        workshop: {
          select: { id: true, name: true, code: true },
        },
        equipment: {
          select: { id: true, code: true, name: true, status: true },
        },
      },
    }),
    prisma.workOrder.count({ where }),
  ]);

  // 计算进度百分比
  const formattedList = list.map((order) => ({
    ...order,
    progress:
      order.quantity > 0
        ? Math.round((order.completedQty / order.quantity) * 1000) / 10
        : 0,
  }));

  return { list: formattedList, total };
}

/**
 * 根据 ID 获取工单详情（含报工记录、状态日志、车间信息）
 * @param {number} id - 工单 ID
 * @returns {Promise<object>} 工单详情
 * @throws {Error} 工单不存在
 */
async function getWorkOrderById(id) {
  const order = await prisma.workOrder.findUnique({
    where: { id },
    include: {
      workshop: {
        select: { id: true, name: true, code: true },
      },
      equipment: {
        select: { id: true, code: true, name: true, status: true },
      },
      reports: {
        include: {
          operator: {
            select: { id: true, name: true, department: true },
          },
        },
        orderBy: { reportTime: 'desc' },
      },
      statusLogs: {
        include: {
          operator: {
            select: { id: true, name: true, department: true },
          },
        },
        orderBy: { changedAt: 'desc' },
      },
      // 工艺数据采集记录（按设备 + 采集时间自动关联到本工单）
      processData: {
        include: {
          equipment: {
            select: { id: true, code: true, name: true, status: true },
          },
        },
        orderBy: [{ collectedAt: 'asc' }, { id: 'asc' }],
      },
    },
  });

  if (!order) {
    const error = new Error('工单不存在');
    error.statusCode = 404;
    throw error;
  }

  // 计算进度百分比
  const progress =
    order.quantity > 0
      ? Math.round((order.completedQty / order.quantity) * 1000) / 10
      : 0;

  // 工艺数据参数 JSON 解析为对象，供工单详情页直接展示
  const processData = (order.processData || []).map(formatProcessDataRecord);

  return {
    ...order,
    processData,
    processDataCount: processData.length,
    processParamDefinitions: PROCESS_PARAM_DEFINITIONS,
    progress,
  };
}

/**
 * 创建工单（工单号冲突时自动重试，最多 3 次）
 * @param {object} data - 工单数据
 * @returns {Promise<object>} 创建后的工单
 * @throws {Error} 工单号连续冲突（409）
 */
async function createWorkOrder(data) {
  const payload = {
    productName: data.productName,
    productCode: data.productCode,
    quantity: data.quantity,
    priority: data.priority || 'medium',
    workshopId: data.workshopId || null,
    planStart: data.planStart || null,
    planEnd: data.planEnd || null,
    remark: data.remark || '',
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const orderNo = await generateOrderNo();
    try {
      // 唯一约束是最终防线：并发撞号时由数据库拒绝，再生成下一个序号重试
      return await prisma.workOrder.create({
        data: { ...payload, orderNo },
      });
    } catch (error) {
      if (error.code !== 'P2002' || attempt === 2) {
        if (error.code === 'P2002') {
          const conflict = new Error('工单编号生成冲突，请稍后重试');
          conflict.statusCode = 409;
          throw conflict;
        }
        throw error;
      }
    }
  }

  const error = new Error('工单编号生成冲突，请稍后重试');
  error.statusCode = 409;
  throw error;
}

/**
 * 更新工单
 * @param {number} id - 工单 ID
 * @param {object} data - 更新数据
 * @returns {Promise<object>} 更新后的工单
 * @throws {Error} 工单不存在 / 工单已关闭不可编辑
 */
async function updateWorkOrder(id, data) {
  return runExclusive(`work-order:${id}`, async () => {
    const existing = await prisma.workOrder.findUnique({ where: { id } });
    if (!existing) {
      const error = new Error('工单不存在');
      error.statusCode = 404;
      throw error;
    }

    // 已关闭的工单不允许编辑
    if (existing.status === 'closed') {
      const error = new Error('已关闭的工单不允许编辑');
      error.statusCode = 400;
      throw error;
    }

    // 计划数量可小于已报数量：允许超计划生产，完成数量按实际累计不截断
    const updateData = {};
    if (data.productName !== undefined) updateData.productName = data.productName;
    if (data.productCode !== undefined) updateData.productCode = data.productCode;
    if (data.quantity !== undefined) updateData.quantity = data.quantity;
    if (data.workshopId !== undefined) updateData.workshopId = data.workshopId;
    if (data.priority !== undefined) updateData.priority = data.priority;
    if (data.planStart !== undefined) updateData.planStart = data.planStart;
    if (data.planEnd !== undefined) updateData.planEnd = data.planEnd;
    if (data.remark !== undefined) updateData.remark = data.remark;

    return prisma.workOrder.update({
      where: { id },
      data: updateData,
    });
  });
}

/**
 * 删除工单（级联删除报工记录和状态日志）
 * @param {number} id - 工单 ID
 * @throws {Error} 工单不存在
 */
async function deleteWorkOrder(id) {
  const existing = await prisma.workOrder.findUnique({ where: { id } });
  if (!existing) {
    const error = new Error('工单不存在');
    error.statusCode = 404;
    throw error;
  }

  await prisma.workOrder.delete({ where: { id } });
}

/**
 * 工单状态流转
 * @param {number} id - 工单 ID
 * @param {string} toStatus - 目标状态
 * @param {number} operatorId - 操作人 ID
 * @param {string} remark - 备注
 * @param {object} [options] - 附加参数（派工：team / workstation / equipmentId）
 * @returns {Promise<object>} 更新后的工单
 * @throws {Error} 工单不存在 / 不允许的状态流转 / 业务校验未通过
 */
async function transitionStatus(id, toStatus, operatorId, remark, options = {}) {
  return runExclusive(`work-order:${id}`, async () => {
    const existing = await prisma.workOrder.findUnique({ where: { id } });
    if (!existing) {
      const error = new Error('工单不存在');
      error.statusCode = 404;
      throw error;
    }

    const fromStatus = existing.status;

    // 校验状态流转是否合法
    const allowedTargets = STATUS_TRANSITIONS[fromStatus] || [];
    if (!allowedTargets.includes(toStatus)) {
      const error = new Error(
        `不允许从状态「${fromStatus}」流转到「${toStatus}」`,
      );
      error.statusCode = 400;
      throw error;
    }

    const updateData = { status: toStatus };
    let logRemark = remark || '';

    // 任务派工：校验并写入班组 / 工位 / 设备
    if (toStatus === 'dispatched') {
      const dispatch = await resolveDispatchFields(existing, options || {});
      updateData.team = dispatch.team;
      updateData.workstation = dispatch.workstation;
      updateData.equipmentId = dispatch.equipmentId;
    }

    // 开工准备 / 返工回工序执行
    if (toStatus === 'in_progress') {
      const firstStart = fromStatus === 'pending' || fromStatus === 'dispatched';
      if (firstStart) {
        const readiness = await evaluateStartReadiness(
          existing,
          existing.equipmentId,
        );
        if (!readiness.ok) {
          throw createBusinessError(
            `开工准备检查未通过：${readiness.errors.join('；')}`,
            400,
          );
        }
        updateData.preparedAt = new Date();
        if (!existing.actualStart) updateData.actualStart = new Date();
        const prepRemark = [
          '开工准备检查通过（物料/工艺/设备）',
          readiness.warnings.length > 0
            ? `提示：${readiness.warnings.join('；')}`
            : '',
          remark || '',
        ]
          .filter(Boolean)
          .join('；');
        logRemark = prepRemark;
      } else if (fromStatus === 'inspecting' || fromStatus === 'quarantined') {
        // 检验不合格退回返工：回到工序执行，返工次数 +1
        updateData.reworkCount = { increment: 1 };
        logRemark = ['批准返工，退回工序执行', remark || '']
          .filter(Boolean)
          .join('；');
      } else if (!existing.actualStart) {
        updateData.actualStart = new Date();
      }
    }

    // 检验确认：提交检验
    if (toStatus === 'inspecting' && !logRemark) {
      logRemark = '提交检验确认';
    }

    // 合格完工：必须已有合格的检验确认结果
    if (toStatus === 'completed') {
      await assertQualityConfirmed(id);
      updateData.actualEnd = new Date();
    }

    // 隔离评审终端：报废关闭
    if (toStatus === 'closed' && fromStatus === 'quarantined' && !logRemark) {
      logRemark = '隔离评审决定报废/关闭工单';
    }

    // 事务：条件更新（CAS）+ 记录日志
    const updatedOrder = await prisma.$transaction(async (tx) => {
      // CAS：仅当状态仍为读取时的值时更新，防止并发重复流转
      const updated = await tx.workOrder.updateMany({
        where: { id, status: fromStatus },
        data: updateData,
      });
      if (updated.count === 0) {
        const error = new Error('工单状态已被其他操作修改，请刷新后重试');
        error.statusCode = 409;
        throw error;
      }

      await tx.workOrderStatusLog.create({
        data: {
          workOrderId: id,
          fromStatus,
          toStatus,
          operatorId: operatorId || null,
          remark: logRemark,
        },
      });

      return tx.workOrder.findUnique({ where: { id } });
    });

    // 工单完工：回填该工单设备与执行时段内尚未关联工单的工艺采集数据
    if (toStatus === 'completed' && updatedOrder) {
      try {
        // 延迟加载，避免与工艺数据服务形成循环依赖
        const {
          linkUnlinkedProcessDataForWorkOrder,
        } = require('./processData.service');
        await linkUnlinkedProcessDataForWorkOrder(updatedOrder);
      } catch (error) {
        console.error('[工艺数据] 工单完工回填采集数据失败:', error.message);
      }
    }

    return updatedOrder;
  });
}

/**
 * 报工录入
 *
 * 关键约束（P0 修复）：
 *  ① 幂等：传入 requestId 时，同一 requestId 的重试只落一条记录（唯一约束兜底）；
 *  ② 超计划：允许报工数量超过计划数量，多完成部分照常累计，不做截断；
 *  ③ 状态：仅进行中的工单可报工，且事务内用 CAS 复核状态，防止并发下写入已完工单；
 *  ④ 串行：同一工单的报工在进程内串行，保证并发累加不丢失。
 *
 * @param {number} workOrderId - 工单 ID
 * @param {number} completedQty - 本次完成数量
 * @param {number} defectQty - 本次不良数量
 * @param {number} operatorId - 操作员 ID
 * @param {string} remark - 备注
 * @param {string} [requestId] - 客户端幂等键（可选）
 * @returns {Promise<object>} 报工记录
 * @throws {Error} 工单不存在 / 状态不允许 / 数量全为 0
 */
async function createReport(
  workOrderId,
  completedQty,
  defectQty,
  operatorId,
  remark,
  requestId,
) {
  return runExclusive(`work-order:${workOrderId}`, async () => {
    // ① 幂等重放：同一次提交的重试直接返回已有记录，不再累加产量
    if (requestId) {
      const existed = await prisma.productionReport.findUnique({
        where: { requestId },
        include: {
          operator: { select: { id: true, name: true, department: true } },
        },
      });
      if (existed) {
        // requestId 属于其他工单时不能直接返回，否则会串单（也避免被用来探测他人报工）
        if (existed.workOrderId !== workOrderId) {
          const error = new Error('requestId 已被其他工单使用，请重新提交');
          error.statusCode = 409;
          throw error;
        }
        return existed;
      }
    }

    const order = await prisma.workOrder.findUnique({
      where: { id: workOrderId },
    });
    if (!order) {
      const error = new Error('工单不存在');
      error.statusCode = 404;
      throw error;
    }

    // ③ 只有进行中的工单可以报工
    if (order.status !== 'in_progress') {
      const error = new Error('只有进行中的工单可以报工');
      error.statusCode = 400;
      throw error;
    }

    // ② 数量边界：完成与不良不能同时为 0（允许超过计划数量，超出部分照常累计）
    const totalQty = completedQty + defectQty;
    if (totalQty <= 0) {
      const error = new Error('完成数量与不良数量不能同时为 0');
      error.statusCode = 400;
      throw error;
    }

    try {
      // 事务：CAS 复核状态 + 累加数量 + 写报工记录
      return await prisma.$transaction(async (tx) => {
        const updated = await tx.workOrder.updateMany({
          where: { id: workOrderId, status: 'in_progress' },
          data: {
            completedQty: { increment: completedQty },
            defectQty: { increment: defectQty },
          },
        });
        if (updated.count === 0) {
          const error = new Error('工单状态已变更，报工失败，请刷新后重试');
          error.statusCode = 409;
          throw error;
        }

        const created = await tx.productionReport.create({
          data: {
            workOrderId,
            completedQty,
            defectQty,
            operatorId: operatorId || null,
            remark: remark || '',
            requestId: requestId || null,
          },
          include: {
            operator: {
              select: { id: true, name: true, department: true },
            },
          },
        });

        // 报工不良数量自动登记不良品记录（待隔离与评审：返工 / 报废 / 让步）
        if (defectQty > 0) {
          await tx.defectRecord.create({
            data: {
              workOrderId,
              equipmentId: order.equipmentId || null,
              defectType: '报工不良',
              defectReason: remark || '生产报工登记的不良品',
              quantity: defectQty,
              handlingMethod: null,
              remark: remark || '',
            },
          });
        }

        return created;
      });
    } catch (error) {
      // 并发下唯一约束兜底：若同 requestId 已被其他请求写入，返回已有记录（幂等）
      if (error.code === 'P2002' && requestId) {
        const existed = await prisma.productionReport.findUnique({
          where: { requestId },
          include: {
            operator: { select: { id: true, name: true, department: true } },
          },
        });
        if (existed && existed.workOrderId === workOrderId) {
          return existed;
        }
      }
      throw error;
    }
  });
}

module.exports = {
  getWorkOrders,
  getWorkOrderById,
  createWorkOrder,
  updateWorkOrder,
  deleteWorkOrder,
  transitionStatus,
  createReport,
  STATUS_TRANSITIONS,
};
