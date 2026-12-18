/**
 * MES 系统 - 认证控制器
 * 处理：登录、刷新令牌、登出、修改密码、获取个人信息
 */

const authService = require('../services/auth.service');
const { verifyAccessToken, verifyRefreshToken } = require('../utils/jwt');
const { revokeToken } = require('../utils/tokenDenylist');
const { sendSuccess, sendError } = require('../utils/response');

/**
 * 从请求头提取 Bearer Token（不校验）
 * @param {object} req Express 请求
 * @returns {string} 令牌（不存在返回空串）
 */
function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return '';
  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return '';
  return parts[1];
}

/**
 * POST /api/auth/login
 * 用户登录
 */
async function login(req, res, next) {
  try {
    const { username, password } = req.body;
    // 传递请求上下文：登录审计日志需要 requestId 与来源 IP（不记录密码）
    const result = await authService.login(username, password, {
      requestId: req.id,
      ip: req.ip,
    });
    return sendSuccess(res, result, '登录成功');
  } catch (error) {
    if (error.statusCode) {
      return sendError(res, error.message, error.statusCode);
    }
    next(error);
  }
}

/**
 * POST /api/auth/refresh
 * 刷新令牌
 */
async function refresh(req, res, next) {
  try {
    const { refreshToken } = req.body;
    const result = await authService.refreshToken(refreshToken);
    return sendSuccess(res, result, '令牌刷新成功');
  } catch (error) {
    if (error.statusCode) {
      return sendError(res, error.message, error.statusCode);
    }
    next(error);
  }
}

/**
 * POST /api/auth/logout
 * 用户登出：服务端吊销当前 Access Token 与（可选传入的）Refresh Token
 */
function logout(req, res) {
  const accessToken = extractBearerToken(req);
  if (accessToken) {
    const decoded = verifyAccessToken(accessToken);
    if (decoded && decoded.jti && decoded.exp) {
      revokeToken(decoded.jti, decoded.exp);
    }
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (typeof body.refreshToken === 'string' && body.refreshToken) {
    const decodedRefresh = verifyRefreshToken(body.refreshToken);
    if (decodedRefresh && decodedRefresh.jti && decodedRefresh.exp) {
      revokeToken(decodedRefresh.jti, decodedRefresh.exp);
    }
  }

  return sendSuccess(res, null, '已退出登录');
}

/**
 * GET /api/auth/profile
 * 获取当前登录用户信息（含角色和权限）
 */
async function getProfile(req, res, next) {
  try {
    const { userId } = req.user;
    const result = await authService.getProfile(userId);
    return sendSuccess(res, result, '获取用户信息成功');
  } catch (error) {
    if (error.statusCode) {
      return sendError(res, error.message, error.statusCode);
    }
    next(error);
  }
}

/**
 * POST /api/auth/change-password
 * 修改密码（需要登录）
 */
async function changePassword(req, res, next) {
  try {
    const { userId } = req.user;
    const { oldPassword, newPassword } = req.body;
    await authService.changePassword(userId, oldPassword, newPassword);
    return sendSuccess(res, null, '密码修改成功，请重新登录');
  } catch (error) {
    if (error.statusCode) {
      return sendError(res, error.message, error.statusCode);
    }
    next(error);
  }
}

module.exports = {
  login,
  refresh,
  logout,
  getProfile,
  changePassword,
};
