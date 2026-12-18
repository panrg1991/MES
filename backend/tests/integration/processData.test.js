/**
 * 集成测试：工艺数据采集与工单关联
 * 覆盖：
 *  ① 外部上传（无工单号）按「设备 + 采集时间」自动关联工单
 *  ② 设备不一致 / 采集时间早于开工时间 → 不关联
 *  ③ 设备编码不存在、非法参数 → 校验拒绝
 *  ④ 批量上传、模拟数据生成、列表筛选与统计
 *  ⑤ 工单详情返回关联工艺数据；工单完工回填未关联记录
 *  ⑥ 历史未关联数据重新关联
 */

const { app, request, login } = require('../helpers/api');
const { prisma } = require('../../src/config/database');

/** 鉴权头 */
function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

/** 唯一后缀 */
function uniqueSuffix() {
  return `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

/** 创建一组测试专用设备（避免与其它用例的工单时间窗冲突） */
async function createTestEquipment(prefix, count = 1) {
  const suffix = uniqueSuffix();
  const equipments = [];
  for (let i = 0; i < count; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const eq = await prisma.equipment.create({
      data: {
        code: `${prefix}-${suffix}-${i + 1}`,
        name: `工艺测试设备${i + 1}`,
        type: '车床',
        location: '测试工位',
        status: 'idle',
        manufacturer: '测试厂商',
        model: 'TEST-M',
      },
    });
    equipments.push(eq);
  }
  return equipments;
}

/** 创建工单并派工到指定设备、开工（进入 in_progress） */
async function createAndStartOrder(token, equipment, productCodeSuffix) {
  const suffix = productCodeSuffix || uniqueSuffix();
  const createRes = await request(app)
    .post('/api/production')
    .set(auth(token))
    .send({
      productName: `工艺数据测试产品-${suffix}`,
      productCode: `PROC-${suffix}`,
      quantity: 2,
    });
  expect(createRes.status).toBe(201);
  const order = createRes.body.data;

  const dispatchRes = await request(app)
    .patch(`/api/production/${order.id}/status`)
    .set(auth(token))
    .send({
      toStatus: 'dispatched',
      team: '工艺测试班组',
      workstation: equipment.location,
      equipmentId: equipment.id,
    });
  expect(dispatchRes.status).toBe(200);

  const startRes = await request(app)
    .patch(`/api/production/${order.id}/status`)
    .set(auth(token))
    .send({ toStatus: 'in_progress', remark: '工艺数据测试开工' });
  expect(startRes.status).toBe(200);
  return startRes.body.data;
}

/** 测试用工艺参数 */
const TEST_PARAMS = {
  spindleSpeed: 1420,
  feedRate: 235,
  cuttingDepth: 2.02,
  coolantPressure: 0.41,
  spindleLoad: 66.5,
  machiningTemp: 61.2,
  cycleTime: 31.5,
};

describe('工艺数据采集与工单关联', () => {
  let token;
  let eqA;
  let eqB;
  let eqMock;
  let order;
  const createdEquipmentIds = [];
  const createdOrderIds = [];

  beforeAll(async () => {
    ({ token } = await login());
    [eqA, eqB, eqMock] = await createTestEquipment('EQ-PROC', 3);
    createdEquipmentIds.push(eqA.id, eqB.id, eqMock.id);
    order = await createAndStartOrder(token, eqA);
    createdOrderIds.push(order.id);
  });

  afterAll(async () => {
    // 清理测试数据：先删采集记录，再删工单，最后删设备
    await prisma.processData.deleteMany({
      where: {
        OR: [
          { equipmentId: { in: createdEquipmentIds } },
          { workOrderId: { in: createdOrderIds } },
        ],
      },
    });
    if (createdOrderIds.length > 0) {
      await prisma.workOrder.deleteMany({ where: { id: { in: createdOrderIds } } });
    }
    if (createdEquipmentIds.length > 0) {
      await prisma.equipment.deleteMany({
        where: { id: { in: createdEquipmentIds } },
      });
    }
  });

  test('参数定义接口返回自定义工艺参数（含名称/单位/正常范围）', async () => {
    const res = await request(app)
      .get('/api/process-data/params')
      .set(auth(token));
    expect(res.status).toBe(200);
    const keys = res.body.data.map((item) => item.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'spindleSpeed',
        'feedRate',
        'cuttingDepth',
        'coolantPressure',
        'spindleLoad',
        'machiningTemp',
        'cycleTime',
      ]),
    );
    const spindle = res.body.data.find((item) => item.key === 'spindleSpeed');
    expect(spindle.name).toBe('主轴转速');
    expect(spindle.unit).toBe('r/min');
  });

  test('采集数据按设备+采集时间自动关联工单（同一时段同设备）', async () => {
    const collectedAt = new Date(Date.now() + 1);
    const res = await request(app)
      .post('/api/process-data')
      .set(auth(token))
      .send({
        equipmentCode: eqA.code,
        collectedAt: collectedAt.toISOString(),
        workpieceNo: 'WP-ASSOC-001',
        params: TEST_PARAMS,
        remark: '自动关联测试',
      });

    expect(res.status).toBe(201);
    const record = res.body.data;
    expect(record.linked).toBe(true);
    expect(record.workOrderId).toBe(order.id);
    expect(record.workOrderNo).toBe(order.orderNo);
    expect(record.equipmentCode).toBe(eqA.code);
    expect(record.params).toEqual(TEST_PARAMS);
    expect(record.processParams).toBeUndefined();
    expect(record.workpieceNo).toBe('WP-ASSOC-001');
    expect(record.dataStatus).toBe('normal');
  });

  test('设备不一致时不关联工单', async () => {
    const res = await request(app)
      .post('/api/process-data')
      .set(auth(token))
      .send({
        equipmentCode: eqB.code,
        collectedAt: new Date(Date.now() + 1).toISOString(),
        params: { spindleSpeed: 1400, cycleTime: 30 },
      });

    expect(res.status).toBe(201);
    expect(res.body.data.linked).toBe(false);
    expect(res.body.data.workOrderId).toBeNull();
    expect(res.body.data.workOrderNo).toBe('');
    // 未传工件编号时自动生成
    expect(res.body.data.workpieceNo).toMatch(/^WP-\d{14}-\d{4}$/);
  });

  test('采集时间早于工单开工时间时不关联', async () => {
    const beforeStart = new Date(new Date(order.actualStart).getTime() - 60 * 60 * 1000);
    const res = await request(app)
      .post('/api/process-data')
      .set(auth(token))
      .send({
        equipmentId: eqA.id,
        collectedAt: beforeStart.toISOString(),
        params: TEST_PARAMS,
      });

    expect(res.status).toBe(201);
    expect(res.body.data.linked).toBe(false);
    expect(res.body.data.workOrderId).toBeNull();
  });

  test('设备编码不存在、参数非法时返回 400', async () => {
    const unknownEq = await request(app)
      .post('/api/process-data')
      .set(auth(token))
      .send({
        equipmentCode: `NOT-EXIST-${uniqueSuffix()}`,
        collectedAt: new Date().toISOString(),
        params: TEST_PARAMS,
      });
    expect(unknownEq.status).toBe(400);
    expect(unknownEq.body.message).toContain('未在设备台账中维护');

    const emptyParams = await request(app)
      .post('/api/process-data')
      .set(auth(token))
      .send({
        equipmentCode: eqA.code,
        collectedAt: new Date().toISOString(),
        params: {},
      });
    expect(emptyParams.status).toBe(400);

    const badParamValue = await request(app)
      .post('/api/process-data')
      .set(auth(token))
      .send({
        equipmentCode: eqA.code,
        collectedAt: new Date().toISOString(),
        params: { spindleSpeed: 'abc' },
      });
    expect(badParamValue.status).toBe(400);
  });

  test('批量上传：逐条自动关联并返回关联统计', async () => {
    const now = Date.now();
    const res = await request(app)
      .post('/api/process-data/batch')
      .set(auth(token))
      .send({
        records: [
          {
            equipmentCode: eqA.code,
            collectedAt: new Date(now + 2).toISOString(),
            workpieceNo: 'WP-BATCH-001',
            params: TEST_PARAMS,
          },
          {
            equipmentCode: eqA.code,
            collectedAt: new Date(now + 3).toISOString(),
            workpieceNo: 'WP-BATCH-002',
            params: { ...TEST_PARAMS, spindleLoad: 92 },
            dataStatus: 'abnormal',
            source: 'external',
          },
          {
            equipmentCode: eqB.code,
            collectedAt: new Date(now + 4).toISOString(),
            workpieceNo: 'WP-BATCH-003',
            params: TEST_PARAMS,
          },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.total).toBe(3);
    expect(res.body.data.linkedCount).toBe(2);
    expect(res.body.data.unlinkedCount).toBe(1);
    const linkedNos = res.body.data.list.filter((r) => r.linked).map((r) => r.workpieceNo);
    expect(linkedNos).toEqual(expect.arrayContaining(['WP-BATCH-001', 'WP-BATCH-002']));
  });

  test('列表筛选、详情与统计接口数据一致', async () => {
    const byOrder = await request(app)
      .get(`/api/process-data?workOrderId=${order.id}&page=1&pageSize=50`)
      .set(auth(token));
    expect(byOrder.status).toBe(200);
    expect(byOrder.body.data.total).toBe(3);
    expect(byOrder.body.data.list.every((r) => r.workOrderId === order.id)).toBe(true);

    const linkedOnly = await request(app)
      .get(`/api/process-data?workOrderId=${order.id}&linked=true`)
      .set(auth(token));
    expect(linkedOnly.body.data.total).toBe(3);

    const abnormal = await request(app)
      .get(`/api/process-data?workOrderId=${order.id}&dataStatus=abnormal`)
      .set(auth(token));
    expect(abnormal.body.data.total).toBe(1);
    expect(abnormal.body.data.list[0].workpieceNo).toBe('WP-BATCH-002');

    const unlinkedEqB = await request(app)
      .get(`/api/process-data?equipmentId=${eqB.id}&linked=false`)
      .set(auth(token));
    expect(unlinkedEqB.body.data.list.length).toBeGreaterThanOrEqual(2);
    expect(unlinkedEqB.body.data.list.every((r) => r.workOrderId === null)).toBe(true);

    const keyword = await request(app)
      .get('/api/process-data?keyword=WP-ASSOC-001')
      .set(auth(token));
    expect(keyword.body.data.total).toBe(1);
    const detailId = keyword.body.data.list[0].id;
    const detail = await request(app)
      .get(`/api/process-data/${detailId}`)
      .set(auth(token));
    expect(detail.status).toBe(200);
    expect(detail.body.data.params).toEqual(TEST_PARAMS);

    const stats = await request(app)
      .get('/api/process-data/stats')
      .set(auth(token));
    expect(stats.status).toBe(200);
    expect(stats.body.data.total).toBeGreaterThanOrEqual(6);
    expect(stats.body.data.linked).toBeGreaterThanOrEqual(3);
    expect(stats.body.data.abnormal).toBeGreaterThanOrEqual(1);
    expect(stats.body.data.unlinked).toBe(stats.body.data.total - stats.body.data.linked);
  });

  test('工单详情返回关联的工艺采集数据', async () => {
    const res = await request(app)
      .get(`/api/production/${order.id}`)
      .set(auth(token));
    expect(res.status).toBe(200);
    expect(res.body.data.processDataCount).toBe(3);
    expect(res.body.data.processData).toHaveLength(3);
    const nos = res.body.data.processData.map((r) => r.workpieceNo);
    expect(nos).toEqual(
      expect.arrayContaining(['WP-ASSOC-001', 'WP-BATCH-001', 'WP-BATCH-002']),
    );
    const assoc = res.body.data.processData.find((r) => r.workpieceNo === 'WP-ASSOC-001');
    expect(assoc.params).toEqual(TEST_PARAMS);
    expect(assoc.equipment.code).toBe(eqA.code);
  });

  test('模拟采集数据：参数齐全、可落库并按时间窗关联', async () => {
    // 专门为 eqMock 建一条已完成工单窗口，检验模拟数据的自动关联
    const eqMockOrder = await createAndStartOrder(token, eqMock);
    createdOrderIds.push(eqMockOrder.id);
    const startMs = new Date(eqMockOrder.actualStart).getTime();
    // 直接写入实际结束时间，构造明确的执行时段
    const endMs = startMs + 10 * 60 * 1000;
    await prisma.workOrder.update({
      where: { id: eqMockOrder.id },
      data: { actualEnd: new Date(endMs) },
    });

    const res = await request(app)
      .post('/api/process-data/mock')
      .set(auth(token))
      .send({
        count: 5,
        equipmentCodes: [eqMock.code],
        startTime: new Date(startMs + 1000).toISOString(),
        endTime: new Date(endMs - 1000).toISOString(),
      });
    expect(res.status).toBe(201);
    expect(res.body.data.total).toBe(5);
    expect(res.body.data.linkedCount).toBe(5);
    expect(res.body.data.list.every((r) => r.source === 'mock')).toBe(true);
    const first = res.body.data.list[0];
    expect(Object.keys(first.params)).toEqual(
      expect.arrayContaining([
        'spindleSpeed',
        'feedRate',
        'cuttingDepth',
        'coolantPressure',
        'spindleLoad',
        'machiningTemp',
        'cycleTime',
      ]),
    );
    expect(first.workOrderId).toBe(eqMockOrder.id);
  });

  test('工单完工时回填未关联采集记录，并支持重新关联接口', async () => {
    const [eqC] = await createTestEquipment('EQ-PROC-BACKFILL', 1);
    createdEquipmentIds.push(eqC.id);
    const backfillOrder = await createAndStartOrder(token, eqC);
    createdOrderIds.push(backfillOrder.id);

    // 1) 模拟一条在开工后、但上传时未关联的记录（直接入库，workOrderId=null）
    const startMs = new Date(backfillOrder.actualStart).getTime();
    const preRecord = await prisma.processData.create({
      data: {
        equipmentId: eqC.id,
        equipmentCode: eqC.code,
        collectedAt: new Date(startMs + 1),
        workpieceNo: 'WP-BACKFILL-001',
        dataStatus: 'normal',
        processParams: JSON.stringify(TEST_PARAMS),
        source: 'external',
      },
    });

    // 2) 走正常流程报工 + 检验 + 完工
    const reportRes = await request(app)
      .post(`/api/production/${backfillOrder.id}/reports`)
      .set(auth(token))
      .send({ completedQty: 2, defectQty: 0 });
    expect(reportRes.status).toBe(201);

    const toInspect = await request(app)
      .patch(`/api/production/${backfillOrder.id}/status`)
      .set(auth(token))
      .send({ toStatus: 'inspecting', remark: '提交检验' });
    expect(toInspect.status).toBe(200);

    const inspectionRes = await request(app)
      .post('/api/quality/inspections')
      .set(auth(token))
      .send({
        workOrderId: backfillOrder.id,
        inspectionType: 'final',
        items: [
          {
            itemName: '外观',
            standardValue: '无缺陷',
            actualValue: '无缺陷',
            result: 'pass',
          },
        ],
      });
    expect(inspectionRes.status).toBe(201);

    const completeRes = await request(app)
      .patch(`/api/production/${backfillOrder.id}/status`)
      .set(auth(token))
      .send({ toStatus: 'completed', remark: '完工回填测试' });
    expect(completeRes.status).toBe(200);

    const linkedPre = await prisma.processData.findUnique({ where: { id: preRecord.id } });
    expect(linkedPre.workOrderId).toBe(backfillOrder.id);
    expect(linkedPre.workOrderNo).toBe(backfillOrder.orderNo);

    // 3) 再插入一条执行时段内未关联记录，调用重新关联接口后应被挂到该工单
    const unlinkedRecord = await prisma.processData.create({
      data: {
        equipmentId: eqC.id,
        equipmentCode: eqC.code,
        collectedAt: new Date(startMs + 2),
        workpieceNo: 'WP-REASSOC-001',
        dataStatus: 'normal',
        processParams: JSON.stringify(TEST_PARAMS),
        source: 'external',
      },
    });
    const reassocRes = await request(app)
      .post('/api/process-data/reassociate')
      .set(auth(token))
      .send();
    expect(reassocRes.status).toBe(200);
    expect(reassocRes.body.data.linked).toBeGreaterThanOrEqual(1);

    const linkedRecord = await prisma.processData.findUnique({ where: { id: unlinkedRecord.id } });
    expect(linkedRecord.workOrderId).toBe(backfillOrder.id);
    expect(linkedRecord.workOrderNo).toBe(backfillOrder.orderNo);
  });
});
