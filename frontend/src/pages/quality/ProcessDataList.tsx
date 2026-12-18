/**
 * MES 系统 - 工艺数据列表页面
 * 路由：/quality/process-data 菜单：质量管理 / 工艺数据
 * 功能：外部采集系统上传的工艺数据展示（按设备 + 采集时间自动关联工单）
 *      - 汇总统计（总数 / 已关联 / 未关联 / 异常）
 *      - 关键字 / 设备 / 关联状态 / 数据状态 / 采集时间筛选
 *      - 动态工艺参数列（由参数定义接口驱动）
 *      - 手动上传采集数据、生成模拟采集数据、重新关联历史数据
 *      - 查看详情（参数实测值与正常范围对比）
 */

import { useMemo, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Card,
  Table,
  Button,
  Space,
  Input,
  Select,
  Tag,
  Row,
  Col,
  Statistic,
  Modal,
  Form,
  InputNumber,
  DatePicker,
  Descriptions,
  App,
  Popconfirm,
  Tooltip,
} from 'antd';
import {
  SearchOutlined,
  ReloadOutlined,
  UploadOutlined,
  ExperimentOutlined,
  LinkOutlined,
  EyeOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import type { Dayjs } from 'dayjs';
import dayjs from 'dayjs';
import {
  getProcessDataList,
  getProcessParamDefinitions,
  getProcessDataStats,
  uploadProcessData,
  generateMockProcessData,
  reassociateProcessData,
  type ProcessDataQueryParams,
  type ProcessDataUploadPayload,
} from '@/api/processData.api';
import { getEquipments, type EquipmentListItem } from '@/api/equipment.api';
import {
  DEFAULT_PAGE_SIZE,
  PAGE_SIZE_OPTIONS,
  DROPDOWN_PAGE_SIZE,
} from '@/utils/constants';
import { formatDateTime, formatNumber } from '@/utils/format';
import { useAuthStore } from '@/stores/authStore';
import type {
  ProcessDataRecord,
  ProcessDataStatus,
  ProcessParamDefinition,
} from '@/types';

/** 数据状态映射 */
const STATUS_MAP: Record<ProcessDataStatus, { label: string; color: string }> = {
  normal: { label: '正常', color: 'success' },
  abnormal: { label: '异常', color: 'error' },
};

/** 数据来源映射 */
const SOURCE_MAP: Record<string, string> = {
  external: '外部采集系统',
  mock: '模拟生成',
  manual: '手工录入',
};

/** 上传表单值 */
interface UploadFormValues {
  equipmentId?: number;
  collectedAt: Dayjs;
  workpieceNo?: string;
  dataStatus: ProcessDataStatus;
  remark?: string;
  params?: Record<string, number>;
}

/** 模拟数据表单值 */
interface MockFormValues {
  count: number;
  equipmentCodes?: string[];
}

/** 参数正常判定 */
function isParamAbnormal(def: ProcessParamDefinition, value: number): boolean {
  return value < def.normalMin || value > def.normalMax;
}

/** 参数展示值（按定义小数位去除多余尾零） */
function formatParamValue(def: ProcessParamDefinition | undefined, value: number): string {
  if (!Number.isFinite(value)) return '-';
  if (!def) return String(value);
  return Number(value.toFixed(def.decimals)).toLocaleString('zh-CN', {
    maximumFractionDigits: def.decimals,
  });
}

/** 生成参数默认值（模拟范围内中值） */
function getDefaultParamValue(def: ProcessParamDefinition): number {
  const min = def.mockMin ?? def.normalMin;
  const max = def.mockMax ?? def.normalMax;
  return Number(((min + max) / 2).toFixed(def.decimals));
}

/** 工艺数据列表页面组件 */
function ProcessDataList() {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canUpload = hasPermission('quality:process:upload');
  const canViewEquipment = hasPermission('equipment:list:view');

  // ==================== 查询条件 ====================

  const [keywordInput, setKeywordInput] = useState('');
  const [dateRange, setDateRange] = useState<[Dayjs, Dayjs] | null>(null);
  const [queryParams, setQueryParams] = useState<ProcessDataQueryParams>({
    page: 1,
    pageSize: DEFAULT_PAGE_SIZE,
    keyword: '',
  });

  // ==================== 弹窗表单 ====================

  const [detailRecord, setDetailRecord] = useState<ProcessDataRecord | null>(null);
  const [uploadVisible, setUploadVisible] = useState(false);
  const [mockVisible, setMockVisible] = useState(false);
  const [uploadForm] = Form.useForm<UploadFormValues>();
  const [mockForm] = Form.useForm<MockFormValues>();

  // ==================== 数据查询 ====================

  const { data: paramDefinitions = [] } = useQuery({
    queryKey: ['process-data-params'],
    queryFn: getProcessParamDefinitions,
  });

  const { data: equipmentData } = useQuery({
    queryKey: ['equipments', 'process-data-options'],
    queryFn: () => getEquipments({ page: 1, pageSize: DROPDOWN_PAGE_SIZE }),
    enabled: canViewEquipment,
  });

  const equipmentOptions = useMemo(
    () =>
      (equipmentData?.list ?? []).map((eq: EquipmentListItem) => ({
        value: eq.id,
        label: `${eq.code} · ${eq.name}`,
      })),
    [equipmentData],
  );

  const { data: listData, isLoading } = useQuery({
    queryKey: ['process-data', queryParams],
    queryFn: () => getProcessDataList(queryParams),
  });

  const { data: stats } = useQuery({
    queryKey: ['process-data-stats'],
    queryFn: getProcessDataStats,
  });

  /** 刷新列表、统计与工单详情 */
  const invalidateAll = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ['process-data'] });
    queryClient.invalidateQueries({ queryKey: ['process-data-stats'] });
    queryClient.invalidateQueries({ queryKey: ['workOrder'] });
  }, [queryClient]);

  // ==================== Mutation ====================

  const uploadMutation = useMutation({
    mutationFn: (payload: ProcessDataUploadPayload) => uploadProcessData(payload),
    onSuccess: (data) => {
      message.success(
        data.linked
          ? `采集数据上传成功，已按设备与采集时间关联工单 ${data.workOrderNo}`
          : '采集数据上传成功，当前未匹配到执行中的工单（可稍后点击「重新关联」）',
      );
      invalidateAll();
      setUploadVisible(false);
    },
  });

  const mockMutation = useMutation({
    mutationFn: (values: MockFormValues) =>
      generateMockProcessData({
        count: values.count,
        equipmentCodes: values.equipmentCodes,
      }),
    onSuccess: (result) => {
      message.success(
        `已生成 ${result.total} 条模拟采集数据，自动关联工单 ${result.linkedCount} 条，未关联 ${result.unlinkedCount} 条`,
      );
      invalidateAll();
      setMockVisible(false);
    },
  });

  const reassociateMutation = useMutation({
    mutationFn: () => reassociateProcessData(),
    onSuccess: (result) => {
      message.success(
        `重新关联完成：扫描 ${result.scanned} 条，新关联 ${result.linked} 条，仍未关联 ${result.unlinked} 条`,
      );
      invalidateAll();
    },
  });

  // ==================== 事件处理 ====================

  const handleSearch = useCallback(() => {
    setQueryParams((prev) => ({
      ...prev,
      page: 1,
      keyword: keywordInput.trim(),
    }));
  }, [keywordInput]);

  const handleReset = useCallback(() => {
    setKeywordInput('');
    setDateRange(null);
    setQueryParams({ page: 1, pageSize: DEFAULT_PAGE_SIZE, keyword: '' });
  }, []);

  /** 打开上传弹窗并填充参数默认值 */
  const openUploadModal = () => {
    const defaultParams: Record<string, number> = {};
    paramDefinitions.forEach((def) => {
      defaultParams[def.key] = getDefaultParamValue(def);
    });
    uploadForm.resetFields();
    uploadForm.setFieldsValue({
      collectedAt: dayjs(),
      dataStatus: 'normal',
      params: defaultParams,
      remark: '',
    });
    setUploadVisible(true);
  };

  /** 提交手工上传 */
  const handleUploadSubmit = async () => {
    try {
      const values = await uploadForm.validateFields();
      if (!values.equipmentId) {
        message.warning('请选择采集设备');
        return;
      }
      const params: Record<string, number> = {};
      paramDefinitions.forEach((def) => {
        const value = values.params?.[def.key];
        if (value !== undefined && value !== null) {
          params[def.key] = Number(value);
        }
      });
      await uploadMutation.mutateAsync({
        equipmentId: values.equipmentId,
        collectedAt: values.collectedAt.toISOString(),
        workpieceNo: values.workpieceNo?.trim() || undefined,
        dataStatus: values.dataStatus,
        params,
        source: 'manual',
        remark: values.remark || '',
      });
    } catch {
      // 表单校验失败或接口错误（错误消息已统一提示）
    }
  };

  /** 打开模拟数据弹窗 */
  const openMockModal = () => {
    mockForm.resetFields();
    mockForm.setFieldsValue({ count: 12, equipmentCodes: [] });
    setMockVisible(true);
  };

  /** 提交生成模拟数据 */
  const handleMockSubmit = async () => {
    try {
      const values = await mockForm.validateFields();
      await mockMutation.mutateAsync({
        count: values.count,
        equipmentCodes:
          values.equipmentCodes && values.equipmentCodes.length > 0
            ? values.equipmentCodes
            : undefined,
      });
    } catch {
      // 表单校验失败或接口错误
    }
  };

  // ==================== 表格列 ====================

  const baseColumns: ColumnsType<ProcessDataRecord> = [
    {
      title: '工件编号',
      dataIndex: 'workpieceNo',
      key: 'workpieceNo',
      width: 200,
      fixed: 'left',
      ellipsis: true,
      render: (val: string) => val || '-',
    },
    {
      title: '设备',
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
      title: '产品 / 工单',
      key: 'workOrder',
      width: 190,
      render: (_, record) => {
        if (record.workOrderId) {
          return (
            <Space size={4} direction="vertical" style={{ lineHeight: 1.3 }}>
              <Button
                type="link"
                size="small"
                style={{ padding: 0, height: 'auto' }}
                onClick={() => navigate(`/production/orders/${record.workOrderId}`)}
              >
                {record.workOrderNo || record.workOrder?.orderNo || `#${record.workOrderId}`}
              </Button>
              {record.workOrder?.productName && (
                <span style={{ color: '#8c8c8c', fontSize: 12 }}>
                  {record.workOrder.productName}
                </span>
              )}
            </Space>
          );
        }
        return <Tag>未关联</Tag>;
      },
    },
    {
      title: '状态',
      dataIndex: 'dataStatus',
      key: 'dataStatus',
      width: 90,
      align: 'center',
      render: (val: ProcessDataStatus) => {
        const info = STATUS_MAP[val] ?? { label: val, color: 'default' };
        return <Tag color={info.color}>{info.label}</Tag>;
      },
    },
  ];

  const paramColumns: ColumnsType<ProcessDataRecord> = paramDefinitions.map((def) => ({
    title: (
      <Tooltip title={`正常范围 ${def.normalMin} ~ ${def.normalMax} ${def.unit}`}>
        <span>
          {def.name}
          {def.unit ? `(${def.unit})` : ''}
        </span>
      </Tooltip>
    ),
    key: `param-${def.key}`,
    width: 130,
    align: 'right',
    render: (_, record) => {
      const value = record.params?.[def.key];
      if (value === undefined || value === null) return '-';
      const abnormal = isParamAbnormal(def, value);
      return (
        <span
          style={
            abnormal
              ? { color: '#ff4d4f', fontWeight: 600 }
              : undefined
          }
        >
          {formatParamValue(def, value)}
        </span>
      );
    },
  }));

  const actionColumn: ColumnsType<ProcessDataRecord>[number] = {
    title: '操作',
    key: 'action',
    width: 100,
    fixed: 'right',
    align: 'center',
    render: (_, record) => (
      <Button
        type="link"
        size="small"
        icon={<EyeOutlined />}
        onClick={() => setDetailRecord(record)}
      >
        详情
      </Button>
    ),
  };

  /** 详情弹窗参数明细（定义表顺序 + 记录中未定义的扩展参数） */
  const detailParamRows = useMemo(() => {
    if (!detailRecord) return [];
    const rows: Array<{
      key: string;
      name: string;
      value: number | undefined;
      unit: string;
      range: string;
      abnormal: boolean;
    }> = [];
    const seen = new Set<string>();
    paramDefinitions.forEach((def) => {
      seen.add(def.key);
      const value = detailRecord.params?.[def.key];
      rows.push({
        key: def.key,
        name: def.name,
        value,
        unit: def.unit || '-',
        range: `${def.normalMin} ~ ${def.normalMax}`,
        abnormal:
          value !== undefined && value !== null && isParamAbnormal(def, value),
      });
    });
    Object.keys(detailRecord.params || {}).forEach((key) => {
      if (seen.has(key)) return;
      const value = detailRecord.params[key];
      rows.push({
        key,
        name: key,
        value,
        unit: '-',
        range: '-',
        abnormal: false,
      });
    });
    return rows;
  }, [detailRecord, paramDefinitions]);

  // ==================== 渲染 ====================

  return (
    <div>
      {/* 汇总统计 */}
      <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title={`采集记录总数（涉及 ${stats?.equipmentCount ?? 0} 台设备）`}
              value={stats?.total ?? 0}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="已关联工单"
              value={stats?.linked ?? 0}
              valueStyle={{ color: '#3f8600' }}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="未关联工单"
              value={stats?.unlinked ?? 0}
              valueStyle={{ color: '#d48806' }}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="异常采集数据"
              value={stats?.abnormal ?? 0}
              valueStyle={{ color: '#cf1322' }}
            />
          </Card>
        </Col>
      </Row>

      {/* 筛选与操作区 */}
      <Card size="small" style={{ marginBottom: 16 }}>
        <Space wrap>
          <Input
            style={{ width: 240 }}
            placeholder="工件编号 / 设备 / 工单号 / 产品"
            allowClear
            prefix={<SearchOutlined />}
            value={keywordInput}
            onChange={(e) => setKeywordInput(e.target.value)}
            onPressEnter={handleSearch}
          />
          <Select
            style={{ width: 200 }}
            placeholder="全部设备"
            allowClear
            showSearch
            optionFilterProp="label"
            options={equipmentOptions}
            value={queryParams.equipmentId}
            onChange={(value) =>
              setQueryParams((prev) => ({ ...prev, page: 1, equipmentId: value }))
            }
          />
          <Select
            style={{ width: 130 }}
            placeholder="关联状态"
            allowClear
            value={
              queryParams.linked === undefined ? undefined : String(queryParams.linked)
            }
            options={[
              { label: '已关联工单', value: 'true' },
              { label: '未关联工单', value: 'false' },
            ]}
            onChange={(value) =>
              setQueryParams((prev) => ({
                ...prev,
                page: 1,
                linked: value === undefined ? undefined : value === 'true',
              }))
            }
          />
          <Select
            style={{ width: 120 }}
            placeholder="数据状态"
            allowClear
            value={queryParams.dataStatus}
            options={[
              { label: '正常', value: 'normal' },
              { label: '异常', value: 'abnormal' },
            ]}
            onChange={(value) =>
              setQueryParams((prev) => ({ ...prev, page: 1, dataStatus: value }))
            }
          />
          <DatePicker.RangePicker
            showTime
            value={dateRange}
            onChange={(dates) => {
              const range =
                dates && dates[0] && dates[1]
                  ? ([dates[0], dates[1]] as [Dayjs, Dayjs])
                  : null;
              setDateRange(range);
              setQueryParams((prev) => ({
                ...prev,
                page: 1,
                startDate: range ? range[0].toISOString() : undefined,
                endDate: range ? range[1].toISOString() : undefined,
              }));
            }}
          />
          <Button type="primary" icon={<SearchOutlined />} onClick={handleSearch}>
            查询
          </Button>
          <Button icon={<ReloadOutlined />} onClick={handleReset}>
            重置
          </Button>
        </Space>
        <div style={{ marginTop: 12 }}>
          <Space wrap>
            {canUpload && (
              <>
                <Button
                  type="primary"
                  icon={<UploadOutlined />}
                  onClick={openUploadModal}
                >
                  上传采集数据
                </Button>
                <Button
                  type="dashed"
                  icon={<ExperimentOutlined />}
                  onClick={openMockModal}
                >
                  生成模拟数据
                </Button>
                <Popconfirm
                  title="按设备与采集时间重新匹配历史未关联数据？"
                  onConfirm={() => reassociateMutation.mutate()}
                  okText="开始关联"
                  cancelText="取消"
                >
                  <Button
                    icon={<SyncOutlined />}
                    loading={reassociateMutation.isPending}
                  >
                    重新关联
                  </Button>
                </Popconfirm>
              </>
            )}
            <Button
              icon={<ReloadOutlined />}
              onClick={() => invalidateAll()}
            >
              刷新
            </Button>
          </Space>
          <span style={{ marginLeft: 12, color: '#8c8c8c', fontSize: 12 }}>
            采集数据不含工单号，系统按「设备一致 + 采集时间落入工单实际执行时段」自动关联工单
          </span>
        </div>
      </Card>

      {/* 数据表格 */}
      <Card size="small">
        <Table<ProcessDataRecord>
          rowKey="id"
          loading={isLoading}
          columns={[...baseColumns, ...paramColumns, actionColumn]}
          dataSource={listData?.list ?? []}
          scroll={{ x: 1500 }}
          pagination={{
            current: queryParams.page,
            pageSize: queryParams.pageSize,
            total: listData?.total ?? 0,
            showSizeChanger: true,
            showTotal: (total) => `共 ${total} 条`,
            pageSizeOptions: PAGE_SIZE_OPTIONS,
            onChange: (page, pageSize) =>
              setQueryParams((prev) => ({ ...prev, page, pageSize })),
          }}
        />
      </Card>

      {/* 详情弹窗 */}
      <Modal
        title={`工艺数据详情${detailRecord ? ` - ${detailRecord.workpieceNo}` : ''}`}
        open={Boolean(detailRecord)}
        onCancel={() => setDetailRecord(null)}
        footer={null}
        width={760}
      >
        {detailRecord && (
          <>
            <Descriptions bordered size="small" column={2} style={{ marginBottom: 16 }}>
              <Descriptions.Item label="工件编号">
                {detailRecord.workpieceNo}
              </Descriptions.Item>
              <Descriptions.Item label="设备">
                {detailRecord.equipment
                  ? `${detailRecord.equipment.code} · ${detailRecord.equipment.name}`
                  : detailRecord.equipmentCode}
              </Descriptions.Item>
              <Descriptions.Item label="采集时间">
                {formatDateTime(detailRecord.collectedAt)}
              </Descriptions.Item>
              <Descriptions.Item label="数据状态">
                <Tag color={STATUS_MAP[detailRecord.dataStatus]?.color}>
                  {STATUS_MAP[detailRecord.dataStatus]?.label ?? detailRecord.dataStatus}
                </Tag>
              </Descriptions.Item>
              <Descriptions.Item label="关联工单">
                {detailRecord.workOrderId ? (
                  <Space>
                    <span>{detailRecord.workOrderNo}</span>
                    <Button
                      type="link"
                      size="small"
                      icon={<LinkOutlined />}
                      style={{ padding: 0 }}
                      onClick={() => {
                        setDetailRecord(null);
                        navigate(`/production/orders/${detailRecord.workOrderId}`);
                      }}
                    >
                      查看工单
                    </Button>
                  </Space>
                ) : (
                  <Tag>未关联（无匹配的执行中工单）</Tag>
                )}
              </Descriptions.Item>
              <Descriptions.Item label="产品">
                {detailRecord.workOrder?.productName || '-'}
              </Descriptions.Item>
              <Descriptions.Item label="数据来源">
                {SOURCE_MAP[detailRecord.source] || detailRecord.source}
              </Descriptions.Item>
              <Descriptions.Item label="入库时间">
                {formatDateTime(detailRecord.createdAt)}
              </Descriptions.Item>
              <Descriptions.Item label="备注" span={2}>
                {detailRecord.remark || '-'}
              </Descriptions.Item>
            </Descriptions>
            <Table
              rowKey="key"
              size="small"
              pagination={false}
              dataSource={detailParamRows}
              columns={[
                { title: '参数名称', dataIndex: 'name', key: 'name' },
                { title: '参数标识', dataIndex: 'key', key: 'key' },
                {
                  title: '实测值',
                  dataIndex: 'value',
                  key: 'value',
                  align: 'right',
                  render: (value: number | undefined) =>
                    value === undefined || value === null
                      ? '-'
                      : formatNumber(value, 2),
                },
                { title: '单位', dataIndex: 'unit', key: 'unit', width: 80 },
                { title: '正常范围', dataIndex: 'range', key: 'range', width: 130 },
                {
                  title: '判定',
                  dataIndex: 'abnormal',
                  key: 'abnormal',
                  width: 90,
                  align: 'center',
                  render: (abnormal: boolean, row) =>
                    row.range === '-' ? (
                      <Tag>未定义</Tag>
                    ) : abnormal ? (
                      <Tag color="error">超限</Tag>
                    ) : (
                      <Tag color="success">正常</Tag>
                    ),
                },
              ]}
            />
          </>
        )}
      </Modal>

      {/* 上传采集数据弹窗 */}
      <Modal
        title="上传采集数据"
        open={uploadVisible}
        onOk={handleUploadSubmit}
        onCancel={() => setUploadVisible(false)}
        confirmLoading={uploadMutation.isPending}
        okText="确认上传"
        cancelText="取消"
        width={720}
        destroyOnHidden
      >
        <Form<UploadFormValues>
          form={uploadForm}
          layout="vertical"
          initialValues={{ dataStatus: 'normal' }}
        >
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item
                label="采集设备"
                name="equipmentId"
                rules={[{ required: true, message: '请选择采集设备' }]}
              >
                <Select
                  showSearch
                  optionFilterProp="label"
                  placeholder="选择设备（按设备编码/ID 上传）"
                  options={equipmentOptions}
                />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item
                label="采集时间"
                name="collectedAt"
                rules={[{ required: true, message: '请选择采集时间' }]}
              >
                <DatePicker showTime style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item label="工件编号" name="workpieceNo">
                <Input placeholder="可选，留空自动生成 WP-时间-序号" maxLength={100} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item
                label="数据状态"
                name="dataStatus"
                rules={[{ required: true, message: '请选择数据状态' }]}
              >
                <Select
                  options={[
                    { label: '正常', value: 'normal' },
                    { label: '异常', value: 'abnormal' },
                  ]}
                />
              </Form.Item>
            </Col>
          </Row>
          <div style={{ marginBottom: 8, fontWeight: 500 }}>工艺参数实测值</div>
          <Row gutter={16}>
            {paramDefinitions.map((def) => (
              <Col span={8} key={def.key}>
                <Form.Item
                  label={`${def.name}${def.unit ? ` (${def.unit})` : ''}`}
                  name={['params', def.key]}
                  rules={[{ required: true, message: '请输入实测值' }]}
                >
                  <InputNumber
                    style={{ width: '100%' }}
                    placeholder={`正常范围 ${def.normalMin} ~ ${def.normalMax}`}
                  />
                </Form.Item>
              </Col>
            ))}
          </Row>
          <Form.Item label="备注" name="remark">
            <Input.TextArea rows={2} maxLength={500} placeholder="可选" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 生成模拟数据弹窗 */}
      <Modal
        title="生成模拟采集数据"
        open={mockVisible}
        onOk={handleMockSubmit}
        onCancel={() => setMockVisible(false)}
        confirmLoading={mockMutation.isPending}
        okText="生成"
        cancelText="取消"
        destroyOnHidden
      >
        <Form<MockFormValues> form={mockForm} layout="vertical">
          <Form.Item
            label="生成条数"
            name="count"
            rules={[{ required: true, message: '请输入生成条数' }]}
          >
            <InputNumber min={1} max={200} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item
            label="指定设备（不选则从运行中/空闲设备中随机）"
            name="equipmentCodes"
          >
            <Select
              mode="multiple"
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="默认随机设备"
              options={(equipmentData?.list ?? []).map((eq: EquipmentListItem) => ({
                value: eq.code,
                label: `${eq.code} · ${eq.name}`,
              }))}
            />
          </Form.Item>
          <div style={{ color: '#8c8c8c', fontSize: 12 }}>
            模拟数据的采集时间默认分布在最近 3 小时内；若落在某工单设备的实际执行时段内，将自动关联到该工单。
          </div>
        </Form>
      </Modal>
    </div>
  );
}

export default ProcessDataList;
