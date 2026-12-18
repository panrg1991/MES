/**
 * MES 系统 - 工单详情页面
 * 功能：基本信息 + 进度条 + 状态操作 + 报工录入 + 报工记录表格 + 状态流转时间线
 */

import { useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Card,
  Descriptions,
  Button,
  Space,
  Tag,
  Progress,
  Table,
  Timeline,
  Tabs,
  Spin,
  App,
  Row,
  Col,
  Modal,
  Form,
  Input,
  Select,
  Alert,
} from 'antd';
import {
  ArrowLeftOutlined,
  ThunderboltOutlined,
  FileSearchOutlined,
  SolutionOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import type {
  WorkOrderStatus,
  ProcessDataRecord,
  ProcessParamDefinition,
} from '@/types';
import {
  getWorkOrderById,
  transitionStatus,
  type TransitionStatusRequest,
} from '@/api/production.api';
import { getSchedules, type ScheduleListItem } from '@/api/schedule.api';
import {
  getEquipments,
  type EquipmentListItem,
} from '@/api/equipment.api';
import {
  formatDateTime,
  getWorkOrderStatusInfo,
  getWorkOrderPriorityInfo,
  getEquipmentStatusInfo,
} from '@/utils/format';
import {
  SCHEDULE_STATUS_MAP,
  WORK_ORDER_STATUS_TRANSITIONS,
  DROPDOWN_PAGE_SIZE,
} from '@/utils/constants';
import { useAuthStore } from '@/stores/authStore';
import ProductionReport from './ProductionReport';

/** 按当前状态与目标状态给出流转按钮标签 */
function getTransitionLabel(from: WorkOrderStatus, target: WorkOrderStatus): string {
  if (target === 'dispatched') return '任务派工';
  if (target === 'in_progress') {
    if (from === 'pending' || from === 'dispatched') return '开工准备并开始';
    if (from === 'paused') return '继续生产';
    if (from === 'inspecting' || from === 'quarantined') return '批准返工';
    return '开始生产';
  }
  if (target === 'inspecting') {
    return from === 'quarantined' ? '让步接收转检验' : '提交检验确认';
  }
  if (target === 'quarantined') return '隔离评审';
  if (target === 'completed') return '检验合格完工';
  if (target === 'closed') {
    return from === 'quarantined' ? '报废关闭' : '关闭工单';
  }
  if (target === 'paused') return '暂停生产';
  return target;
}

/** 派工表单数据 */
interface DispatchFormData {
  team: string;
  workstation: string;
  equipmentId: number;
}

/** 报工记录列表项 */
interface ReportItem {
  id: number;
  completedQty: number;
  defectQty: number;
  reportTime: string;
  remark: string;
  operator?: { id: number; name: string; department: string };
}

/** 工单详情页面组件 */
function WorkOrderDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { message } = App.useApp();
  const queryClient = useQueryClient();
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const [reportVisible, setReportVisible] = useState(false);
  const [dispatchVisible, setDispatchVisible] = useState(false);
  const [dispatchForm] = Form.useForm<DispatchFormData>();

  // ==================== 数据查询 ====================

  const { data: order, isLoading } = useQuery({
    queryKey: ['workOrder', id],
    queryFn: () => getWorkOrderById(Number(id)),
    enabled: !!id,
  });

  // 派工设备下拉（弹窗打开时加载）
  const { data: equipmentData } = useQuery({
    queryKey: ['equipments', 'dispatch-options'],
    queryFn: () =>
      getEquipments({ page: 1, pageSize: DROPDOWN_PAGE_SIZE }),
    enabled: dispatchVisible,
  });

  // 【P1-I2 排程区块】该工单的排程信息（传 workOrderId 时不限时间窗，展示全部排程）
  const canViewSchedule = hasPermission('production:schedule:view');
  const { data: scheduleData } = useQuery({
    queryKey: ['schedules', { workOrderId: Number(id) }],
    queryFn: () => getSchedules({ workOrderId: Number(id) }),
    enabled: !!id && canViewSchedule,
  });

  // ==================== Mutation ====================

  const transitionMutation = useMutation({
    mutationFn: (payload: TransitionStatusRequest) =>
      transitionStatus(Number(id), payload),
    onSuccess: (_data, payload) => {
      message.success(
        payload.toStatus === 'dispatched' ? '任务派工成功' : '状态流转成功',
      );
      queryClient.invalidateQueries({ queryKey: ['workOrder', id] });
      queryClient.invalidateQueries({ queryKey: ['workOrders'] });
      queryClient.invalidateQueries({ queryKey: ['inspections'] });
    },
  });

  /** 点击状态流转按钮：派工打开弹窗，其余直接流转 */
  const handleTransition = (target: WorkOrderStatus) => {
    if (target === 'dispatched') {
      dispatchForm.setFieldsValue({
        team: order?.team || '',
        workstation: order?.workstation || '',
        equipmentId: order?.equipmentId || undefined,
      });
      setDispatchVisible(true);
      return;
    }
    transitionMutation.mutate({ toStatus: target });
  };

  /** 提交任务派工 */
  const handleDispatchSubmit = async () => {
    try {
      const values = await dispatchForm.validateFields();
      await transitionMutation.mutateAsync({
        toStatus: 'dispatched',
        team: values.team,
        workstation: values.workstation,
        equipmentId: values.equipmentId,
      });
      setDispatchVisible(false);
    } catch {
      // 校验失败或接口错误
    }
  }; 

  // ==================== 渲染 ====================

  if (isLoading || !order) {
    return (
      <div style={{ textAlign: 'center', padding: '100px 0' }}>
        <Spin size="large" tip="加载中...">
          <div style={{ minHeight: 60 }} />
        </Spin>
      </div>
    );
  }

  const statusInfo = getWorkOrderStatusInfo(order.status);
  const priorityInfo = getWorkOrderPriorityInfo(order.priority);
  const allowedTransitions = WORK_ORDER_STATUS_TRANSITIONS[order.status] || [];

  /** 设备下拉选项（派工用） */
  const equipmentOptions = (equipmentData?.list ?? []).map((eq: EquipmentListItem) => ({
    value: eq.id,
    label: `${eq.code} · ${eq.name}（${getEquipmentStatusInfo(eq.status).label}）`,
    disabled: eq.status === 'fault' || eq.status === 'stopped',
  }));

  /** 当前状态的操作指引 */
  const statusHintMap: Partial<Record<WorkOrderStatus, string>> = {
    pending: '待派工：请先完成任务派工（班组 · 工位 · 设备），再执行开工准备。',
    dispatched:
      '已派工：点击「开工准备并开始」，系统将校验物料/BOM、工艺与设备状态，通过后进入工序执行。',
    in_progress:
      '工序执行：报工录入加工数量；完成后提交检验确认，不合格将进入隔离评审。',
    inspecting:
      '待检验：请在「质量检验」中录入检验结果（合格/不合格）；合格后点击「检验合格完工」。',
    quarantined:
      '隔离评审：在「不良品管理」中确定处理方式——返工（退回工序执行并重新检验）、让步接收或报废（登记报废数量）。',
  };

  /** 报工记录表格列 */
  const reportColumns: ColumnsType<ReportItem> = [
    {
      title: '报工时间',
      dataIndex: 'reportTime',
      key: 'reportTime',
      width: 180,
      render: (val: string) => formatDateTime(val),
    },
    {
      title: '完成数量',
      dataIndex: 'completedQty',
      key: 'completedQty',
      width: 100,
      align: 'center',
    },
    {
      title: '不良数量',
      dataIndex: 'defectQty',
      key: 'defectQty',
      width: 100,
      align: 'center',
      render: (val: number) => (val > 0 ? <Tag color="error">{val}</Tag> : val),
    },
    {
      title: '操作人',
      key: 'operator',
      width: 120,
      render: (_, record: ReportItem) => record.operator?.name || '-',
    },
    {
      title: '备注',
      dataIndex: 'remark',
      key: 'remark',
      ellipsis: true,
    },
  ];

  /** 工艺数据参数展示值 */
  const formatProcessParamValue = (
    def: ProcessParamDefinition,
    value: number,
  ): string => {
    if (!Number.isFinite(value)) return '-';
    return Number(value.toFixed(def.decimals)).toLocaleString('zh-CN', {
      maximumFractionDigits: def.decimals,
    });
  };

  /** 工艺数据表格列（随参数定义动态生成） */
  const processDataList: ProcessDataRecord[] = order.processData ?? [];
  const processParamDefs: ProcessParamDefinition[] =
    order.processParamDefinitions ?? [];
  const processDataColumns: ColumnsType<ProcessDataRecord> = [
    {
      title: '工件编号',
      dataIndex: 'workpieceNo',
      key: 'workpieceNo',
      width: 200,
      ellipsis: true,
    },
    {
      title: '采集设备',
      key: 'equipment',
      width: 180,
      ellipsis: true,
      render: (_, record) =>
        record.equipment
          ? `${record.equipment.code} · ${record.equipment.name}`
          : record.equipmentCode || '-',
    },
    {
      title: '采集时间',
      dataIndex: 'collectedAt',
      key: 'collectedAt',
      width: 170,
      render: (val: string) => formatDateTime(val),
    },
    {
      title: '状态',
      dataIndex: 'dataStatus',
      key: 'dataStatus',
      width: 90,
      align: 'center',
      render: (val: string) =>
        val === 'abnormal' ? (
          <Tag color="error">异常</Tag>
        ) : (
          <Tag color="success">正常</Tag>
        ),
    },
    ...processParamDefs.map((def) => ({
      title: `${def.name}${def.unit ? `(${def.unit})` : ''}`,
      key: `param-${def.key}`,
      width: 130,
      align: 'right' as const,
      render: (_: unknown, record: ProcessDataRecord) => {
        const value = record.params?.[def.key];
        if (value === undefined || value === null) return '-';
        const abnormal = value < def.normalMin || value > def.normalMax;
        return (
          <span style={abnormal ? { color: '#ff4d4f', fontWeight: 600 } : undefined}>
            {formatProcessParamValue(def, value)}
          </span>
        );
      },
    })),
  ];

  /** 【P1-I2 排程区块】排程信息表格列 */
  const scheduleColumns: ColumnsType<ScheduleListItem> = [
    {
      title: '设备',
      key: 'equipment',
      width: 140,
      render: (_, record) =>
        record.equipment ? `${record.equipment.code} · ${record.equipment.name}` : '未指定设备',
    },
    {
      title: '计划开始',
      dataIndex: 'plannedStart',
      key: 'plannedStart',
      width: 170,
      render: (val: string) => formatDateTime(val),
    },
    {
      title: '计划结束',
      dataIndex: 'plannedEnd',
      key: 'plannedEnd',
      width: 170,
      render: (val: string) => formatDateTime(val),
    },
    {
      title: '实际开始',
      dataIndex: 'actualStart',
      key: 'actualStart',
      width: 170,
      render: (val: string | null) => formatDateTime(val),
    },
    {
      title: '实际结束',
      dataIndex: 'actualEnd',
      key: 'actualEnd',
      width: 170,
      render: (val: string | null) => formatDateTime(val),
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: 100,
      render: (val: ScheduleListItem['status']) => (
        <Tag color={SCHEDULE_STATUS_MAP[val].color}>{SCHEDULE_STATUS_MAP[val].label}</Tag>
      ),
    },
  ];

  return (
    <div>
      {/* 页头 */}
      <div style={{ marginBottom: 16 }}>
        <Space>
          <Button
            icon={<ArrowLeftOutlined />}
            onClick={() => navigate('/production/orders')}
          >
            返回列表
          </Button>
          <span style={{ fontSize: 18, fontWeight: 'bold' }}>
            工单详情：{order.orderNo}
          </span>
          <Tag color={statusInfo.color} style={{ fontSize: 14 }}>
            {statusInfo.label}
          </Tag>
        </Space>
      </div>

      {/* 基本信息 + 进度 */}
      <Row gutter={16}>
        <Col span={16}>
          <Card title="基本信息" size="small">
            <Descriptions column={2} size="small">
              <Descriptions.Item label="工单号">
                {order.orderNo}
              </Descriptions.Item>
              <Descriptions.Item label="产品名称">
                {order.productName}
              </Descriptions.Item>
              <Descriptions.Item label="产品编码">
                {order.productCode}
              </Descriptions.Item>
              <Descriptions.Item label="优先级">
                <Tag color={priorityInfo.color}>{priorityInfo.label}</Tag>
              </Descriptions.Item>
              <Descriptions.Item label="计划数量">
                {order.quantity}
              </Descriptions.Item>
              <Descriptions.Item label="已完成数量">
                {order.completedQty}
              </Descriptions.Item>
              <Descriptions.Item label="不良数量">
                {order.defectQty > 0 ? (
                  <Tag color="error">{order.defectQty}</Tag>
                ) : (
                  order.defectQty
                )}
              </Descriptions.Item>
              <Descriptions.Item label="报废数量">
                {order.scrapQty > 0 ? (
                  <Tag color="volcano">{order.scrapQty}</Tag>
                ) : (
                  order.scrapQty ?? 0
                )}
              </Descriptions.Item>
              <Descriptions.Item label="返工次数">
                {order.reworkCount ?? 0}
              </Descriptions.Item>
              <Descriptions.Item label="所属车间">
                {order.workshop?.name || '-'}
              </Descriptions.Item>
              <Descriptions.Item label="派工班组">
                {order.team || '-'}
              </Descriptions.Item>
              <Descriptions.Item label="派工工位">
                {order.workstation || '-'}
              </Descriptions.Item>
              <Descriptions.Item label="派工设备">
                {order.equipment
                  ? `${order.equipment.code} · ${order.equipment.name}`
                  : '-'}
              </Descriptions.Item>
              <Descriptions.Item label="开工准备确认">
                {formatDateTime(order.preparedAt)}
              </Descriptions.Item>
              <Descriptions.Item label="计划开始">
                {formatDateTime(order.planStart)}
              </Descriptions.Item>
              <Descriptions.Item label="计划结束">
                {formatDateTime(order.planEnd)}
              </Descriptions.Item>
              <Descriptions.Item label="实际开始">
                {formatDateTime(order.actualStart)}
              </Descriptions.Item>
              <Descriptions.Item label="实际结束">
                {formatDateTime(order.actualEnd)}
              </Descriptions.Item>
              <Descriptions.Item label="备注" span={2}>
                {order.remark || '-'}
              </Descriptions.Item>
            </Descriptions>
          </Card>
        </Col>
        <Col span={8}>
          <Card title="生产进度" size="small">
            <div style={{ textAlign: 'center', padding: '20px 0' }}>
              <Progress
                type="circle"
                percent={order.progress}
                size={120}
                status={
                  order.progress >= 100
                    ? 'success'
                    : order.status === 'closed'
                      ? 'normal'
                      : 'active'
                }
              />
              <div style={{ marginTop: 12, color: '#8c8c8c' }}>
                {order.completedQty} / {order.quantity}
              </div>
            </div>
          </Card>
        </Col>
      </Row>

      {/* 操作按钮区 */}
      <Card size="small" style={{ marginTop: 16 }}>
        {statusHintMap[order.status] && (
          <Alert
            type={
              order.status === 'quarantined' || order.status === 'inspecting'
                ? 'warning'
                : 'info'
            }
            showIcon
            message={statusHintMap[order.status]}
            style={{ marginBottom: 12 }}
          />
        )}
        <Space wrap>
          {allowedTransitions.map((target) => (
            <Button
              key={target}
              type={
                target === 'completed' ||
                target === 'inspecting' ||
                target === 'dispatched'
                  ? 'primary'
                  : 'default'
              }
              danger={target === 'closed'}
              icon={
                target === 'dispatched' ? (
                  <SolutionOutlined />
                ) : (
                  <ThunderboltOutlined />
                )
              }
              onClick={() => handleTransition(target)}
              loading={transitionMutation.isPending}
              disabled={!hasPermission('production:order:status')}
            >
              {getTransitionLabel(order.status, target)}
            </Button>
          ))}
          <Button
            type="dashed"
            onClick={() => setReportVisible(true)}
            disabled={
              order.status !== 'in_progress' ||
              !hasPermission('production:order:report')
            }
          >
            报工
          </Button>
          {hasPermission('quality:inspection:create') &&
            ['in_progress', 'inspecting', 'quarantined'].includes(order.status) && (
              <Button
                type="dashed"
                icon={<SafetyCertificateOutlined />}
                onClick={() =>
                  navigate(`/quality/inspection?workOrderId=${order.id}`)
                }
              >
                录入检验确认
              </Button>
            )}
          {/* 【P1-I2 追溯入口，T10】跳转质量追溯页并自动按工单号查询（T09 已支持带参查询） */}
          {hasPermission('quality:traceability:view') && (
            <Button
              type="dashed"
              icon={<FileSearchOutlined />}
              onClick={() =>
                navigate(`/quality/traceability?workOrderNo=${order.orderNo}`)
              }
            >
              质量追溯
            </Button>
          )}
        </Space>
      </Card>

      {/* 报工记录 + 状态日志 */}
      <Card style={{ marginTop: 16 }}>
        <Tabs
          items={[
            {
              key: 'reports',
              label: `报工记录 (${order.reports.length})`,
              children: (
                <Table
                  rowKey="id"
                  columns={reportColumns}
                  dataSource={order.reports}
                  pagination={false}
                  size="small"
                  scroll={{ y: 300 }}
                />
              ),
            },
            {
              key: 'logs',
              label: `状态流转 (${order.statusLogs.length})`,
              children: (
                <Timeline
                  items={order.statusLogs.map((log) => {
                    const fromInfo = getWorkOrderStatusInfo(log.fromStatus);
                    const toInfo = getWorkOrderStatusInfo(log.toStatus);
                    return {
                      children: (
                        <div>
                          <p style={{ marginBottom: 4 }}>
                            <Tag color={fromInfo.color}>{fromInfo.label}</Tag>
                            →
                            <Tag color={toInfo.color} style={{ marginLeft: 4 }}>
                              {toInfo.label}
                            </Tag>
                          </p>
                          <p style={{ marginBottom: 4, color: '#8c8c8c' }}>
                            {formatDateTime(log.changedAt)} ·{' '}
                            {log.operator?.name || '系统'}
                          </p>
                          {log.remark && (
                            <p style={{ marginBottom: 0, color: '#8c8c8c' }}>
                              {log.remark}
                            </p>
                          )}
                        </div>
                      ),
                    };
                  })}
                />
              ),
            },
            // 【P1-I2 排程区块，T08】该工单的排程信息（需 production:schedule:view 权限）
            ...(canViewSchedule
              ? [
                  {
                    key: 'schedules',
                    label: `生产排程 (${scheduleData?.total ?? 0})`,
                    children: (
                      <Table
                        rowKey="id"
                        columns={scheduleColumns}
                        dataSource={scheduleData?.list ?? []}
                        pagination={false}
                        size="small"
                        locale={{ emptyText: '该工单暂无排程，可在「生产排程」页面创建' }}
                      />
                    ),
                  },
                ]
              : []),
            // 工艺数据采集记录：外部采集系统上传后按设备 + 采集时间自动关联本工单
            {
              key: 'processData',
              label: `工艺数据 (${processDataList.length})`,
              children: (
                <>
                  <Alert
                    type="info"
                    showIcon
                    style={{ marginBottom: 12 }}
                    message="采集数据由采集系统上传（不含工单号），系统按「派工设备一致 + 采集时间落入本工单实际执行时段」自动关联；异常参数已标红。"
                  />
                  <Table
                    rowKey="id"
                    columns={processDataColumns}
                    dataSource={processDataList}
                    pagination={false}
                    size="small"
                    scroll={{ x: 1200 }}
                    locale={{
                      emptyText: '暂无关联的工艺采集数据',
                    }}
                  />
                </>
              ),
            },
          ]}
        />
      </Card>

      {/* 报工弹窗 */}
      <ProductionReport
        workOrderId={Number(id)}
        visible={reportVisible}
        onClose={() => setReportVisible(false)}
        onSuccess={() => {
          queryClient.invalidateQueries({ queryKey: ['workOrder', id] });
          queryClient.invalidateQueries({ queryKey: ['defects'] });
        }}
      />

      {/* 任务派工弹窗 */}
      <Modal
        title="任务派工"
        open={dispatchVisible}
        onOk={handleDispatchSubmit}
        onCancel={() => setDispatchVisible(false)}
        confirmLoading={transitionMutation.isPending}
        okText="确认派工"
        cancelText="取消"
        destroyOnHidden
        width={480}
      >
        <Form<DispatchFormData> form={dispatchForm} layout="vertical">
          <Form.Item
            label="班组"
            name="team"
            rules={[{ required: true, message: '请填写派工班组' }]}
          >
            <Input placeholder="如：一班 / A 组" maxLength={100} />
          </Form.Item>
          <Form.Item
            label="工位"
            name="workstation"
            rules={[{ required: true, message: '请填写派工工位' }]}
          >
            <Input placeholder="如：装配工位 1" maxLength={100} />
          </Form.Item>
          <Form.Item
            label="设备"
            name="equipmentId"
            rules={[{ required: true, message: '请选择派工设备' }]}
          >
            <Select
              showSearch
              optionFilterProp="label"
              placeholder="选择设备（故障/停机设备不可选）"
              options={equipmentOptions}
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}

export default WorkOrderDetail;
