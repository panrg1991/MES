/**
 * MES 系统 - 令牌吊销名单（内存实现）
 * ---------------------------------------------------------------------------
 * 用于登出 / 刷新轮换后，在令牌剩余有效期内立即失效。
 * 说明：
 *   · 仅保存未过期条目，写入/读取时按 exp 自动淘汰；
 *   · 单实例部署（PM2 fork / SQLite）下有效；多实例部署请替换为 Redis 或共享存储。
 */

/** 名单上限，防止异常情况下内存无限增长 */
const MAX_REVOKED_TOKENS = 10000;

/** jti → exp（JWT exp，单位秒） */
const revokedTokens = new Map();

/** 当前时间戳（秒） */
function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

/**
 * 清理已过期条目，并在超上限时淘汰最早到期的条目
 * @param {number} now 当前秒级时间戳
 */
function pruneRevokedTokens(now) {
  for (const [jti, exp] of revokedTokens) {
    if (exp <= now) {
      revokedTokens.delete(jti);
    }
  }
  if (revokedTokens.size > MAX_REVOKED_TOKENS) {
    const entries = Array.from(revokedTokens.entries()).sort((a, b) => a[1] - b[1]);
    const overflow = revokedTokens.size - MAX_REVOKED_TOKENS;
    for (let i = 0; i < overflow; i += 1) {
      revokedTokens.delete(entries[i][0]);
    }
  }
}

/**
 * 吊销一个令牌
 * @param {string} jti 令牌唯一标识
 * @param {number} exp 令牌到期时间（秒级时间戳）
 * @returns {boolean} 是否成功加入吊销名单
 */
function revokeToken(jti, exp) {
  if (typeof jti !== 'string' || jti === '') {
    return false;
  }
  const expSeconds = Number(exp);
  const now = nowSeconds();
  if (!Number.isFinite(expSeconds) || expSeconds <= now) {
    return false;
  }
  revokedTokens.set(jti, expSeconds);
  if (revokedTokens.size > MAX_REVOKED_TOKENS) {
    pruneRevokedTokens(now);
  }
  return true;
}

/**
 * 判断令牌是否已被吊销
 * @param {string} jti 令牌唯一标识
 * @returns {boolean} 是否已吊销
 */
function isTokenRevoked(jti) {
  if (typeof jti !== 'string' || jti === '') {
    return false;
  }
  const exp = revokedTokens.get(jti);
  if (exp === undefined) {
    return false;
  }
  if (exp <= nowSeconds()) {
    revokedTokens.delete(jti);
    return false;
  }
  return true;
}

/**
 * 清空吊销名单（仅测试使用）
 */
function clearRevokedTokens() {
  revokedTokens.clear();
}

module.exports = {
  MAX_REVOKED_TOKENS,
  revokeToken,
  isTokenRevoked,
  clearRevokedTokens,
};
