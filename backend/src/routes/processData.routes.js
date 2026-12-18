/**
 * MES 系统 - 工艺数据采集路由
 * 挂载点：/api/process-data（见 routes/index.js）
 * 外部采集系统上传接口：POST /api/process-data 与 POST /api/process-data/batch
 * 采集数据不带工单号，服务端按设备 + 采集时间自动关联工单。
 */

const express = require('express');
const { authMiddleware, requirePermission } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const processDataController = require('../controllers/processData.controller');
const {
  uploadProcessDataSchema,
  batchUploadProcessDataSchema,
  processDataQuerySchema,
  generateMockProcessDataSchema,
  idParamSchema,
} = require('../validators/processData.validator');

const router = express.Router();

// 所有工艺数据路由都需要登录认证
router.use(authMiddleware);

/**
 * GET /api/process-data/params
 * 工艺参数定义清单（前端动态列/上传表单使用）
 * 需要 quality:process:view 权限
 */
router.get(
  '/params',
  requirePermission('quality:process:view'),
  processDataController.getParamDefinitions,
);

/**
 * GET /api/process-data/stats
 * 工艺数据汇总统计（总数 / 已关联 / 未关联 / 异常）
 * 需要 quality:process:view 权限
 */
router.get(
  '/stats',
  requirePermission('quality:process:view'),
  processDataController.getStats,
);

/**
 * POST /api/process-data/batch
 * 批量上传采集数据（外部采集系统接口）
 * 需要 quality:process:upload 权限
 */
router.post(
  '/batch',
  requirePermission('quality:process:upload'),
  validate({ body: batchUploadProcessDataSchema }),
  processDataController.uploadProcessDataBatch,
);

/**
 * POST /api/process-data/mock
 * 生成模拟采集数据（联调/演示）
 * 需要 quality:process:upload 权限
 */
router.post(
  '/mock',
  requirePermission('quality:process:upload'),
  validate({ body: generateMockProcessDataSchema }),
  processDataController.generateMockProcessData,
);

/**
 * POST /api/process-data/reassociate
 * 重新关联未关联工单的历史采集数据（按设备 + 时间窗口）
 * 需要 quality:process:upload 权限
 */
router.post(
  '/reassociate',
  requirePermission('quality:process:upload'),
  processDataController.reassociateProcessData,
);

/**
 * GET /api/process-data
 * 工艺数据列表（分页 + 关键字/设备/工单/状态/关联状态/时间范围筛选）
 * 需要 quality:process:view 权限
 */
router.get(
  '/',
  requirePermission('quality:process:view'),
  validate({ query: processDataQuerySchema }),
  processDataController.getProcessDataList,
);

/**
 * GET /api/process-data/:id
 * 工艺数据详情
 * 需要 quality:process:view 权限
 */
router.get(
  '/:id',
  requirePermission('quality:process:view'),
  validate({ params: idParamSchema }),
  processDataController.getProcessDataById,
);

/**
 * POST /api/process-data
 * 上传单条采集数据（自动按设备 + 采集时间关联工单）
 * 需要 quality:process:upload 权限
 */
router.post(
  '/',
  requirePermission('quality:process:upload'),
  validate({ body: uploadProcessDataSchema }),
  processDataController.uploadProcessData,
);

module.exports = router;
