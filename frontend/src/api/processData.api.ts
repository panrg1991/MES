/**
 * MES 系统 - 工艺数据采集 API 接口
 * 对接后端 /api/process-data/* 路由
 */

import { get, post } from './request';
import type {
  ProcessDataRecord,
  ProcessDataStats,
  ProcessParamDefinition,
  ProcessDataStatus,
} from '@/types';
import type { PaginatedData } from '@/types/api';

/** 工艺数据列表查询参数 */
export interface ProcessDataQueryParams {
  page: number;
  pageSize: number;
  keyword?: string;
  equipmentId?: number;
  workOrderId?: number;
  dataStatus?: ProcessDataStatus;
  /** 是否已关联工单（true=已关联，false=未关联） */
  linked?: boolean;
  /** 采集时间起（ISO 字符串） */
  startDate?: string;
  /** 采集时间止（ISO 字符串） */
  endDate?: string;
}

/** 采集数据上传请求体（单条） */
export interface ProcessDataUploadPayload {
  equipmentId?: number;
  equipmentCode?: string;
  collectedAt: string;
  workpieceNo?: string;
  params: Record<string, number>;
  dataStatus?: ProcessDataStatus;
  source?: string;
  remark?: string;
}

/** 批量上传/模拟生成结果 */
export interface ProcessDataBatchResult {
  total: number;
  linkedCount: number;
  unlinkedCount: number;
  list: ProcessDataRecord[];
}

/** 历史数据重新关联结果 */
export interface ProcessDataReassociateResult {
  scanned: number;
  linked: number;
  unlinked: number;
}

/** 模拟数据生成参数 */
export interface GenerateMockProcessDataPayload {
  count?: number;
  equipmentCodes?: string[];
  startTime?: string;
  endTime?: string;
}

/** 获取工艺数据列表（分页） */
export function getProcessDataList(
  params: ProcessDataQueryParams,
): Promise<PaginatedData<ProcessDataRecord>> {
  return get<PaginatedData<ProcessDataRecord>>(
    '/process-data',
    params as unknown as Record<string, unknown>,
  );
}

/** 获取工艺数据详情 */
export function getProcessDataById(id: number): Promise<ProcessDataRecord> {
  return get<ProcessDataRecord>(`/process-data/${id}`);
}

/** 获取工艺参数定义清单 */
export function getProcessParamDefinitions(): Promise<ProcessParamDefinition[]> {
  return get<ProcessParamDefinition[]>('/process-data/params');
}

/** 获取工艺数据汇总统计 */
export function getProcessDataStats(): Promise<ProcessDataStats> {
  return get<ProcessDataStats>('/process-data/stats');
}

/** 上传单条采集数据 */
export function uploadProcessData(
  data: ProcessDataUploadPayload,
): Promise<ProcessDataRecord> {
  return post<ProcessDataRecord>(
    '/process-data',
    data as unknown as Record<string, unknown>,
  );
}

/** 批量上传采集数据 */
export function uploadProcessDataBatch(
  records: ProcessDataUploadPayload[],
): Promise<ProcessDataBatchResult> {
  return post<ProcessDataBatchResult>('/process-data/batch', { records });
}

/** 生成模拟采集数据 */
export function generateMockProcessData(
  data: GenerateMockProcessDataPayload = {},
): Promise<ProcessDataBatchResult> {
  return post<ProcessDataBatchResult>(
    '/process-data/mock',
    data as unknown as Record<string, unknown>,
  );
}

/** 重新关联未关联工单的历史采集数据 */
export function reassociateProcessData(): Promise<ProcessDataReassociateResult> {
  return post<ProcessDataReassociateResult>('/process-data/reassociate', {});
}
