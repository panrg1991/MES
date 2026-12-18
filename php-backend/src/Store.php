<?php
/**
 * MES 系统 - 文件状态存储（限流 / 登录锁定）
 * 说明：单机部署下以文件 + flock 实现跨进程共享；多实例部署请改用 Redis。
 */

class Store
{
    /** 限流计数键上限 */
    const MAX_RATE_KEYS = 5000;

    /** 登录失败账号键上限 */
    const MAX_LOGIN_KEYS = 2000;

    /** 登录失败统计窗口（秒，与 Auth::FAILURE_WINDOW 保持一致） */
    const LOGIN_FAILURE_WINDOW = 900;

    /**
     * 对状态文件做一次原子读改写
     * @param callable $callback 形如 function (array &$data) { ... return $result; }
     * @return mixed
     */
    public static function mutate($callback)
    {
        $dir = Config::$baseDir . '/runtime';
        if (!is_dir($dir)) {
            @mkdir($dir, 0750, true);
        }
        $file = $dir . '/state.json';
        $handle = @fopen($file, 'c+');
        if ($handle === false) {
            return null;
        }
        flock($handle, LOCK_EX);
        $raw = stream_get_contents($handle);
        $data = json_decode((string) $raw, true);
        if (!is_array($data)) {
            $data = array();
        }
        self::prune($data);
        $result = call_user_func_array($callback, array(&$data));
        rewind($handle);
        ftruncate($handle, 0);
        fwrite($handle, json_encode($data));
        fflush($handle);
        flock($handle, LOCK_UN);
        fclose($handle);
        return $result;
    }

    /**
     * 清理过期状态并限制键数量，防止长期运行/大量随机 IP、用户名导致 state.json 无限增长
     * @param array<string,mixed> $data 状态数据
     * @return void
     */
    private static function prune(&$data)
    {
        $now = time();

        if (isset($data['rate']) && is_array($data['rate'])) {
            foreach ($data['rate'] as $key => $entry) {
                if (!is_array($entry) || !isset($entry['reset']) || (int) $entry['reset'] <= $now) {
                    unset($data['rate'][$key]);
                }
            }
            if (count($data['rate']) > self::MAX_RATE_KEYS) {
                uasort($data['rate'], function ($a, $b) {
                    return ((int) $a['reset']) <=> ((int) $b['reset']);
                });
                $data['rate'] = array_slice(
                    $data['rate'],
                    -self::MAX_RATE_KEYS,
                    null,
                    true
                );
            }
        }

        if (isset($data['login']) && is_array($data['login'])) {
            foreach ($data['login'] as $key => $state) {
                if (!is_array($state)) {
                    unset($data['login'][$key]);
                    continue;
                }
                $lockedUntil = isset($state['lockedUntil']) ? (int) $state['lockedUntil'] : 0;
                $firstAt = isset($state['firstAt']) ? (int) $state['firstAt'] : 0;
                if ($lockedUntil <= $now
                    && ($firstAt <= 0 || $now - $firstAt > self::LOGIN_FAILURE_WINDOW)) {
                    unset($data['login'][$key]);
                }
            }
            if (count($data['login']) > self::MAX_LOGIN_KEYS) {
                uasort($data['login'], function ($a, $b) {
                    $aTime = max(
                        isset($a['firstAt']) ? (int) $a['firstAt'] : 0,
                        isset($a['lockedUntil']) ? (int) $a['lockedUntil'] : 0
                    );
                    $bTime = max(
                        isset($b['firstAt']) ? (int) $b['firstAt'] : 0,
                        isset($b['lockedUntil']) ? (int) $b['lockedUntil'] : 0
                    );
                    return $aTime <=> $bTime;
                });
                $data['login'] = array_slice(
                    $data['login'],
                    -self::MAX_LOGIN_KEYS,
                    null,
                    true
                );
            }
        }
    }
}

class RateLimit
{
    /**
     * 是否允许本次请求（并可选自增）
     * @param string $key 计数键
     * @param int $max 窗口内上限
     * @param int $windowSeconds 窗口秒数
     * @param bool $increment 是否自增
     * @return bool
     */
    public static function allow($key, $max, $windowSeconds, $increment = true)
    {
        $now = time();
        return (bool) Store::mutate(function (&$data) use ($key, $max, $windowSeconds, $increment, $now) {
            $entry = isset($data['rate'][$key]) ? $data['rate'][$key] : null;
            if (!is_array($entry) || !isset($entry['reset']) || $entry['reset'] <= $now) {
                $entry = array('count' => 0, 'reset' => $now + $windowSeconds);
            }
            if ($entry['count'] >= $max) {
                $data['rate'][$key] = $entry;
                return false;
            }
            if ($increment) {
                $entry['count'] += 1;
            }
            $data['rate'][$key] = $entry;
            return true;
        });
    }

    /**
     * 记录一次失败
     * @param string $key 计数键
     * @param int $windowSeconds 窗口秒数
     * @return void
     */
    public static function hit($key, $windowSeconds)
    {
        $now = time();
        Store::mutate(function (&$data) use ($key, $windowSeconds, $now) {
            $entry = isset($data['rate'][$key]) ? $data['rate'][$key] : null;
            if (!is_array($entry) || !isset($entry['reset']) || $entry['reset'] <= $now) {
                $entry = array('count' => 0, 'reset' => $now + $windowSeconds);
            }
            $entry['count'] += 1;
            $data['rate'][$key] = $entry;
            return null;
        });
    }
}
