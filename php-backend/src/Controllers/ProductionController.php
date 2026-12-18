<?php
/**
 * MES 系统 - 生产管理接口（工单 / 状态流转 / 报工）
 */

class ProductionController
{
    /** @var array<string,array<int,string>> 工单状态机（与 Node 后端保持一致） */
    private static $transitions = array(
        'pending' => array('dispatched', 'in_progress', 'closed'),
        'dispatched' => array('in_progress', 'closed'),
        'in_progress' => array('paused', 'inspecting', 'completed', 'closed'),
        'paused' => array('in_progress', 'closed'),
        'inspecting' => array('completed', 'in_progress', 'quarantined', 'closed'),
        'quarantined' => array('in_progress', 'inspecting', 'closed'),
        'completed' => array('closed'),
        'closed' => array(),
    );

    /**
     * 校验任务派工信息（班组 · 工位 · 设备）
     * @param array<string,mixed> $existing 现有工单
     * @param array<string,mixed> $body 请求体
     * @return array<string,mixed> { team, workstation, equipmentId }
     */
    private static function resolveDispatch($existing, $body)
    {
        $team = array_key_exists('team', $body) && $body['team'] !== null
            ? trim((string) $body['team'])
            : trim((string) $existing['team']);
        $workstation = array_key_exists('workstation', $body) && $body['workstation'] !== null
            ? trim((string) $body['workstation'])
            : trim((string) $existing['workstation']);
        $rawEquipment = array_key_exists('equipmentId', $body)
            ? $body['equipmentId']
            : $existing['equipmentId'];
        $equipmentId = ($rawEquipment === null || $rawEquipment === '' || $rawEquipment === false)
            ? null
            : (int) $rawEquipment;

        if ($team === '') {
            throw new HttpException('请填写派工班组', 400);
        }
        if ($workstation === '') {
            throw new HttpException('请填写派工工位', 400);
        }
        if ($equipmentId === null || $equipmentId <= 0) {
            throw new HttpException('请选择派工设备', 400);
        }
        $equipment = Db::one(
            'SELECT id, code, name, status FROM equipment WHERE id = ?',
            array($equipmentId)
        );
        if ($equipment === null) {
            throw new HttpException('派工设备不存在', 404);
        }
        if ($equipment['status'] === 'fault' || $equipment['status'] === 'stopped') {
            throw new HttpException(
                '设备「' . $equipment['name'] . '」当前'
                . ($equipment['status'] === 'fault' ? '故障' : '停机') . '，无法派工',
                400
            );
        }
        return array('team' => $team, 'workstation' => $workstation, 'equipmentId' => $equipmentId);
    }

    /**
     * 开工准备检查（物料 · 工艺 · 设备状态）
     * @param array<string,mixed> $order 工单
     * @param int|null $equipmentId 派工设备 ID
     * @return array<string,mixed> { ok, errors, warnings }
     */
    private static function evaluateStartReadiness($order, $equipmentId)
    {
        $errors = array();
        $warnings = array();

        $bom = Db::one(
            'SELECT id FROM boms WHERE productCode = ? AND status = 1 ORDER BY id DESC LIMIT 1',
            array($order['productCode'])
        );
        if ($bom === null) {
            $anyBom = Db::one(
                'SELECT id FROM boms WHERE productCode = ? LIMIT 1',
                array($order['productCode'])
            );
            if ($anyBom !== null) {
                $errors[] = '工艺/BOM 未启用：产品「' . $order['productCode'] . '」的 BOM 均为停用状态';
            } else {
                $warnings[] = '未配置 BOM，跳过物料库存校验';
            }
        } else {
            $items = Db::all(
                'SELECT bi.quantity AS bomQty, m.id AS materialId, m.name AS materialName,'
                . ' COALESCE(i.quantity, 0) AS available'
                . ' FROM bom_items bi JOIN materials m ON m.id = bi.materialId'
                . ' LEFT JOIN inventory i ON i.materialId = m.id'
                . ' WHERE bi.bomId = ?',
                array((int) $bom['id'])
            );
            foreach ($items as $item) {
                $required = (float) $item['bomQty'] * (int) $order['quantity'];
                $available = (float) $item['available'];
                if ($available < $required) {
                    $errors[] = '物料「' . ($item['materialName'] ?: $item['materialId'])
                        . '」库存不足：需求 ' . (0 + $required) . '，可用 ' . (0 + $available);
                }
            }
        }

        if ($equipmentId !== null) {
            $equipment = Db::one(
                'SELECT id, name, status FROM equipment WHERE id = ?',
                array((int) $equipmentId)
            );
            if ($equipment === null) {
                $errors[] = '派工设备不存在';
            } elseif ($equipment['status'] === 'fault' || $equipment['status'] === 'stopped') {
                $errors[] = '设备「' . $equipment['name'] . '」当前'
                    . ($equipment['status'] === 'fault' ? '故障' : '停机') . '，无法开工';
            }
        } else {
            $warnings[] = '未指定派工设备';
        }

        return array('ok' => count($errors) === 0, 'errors' => $errors, 'warnings' => $warnings);
    }

