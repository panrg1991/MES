/**
 * MES 系统 - 环境变量配置
 * ---------------------------------------------------------------------------
 * 职责：加载 .env、推导数据库类型（DB_TYPE）、拼装连接串、暴露统一配置对象。
 *
 * 数据库动态配置口径（本重构的核心）：
 *   ① 支持的库类型：sqlite（默认） / mysql
 *   ② DB_TYPE 可显式声明；未声明时由 DATABASE_URL 前缀自动推断（file: → sqlite）
 *   ③ 连接串可用两种方式提供，分散参数优先于整串，便于容器化按项注入：
 *        - 整串：DATABASE_URL="mysql://user:pass@127.0.0.1:3306/mes_workshop"
 *        - 分散：DB_HOST / DB_PORT / DB_USER / DB_PASSWORD / DB_NAME（MySQL）
 *                DB_PATH（SQLite，相对 prisma/ 目录）
 *   ④ 切换数据库只需改 .env 并重启，无需改动任何业务代码
 */

const dotenv = require('dotenv');

// 根据环境加载对应的 .env 文件
const envFile =
  process.env.NODE_ENV === 'production' ? '.env.production' : '.env';
dotenv.config({ path: envFile });

/** 支持的数据库类型 */
const SUPPORTED_DB_TYPES = ['sqlite', 'mysql'];

/**
 * 由连接串前缀推断数据库类型
 * @param {string} url 连接串
 * @returns {'sqlite'|'mysql'|null} 推断结果（无法识别时返回 null）
 */
function detectDbTypeFromUrl(url) {
  if (!url) return null;
  const value = String(url).trim();
  if (value.startsWith('file:')) return 'sqlite';
  if (value.startsWith('mysql:')) return 'mysql';
  return null;
}

/**
 * 归一化并校验数据库类型
 * @param {string|undefined} value 原始值
 * @returns {'sqlite'|'mysql'} 归一化后的类型（非法值回退 sqlite）
 */
function normalizeDbType(value) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase();
  if (normalized === 'mariadb') return 'mysql';
  return SUPPORTED_DB_TYPES.includes(normalized) ? normalized : 'sqlite';
}

/**
 * 对连接串中的用户名/密码做百分号编码（避免特殊字符破坏 URL 结构）
 * @param {string} value 原始字符串
 * @returns {string} 编码后的字符串
 */
function encodeUrlPart(value) {
  return encodeURIComponent(String(value ?? ''));
}

/**
 * 拼装 MySQL 连接串
 * @returns {string} mysql://user:pass@host:port/db 形式的连接串
 */
function buildMysqlUrl() {
  const host = process.env.DB_HOST || '127.0.0.1';
  const port = process.env.DB_PORT || '3306';
  const user = process.env.DB_USER || 'root';
  const password = process.env.DB_PASSWORD || '';
  const name = process.env.DB_NAME || 'mes_workshop';
  const credentials = password
    ? `${encodeUrlPart(user)}:${encodeUrlPart(password)}`
    : encodeUrlPart(user);
  return `mysql://${credentials}@${host}:${port}/${name}`;
}

/**
 * 拼装 SQLite 连接串（文件路径相对于 backend/prisma/ 目录）
 * @returns {string} file:./xxx.db 形式的连接串
 */
function buildSqliteUrl() {
  const dbPath = process.env.DB_PATH || './dev.db';
  return dbPath.startsWith('file:') ? dbPath : `file:${dbPath}`;
}

/**
 * 解析 CORS 允许来源列表
 * 口径：英文逗号分隔；`*` 表示不限制；去空格、忽略空项
 * @param value 原始配置值
 * @returns {string[]} 来源列表（始终至少包含默认值）
 */
function parseCorsOrigins(value) {
  const raw = String(value || 'http://localhost:5173');
  const list = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length > 0 ? list : ['http://localhost:5173'];
}

/**
 * 解析反向代理信任配置（express `trust proxy`）
 * 口径：false/0/空 → 不信任（默认）；true → 信任 1 跳（Nginx 单层）；
 *      数字 → 信任的代理层数；其他字符串（如 loopback/10.0.0.0/8）原样透传
 * @param value 原始配置值
 * @returns {boolean|number|string} express 可接受的 trust proxy 值
 */
function parseTrustProxy(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw === 'false' || raw === '0') return false;
  if (raw === 'true') return 1;
  const hops = Number(raw);
  if (Number.isInteger(hops) && hops > 0) return hops;
  return raw;
}

/** 显式声明或推断出的数据库类型 */
const dbType = normalizeDbType(
  process.env.DB_TYPE || detectDbTypeFromUrl(process.env.DATABASE_URL),
);

/**
 * 解析最终连接串：显式 DATABASE_URL 优先，否则按 DB_TYPE 由分散参数拼装
 * 说明：若显式 DATABASE_URL 与 DB_TYPE 不一致，以 DB_TYPE 为准重新拼装，
 *      避免「改了 DB_TYPE 但 URL 仍是旧库」导致的静默连错库。
 */
function resolveDatabaseUrl() {
  const explicitUrl = (process.env.DATABASE_URL || '').trim();
  const explicitType = detectDbTypeFromUrl(explicitUrl);
  if (explicitUrl && explicitType === dbType) {
    return explicitUrl;
  }
  return dbType === 'mysql' ? buildMysqlUrl() : buildSqliteUrl();
}

