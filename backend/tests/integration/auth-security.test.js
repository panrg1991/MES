/**
 * 集成测试：认证安全回归
 * ---------------------------------------------------------------------------
 * 覆盖令牌吊销、刷新轮换、改密/停用即时失效、实时权限回收与请求头安全：
 *  ① 登出后 Access Token 与 Refresh Token 均不可再用
 *  ② Refresh Token 使用一次即失效（旋转），新 Refresh Token 可继续刷新
 *  ③ 修改密码后旧 Access / Refresh Token 立即失效
 *  ④ 停用账号后旧 Token 立即失效
 *  ⑤ 角色权限回收后旧 Access Token 立即失去权限（无权限缓存）
 */

const jsonwebtoken = require('jsonwebtoken');
const { app, request, login } = require('../helpers/api');
const { prisma } = require('../../src/config/database');
const { config } = require('../../src/config/env');
const { hashPassword } = require('../../src/services/auth.service');

/** 唯一后缀 */
function uniqueSuffix() {
  return `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

/** 鉴权头 */
function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

/** 临时测试账号密码 */
const TEMP_PASSWORD = 'TempPass@123';

describe('认证安全回归', () => {
  let adminToken;
  let roleId;
  let userId;
  let username;
  let permissionDashboardViewId;
  let permissionDashboardId;

  beforeAll(async () => {
    const admin = await login();
    adminToken = admin.token;
    const suffix = uniqueSuffix();
    username = `sec-${suffix}`;

    // 查找演示权限 ID，用于验证权限回收即时生效
    const permRes = await request(app)
      .get('/api/permissions')
      .set(auth(adminToken));
    expect(permRes.status).toBe(200);
    const permissions = permRes.body.data;
    const viewPerm = permissions.find((p) => p.code === 'dashboard:view');
    const menuPerm = permissions.find((p) => p.code === 'dashboard');
    if (viewPerm) permissionDashboardViewId = viewPerm.id;
    if (menuPerm) permissionDashboardId = menuPerm.id;

    const roleRes = await request(app)
      .post('/api/roles')
      .set(auth(adminToken))
      .send({ name: `安全测试角色-${suffix}`, code: `test:security-${suffix}` });
    expect(roleRes.status).toBe(201);
    roleId = roleRes.body.data.id;

    if (permissionDashboardViewId) {
      const assignRes = await request(app)
        .put(`/api/roles/${roleId}/permissions`)
        .set(auth(adminToken))
        .send({ permissionIds: [permissionDashboardViewId] });
      expect(assignRes.status).toBe(200);
    }

    const userRes = await request(app)
      .post('/api/users')
      .set(auth(adminToken))
      .send({
        username,
        name: '安全测试用户',
        department: '测试部',
        password: TEMP_PASSWORD,
        roleIds: [roleId],
      });
    expect(userRes.status).toBe(201);
    userId = userRes.body.data.id;
  });

  afterAll(async () => {
    await prisma.userRole.deleteMany({ where: { userId } });
    await prisma.rolePermission.deleteMany({ where: { roleId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.role.deleteMany({ where: { id: roleId } });
  });

  async function loginTemp(password = TEMP_PASSWORD) {
    return login({ username, password });
  }

  test('登出后 Access Token 与 Refresh Token 均被服务端吊销', async () => {
    const { token, refreshToken } = await loginTemp();

    const profileBefore = await request(app)
      .get('/api/auth/profile')
      .set(auth(token));
    expect(profileBefore.status).toBe(200);

    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set(auth(token))
      .send({ refreshToken });
    expect(logoutRes.status).toBe(200);

    const profileAfter = await request(app)
      .get('/api/auth/profile')
      .set(auth(token));
    expect(profileAfter.status).toBe(401);

    const refreshAfter = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken });
    expect(refreshAfter.status).toBe(401);
  });

  test('Refresh Token 轮换：旧令牌只能使用一次', async () => {
    const { refreshToken: oldRefreshToken } = await loginTemp();

    const firstRefresh = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: oldRefreshToken });
    expect(firstRefresh.status).toBe(200);
    expect(typeof firstRefresh.body.data.token).toBe('string');
    expect(typeof firstRefresh.body.data.refreshToken).toBe('string');

    // 旧 Refresh Token 已进入吊销名单
    const replay = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: oldRefreshToken });
    expect(replay.status).toBe(401);

    // 新 Refresh Token 可正常继续刷新
    const secondRefresh = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: firstRefresh.body.data.refreshToken });
    expect(secondRefresh.status).toBe(200);

    const profile = await request(app)
      .get('/api/auth/profile')
      .set(auth(secondRefresh.body.data.token));
    expect(profile.status).toBe(200);
  });

  test('修改密码后旧 Access Token 与旧 Refresh Token 立即失效', async () => {
    const { token, refreshToken } = await loginTemp();
    const newPassword = 'TempPass@456';

    const changeRes = await request(app)
      .post('/api/auth/change-password')
      .set(auth(token))
      .send({
        oldPassword: TEMP_PASSWORD,
        newPassword,
        confirmPassword: newPassword,
      });
    expect(changeRes.status).toBe(200);

    const profileAfter = await request(app)
      .get('/api/auth/profile')
      .set(auth(token));
    expect(profileAfter.status).toBe(401);

    const refreshAfter = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken });
    expect(refreshAfter.status).toBe(401);

    const relogin = await login({ username, password: newPassword });
    expect(relogin.token).toBeTruthy();

    // 恢复初始密码，避免影响后续用例
    await prisma.user.update({
      where: { id: userId },
      data: { passwordHash: await hashPassword(TEMP_PASSWORD) },
    });
  });

  test('停用账号后旧 Access Token 与旧 Refresh Token 立即失效', async () => {
    const { token, refreshToken } = await loginTemp();

    const disableRes = await request(app)
      .patch(`/api/users/${userId}/status`)
      .set(auth(adminToken))
      .send({ status: false });
    expect(disableRes.status).toBe(200);

    const profileAfter = await request(app)
      .get('/api/auth/profile')
      .set(auth(token));
    expect(profileAfter.status).toBe(401);

    const refreshAfter = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken });
    expect(refreshAfter.status).toBe(401);

    const enableRes = await request(app)
      .patch(`/api/users/${userId}/status`)
      .set(auth(adminToken))
      .send({ status: true });
    expect(enableRes.status).toBe(200);
  });

  test('角色权限回收后旧 Access Token 立即失去权限（实时权限）', async () => {
    if (!permissionDashboardViewId || !permissionDashboardId) {
      return;
    }
    const { token } = await loginTemp();

    const before = await request(app)
      .get('/api/dashboard/overview')
      .set(auth(token));
    expect(before.status).toBe(200);

    // 把 dashboard:view 替换为 dashboard 菜单权限，回收查看权限
    const assignRes = await request(app)
      .put(`/api/roles/${roleId}/permissions`)
      .set(auth(adminToken))
      .send({ permissionIds: [permissionDashboardId] });
    expect(assignRes.status).toBe(200);

    const after = await request(app)
      .get('/api/dashboard/overview')
      .set(auth(token));
    expect(after.status).toBe(403);
  });

  test('缺少 tokenType 或算法非 HS256 的令牌被拒绝', async () => {
    const payload = { userId, username, jti: 'legacy-jti', pwdv: 'x' };
    const legacyToken = jsonwebtoken.sign(payload, config.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: '1h',
    });
    const legacyRes = await request(app)
      .get('/api/auth/profile')
      .set(auth(legacyToken));
    expect(legacyRes.status).toBe(401);

    const hs384Token = jsonwebtoken.sign(
      { ...payload, tokenType: 'access' },
      config.jwtSecret,
      { algorithm: 'HS384', expiresIn: '1h' },
    );
    const hs384Res = await request(app)
      .get('/api/auth/profile')
      .set(auth(hs384Token));
    expect(hs384Res.status).toBe(401);
  });

  test('非法 X-Request-Id 不会被原样回显', async () => {
    const invalidId = 'bad id!';
    const res = await request(app)
      .get('/api/health')
      .set('X-Request-Id', invalidId);
    expect(res.headers['x-request-id']).not.toBe(invalidId);
    expect(res.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const validId = 'req-safe_123';
    const validRes = await request(app)
      .get('/api/health')
      .set('X-Request-Id', validId);
    expect(validRes.headers['x-request-id']).toBe(validId);
  });
});