    /**
     * 校验检验确认结果是否允许完工
     * @param int $workOrderId 工单 ID
     * @return void
     */
    private static function assertQualityConfirmed($workOrderId)
    {
        $latest = Db::one(
            'SELECT result FROM quality_inspections WHERE workOrderId = ?'
            . ' ORDER BY inspectionTime DESC, id DESC LIMIT 1',
            array($workOrderId)
        );
        if ($latest === null) {
            throw new HttpException('尚无检验确认记录，请先完成检验确认后再合格完工', 400);
        }
        if (in_array($latest['result'], array('pass', 'concession'), true)) {
            return;
        }
        $concession = Db::one(
            'SELECT id FROM defect_records WHERE workOrderId = ? AND handlingMethod = ? LIMIT 1',
            array($workOrderId, 'concession')
        );
        if ($latest['result'] === 'fail' && $concession !== null) {
            return;
        }
        throw new HttpException(
            '最新检验结果为不合格，需完成隔离评审（返工并重新检验，或办理让步接收/报废）后再确认完工',
            400
        );
    }

    /**
     * 计算进度百分比
     * @param int $completed 完成数量
     * @param int $quantity 计划数量
     * @return float
     */
    private static function progress($completed, $quantity)
    {
        return $quantity > 0 ? round($completed / $quantity * 1000) / 10 : 0;
    }

    /**
     * 读取工单操作员信息
     * @param int|null $operatorId 操作员 ID
     * @return array<string,mixed>|null
     */
    private static function operator($operatorId)
    {
        if ($operatorId === null) {
            return null;
        }
        $row = Db::one(
            'SELECT id, name, department FROM users WHERE id = ?',
            array((int) $operatorId)
        );
        if ($row === null) {
            return null;
        }
        return array(
            'id' => (int) $row['id'],
            'name' => $row['name'],
            'department' => $row['department'],
        );
    }

