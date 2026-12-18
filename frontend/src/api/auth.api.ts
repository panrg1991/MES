/**
 * MES 系统 - 认证 API 接口
 * 对接后端 /api/auth/* 路由
 */

import axios from 'axios';
import { get, post } from './request';
import { runtimeConfig } from '@/config/runtime';
import type { LoginRequest, LoginResponse, RefreshTokenResponse } from '@/types/api';
import type { UserInfo } from '@/types';

/** 当前用户信息响应 */
export interface ProfileResponse {
  user: UserInfo;
  roles: string[];
  permissions: string[];
}

/**
 * 用户登录
 * @param data 登录请求体
 * @returns 登录响应（token + 用户信息 + 权限）
 */
export function login(data: LoginRequest): Promise<LoginResponse> {
  return post<LoginResponse>('/auth/login', data as unknown as Record<string, unknown>);
}

/**
 * 刷新令牌
 * @param refreshToken 刷新令牌
 * @returns 新的 Access Token
 */
export function refreshToken(refreshTokenValue: string): Promise<RefreshTokenResponse> {
  return post<RefreshTokenResponse>('/auth/refresh', { refreshToken: refreshTokenValue });
}

/**
 * 用户登出（吊销当前 Access Token 与 Refresh Token）
 * 使用独立 axios 实例发起，避免 401 时触发自动刷新拦截器导致令牌轮换后又漏吊销；
 * 登出属于尽力而为操作，网络/鉴权失败不向调用方抛错，保证本地登录态一定能清理。
 */
export async function logout(
  refreshTokenValue?: string,
  accessToken?: string,
): Promise<void> {
  if (!refreshTokenValue && !accessToken) {
    return;
  }
  const headers: Record<string, string> = {};
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  const body: Record<string, string> = {};
  if (refreshTokenValue) {
    body.refreshToken = refreshTokenValue;
  }
  try {
    await axios.post(`${runtimeConfig.apiBaseUrl}/auth/logout`, body, {
      headers,
      timeout: 5000,
    });
  } catch {
    // 尽力吊销：即使服务端不可达，调用方也会继续清理本地认证信息
  }
}

/**
 * 获取当前用户信息
 * @returns 用户信息 + 角色名称列表 + 权限编码列表
 */
export function getProfile(): Promise<ProfileResponse> {
  return get<ProfileResponse>('/auth/profile');
}

/**
 * 修改密码
 * @param oldPassword 旧密码
 * @param newPassword 新密码
 * @param confirmPassword 确认密码
 */
export function changePassword(
  oldPassword: string,
  newPassword: string,
  confirmPassword: string,
): Promise<void> {
  return post<void>('/auth/change-password', {
    oldPassword,
    newPassword,
    confirmPassword,
  });
}