/**
 * 解析正整数配置（非法值回退默认值，避免 NaN 传播到 listen/body-parser）
 * @param {string|undefined} value 原始值
 * @param {number} fallback 默认值
 * @returns {number} 解析结果
 */
function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * 环境变量配置对象
 * 所有配置项均有默认值，确保开发环境可启动
 */
const config = {
  /** 服务端口 */
  port: parsePositiveInt(process.env.PORT, 3000),

  /**
   * 监听地址
   * 0.0.0.0：允许局域网内其他电脑访问（前后端分机部署、车间多终端访问必须）
   * 127.0.0.1：仅本机可访问（配合同机 Nginx 反代时更安全）
   */
  host: process.env.HOST || '0.0.0.0',

  /** 数据库类型：sqlite | mysql */
  dbType,

  /** 数据库连接字符串 */
  databaseUrl: resolveDatabaseUrl(),

  /** JWT Access Token 密钥 */
  jwtSecret: process.env.JWT_SECRET || 'default-jwt-secret',

  /** Access Token 有效期 */
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '2h',

  /** JWT Refresh Token 密钥 */
  jwtRefreshSecret: process.env.JWT_REFRESH_SECRET || 'default-refresh-secret',

  /** Refresh Token 有效期 */
  jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',

  /** CORS 允许来源（原始字符串，多个用英文逗号分隔） */
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',

  /** CORS 允许来源列表（已解析为数组；`*` 表示不限制） */
  corsOrigins: parseCorsOrigins(process.env.CORS_ORIGIN),

  /**
   * 反向代理信任配置（Nginx / IIS ARR 前置时按真实 IP 限流需要）
   * 默认 false（直连部署）；反代后设为 true 或代理层数
   */
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),

  /** 请求体大小限制（MB） */
  bodyLimit: parsePositiveInt(process.env.BODY_LIMIT, 10),

  /** 当前环境 */
  nodeEnv: process.env.NODE_ENV || 'development',

  /** 是否为开发环境 */
  isDev: (process.env.NODE_ENV || 'development') === 'development',

  /** 是否在启动时自动执行 seed（空库初始化，默认关闭） */
  autoSeed: String(process.env.AUTO_SEED || 'false').toLowerCase() === 'true',
};

/**
 * 校验关键环境变量是否合法
 * 缺少关键变量时抛出错误，避免运行时故障
 */
function validateConfig() {
  const missing = [];
  if (!config.databaseUrl) missing.push('DATABASE_URL');
  if (!config.jwtSecret) missing.push('JWT_SECRET');
  if (!config.jwtRefreshSecret) missing.push('JWT_REFRESH_SECRET');
  if (!SUPPORTED_DB_TYPES.includes(config.dbType)) {
    throw new Error(
      `不支持的数据库类型: ${config.dbType}，仅支持 ${SUPPORTED_DB_TYPES.join(' / ')}`,
    );
  }
  if (missing.length > 0) {
    throw new Error(`环境变量缺失: ${missing.join(', ')}，请检查 .env 文件`);
  }
  if (config.port < 1 || config.port > 65535) {
    throw new Error(`PORT 配置非法: ${config.port}（有效范围 1-65535）`);
  }
  if (config.bodyLimit < 1 || config.bodyLimit > 100) {
    throw new Error(`BODY_LIMIT 配置非法: ${config.bodyLimit}（有效范围 1-100 MB）`);
  }
  // 生产环境与 PHP 后端保持同一口径：拒绝使用默认/占位/过短/相同的 JWT 密钥
  if (config.nodeEnv === 'production' && hasInsecureSecrets()) {
    throw new Error(
      '生产环境 JWT_SECRET / JWT_REFRESH_SECRET 不安全：不能使用默认值、占位值、长度不足 32 位或两把密钥相同，请更换后重启',
    );
  }
}

/**
 * 打印当前数据库配置摘要（脱敏，不输出密码）
 * @returns {string} 摘要文本
 */
function describeDatabase() {
  if (config.dbType === 'mysql') {
    const host = process.env.DB_HOST || '127.0.0.1';
    const port = process.env.DB_PORT || '3306';
    const name = process.env.DB_NAME || 'mes_workshop';
    return `mysql://***@${host}:${port}/${name}`;
  }
  return config.databaseUrl;
}

/**
 * 是否仍在使用不安全的 JWT 密钥
 * 判定口径与 PHP Config::hasInsecureSecrets 对齐：
 * 缺失 / 内置默认值 / 示例占位值（含 CHANGE_ME）/ 长度 < 32 / 两把密钥相同。
 * @returns {boolean} true 表示存在安全风险
 */
function hasInsecureSecrets() {
  const access = String(config.jwtSecret || '').trim();
  const refresh = String(config.jwtRefreshSecret || '').trim();

  if (access === '' || refresh === '') {
    return true;
  }
  if (access === 'default-jwt-secret' || refresh === 'default-refresh-secret') {
    return true;
  }
  if (access === refresh) {
    return true;
  }
  return (
    /CHANGE_ME/i.test(access) ||
    /CHANGE_ME/i.test(refresh) ||
    access.length < 32 ||
    refresh.length < 32
  );
}

module.exports = {
  config,
  validateConfig,
  describeDatabase,
  hasInsecureSecrets,
  SUPPORTED_DB_TYPES,
};