    /**
     * 工单行 → 输出结构（含车间）
     * @param array<string,mixed> $row 工单行（含 workshopName/workshopCode 别名）
     * @param bool $withProgress 是否计算进度
     * @return array<string,mixed>
     */
    private static function formatOrder($row, $withProgress = true)
    {
        $workshop = null;
        if (isset($row['workshopName']) && $row['workshopName'] !== null) {
            $workshop = array(
                'id' => (int) $row['workshopId'],
                'name' => $row['workshopName'],
                'code' => $row['workshopCode'],
            );
        }
        $equipment = null;
        if (isset($row['equipmentCode']) && $row['equipmentCode'] !== null) {
            $equipment = array(
                'id' => (int) $row['equipmentId'],
                'code' => $row['equipmentCode'],
                'name' => $row['equipmentName'],
                'status' => $row['equipmentStatus'],
            );
        }
        unset(
            $row['workshopName'],
            $row['workshopCode'],
            $row['equipmentCode'],
            $row['equipmentName'],
            $row['equipmentStatus']
        );

        $row['id'] = (int) $row['id'];
        $row['quantity'] = (int) $row['quantity'];
        $row['completedQty'] = (int) $row['completedQty'];
        $row['defectQty'] = (int) $row['defectQty'];
        $row['scrapQty'] = isset($row['scrapQty']) ? (int) $row['scrapQty'] : 0;
        $row['reworkCount'] = isset($row['reworkCount']) ? (int) $row['reworkCount'] : 0;
        $row['workshopId'] = $row['workshopId'] === null ? null : (int) $row['workshopId'];
        $row['equipmentId'] = isset($row['equipmentId']) && $row['equipmentId'] !== null
            ? (int) $row['equipmentId'] : null;
        if (!isset($row['team']) || $row['team'] === null) {
            $row['team'] = '';
        }
        if (!isset($row['workstation']) || $row['workstation'] === null) {
            $row['workstation'] = '';
        }
        $row['workshop'] = $workshop;
        $row['equipment'] = $equipment;
        if ($withProgress) {
            $row['progress'] = self::progress($row['completedQty'], $row['quantity']);
        } else {
            unset($row['workshop']);
        }
        return $row;
    }

    /**
     * 生成工单号 WO-YYYYMMDD-XXX（取当天最大序号 +1）
     * @return string
     */
    private static function generateOrderNo()
    {
        $prefix = 'WO-' . date('Ymd') . '-';
        list($start, $end) = Db::todayRange();
        $rows = Db::all(
            'SELECT orderNo FROM work_orders WHERE createdAt >= ? AND createdAt < ?',
            array($start, $end)
        );
        $max = 0;
        foreach ($rows as $row) {
            if (strpos($row['orderNo'], $prefix) !== 0) {
                continue;
            }
            $seq = (int) substr($row['orderNo'], strlen($prefix));
            if ($seq > $max) {
                $max = $seq;
            }
        }
        return $prefix . str_pad((string) ($max + 1), 3, '0', STR_PAD_LEFT);
    }

