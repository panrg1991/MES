/**
 * MES 系统 - 认证路由
 * 路由：登录、刷新令牌、登出、修改密码、获取个人信息
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const { validate } = require('../middleware/validate');
const { authMiddleware } = require('../middleware/auth');
const authController = require('../controllers/auth.controller');
const {
  loginSchema,
  refreshTokenSchema,
  changePasswordSchema,
} = require('../validators/auth.validator');

const router = express.Router();

/**
 * 登录接口专用限流（P0 安全）
 * - 按 IP 限制 20 次/15 分钟，成功登录不计入（skipSuccessfulRequests）
 * - 账号级锁定由 auth.service 负责（防同一账号被慢速暴破）
 * - 响应体保持统一结构 { code, message, data }
 */
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (req, res) => {
    res.status(429).json({
      code: 429,
      message: '登录尝试过于频繁，请稍后再试',
      data: null,
    });
  },
});

/**
 * POST /api/auth/login
 * 用户登录（无需认证）
 */
router.post(
  '/login',
  loginLimiter,
  validate({ body: loginSchema }),
  authController.login,
);

/**
 * 令牌操作限流（刷新 / 登出）：防止刷令牌或高频写吊销名单
 * @param {number} limit 窗口内最大次数
 * @param {string} message 超限提示
 * @returns {function} Express 限流中间件
 */
function createAuthActionLimiter(limit, message) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({
        code: 429,
        message,
        data: null,
      });
    },
  });
}

/** 刷新令牌限流：60 次 / 15 分钟 / IP */
const refreshLimiter = createAuthActionLimiter(
  60,
  '令牌刷新过于频繁，请稍后再试',
);

/** 登出限流：30 次 / 15 分钟 / IP */
const logoutLimiter = createAuthActionLimiter(30, '操作过于频繁，请稍后再试');

/**
 * POST /api/auth/refresh
 * 刷新令牌（无需认证，使用 refreshToken；旧 refreshToken 使用后立即失效）
 */
router.post(
  '/refresh',
  refreshLimiter,
  validate({ body: refreshTokenSchema }),
  authController.refresh,
);

/**
 * POST /api/auth/logout
 * 用户登出（可选携带 refreshToken 一并吊销；服务端吊销 Access Token）
 */
router.post('/logout', logoutLimiter, authController.logout);

/**
 * 以下路由需要登录认证
 */
router.use(authMiddleware);

/**
 * GET /api/auth/profile
 * 获取当前用户信息
 */
router.get('/profile', authController.getProfile);

/**
 * POST /api/auth/change-password
 * 修改密码
 */
router.post('/change-password', validate({ body: changePasswordSchema }), authController.changePassword);

module.exports = router;
