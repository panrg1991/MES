/**
 * MES 系统 - 工艺数据采集控制器
 * 处理：参数定义、汇总统计、列表、详情、单条/批量上传、模拟数据生成、重新关联
 */

const processDataService = require('../services/processData.service');
const {
  sendSuccess,
  sendCreated,
  sendPaginated,
  sendError,
} = require('../utils/response');

/** 统一错误分发（业务异常带 statusCode 直接返回，其余交全局错误处理） */
function dispatchError(res, error, next) {
  if (error.statusCode) {
    return sendError(res, error.message, error.statusCode);
  }
  return next(error);
}

/** GET /api/process-data/params 工艺参数定义清单 */
async function getParamDefinitions(req, res, next) {
  try {
    return sendSuccess(
      res,
      processDataService.getProcessParamDefinitions(),
      '查询工艺参数定义成功',
    );
  } catch (error) {
    return dispatchError(res, error, next);
  }
}

/** GET /api/process-data/stats 工艺数据汇总统计 */
async function getStats(req, res, next) {
  try {
    const stats = await processDataService.getProcessDataStats();
    return sendSuccess(res, stats, '查询工艺数据统计成功');
  } catch (error) {
    return dispatchError(res, error, next);
  }
}

/** GET /api/process-data 工艺数据列表（分页） */
async function getProcessDataList(req, res, next) {
  try {
    const { page, pageSize } = req.query;
    const { list, total } = await processDataService.getProcessDataList(req.query);
    return sendPaginated(res, list, total, page, pageSize, '查询工艺数据列表成功');
  } catch (error) {
    return dispatchError(res, error, next);
  }
}

/** GET /api/process-data/:id 工艺数据详情 */
async function getProcessDataById(req, res, next) {
  try {
    const record = await processDataService.getProcessDataById(Number(req.params.id));
    return sendSuccess(res, record, '查询工艺数据详情成功');
  } catch (error) {
    return dispatchError(res, error, next);
  }
}

/** POST /api/process-data 上传单条采集数据 */
async function uploadProcessData(req, res, next) {
  try {
    const record = await processDataService.uploadProcessData(req.body);
    return sendCreated(res, record, '采集数据上传成功');
  } catch (error) {
    return dispatchError(res, error, next);
  }
}

/** POST /api/process-data/batch 批量上传采集数据 */
async function uploadProcessDataBatch(req, res, next) {
  try {
    const result = await processDataService.uploadProcessDataBatch(req.body.records);
    return sendCreated(res, result, '采集数据批量上传成功');
  } catch (error) {
    return dispatchError(res, error, next);
  }
}

/** POST /api/process-data/mock 生成模拟采集数据 */
async function generateMockProcessData(req, res, next) {
  try {
    const result = await processDataService.generateMockProcessData(req.body);
    return sendCreated(res, result, '模拟采集数据生成成功');
  } catch (error) {
    return dispatchError(res, error, next);
  }
}

/** POST /api/process-data/reassociate 重新关联未关联工单的历史采集数据 */
async function reassociateProcessData(req, res, next) {
  try {
    const result = await processDataService.reassociateProcessData();
    return sendSuccess(res, result, '历史采集数据重新关联完成');
  } catch (error) {
    return dispatchError(res, error, next);
  }
}

module.exports = {
  getParamDefinitions,
  getStats,
  getProcessDataList,
  getProcessDataById,
  uploadProcessData,
  uploadProcessDataBatch,
  generateMockProcessData,
  reassociateProcessData,
};