    /**
     * GET /api/production
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function index($params)
    {
        list($page, $pageSize) = Http::pagination();
        $keyword = Http::query('keyword');
        $status = Http::query('status');
        $priority = Http::query('priority');
        Validate::queryEnum('status', array(
            'pending', 'dispatched', 'in_progress', 'inspecting',
            'quarantined', 'paused', 'completed', 'closed',
        ));
        Validate::queryEnum('priority', array('low', 'medium', 'high', 'urgent'));

        $where = array();
        $bind = array();
        if ($keyword !== null && $keyword !== '') {
            $where[] = '(wo.orderNo LIKE ? OR wo.productName LIKE ? OR wo.productCode LIKE ?)';
            $like = '%' . $keyword . '%';
            $bind[] = $like;
            $bind[] = $like;
            $bind[] = $like;
        }
        if ($status !== null) {
            $where[] = 'wo.status = ?';
            $bind[] = $status;
        }
        if ($priority !== null) {
            $where[] = 'wo.priority = ?';
            $bind[] = $priority;
        }
        $whereSql = count($where) > 0 ? ' WHERE ' . implode(' AND ', $where) : '';

        $total = (int) Db::val('SELECT COUNT(*) FROM work_orders wo' . $whereSql, $bind);
        $rows = Db::all(
            'SELECT wo.*, w.name AS workshopName, w.code AS workshopCode,'
            . ' e.code AS equipmentCode, e.name AS equipmentName, e.status AS equipmentStatus'
            . ' FROM work_orders wo LEFT JOIN workshops w ON w.id = wo.workshopId'
            . ' LEFT JOIN equipment e ON e.id = wo.equipmentId'
            . $whereSql . ' ORDER BY wo.createdAt DESC LIMIT ' . $pageSize
            . ' OFFSET ' . (($page - 1) * $pageSize),
            $bind,
            'work_orders'
        );

        $list = array();
        foreach ($rows as $row) {
            $list[] = self::formatOrder($row, true);
        }
        Http::paginated($list, $total, $page, $pageSize, '查询工单列表成功');
    }

    /**
     * GET /api/production/:id
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function show($params)
    {
        $id = (int) $params['id'];
        $row = Db::one(
            'SELECT wo.*, w.name AS workshopName, w.code AS workshopCode,'
            . ' e.code AS equipmentCode, e.name AS equipmentName, e.status AS equipmentStatus'
            . ' FROM work_orders wo LEFT JOIN workshops w ON w.id = wo.workshopId'
            . ' LEFT JOIN equipment e ON e.id = wo.equipmentId'
            . ' WHERE wo.id = ?',
            array($id),
            'work_orders'
        );
        if ($row === null) {
            throw new HttpException('工单不存在', 404);
        }
        $order = self::formatOrder($row, true);

        $reports = Db::all(
            'SELECT id, workOrderId, completedQty, defectQty, operatorId, reportTime, remark, requestId'
            . ' FROM production_reports WHERE workOrderId = ? ORDER BY reportTime DESC',
            array($id),
            'production_reports'
        );
        foreach ($reports as $index => $report) {
            $reports[$index]['id'] = (int) $report['id'];
            $reports[$index]['workOrderId'] = (int) $report['workOrderId'];
            $reports[$index]['completedQty'] = (int) $report['completedQty'];
            $reports[$index]['defectQty'] = (int) $report['defectQty'];
            $reports[$index]['operatorId'] = $report['operatorId'] === null ? null : (int) $report['operatorId'];
            $reports[$index]['operator'] = self::operator($reports[$index]['operatorId']);
        }

        $logs = Db::all(
            'SELECT id, workOrderId, fromStatus, toStatus, operatorId, changedAt, remark'
            . ' FROM work_order_status_logs WHERE workOrderId = ? ORDER BY changedAt DESC',
            array($id),
            'work_order_status_logs'
        );
        foreach ($logs as $index => $log) {
            $logs[$index]['id'] = (int) $log['id'];
            $logs[$index]['workOrderId'] = (int) $log['workOrderId'];
            $logs[$index]['operatorId'] = $log['operatorId'] === null ? null : (int) $log['operatorId'];
            $logs[$index]['operator'] = self::operator($logs[$index]['operatorId']);
        }

        $order['reports'] = $reports;
        $order['statusLogs'] = $logs;
        Http::ok($order, '查询工单详情成功');
    }

    /**
     * POST /api/production
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function store($params)
    {
        $body = Http::body();
        Validate::run($body, array(
            'productName' => 'required|string|min:1|max:200',
            'productCode' => 'required|string|min:1|max:100',
            'quantity' => 'required|int|positive',
            'priority' => 'in:low,medium,high,urgent',
            'remark' => 'string|max:500',
        ));

        $now = Db::nowParam();
        $payload = array(
            'productName' => $body['productName'],
            'productCode' => $body['productCode'],
            'quantity' => (int) $body['quantity'],
            'completedQty' => 0,
            'defectQty' => 0,
            'scrapQty' => 0,
            'reworkCount' => 0,
            'status' => 'pending',
            'workshopId' => !empty($body['workshopId']) ? (int) $body['workshopId'] : null,
            'team' => '',
            'workstation' => '',
            'equipmentId' => null,
            'preparedAt' => null,
            'priority' => isset($body['priority']) && $body['priority'] !== ''
                ? $body['priority'] : 'medium',
            'planStart' => isset($body['planStart']) ? Db::dateParam($body['planStart']) : null,
            'planEnd' => isset($body['planEnd']) ? Db::dateParam($body['planEnd']) : null,
            'actualStart' => null,
            'actualEnd' => null,
            'remark' => isset($body['remark']) ? (string) $body['remark'] : '',
            'createdAt' => $now,
            'updatedAt' => $now,
        );

        $lastError = null;
        for ($attempt = 0; $attempt < 3; $attempt++) {
            $orderNo = self::generateOrderNo();
            try {
                $data = $payload;
                $data['orderNo'] = $orderNo;
                $id = Db::insert('work_orders', $data);
                $created = Db::one('SELECT * FROM work_orders WHERE id = ?', array($id), 'work_orders');
                Http::created($created, '创建工单成功');
            } catch (PDOException $error) {
                $lastError = $error;
                if ($error->getCode() !== '23000') {
                    throw $error;
                }
            }
        }

        throw new HttpException('工单编号生成冲突，请稍后重试', 409);
    }

    /**
     * PUT /api/production/:id
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function update($params)
    {
        $id = (int) $params['id'];
        $body = Http::body();
        Validate::run($body, array(
            'productName' => 'string|min:1|max:200',
            'productCode' => 'string|min:1|max:100',
            'quantity' => 'int|positive',
            'priority' => 'in:low,medium,high,urgent',
            'remark' => 'string|max:500',
        ));

        $result = Db::tx(function () use ($id, $body) {
            $existing = Db::one('SELECT * FROM work_orders WHERE id = ?', array($id));
            if ($existing === null) {
                throw new HttpException('工单不存在', 404);
            }
            if ($existing['status'] === 'closed') {
                throw new HttpException('已关闭的工单不允许编辑', 400);
            }
            if (array_key_exists('quantity', $body) && $body['quantity'] !== null) {
                $reported = (int) $existing['completedQty'] + (int) $existing['defectQty'];
                if ((int) $body['quantity'] < $reported) {
                    throw new HttpException(
                        '计划数量不能小于已报数量（已完成 ' . (int) $existing['completedQty']
                        . ' + 不良 ' . (int) $existing['defectQty'] . ' = ' . $reported . '）',
                        400
                    );
                }
            }

            $data = array('updatedAt' => Db::nowParam());
            $fields = array('productName', 'productCode', 'priority', 'remark');
            foreach ($fields as $field) {
                if (array_key_exists($field, $body)) {
                    $data[$field] = $body[$field];
                }
            }
            if (array_key_exists('quantity', $body)) {
                $data['quantity'] = (int) $body['quantity'];
            }
            if (array_key_exists('workshopId', $body)) {
                $data['workshopId'] = $body['workshopId'] === null ? null : (int) $body['workshopId'];
            }
            if (array_key_exists('planStart', $body)) {
                $data['planStart'] = Db::dateParam($body['planStart']);
            }
            if (array_key_exists('planEnd', $body)) {
                $data['planEnd'] = Db::dateParam($body['planEnd']);
            }

            Db::update('work_orders', $data, 'id = ?', array($id));
            return Db::one('SELECT * FROM work_orders WHERE id = ?', array($id), 'work_orders');
        });

        Http::ok($result, '更新工单成功');
    }

    /**
     * DELETE /api/production/:id
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function destroy($params)
    {
        $id = (int) $params['id'];
        $exists = Db::val('SELECT COUNT(*) FROM work_orders WHERE id = ?', array($id));
        if ((int) $exists === 0) {
            throw new HttpException('工单不存在', 404);
        }
        Db::exec('DELETE FROM work_orders WHERE id = ?', array($id));
        Http::ok(null, '删除工单成功');
    }

    /**
     * PATCH /api/production/:id/status
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function transition($params)
    {
        $id = (int) $params['id'];
        $body = Http::body();
        Validate::run($body, array(
            'toStatus' => 'required|in:pending,dispatched,in_progress,inspecting,quarantined,paused,completed,closed',
            'remark' => 'string|max:500',
            'team' => 'string|max:100',
            'workstation' => 'string|max:100',
            'equipmentId' => 'int',
        ));

        $current = Auth::user();
        $operatorId = (int) $current['userId'];
        $toStatus = (string) $body['toStatus'];
        $remark = isset($body['remark']) ? (string) $body['remark'] : '';

        $order = Db::tx(function () use ($id, $toStatus, $remark, $operatorId, $body) {
            $existing = Db::one('SELECT * FROM work_orders WHERE id = ?', array($id));
            if ($existing === null) {
                throw new HttpException('工单不存在', 404);
            }
            $fromStatus = $existing['status'];
            $allowed = isset(self::$transitions[$fromStatus]) ? self::$transitions[$fromStatus] : array();
            if (!in_array($toStatus, $allowed, true)) {
                throw new HttpException(
                    '不允许从状态「' . $fromStatus . '」流转到「' . $toStatus . '」',
                    400
                );
            }

            $now = Db::nowParam();
            $data = array('status' => $toStatus, 'updatedAt' => $now);
            $logRemark = $remark;

            // 任务派工：校验并写入班组 / 工位 / 设备
            if ($toStatus === 'dispatched') {
                $dispatch = self::resolveDispatch($existing, $body);
                $data['team'] = $dispatch['team'];
                $data['workstation'] = $dispatch['workstation'];
                $data['equipmentId'] = $dispatch['equipmentId'];
            }

            // 开工准备 / 返工回工序执行
            if ($toStatus === 'in_progress') {
                $firstStart = $fromStatus === 'pending' || $fromStatus === 'dispatched';
                if ($firstStart) {
                    $equipmentId = $existing['equipmentId'] === null
                        ? null : (int) $existing['equipmentId'];
                    $readiness = self::evaluateStartReadiness($existing, $equipmentId);
                    if (!$readiness['ok']) {
                        throw new HttpException(
                            '开工准备检查未通过：' . implode('；', $readiness['errors']),
                            400
                        );
                    }
                    $data['preparedAt'] = $now;
                    if (empty($existing['actualStart'])) {
                        $data['actualStart'] = $now;
                    }
                    $parts = array('开工准备检查通过（物料/工艺/设备）');
                    if (count($readiness['warnings']) > 0) {
                        $parts[] = '提示：' . implode('；', $readiness['warnings']);
                    }
                    if ($remark !== '') {
                        $parts[] = $remark;
                    }
                    $logRemark = implode('；', $parts);
                } elseif ($fromStatus === 'inspecting' || $fromStatus === 'quarantined') {
                    $data['reworkCount'] = (int) $existing['reworkCount'] + 1;
                    $logRemark = '批准返工，退回工序执行' . ($remark !== '' ? '；' . $remark : '');
                } elseif (empty($existing['actualStart'])) {
                    $data['actualStart'] = $now;
                }
            }

            if ($toStatus === 'inspecting' && $logRemark === '') {
                $logRemark = '提交检验确认';
            }

            if ($toStatus === 'completed') {
                self::assertQualityConfirmed($id);
                $data['actualEnd'] = $now;
            }

            if ($toStatus === 'closed' && $fromStatus === 'quarantined' && $logRemark === '') {
                $logRemark = '隔离评审决定报废/关闭工单';
            }

            $affected = Db::update(
                'work_orders',
                $data,
                'id = ? AND status = ?',
                array($id, $fromStatus)
            );
            if ($affected === 0) {
                throw new HttpException('工单状态已被其他操作修改，请刷新后重试', 409);
            }

            Db::insert('work_order_status_logs', array(
                'workOrderId' => $id,
                'fromStatus' => $fromStatus,
                'toStatus' => $toStatus,
                'operatorId' => $operatorId,
                'changedAt' => $now,
                'remark' => $logRemark,
            ));

            return Db::one('SELECT * FROM work_orders WHERE id = ?', array($id), 'work_orders');
        });

        Http::ok($order, '状态流转成功');
    }

    /**
     * POST /api/production/:id/reports
     * @param array<string,mixed> $params 路径参数
     * @return void
     */
    public static function createReport($params)
    {
        $workOrderId = (int) $params['id'];
        $body = Http::body();
        Validate::run($body, array(
            'completedQty' => 'required|int|min:0',
            'defectQty' => 'int|min:0',
            'remark' => 'string|max:500',
            'requestId' => 'string|min:8|max:64',
        ));

        $completedQty = (int) $body['completedQty'];
        $defectQty = isset($body['defectQty']) ? (int) $body['defectQty'] : 0;
        $remark = isset($body['remark']) ? (string) $body['remark'] : '';
        $requestId = isset($body['requestId']) && $body['requestId'] !== ''
            ? (string) $body['requestId'] : null;
        $current = Auth::user();
        $operatorId = (int) $current['userId'];

        try {
            $report = Db::tx(function () use (
                $workOrderId,
                $completedQty,
                $defectQty,
                $operatorId,
                $remark,
                $requestId
            ) {
                // ① 幂等：同一 requestId 重试直接返回已有记录
                if ($requestId !== null) {
                    $existed = Db::one(
                        'SELECT * FROM production_reports WHERE requestId = ?',
                        array($requestId),
                        'production_reports'
                    );
                    if ($existed !== null) {
                        if ((int) $existed['workOrderId'] !== $workOrderId) {
                            throw new HttpException('requestId 已被其他工单使用，请重新提交', 409);
                        }
                        $existed['operator'] = self::operator(
                            $existed['operatorId'] === null ? null : (int) $existed['operatorId']
                        );
                        return $existed;
                    }
                }

                $order = Db::one('SELECT * FROM work_orders WHERE id = ?', array($workOrderId));
                if ($order === null) {
                    throw new HttpException('工单不存在', 404);
                }
                if ($order['status'] !== 'in_progress') {
                    throw new HttpException('只有进行中的工单可以报工', 400);
                }

                $totalQty = $completedQty + $defectQty;
                if ($totalQty <= 0) {
                    throw new HttpException('完成数量与不良数量不能同时为 0', 400);
                }
                $reported = (int) $order['completedQty'] + (int) $order['defectQty'];
                $remaining = (int) $order['quantity'] - $reported;
                if ($totalQty > $remaining) {
                    throw new HttpException(
                        '报工数量超出剩余可报数量：本次 ' . $totalQty . '，剩余 '
                        . ($remaining > 0 ? $remaining : 0) . '（计划 ' . (int) $order['quantity']
                        . '，已报 ' . $reported . '）',
                        400
                    );
                }

                $now = Db::nowParam();
                $updated = Db::exec(
                    'UPDATE work_orders SET completedQty = completedQty + ?,'
                    . ' defectQty = defectQty + ?, updatedAt = ? WHERE id = ? AND status = ?',
                    array($completedQty, $defectQty, $now, $workOrderId, 'in_progress')
                );
                if ($updated === 0) {
                    throw new HttpException('工单状态已变更，报工失败，请刷新后重试', 409);
                }

                $id = Db::insert('production_reports', array(
                    'workOrderId' => $workOrderId,
                    'completedQty' => $completedQty,
                    'defectQty' => $defectQty,
                    'operatorId' => $operatorId,
                    'reportTime' => $now,
                    'remark' => $remark,
                    'requestId' => $requestId,
                ));

                // 报工不良数量自动登记不良品记录（待隔离与评审）
                if ($defectQty > 0) {
                    Db::insert('defect_records', array(
                        'workOrderId' => $workOrderId,
                        'equipmentId' => $order['equipmentId'] === null
                            ? null : (int) $order['equipmentId'],
                        'defectType' => '报工不良',
                        'defectReason' => $remark !== '' ? $remark : '生产报工登记的不良品',
                        'quantity' => $defectQty,
                        'handlingMethod' => null,
                        'handledBy' => null,
                        'handledAt' => null,
                        'remark' => $remark,
                        'createdAt' => $now,
                        'updatedAt' => $now,
                    ));
                }

                $created = Db::one(
                    'SELECT * FROM production_reports WHERE id = ?',
                    array($id),
                    'production_reports'
                );
                $created['operator'] = self::operator($operatorId);
                return $created;
            });
        } catch (PDOException $error) {
            if ($error->getCode() === '23000' && $requestId !== null) {
                $existed = Db::one(
                    'SELECT * FROM production_reports WHERE requestId = ?',
                    array($requestId),
                    'production_reports'
                );
                if ($existed !== null && (int) $existed['workOrderId'] === $workOrderId) {
                    $existed['operator'] = self::operator(
                        $existed['operatorId'] === null ? null : (int) $existed['operatorId']
                    );
                    Http::created($existed, '报工成功');
                }
            }
            throw $error;
        }

        Http::created($report, '报工成功');
    }
}
