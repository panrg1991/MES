<?php
/**
 * MES 系统 - 认证接口
 */

class AuthController
{
    /**
     * POST /api/auth/login
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function login($params)
    {
        $body = Http::body();
        Validate::run($body, array(
            'username' => 'required|string|min:2|max:50',
            'password' => 'required|string|min:6|max:100',
        ));

        $ipKey = 'login:' . Http::clientIp();
        if (!RateLimit::allow($ipKey, 20, 900, false)) {
            Http::fail('登录尝试过于频繁，请稍后再试', 429);
        }

        try {
            $result = Auth::login(trim((string) $body['username']), (string) $body['password']);
        } catch (HttpException $error) {
            RateLimit::hit($ipKey, 900);
            throw $error;
        }

        Http::ok($result, '登录成功');
    }

    /**
     * POST /api/auth/refresh
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function refresh($params)
    {
        $body = Http::body();
        Validate::run($body, array('refreshToken' => 'required|string'));

        // 刷新接口限流：60 次 / 15 分钟 / IP（防止高频刷令牌拖垮数据库）
        if (!RateLimit::allow('refresh:' . Http::clientIp(), 60, 900)) {
            Http::fail('令牌刷新过于频繁，请稍后再试', 429);
        }

        $decoded = Auth::tokenPayload((string) $body['refreshToken'], 'refresh');
        if ($decoded === null || empty($decoded['userId'])) {
            throw new HttpException('刷新令牌已过期或无效', 401);
        }
        if (empty($decoded['jti']) || !is_string($decoded['jti'])) {
            throw new HttpException('刷新令牌已过期或无效', 401);
        }
        if (TokenDenylist::has($decoded['jti'])) {
            throw new HttpException('刷新令牌已失效，请重新登录', 401);
        }

        $user = Auth::findUser((int) $decoded['userId']);
        if ($user === null || !$user['status']) {
            throw new HttpException('用户不存在或已停用', 401);
        }

        // 密码版本校验：修改/重置密码后，旧 Refresh Token 立即失效
        $tokenPwdv = isset($decoded['pwdv']) && is_string($decoded['pwdv']) ? $decoded['pwdv'] : '';
        $currentPwdv = Jwt::passwordVersion((string) $user['passwordHash']);
        if ($tokenPwdv === '' || $currentPwdv === '' || !hash_equals($currentPwdv, $tokenPwdv)) {
            throw new HttpException('密码已变更，请重新登录', 401);
        }

        $permissions = Auth::permissionsFor((int) $user['id']);
        $token = Jwt::accessToken($user, $permissions);
        $newRefreshToken = Jwt::refreshToken($user);

        // 旋转 Refresh Token：旧 Refresh Token 立即加入吊销名单
        TokenDenylist::add((string) $decoded['jti'], (int) $decoded['exp']);

        Http::ok(array('token' => $token, 'refreshToken' => $newRefreshToken), '令牌刷新成功');
    }

    /**
     * POST /api/auth/logout
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function logout($params)
    {
        // 登出限流：30 次 / 15 分钟 / IP
        if (!RateLimit::allow('logout:' . Http::clientIp(), 30, 900)) {
            Http::fail('操作过于频繁，请稍后再试', 429);
        }

        // 携带有效的 Access Token 时加入吊销名单，使其在剩余有效期内立即失效
        $token = Auth::bearerToken();
        $revoked = $token !== '' ? Auth::revoke($token) : false;
        if ($revoked) {
            $payload = Auth::tokenPayload($token, 'access');
            Http::log('logout', array(
                'userId' => is_array($payload) && isset($payload['userId']) ? (int) $payload['userId'] : 0,
                'username' => is_array($payload) && isset($payload['username'])
                    ? (string) $payload['username'] : '',
            ));
        }

        // 可选：前端同时提交 Refresh Token，一并吊销，避免登出后仍可刷新令牌
        $body = Http::body();
        if (isset($body['refreshToken']) && is_string($body['refreshToken'])) {
            Auth::revokeRefresh((string) $body['refreshToken']);
        }

        Http::ok(null, '已退出登录');
    }

    /**
     * GET /api/auth/profile
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function profile($params)
    {
        $current = Auth::user();
        $user = Auth::findUser((int) $current['userId']);
        if ($user === null) {
            throw new HttpException('用户不存在', 404);
        }
        unset($user['passwordHash']);

        Http::ok(array(
            'user' => $user,
            'roles' => Auth::rolesFor((int) $user['id']),
            'permissions' => Auth::permissionsFor((int) $user['id']),
        ), '获取用户信息成功');
    }

    /**
     * POST /api/auth/change-password
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function changePassword($params)
    {
        $body = Http::body();
        Validate::run($body, array(
            'oldPassword' => 'required|string',
            'newPassword' => 'required|string|min:6|max:100',
            'confirmPassword' => 'required|string',
        ));
        if ((string) $body['newPassword'] !== (string) $body['confirmPassword']) {
            throw new HttpException('参数校验失败', 400, array(
                array('field' => 'confirmPassword', 'message' => '两次输入的密码不一致'),
            ));
        }

        $current = Auth::user();
        $user = Auth::findUser((int) $current['userId']);
        if ($user === null) {
            throw new HttpException('用户不存在', 404);
        }
        if (!password_verify((string) $body['oldPassword'], $user['passwordHash'])) {
            throw new HttpException('旧密码错误', 400);
        }
        if ((string) $body['oldPassword'] === (string) $body['newPassword']) {
            throw new HttpException('新密码不能与旧密码相同', 400);
        }

        Db::update(
            'users',
            array(
                'passwordHash' => Auth::hashPassword((string) $body['newPassword']),
                'updatedAt' => Db::nowParam(),
            ),
            'id = ?',
            array((int) $user['id'])
        );

        Http::log('password_changed', array('userId' => (int) $user['id']));
        Http::ok(null, '密码修改成功，请重新登录');
    }
}
