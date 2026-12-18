/**
 * MES 系统 - JWT 认证中间件
 * 功能：从 Authorization 头提取 Token → 验证 → 实时校验账号状态/密码版本/权限 → 注入 req.user
 */

const { verifyAccessToken } = require('../utils/jwt');
const { isTokenRevoked } = require('../utils/tokenDenylist');
const authService = require('../services/auth.service');
const { sendUnauthorized } = require('../utils/response');
const { logger } = require('../utils/logger');

/** 取当前请求的 path（去掉 query，避免敏感参数进入日志） */
function requestPath(req) {
  return req.originalUrl.split('?')[0];
}

/**
 * JWT 认证中间件
 * 验证 Authorization 头中的 Bearer Token；账号状态与权限以数据库为准，
 * 保证停用/删除账号、修改密码、回收权限、登出后旧 Token 立即失效。
 * 成功：req.user = { userId, username, permissions }
 * 失败：返回 401
 */
async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    logger.warn('auth_missing_token', {
      requestId: req.id,
      method: req.method,
      path: requestPath(req),
    });
    return sendUnauthorized(res, '未提供认证令牌');
  }

  // 解析 Bearer Token
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    logger.warn('auth_bad_format', {
      requestId: req.id,
      method: req.method,
      path: requestPath(req),
    });
    return sendUnauthorized(res, '认证令牌格式错误');
  }

  const token = parts[1];
  const decoded = verifyAccessToken(token);

  if (!decoded || !decoded.jti || !decoded.pwdv) {
    logger.warn('auth_invalid_token', {
      requestId: req.id,
      method: req.method,
      path: requestPath(req),
    });
    return sendUnauthorized(res, '认证令牌已过期或无效');
  }

  if (isTokenRevoked(decoded.jti)) {
    logger.warn('auth_token_revoked', {
      requestId: req.id,
      userId: decoded.userId,
      method: req.method,
      path: requestPath(req),
    });
    return sendUnauthorized(res, '认证令牌已失效，请重新登录');
  }

  try {
    const currentUser = await authService.resolveActiveUser(decoded.userId, decoded.pwdv);
    if (!currentUser) {
      logger.warn('auth_user_inactive', {
        requestId: req.id,
        userId: decoded.userId,
        method: req.method,
        path: requestPath(req),
      });
      return sendUnauthorized(res, '认证令牌已失效，请重新登录');
    }

    // 注入实时用户信息到请求对象
    req.user = currentUser;
    return next();
  } catch (error) {
    return next(error);
  }
}

/**
 * 权限校验中间件工厂函数
 * @param {string} permissionCode - 需要的权限编码（格式：module:action）
 * @returns {function} Express 中间件
 */
function requirePermission(permissionCode) {
  return (req, res, next) => {
    if (!req.user) {
      return sendUnauthorized(res, '未认证');
    }

    const { permissions } = req.user;

    if (!permissions.includes(permissionCode)) {
      // 越权尝试必须留痕：便于发现账号被盗用或权限配置错误
      logger.warn('permission_denied', {
        requestId: req.id,
        userId: req.user.userId,
        username: req.user.username,
        permission: permissionCode,
        method: req.method,
        path: requestPath(req),
      });

      return res.status(403).json({
        code: 403,
        data: null,
        message: `无权限：需要 ${permissionCode} 权限`,
        requestId: req.id,
      });
    }

    next();
  };
}

module.exports = {
  authMiddleware,
  requirePermission,
};
