/* ============ 启动：解析 config.yaml 并加载地图 ============ */
/* configTextPromise 在 core.js 里已发起请求；此处等全部模块定义就绪后再消费。 */
configTextPromise
    .then(function (text) {
        if (text == null) throw new Error('config.yaml 读取失败');
        var cfg = parseYAML(text);
        parseMapView(cfg.map_center, cfg.map_zoom);
        applySpeedConfig(cfg.walk_speed, cfg.ride_speed);
        applyStationRadiusConfig(cfg.station_walk_max_m);
        // 用户网页设置优先于 config.yaml 默认值
        try {
            var saved = localStorage.getItem(STATION_WALK_MAX_KEY);
            if (saved != null) applyStationRadiusConfig(saved);
        } catch (e) { /* ignore */ }
        syncStationWalkInput();
        initKeys(cfg.amap_key, cfg.amap_code, cfg.mapbox_token);
    })
    .catch(function () {
        try {
            var saved0 = localStorage.getItem(STATION_WALK_MAX_KEY);
            if (saved0 != null) applyStationRadiusConfig(saved0);
        } catch (e) { /* ignore */ }
        syncStationWalkInput();
        initKeys('', '');
    });
