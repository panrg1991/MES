/**
 * MES 系统 - JWT 工具
 * 包含：Access Token 签发/验证、Refresh Token 签发/验证
 *
 * 安全约束：
 *  ① 固定 HS256 算法，拒绝 alg=none / 其他算法；
 *  ② 通过 tokenType 区分 Access / Refresh，防止两类令牌混用；
 *  ③ 每个令牌携带唯一 jti，便于登出/刷新轮换时加入吊销名单；
 *  ④ pwdv = SHA-256(passwordHash) 前 16 位，修改/重置密码后旧令牌立即失效。
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { config } = require('../config/env');

/** 固定签名算法（与 PHP 后端 Jwt::sign 保持一致） */
const JWT_ALGORITHM = 'HS256';

/** 令牌类型声明 */
const TOKEN_TYPE_ACCESS = 'access';
const TOKEN_TYPE_REFRESH = 'refresh';

/** JWT Payload 结构 */
// Access  : { userId, username, permissions, tokenType, jti, pwdv, iat, exp }
// Refresh : { userId, username, tokenType, jti, pwdv, iat, exp }

/**
 * 生成令牌唯一标识
 * @returns {string} 32 位十六进制随机串
 */
function generateJti() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * 由密码哈希派生令牌版本摘要（与 PHP Jwt::passwordVersion 算法一致）
 * 修改/重置密码会改变 passwordHash，从而使旧令牌全部失效。
 * @param {string} passwordHash bcrypt 密码哈希
 * @returns {string} 16 位十六进制摘要（无法派生时返回空串）
 */
function passwordVersion(passwordHash) {
  if (typeof passwordHash !== 'string' || passwordHash === '') {
    return '';
  }
  return crypto.createHash('sha256').update(passwordHash).digest('hex').slice(0, 16);
}

/**
 * 签发 Access Token
 * @param {object} payload - JWT Payload（userId, username, permissions, pwdv）
 * @returns {string} Access Token
 */
function signAccessToken(payload) {
  return jwt.sign(
    {
      ...payload,
      tokenType: TOKEN_TYPE_ACCESS,
      jti: payload.jti || generateJti(),
    },
    config.jwtSecret,
    {
      expiresIn: config.jwtExpiresIn,
      algorithm: JWT_ALGORITHM,
    },
  );
}

/**
 * 签发 Refresh Token
 * @param {object} payload - JWT Payload（userId, username, pwdv）
 * @returns {string} Refresh Token
 */
function signRefreshToken(payload) {
  return jwt.sign(
    {
      ...payload,
      tokenType: TOKEN_TYPE_REFRESH,
      jti: payload.jti || generateJti(),
    },
    config.jwtRefreshSecret,
    {
      expiresIn: config.jwtRefreshExpiresIn,
      algorithm: JWT_ALGORITHM,
    },
  );
}

/**
 * 验证 Access Token
 * @param {string} token - Access Token
 * @returns {object|null} 解码后的 Payload，验证失败或类型不匹配返回 null
 */
function verifyAccessToken(token) {
  try {
    const decoded = jwt.verify(token, config.jwtSecret, {
      algorithms: [JWT_ALGORITHM],
    });
    if (!decoded || decoded.tokenType !== TOKEN_TYPE_ACCESS) {
      return null;
    }
    return decoded;
  } catch (error) {
    return null;
  }
}

/**
 * 验证 Refresh Token
 * @param {string} token - Refresh Token
 * @returns {object|null} 解码后的 Payload，验证失败或类型不匹配返回 null
 */
function verifyRefreshToken(token) {
  try {
    const decoded = jwt.verify(token, config.jwtRefreshSecret, {
      algorithms: [JWT_ALGORITHM],
    });
    if (!decoded || decoded.tokenType !== TOKEN_TYPE_REFRESH) {
      return null;
    }
    return decoded;
  } catch (error) {
    return null;
  }
}

/**
 * 签发 Token 对（Access + Refresh）
 * @param {object} user - 用户信息（id, username, passwordHash?）
 * @param {string[]} permissions - 权限编码列表
 * @returns {{ token: string, refreshToken: string }} Token 对
 */
function signTokenPair(user, permissions) {
  const basePayload = {
    userId: user.id,
    username: user.username,
  };
  const pwdv = passwordVersion(user.passwordHash);
  if (pwdv) {
    basePayload.pwdv = pwdv;
  }

  return {
    token: signAccessToken({ ...basePayload, permissions }),
    refreshToken: signRefreshToken({ ...basePayload }),
  };
}

module.exports = {
  JWT_ALGORITHM,
  TOKEN_TYPE_ACCESS,
  TOKEN_TYPE_REFRESH,
  generateJti,
  passwordVersion,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
  signTokenPair,
};
