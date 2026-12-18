/**
 * 集成测试：生产工单主流程与异常处理闭环
 * ---------------------------------------------------------------------------
 * 覆盖流程图对应的关键流转：
 *  ① 任务派工：必须填写班组/工位/设备，故障设备不可派工
 *  ② 开工准备：设备故障/停机时拦截开工，通过后记录准备时间
 *  ③ 检验确认：无检验记录不能合格完工
 *  ④ 异常处理：检验不合格 → 隔离评审 → 返工回到工序执行 → 重新检验 → 完工
 *  ⑤ 报废登记：不良品评审为报废时累加报废数量
 *  ⑥ 让步接收：隔离评审后转检验确认并允许完工
 */

const { app, request, login } = require('../helpers/api');
const { prisma } = require('../../src/config/database');

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

function uniqueSuffix() {
  return `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

async function createWorkOrder(token, quantity = 10) {
  const suffix = uniqueSuffix();
  const res = await request(app)
    .post('/api/production')
    .set(auth(token))
    .send({
      productName: `流程测试产品-${suffix}`,
      productCode: `FLOW-${suffix}`,
      quantity,
    });
  expect(res.status).toBe(201);
  return res.body.data;
}

async function getOrder(token, id) {
  const res = await request(app)
    .get(`/api/production/${id}`)
    .set(auth(token));
  expect(res.status).toBe(200);
  return res.body.data;
}

async function patchStatus(token, id, body) {
  return request(app)
    .patch(`/api/production/${id}/status`)
    .set(auth(token))
    .send(body);
}

async function pickAvailableEquipment(token) {
  const res = await request(app)
    .get('/api/equipment')
    .set(auth(token))
    .query({ page: 1, pageSize: 100 });
  expect(res.status).toBe(200);
  const equipment = res.body.data.list.find(
    (item) => item.status === 'running' || item.status === 'idle',
  );
  expect(equipment).toBeTruthy();
  return equipment;
}

async function createInspection(token, workOrderId, result) {
  return request(app)
    .post('/api/quality/inspections')
    .set(auth(token))
    .send({
      workOrderId,
      inspectionType: 'final',
      remark: '流程测试检验',
      items: [
        {
          itemName: '外观',
          standardValue: '合格',
          actualValue: result === 'pass' ? '合格' : '不合格',
          unit: '',
          result,
        },
      ],
    });
}

describe('工单流转 - 任务派工与开工准备', () => {
  let token;

  beforeAll(async () => {
    ({ token } = await login());
  });

  test('任务派工缺少班组/工位/设备时返回 400', async () => {
    const order = await createWorkOrder(token);
    const res = await patchStatus(token, order.id, { toStatus: 'dispatched' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('派工');
  });

  test('任务派工写入班组/工位/设备，故障设备开工时被拦截', async () => {
    const order = await createWorkOrder(token);
    const equipment = await pickAvailableEquipment(token);

    const dispatched = await patchStatus(token, order.id, {
      toStatus: 'dispatched',
      team: '一班',
      workstation: '装配工位 1',
      equipmentId: equipment.id,
    });
    expect(dispatched.status).toBe(200);
    expect(dispatched.body.data.status).toBe('dispatched');
    expect(dispatched.body.data.team).toBe('一班');
    expect(dispatched.body.data.workstation).toBe('装配工位 1');
    expect(dispatched.body.data.equipmentId).toBe(equipment.id);

    // 模拟派工后设备发生故障：开工准备检查应拦截
    await prisma.equipment.update({
      where: { id: equipment.id },
      data: { status: 'fault' },
    });

    const blocked = await patchStatus(token, order.id, { toStatus: 'in_progress' });
    expect(blocked.status).toBe(400);
    expect(blocked.body.message).toContain('开工准备检查未通过');
    expect(blocked.body.message).toContain('故障');

    // 设备恢复后开工成功，并记录开工准备确认时间
    await prisma.equipment.update({
      where: { id: equipment.id },
      data: { status: 'idle' },
    });

    const started = await patchStatus(token, order.id, { toStatus: 'in_progress' });
    expect(started.status).toBe(200);
    expect(started.body.data.status).toBe('in_progress');
    expect(started.body.data.preparedAt).toBeTruthy();
    expect(started.body.data.actualStart).toBeTruthy();
  });
});

describe('工单流转 - 检验确认与异常处理闭环', () => {
  let token;

  beforeAll(async () => {
    ({ token } = await login());
  });

  test('无检验确认记录时禁止合格完工', async () => {
    const order = await createWorkOrder(token);
    expect((await patchStatus(token, order.id, { toStatus: 'in_progress' })).status).toBe(200);

    const res = await patchStatus(token, order.id, { toStatus: 'completed' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('检验确认');
  });

  test('检验合格后经待检验确认完工', async () => {
    const order = await createWorkOrder(token);
    expect((await patchStatus(token, order.id, { toStatus: 'in_progress' })).status).toBe(200);

    const inspection = await createInspection(token, order.id, 'pass');
    expect(inspection.status).toBe(201);

    const submitted = await patchStatus(token, order.id, { toStatus: 'inspecting' });
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.status).toBe('inspecting');

    const completed = await patchStatus(token, order.id, { toStatus: 'completed' });
    expect(completed.status).toBe(200);
    expect(completed.body.data.status).toBe('completed');
    expect(completed.body.data.actualEnd).toBeTruthy();
  });

  test('检验不合格 → 隔离评审 → 批准返工 → 重新检验 → 合格完工', async () => {
    const order = await createWorkOrder(token, 5);
    expect((await patchStatus(token, order.id, { toStatus: 'in_progress' })).status).toBe(200);

    // 报工不良数量自动登记不良品记录
    const report = await request(app)
      .post(`/api/production/${order.id}/reports`)
      .set(auth(token))
      .send({ completedQty: 3, defectQty: 2, remark: '尺寸超差' });
    expect(report.status).toBe(201);

    const defects = await request(app)
      .get('/api/quality/defects')
      .set(auth(token))
      .query({ page: 1, pageSize: 20, workOrderId: order.id });
    expect(defects.status).toBe(200);
    expect(defects.body.data.total).toBe(1);
    const defect = defects.body.data.list[0];
    expect(defect.handlingMethod).toBeNull();

    expect((await patchStatus(token, order.id, { toStatus: 'inspecting' })).status).toBe(200);

    // 检验不合格 → 隔离评审
    const failed = await createInspection(token, order.id, 'fail');
    expect(failed.status).toBe(201);
    expect((await getOrder(token, order.id)).status).toBe('quarantined');

    // 批准返工 → 回到工序执行，返工次数 +1
    const handled = await request(app)
      .put(`/api/quality/defects/${defect.id}`)
      .set(auth(token))
      .send({ handlingMethod: 'rework', remark: '按返工方案修复' });
    expect(handled.status).toBe(200);

    const afterRework = await getOrder(token, order.id);
    expect(afterRework.status).toBe('in_progress');
    expect(afterRework.reworkCount).toBe(1);

    // 重新检验合格 → 待检验 → 合格完工
    const reinspection = await createInspection(token, order.id, 'pass');
    expect(reinspection.status).toBe(201);
    expect((await patchStatus(token, order.id, { toStatus: 'inspecting' })).status).toBe(200);
    expect((await patchStatus(token, order.id, { toStatus: 'completed' })).status).toBe(200);
    expect((await getOrder(token, order.id)).status).toBe('completed');
  });

  test('不良品评审为报废时登记报废数量', async () => {
    const order = await createWorkOrder(token, 5);
    expect((await patchStatus(token, order.id, { toStatus: 'in_progress' })).status).toBe(200);

    const report = await request(app)
      .post(`/api/production/${order.id}/reports`)
      .set(auth(token))
      .send({ completedQty: 4, defectQty: 1 });
    expect(report.status).toBe(201);

    const defects = await request(app)
      .get('/api/quality/defects')
      .set(auth(token))
      .query({ page: 1, pageSize: 20, workOrderId: order.id });
    const defect = defects.body.data.list[0];

    const handled = await request(app)
      .put(`/api/quality/defects/${defect.id}`)
      .set(auth(token))
      .send({ handlingMethod: 'scrap', remark: '无法修复' });
    expect(handled.status).toBe(200);

    const detail = await getOrder(token, order.id);
    expect(detail.scrapQty).toBe(1);
  });

  test('隔离评审让步接收后可确认完工', async () => {
    const order = await createWorkOrder(token, 5);
    expect((await patchStatus(token, order.id, { toStatus: 'in_progress' })).status).toBe(200);
    expect((await patchStatus(token, order.id, { toStatus: 'inspecting' })).status).toBe(200);

    expect((await createInspection(token, order.id, 'fail')).status).toBe(201);
    expect((await getOrder(token, order.id)).status).toBe('quarantined');

    // 人工登记待评审不良品，评审为让步接收
    const created = await request(app)
      .post('/api/quality/defects')
      .set(auth(token))
      .send({
        workOrderId: order.id,
        defectType: '外观缺陷',
        defectReason: '轻微划痕',
        quantity: 1,
      });
    expect(created.status).toBe(201);

    const handled = await request(app)
      .put(`/api/quality/defects/${created.body.data.id}`)
      .set(auth(token))
      .send({ handlingMethod: 'concession', remark: '客户同意让步接收' });
    expect(handled.status).toBe(200);
    expect((await getOrder(token, order.id)).status).toBe('inspecting');

    const completed = await patchStatus(token, order.id, { toStatus: 'completed' });
    expect(completed.status).toBe(200);
    expect(completed.body.data.status).toBe('completed');
  });
});
