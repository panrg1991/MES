/**
 * MES 系统 - 工艺数据采集模块 Zod 校验 Schema
 * 校验：单条/批量上传、列表查询、模拟数据生成、ID 参数
 */

const { z } = require('zod');
const {
  optionalQueryBoolean,
  optionalQueryDate,
  optionalQueryEnum,
  optionalQueryId,
  optionalQueryString,
  paginationQuery,
} = require('../utils/zod-helpers');

/** 数据状态枚举 */
const PROCESS_DATA_STATUSES = ['normal', 'abnormal'];

/** 工艺参数对象：key 为参数名，value 为数值（允许数字字符串自动转换） */
const processParamsSchema = z
  .record(z.string().min(1).max(50), z.coerce.number().finite())
  .refine(
    (params) => Object.keys(params).length >= 1 && Object.keys(params).length <= 30,
    { message: '工艺参数至少 1 项且最多 30 项' },
  );

/** 单条采集数据上传 Schema（采集系统不带工单号，按设备 + 采集时间自动关联） */
const uploadProcessDataSchema = z
  .object({
    equipmentId: z.number().int().positive().optional(),
    equipmentCode: z.string().trim().min(1, '设备编码不能为空').max(100).optional(),
    collectedAt: z.coerce.date({ required_error: '采集时间不能为空' }),
    workpieceNo: z.string().trim().max(100, '工件编号最多 100 个字符').optional().default(''),
    params: processParamsSchema,
    dataStatus: z.enum(PROCESS_DATA_STATUSES).optional().default('normal'),
    source: z.string().trim().max(50, '数据来源最多 50 个字符').optional().default('external'),
    remark: z.string().max(500, '备注最多 500 个字符').optional().default(''),
  })
  .refine((data) => data.equipmentId !== undefined || Boolean(data.equipmentCode), {
    message: '设备 ID 与设备编码至少填写一项',
    path: ['equipmentCode'],
  });

/** 批量采集数据上传 Schema（外部采集系统接口） */
const batchUploadProcessDataSchema = z.object({
  records: z
    .array(uploadProcessDataSchema)
    .min(1, '至少上传 1 条采集数据')
    .max(200, '单次最多上传 200 条采集数据'),
});

/** 工艺数据列表查询 Schema */
const processDataQuerySchema = z.object({
  ...paginationQuery(),
  keyword: optionalQueryString(),
  equipmentId: optionalQueryId(),
  workOrderId: optionalQueryId(),
  dataStatus: optionalQueryEnum(PROCESS_DATA_STATUSES),
  linked: optionalQueryBoolean(),
  startDate: optionalQueryDate(),
  endDate: optionalQueryDate(),
});

/** 模拟采集数据生成 Schema */
const generateMockProcessDataSchema = z
  .object({
    count: z.number().int().min(1).max(200).optional().default(12),
    equipmentCodes: z.array(z.string().trim().min(1)).max(50).optional(),
    startTime: z.coerce.date().optional(),
    endTime: z.coerce.date().optional(),
  })
  .refine(
    (data) =>
      !data.startTime || !data.endTime || data.endTime > data.startTime,
    { message: '结束时间必须晚于开始时间', path: ['endTime'] },
  );

/** ID 参数 Schema */
const idParamSchema = z.object({
  id: z.coerce.number().int().positive(),
});

module.exports = {
  PROCESS_DATA_STATUSES,
  uploadProcessDataSchema,
  batchUploadProcessDataSchema,
  processDataQuerySchema,
  generateMockProcessDataSchema,
  idParamSchema,
};
