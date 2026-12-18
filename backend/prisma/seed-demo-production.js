/**
 * MES 系统 - 设备生产记录演示数据
 * 执行命令: node prisma/seed-demo-production.js
 *
 * 为 EQ-001 ~ EQ-005 各写入一条完整生产记录：
 *   工单（已完成） + 派工设备 + 排程 + 报工记录
 * 对应产量：EQ-001=10, EQ-002=20, EQ-003=30, EQ-004=40, EQ-005=50
 *
 * 幂等：工单按固定 orderNo upsert，报工按固定 requestId upsert，
 *      排程按「工单 + 设备」查重后更新/创建；重复执行不会产生重复记录。
 */

const { prisma } = require('../src/config/database');

/** 设备生产演示配置 */
const DEMO_PRODUCTION = [
  { equipmentCode: 'EQ-001', qty: 10, productCode: 'DEMO-PART-001', productName: '演示零件 01' },
  { equipmentCode: 'EQ-002', qty: 20, productCode: 'DEMO-PART-002', productName: '演示零件 02' },
  { equipmentCode: 'EQ-003', qty: 30, productCode: 'DEMO-PART-003', productName: '演示零件 03' },
  { equipmentCode: 'EQ-004', qty: 40, productCode: 'DEMO-PART-004', productName: '演示零件 04' },
  { equipmentCode: 'EQ-005', qty: 50, productCode: 'DEMO-PART-005', productName: '演示零件 05' },
];

/** 当日时间窗口（避免排程跨天导致当日 OEE 口径失真） */
function buildTodayWindow() {
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000 - 1);
  const plannedStart = new Date(Math.max(dayStart.getTime(), now.getTime() - 60 * 60 * 1000));
  const plannedEnd = new Date(Math.min(dayEnd.getTime(), now.getTime() + 60 * 60 * 1000));
  return { now, dayStart, dayEnd, plannedStart, plannedEnd };
}

async function main() {
  const { now, plannedStart, plannedEnd } = buildTodayWindow();
  const workshop = await prisma.workshop.findUnique({ where: { code: 'WS-001' } });
  if (!workshop) {
    throw new Error('未找到车间 WS-001，请先执行 npm run db:seed');
  }
  const operator = await prisma.user.findUnique({ where: { username: 'operator' } });
  if (!operator) {
    throw new Error('未找到操作员账号 operator，请先执行 npm run db:seed');
  }

  for (const item of DEMO_PRODUCTION) {
    const equipment = await prisma.equipment.findUnique({
      where: { code: item.equipmentCode },
    });
    if (!equipment) {
      throw new Error(`未找到设备 ${item.equipmentCode}，请先执行 npm run db:seed`);
    }

    const orderNo = `WO-DEMO-${item.equipmentCode}`;
    const requestId = `demo-production-${item.equipmentCode}`;
    const remark = `演示数据：设备 ${equipment.code} 生产 ${item.qty} 个零件`;

    const workOrderPayload = {
      productName: item.productName,
      productCode: item.productCode,
      quantity: item.qty,
      completedQty: item.qty,
      defectQty: 0,
      scrapQty: 0,
      reworkCount: 0,
      status: 'completed',
      workshopId: workshop.id,
      team: '生产一班',
      workstation: equipment.location,
      equipmentId: equipment.id,
      preparedAt: plannedStart,
      priority: 'medium',
      planStart: plannedStart,
      planEnd: plannedEnd,
      actualStart: plannedStart,
      actualEnd: now,
      remark,
    };

    await prisma.$transaction(async (tx) => {
      const workOrder = await tx.workOrder.upsert({
        where: { orderNo },
        update: workOrderPayload,
        create: { orderNo, ...workOrderPayload },
      });

      const schedule = await tx.productionSchedule.findFirst({
        where: { workOrderId: workOrder.id, equipmentId: equipment.id },
        orderBy: { id: 'asc' },
      });
      const schedulePayload = {
        workOrderId: workOrder.id,
        equipmentId: equipment.id,
        plannedStart,
        plannedEnd,
        actualStart: plannedStart,
        actualEnd: now,
        status: 'completed',
      };
      if (schedule) {
        await tx.productionSchedule.update({
          where: { id: schedule.id },
          data: schedulePayload,
        });
      } else {
        await tx.productionSchedule.create({ data: schedulePayload });
      }

      await tx.productionReport.upsert({
        where: { requestId },
        update: {
          workOrderId: workOrder.id,
          completedQty: item.qty,
          defectQty: 0,
          operatorId: operator.id,
          reportTime: now,
          remark,
        },
        create: {
          workOrderId: workOrder.id,
          completedQty: item.qty,
          defectQty: 0,
          operatorId: operator.id,
          reportTime: now,
          remark,
          requestId,
        },
      });
    });

    console.log(`  - ${equipment.code}：工单 ${orderNo}，产量 ${item.qty} 个零件`);
  }
}

main()
  .then(() => {
    console.log('\n设备生产演示数据写入完成');
  })
  .catch((error) => {
    console.error('设备生产演示数据写入失败:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
