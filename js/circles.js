/* ============ 等时圈几何缓存（lz-string 压缩存 localStorage） ============
 * 结构 geomCache = { sig: { t: 存入毫秒时间戳, g: compressToUTF16(JSON) } }。
 * sig = 方式|时长|起点经纬度|速度|精确标志，任一变化即 miss 重查，不会读到过期几何。
 * 上限 80 条 LRU，不按时间过期：方案包里的几何是长期备份，超过 30 天也必须能直接恢复。
 * 无库（typeof LZString === 'undefined'）时读写均为 no-op。
 * 配额超限只 toast 警告一次/会话，不抛错、不影响主流程。 */
var geomCache = {};
var GEOM_CACHE_KEY = 'house_tool_circle_geom';
var GEOM_CACHE_MAX = 80;
var geomCacheWarned = false;
// 孔洞面积标注：只显示、不参与几何；按当前勾选（visible）的圈重建
var showHoleAreas = false;
var holeAreaLabels = [];

/* 算法指纹：把建圈函数源码与关键预算常量哈希进几何签名。只要代码改了（包括回退），
 * 签名就与缓存里的旧版本不一致，自动重算——不再依赖人工记得递增 TRANSIT_PRECISE_VER。
 * 曾经因为只改了复核名额、版本号没动，旧几何一直命中，新逻辑从未执行。 */
var _tpAlgoSig = null;
function tpAlgoSig() {
    if (_tpAlgoSig !== null) return _tpAlgoSig;
    var src = String(buildTransitPreciseRing) + '|' + String(tpMakeHeap) + '|' +
        String(tpSpeedFit) + '|' + String(tpSpeedWaitFor) + '|' + String(tpLineSpeedInfo) + '|' +
        String(tpSpeedInfoFromEntry) + '|' + String(tpSpeedHopSec) + '|' +
        String(tpLearnLineSpeed) + '|' + String(tpSpeedCacheMedian) + '|' +
        'speed-isolation-1|cache-isolation-1|' +
        String(tpSpeedDwellSec) + '|' + String(tpSpeedAdjSamples) + '|' +
        String(tpWeightedMedian) + '|' +
        String(tpEntryFitWait) + '|' + String(tpCityWaitPrior) + '|' +
        String(tpLineNorm) + '|' + String(tpNameLoose) + '|' +
        String(tpRailName) + '|' + String(tpRegionalName) + '|' + String(tpSpeedClass) + '|' +
        String(tpBusType) + '|' + String(tpBusName) + '|' + String(tpStripTailParens) + '|' +
        String(poiKind) + '|' + String(poiLineNames) + '|' + String(poiAddressText) + '|' +
        String(groupStationPois) + '|' + String(stationGroupKey) + '|' + String(stationDisplayName) + '|' +
        JSON.stringify(TP_NAMED_LINES) + '|' + JSON.stringify(TP_LINE_QUERY_ALIAS) + '|' +
        String(tpBusExpressLikely) + '|' +
        tpSpecialSig() + '|' +
        String(tpFilterLineVariants) + '|' + String(tpUcKey) + '|' + String(tpUcPhaseBlocked) + '|' +
        JSON.stringify(TP_SPEED_SPEC) + '|' + TP_SPEED_VER + '|' +
        TP_NAV_CAP_MAX + '|' + TP_NAV_REFINE_CAP + '|' + TP_NAV_CAL_MAX + '|' +
        TP_NAV_REFINE_PER_LINE + '|' + TP_LINE_BIAS_MIN + '|' + TP_LINE_BIAS_MAX + '|' +
        TP_MAX_NAV_LINES + '|' + TP_MAX_BUS_AREA + '|' + TP_BUS_AREA_RATIO + '|' + TP_BUS_AREA_RADIUS + '|' +
        TP_MAX_METRO_PROBE + '|' + TP_METRO_PROBE_MIN_M + '|' + TP_METRO_PROBE_NEAR_MIN_M + '|' +
        TP_METRO_PROBE_NEAR_MAX_M + '|' + TP_METRO_PROBE_NEAR_CAP + '|' + TP_METRO_PROBE_NEAR_MIN_RATIO + '|' +
        TP_METRO_PROBE_MID_MIN_M + '|' + TP_METRO_PROBE_MID_MAX_M + '|' + TP_METRO_PROBE_MID_CAP + '|' +
        TP_METRO_PROBE_MIN_RADIUS + '|' + TP_MAX_PROBE_LINES + '|' + TP_PROBE_SCREEN + '|' +
        TP_PROBE_STOP_LINES + '|' +
        TP_METRO_PROBE_TERMINAL_CAP + '|' +
        TP_NAV_REFINE_HUB_MAX + '|' + TP_NAV_MID_REFINE_MAX + '|' + TP_NAV_UNCAL_REFINE_MAX + '|' +
        TP_NAV_EDGE_AUDIT_MAX + '|' + TP_NAV_EDGE_AUDIT_NEAR + '|' +
        TP_NAV_CACHE_RECHECK_MAX + '|' +
        TP_NAV_BOUNDARY_AUDIT_MAX + '|' +
        TP_HOLE_MIN_AREA_M2 + '|' + TP_MAX_HOLE_PROBES + '|' + TP_HOLE_MAX_LINES + '|' +
        TP_HOLE_RESHRINK_RATIO + '|' + TP_HOLE_MAX_ROUNDS + '|' +
        TP_TARGET_GRACE_SEC + '|' + TP_STATION_RADIUS_PAD + '|' + TP_STATION_RADIUS_MIN + '|' +
        TP_MAX_AREA + '|' + TP_MAX_AREA_METRO + '|' + TP_AREA_RADIUS + '|' +
        TP_AREA_RADIUS_SPARSE + '|' + TP_AREA_SPARSE_STATIONS + '|' + TP_METRO_KEYWORD + '|' +
        TP_AREA_DRY_STOP + '|' + TP_AREA_PAGE + '|' +
        TP_AREA_COVER_MIN + '|' + TP_AREA_COVER_PAD + '|' + TP_MAX_METRO_GAPS + '|' +
        TP_NAV_FAR_MARGIN + '|' +
        TP_NAV_BIAS_MAX + '|' + TP_HORIZON_RATIO;
    var h = 2166136261;
    for (var i = 0; i < src.length; i++) {
        h ^= src.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    _tpAlgoSig = (h >>> 0).toString(36);
    return _tpAlgoSig;
}

/* 旧版本把出发时段写死成 wd0830，那批几何既不知道是几点算的、也不含后来的线网补齐与
 * 偏差系数修正，不能继续复用（实测恢复旧存档后，60 分钟圈覆盖了真实 77 分钟的区域）。
 * 一律视为过期：清缓存、改按当前时段重算一次。 */
function sigIsStale(sig) { return !!sig && sig.indexOf('|wd0830|') >= 0; }

/* departTag = tpDepartTag(桶, 钉住时刻)：钉住时带 @HH:mm，夜间「现在出发」带 @hHH，
 * 其余保持裸桶以兼容旧缓存。 */
function circleSig(companyId, mode, minutes, preciseFlag, dataMode, departTag, stationWalkMax) {
    var comp = companies[companyId];
    if (!comp || !comp.lnglat) return null;
    var parts = [mode, minutes, comp.lnglat.lng.toFixed(6), comp.lnglat.lat.toFixed(6)];
    if (mode === 'walk' || mode === 'ride') {
        parts.push((mode === 'walk') ? currentWalkSpeed() : currentRideSpeed());
        parts.push(preciseFlag ? '1' : '0');
    } else if (mode.indexOf('mapbox-') !== 0 && dataMode === 'precise') {
        // 公交/地铁：只有高精度圈加后缀（算法版本 + 出发时段桶 + 步行配速，
        // 后两者都影响可达站点的步行半径）；旧到达圈保持原签名，
        // v3 及更早的存档/方案包/分享链接仍能命中几何缓存。
        // 逐线速度指纹也进签名：学到新线路/运营图调整后，旧几何必须失效。
        // 钉住时刻也在签名里（如 wd-am@08:17）：08:17 与 08:00 的班次不同，共用几何等于抹平精度。
        // 下车后步行上限用圈自己的快照（不是全局值）：恢复旧圈时输入框可能已经改了。
        parts.push('precise', TRANSIT_PRECISE_VER, departTag || tpDepartBucket(), currentWalkSpeed(),
            clampStationRadius(stationWalkMax) || TP_STATION_RADIUS_MAX,
            tpSpeedSig(comp.city || cityName), tpAlgoSig());
    }
    return parts.join('|');
}

function loadGeomCache() {
    geomCache = {};
    try {
        var raw = localStorage.getItem(GEOM_CACHE_KEY);
        if (!raw) { renderGeomCacheInfo(); return; }
        var o = JSON.parse(raw);
        var changed = false;
        Object.keys(o).forEach(function (k) {
            var e = o[k];
            if (!e || !e.g || !e.t) { changed = true; return; }
            // 写死时段桶的旧几何不可信（见 sigIsStale），启动时顺手清掉
            if (sigIsStale(k)) { changed = true; return; }
            geomCache[k] = e;
        });
        var keys = Object.keys(geomCache).sort(function (a, b) { return geomCache[a].t - geomCache[b].t; });
        while (keys.length > GEOM_CACHE_MAX) { delete geomCache[keys.shift()]; changed = true; }
        if (changed) persistGeomCache();
    } catch (e) { geomCache = {}; }
    renderGeomCacheInfo();
}

/* 写盘失败多半是配额不足（线网/导航缓存与圈几何抢同一份 localStorage）。整包写失败时
 * 按时间淘汰最旧的四分之一再试：否则「写不进去 → 下次打开全部 miss → 全部重算 → 仍写不进去」
 * 会变成每次刷新都烧一遍配额。全部淘汰光还写不进去才提示。 */
function persistGeomCache() {
    for (var attempt = 0; attempt < 4; attempt++) {
        try {
            localStorage.setItem(GEOM_CACHE_KEY, JSON.stringify(geomCache));
            renderGeomCacheInfo();
            return true;
        } catch (e) {
            var keys = Object.keys(geomCache).sort(function (a, b) { return geomCache[a].t - geomCache[b].t; });
            if (keys.length < 2) break;
            keys.slice(0, Math.max(1, Math.ceil(keys.length / 4))).forEach(function (k) { delete geomCache[k]; });
        }
    }
    if (!geomCacheWarned) {
        geomCacheWarned = true;
        toast('本地圈缓存写不进去（存储配额不足）：下次打开这些圈需要手动重算，建议先导出方案包留档', 6000);
    }
    renderGeomCacheInfo();
    return false;
}

function storeGeom(sig, polygons) {
    if (typeof LZString === 'undefined' || !sig || !polygons || !polygons.length) return;
    try {
        geomCache[sig] = { t: Date.now(), g: LZString.compressToUTF16(JSON.stringify(polygons)) };
        var keys = Object.keys(geomCache).sort(function (a, b) { return geomCache[a].t - geomCache[b].t; });
        while (keys.length > GEOM_CACHE_MAX) { delete geomCache[keys.shift()]; }
    } catch (e) {
        if (!geomCacheWarned) {
            geomCacheWarned = true;
            toast('本地圈缓存压缩失败（不影响使用）', 4000);
        }
        return;
    }
    persistGeomCache();
}

function fetchGeom(sig) {
    if (typeof LZString === 'undefined' || !sig) return null;
    // 几何不设时间过期；readCompressedEntry 仍负责清理解压失败/坏数据。
    return readCompressedEntry(geomCache, sig, Infinity, persistGeomCache,
        function (polys) { return !!(polys && polys.length); });
}

function fmtTime(ts) {
    var d = new Date(ts);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function fmtCreatedTime(ts) {
    var d = new Date(ts);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
        p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function renderGeomCacheInfo() {
    var el = document.getElementById('geomCacheInfo');
    if (!el) return;
    var keys = Object.keys(geomCache);
    if (!keys.length) { el.textContent = '本地圈缓存：无'; return; }
    var oldest = keys.reduce(function (a, b) { return geomCache[a].t <= geomCache[b].t ? a : b; });
    el.textContent = '本地圈缓存：共 ' + keys.length + ' 个，最旧存入 ' + fmtTime(geomCache[oldest].t);
}

/* ============ 等时圈 ============ */
function onAddCircle() {
    if (searchRunning || batchRunning || circlePending > 0) { toast('有任务正在进行，请稍候'); return; }
    var companyId = document.getElementById('circleCompany').value;
    var mode = document.getElementById('mode').value;
    var minutes = parseInt(document.getElementById('minutes').value, 10);
    if (!companyId || !companies[companyId]) { toast('请先添加起点位置'); return; }
    addCircleFrom(companyId, mode, minutes);
}

function onSelectAll() {
    if (!circles.length) { toast('暂无等时圈'); return; }
    var allVisible = circles.every(function (c) { return c.visible !== false; });
    circles.forEach(function (c) { c.visible = !allVisible; });
    renderCircleList();
    refreshRegions();
    saveState();
}

/* 逐圈重建：先建新圈，成功后再删旧圈；失败/取消时保留旧圈并清掉新占位，
 * 避免「先删后建」在中途失败（配额、Token、网络）时把用户原有的圈一起丢掉。 */
function rebuildSelected(sels, buildOne) {
    var i = 0;
    (function next() {
        if (i >= sels.length) return;
        if (precisePending > 0) { setTimeout(next, 1000); return; }
        var old = sels[i++];
        var wasVisible = old.visible !== false;
        buildOne(old, function (ok, fresh) {
            if (ok && fresh) {
                if (circles.indexOf(old) >= 0) removeCircle(old.id);
                if (!wasVisible && circles.indexOf(fresh) >= 0) {
                    fresh.visible = false;
                    applyAllVisibility();
                }
            } else if (fresh && circles.indexOf(fresh) >= 0) {
                // 新圈失败但仍在列表里（如实时圈取消后留下待计算）：清掉它，旧圈不动
                removeCircle(fresh.id);
            }
            renderCircleList();
            saveState();
            setTimeout(next, 0);
        });
    })();
}

// 把所有勾选的圈按原起点/方式/颜色重建成指定时长（精确圈保持精确）
function onRetimeSelected() {
    if (searchRunning || batchRunning || circlePending > 0) { toast('有任务正在进行，请稍候'); return; }
    var m = parseInt(document.getElementById('batchMinutes').value, 10);
    if (!m || m < 1 || m > 120) { toast('请输入 1-120 分钟'); return; }
    var sels = circles.filter(function (c) { return c.visible !== false; });
    if (!sels.length) { toast('请先勾选要修改的等时圈'); return; }
    var overLimit = sels.some(function (c) {
        if (c.mode === 'walk' || c.mode === 'ride') return false;
        return (c.mode.indexOf('mapbox-') === 0 || c.dataMode !== 'precise') && m > 60;
    });
    if (overLimit) { toast('高德到达圈/Mapbox 圈时长需 ≤60 分钟，实时线网圈可到 120 分钟'); return; }
    sels = sels.filter(function (c) { return c.minutes !== m; });
    if (!sels.length) { toast('选中圈已经是 ' + m + ' 分钟'); return; }
    if (!confirm('将把选中的 ' + sels.length + ' 个圈改为 ' + m + ' 分钟。\n' +
        '重建会清空圈内检索结果；若中途失败会保留原圈。\n确定继续？')) return;
    toast('正在重建 ' + sels.length + ' 个圈为 ' + m + ' 分钟…', 4000);
    rebuildSelected(sels, function (old, done) {
        // 改时长是重建同一个圈：时段与步行上限都沿用原圈，不被当前选择器改掉
        addCircleFrom(old.companyId, old.mode, m, false, {
            color: old.color, precise: old.precise, dataMode: old.dataMode,
            departBucket: old.departBucket, departPin: old.departPin,
            stationWalkMax: old.stationWalkMax, createdAt: old.createdAt, onDone: done
        });
    });
}

/* 更换选中圈颜色：只改显示属性，不动几何/缓存/配额。每组随机分配互不重复的颜色，
 * 圈数超过调色板长度时循环；原地改 overlay 样式并保存状态。 */
function onRecolorSelected() {
    var sels = circles.filter(function (c) { return c.visible !== false; });
    if (!sels.length) { toast('请先勾选要换色的等时圈'); return; }
    var pool = PALETTE.slice();
    for (var i = pool.length - 1; i > 0; i--) {
        var j = Math.floor(Math.random() * (i + 1));
        var t = pool[i]; pool[i] = pool[j]; pool[j] = t;
    }
    sels.forEach(function (c, i) {
        c.color = pool[i % pool.length];
        c.overlays.forEach(function (o) { o.setOptions({ fillColor: c.color, strokeColor: c.color }); });
    });
    renderCircleList();
    refreshRegions();       // 差集层颜色在建层时固化，换色后要重建
    renderPoiList();        // 候选标签也用圈色，否则要等下次筛选才刷新
    saveState();
    toast('已随机更换 ' + sels.length + ' 个选中圈的颜色');
}

/* 刷新选中圈：按当前算法/线网重新计算。与恢复存档不同，这里刻意用「当前签名」——
 * 先删掉当前签名对应的几何缓存，再不带 geomSig 重建，命中必然 miss、走 API 重算；
 * 完成后新几何以当前签名写回缓存与 state，刷新结果可长期复用。 */
function onRefreshSelected() {
    if (searchRunning || batchRunning || circlePending > 0) { toast('有任务正在进行，请稍候'); return; }
    var sels = circles.filter(function (c) { return c.visible !== false; });
    if (!sels.length) { toast('请先勾选要刷新的等时圈'); return; }
    var hadReal = sels.some(function (c) {
        var m = c.mode;
        return m === 'SUBWAY,BUS' || m === 'SUBWAY' || m === 'BUS' || m === 'walk' || m === 'ride';
    });
    if (!confirm('将按当前算法与线网重新计算选中的 ' + sels.length + ' 个等时圈。' +
        (hadReal ? '\n实时圈与精确圈会重新请求高德接口、较慢且消耗配额；原有几何缓存会被覆盖。' : '') +
        '\n重建会清空圈内检索结果；若中途失败会保留原圈。\n确定继续？')) return;
    toast('正在刷新 ' + sels.length + ' 个等时圈…', 4000);
    rebuildSelected(sels, function (old, done) {
        // 当前签名（不用 old.geomSig）：删缓存后重建才会真正重算。时段桶必须用圈自己的，
        // 否则「下午刷新早高峰圈」会按下午的桶查缓存，删错键、还可能命中旧几何跳过重算。
        var curSig = circleSig(old.companyId, old.mode, old.minutes, !!old.precise, old.dataMode,
            tpDepartTag(old.departBucket, old.departPin), old.stationWalkMax);
        // 失败/取消要把旧几何还回它自己的签名，否则刷新页面后旧圈会变成「待计算」
        var oldSig = old.geomSig || curSig;
        var oldPolys = fetchGeom(oldSig) || old.polygons;
        if (curSig && geomCache[curSig]) { delete geomCache[curSig]; persistGeomCache(); }
        addCircleFrom(old.companyId, old.mode, old.minutes, false, {
            color: old.color, precise: old.precise, dataMode: old.dataMode,
            departBucket: old.departBucket, departPin: old.departPin,
            // 圈自己的步行上限也要随刷新保留，否则 1500m 的旧圈会被悄悄按默认 900m 重算
            stationWalkMax: old.stationWalkMax, createdAt: old.createdAt,
            onDone: function (ok, fresh) {
                if (!ok && oldSig && oldPolys && oldPolys.length && !geomCache[oldSig]) {
                    storeGeom(oldSig, oldPolys);
                }
                done(ok, fresh);
            }
        });
    });
}

function addCircleFrom(companyId, mode, minutes, skipSave, opts) {
    opts = opts || {};
    // 重建旧圈时需要知道新圈是成功还是失败；普通建圈不传 onDone，无影响
    function notify(ok, c) { if (typeof opts.onDone === 'function') opts.onDone(ok, c || null); }
    var comp = companies[companyId];
    if (!comp) { toast('起点不存在，请重新选择'); renderCompanySelects(); notify(false); return; }
    var isTransit = (mode !== 'walk' && mode !== 'ride');
    var isMapbox = mode.indexOf('mapbox-') === 0;
    var isTransitMode = isTransit && !isMapbox;
    var precise = !isTransit && ((opts && opts.precise !== undefined) ? opts.precise : document.getElementById('preciseChk').checked);
    var dataMode = isTransitMode
        ? ((opts && opts.dataMode) || (document.getElementById('transitDataMode') || {}).value || 'legacy')
        : '';
    // 实时线网模式对地铁+公交、地铁、公交三种口径都适用（按 mode 过滤乘车段）
    if (dataMode === 'precise' && (mode !== 'SUBWAY,BUS' && mode !== 'SUBWAY' && mode !== 'BUS')) dataMode = 'legacy';
    // 实时线网圈是自己逐站推算，没有高德到达圈的 60 分钟上限；Mapbox 接口仍限 60 分钟
    var maxMinutes = (isTransitMode && dataMode === 'precise') ? 120 : (isTransit ? 60 : 120);
    if (!minutes || minutes < 1 || minutes > maxMinutes) {
        toast(isMapbox ? 'Mapbox 圈时长需为 1-60 分钟'
            : (isTransit ? ('地铁/公交圈时长需为 1-' + maxMinutes + ' 分钟') : '步行/骑行圈时长需为 1-120 分钟'));
        notify(false);
        return;
    }
    var color = (opts && opts.color) || PALETTE[circleSeq % PALETTE.length];
    // 实时圈快照创建时的下车后步行上限：改配置只影响新建/刷新圈，标签须显示本圈实际用的值
    var stationWalkMax = 0;
    if (dataMode === 'precise' && isTransitMode) {
        stationWalkMax = (opts && opts.stationWalkMax)
            ? (clampStationRadius(opts.stationWalkMax) || TP_STATION_RADIUS_MAX)
            : TP_STATION_RADIUS_MAX;
    }
    // 出发时段随圈快照：缓存/签名按它隔离，标签也要显示本圈算的是哪个时段。
    // 恢复存档沿用圈自己的（老存档没有 departPin = 当时确实是「现在出发」），新建才取当前选择
    var savedBucket = (opts && opts.departBucket) || '';
    var useDepart = isTransitMode && dataMode === 'precise';
    var departBucket = useDepart ? (savedBucket || tpDepartPickBucket()) : '';
    var departPin = useDepart
        ? (savedBucket ? String((opts && opts.departPin) || '') : tpDepartPickHm()) : '';
    // 恢复/导入时沿用圈保存时的签名：缓存里已有该圈几何就直接装配，不因算法指纹/速度漂移而重算。
    // 但写死时段桶的旧签名不可信，丢弃后按当前时段重算一次（几何写回新签名，只多花这一遍）。
    var savedSig = (opts && opts.geomSig) || '';
    if (sigIsStale(savedSig)) savedSig = '';
    var geomSig = savedSig || circleSig(companyId, mode, minutes, precise, dataMode,
        tpDepartTag(departBucket, departPin), stationWalkMax);
    var savedCreatedAt = Number(opts.createdAt);
    var createdAt = (isFinite(savedCreatedAt) && savedCreatedAt > 0) ? savedCreatedAt : Date.now();
    var circle = {
        id: ++circleSeq,
        createdAt: createdAt,
        companyId: companyId,
        label: circleLabel(comp, mode, minutes, !isTransit && !precise, precise, 0, dataMode, stationWalkMax, departBucket, departPin),
        mode: mode, minutes: minutes, color: color, approx: !isTransit && !precise, precise: precise,
        dataMode: dataMode, stationWalkMax: stationWalkMax, departBucket: departBucket, departPin: departPin,
        geomSig: geomSig,
        polygons: [], overlays: [], visible: true, areaM2: 0
    };
    circles.push(circle);
    renderCircleList();

    // 几何缓存命中则直接装配，跳过 API 查询（与各分支尾巴完全相同的收尾动作）
    var hitPolys = fetchGeom(geomSig);
    if (hitPolys) {
        circle.polygons = hitPolys;
        hitPolys.forEach(function (poly) { addPolygonOverlay(circle, poly); });
        refreshCircleLabel(circle);
        // 批量恢复：解压/装配是毫秒级，无需逐圈拉镜头与重算交集，由调用方统一收尾一次
        if (!(opts && opts.deferFit)) fitCircle(circle);
        if (!(opts && opts.deferRefresh)) afterCirclesChanged(false);
        if (!skipSave) saveState();
        notify(true, circle);
        return;
    }
    /* 恢复存档/导入方案包但缓存未命中：**不自动查 API**。一次刷新会把所有圈的导航复核
     * 重跑一遍（几十个圈 = 几百次调用，实时圈一条就是几十次），配额代价远超收益。
     * 改为标「待计算」留在图上，由用户勾选后点「刷新选中圈」显式触发。 */
    if (opts && opts.deferCompute) {
        circle.pendingCompute = true;
        refreshCircleLabel(circle);
        if (!(opts && opts.deferRefresh)) afterCirclesChanged(false);
        if (!skipSave) saveState();
        notify(true, circle);
        return;
    }

    if (precise) {
        // 精确路网圈：真实步行/骑行路径逐方向二分边界（消耗配额，约 200 次调用）
        var ctrl = { aborted: false };
        beginCircleWork(circle, true);
        circle._abort = function () {
            if (circle._cancelled) return;
            circle._cancelled = true;
            ctrl.aborted = true;
            endCircleWork(circle);
            progressHide();
        };
        function onPreciseDone(ring, cancelled) {
            if (circle._cancelled) return;   // 起点已删除：丢弃回调，绝不画孤儿多边形
            endCircleWork(circle);
            progressHide();
            if (cancelled) {
                // 与实时圈一致：保留为「待计算」，用户可勾选后刷新，不必重设起点/方式/时长
                circle.pendingCompute = true;
                refreshCircleLabel(circle);
                if (!skipSave) saveState();
                toast('已取消，等时圈已保留为「待计算」');
                notify(false, circle);
                return;
            }
            if (!ring || ring.length < 6) {
                removeCircle(circle.id);
                if (!skipSave) saveState();
                toast('精确等时圈计算失败，请稍后重试');
                notify(false, circle);
                return;
            }
            circle.polygons = [[ring]];
            addPolygonOverlay(circle, [ring]);
            storeGeom(geomSig, circle.polygons);
            refreshCircleLabel(circle);
            fitCircle(circle);
            afterCirclesChanged(false);
            notify(true, circle);
        }
        progressShow('精确' + MODE_LABEL[mode] + '圈计算中…', function () {
            ctrl.aborted = true;
            onPreciseDone(null, true);
        });
        buildPreciseRing([comp.lnglat.lng, comp.lnglat.lat], mode, minutes, function (d, total) {
            progressUpdate(d, total, '精确' + MODE_LABEL[mode] + '圈');
        }, onPreciseDone, ctrl);
    } else if (!isTransit) {
        var speedKmH = (mode === 'walk') ? currentWalkSpeed() : currentRideSpeed();
        var radius = minutes / 60 * speedKmH * 1000;
        var ring = circleRing(comp.lnglat, radius, 72);
        circle.polygons = [[ring]];
        addPolygonOverlay(circle, [ring]);
        storeGeom(geomSig, circle.polygons);
        refreshCircleLabel(circle);
        fitCircle(circle);
        afterCirclesChanged(false);
        notify(true, circle);
    } else if (isMapbox) {
        // Mapbox 等时圈：WGS84 请求，返回 GeoJSON（WGS84）再转回 GCJ02 显示
        if (!MAPBOX_TOKEN) {
            toast('请先配置 Mapbox Token（页面顶部「更换密钥」弹窗，或 config.yaml）');
            removeCircle(circle.id);
            notify(false, circle);
            return;
        }
        beginCircleWork(circle, false);
        (function (c, profile) {
            c._abort = function () {
                if (c._cancelled) return;
                c._cancelled = true;
                endCircleWork(c);
            };
            toast('Mapbox 等时圈查询中…');
            var wgs = gcj02towgs84(comp.lnglat.lng, comp.lnglat.lat);
            var url = 'https://api.mapbox.com/isochrone/v1/mapbox/' + profile + '/' +
                wgs[0] + ',' + wgs[1] + '?contours_minutes=' + minutes +
                '&polygons=true&access_token=' + encodeURIComponent(MAPBOX_TOKEN);
            fetch(url).then(function (r) {
                if (!r.ok) throw new Error('http ' + r.status);
                return r.json();
            }).then(function (data) {
                if (c._cancelled) return;
                (data.features || []).forEach(function (f) {
                    if (!f.geometry || !f.geometry.coordinates) return;
                    // Polygon 即单个多边形，MultiPolygon 拆成多个，统一归一化入库
                    var polys = (f.geometry.type === 'MultiPolygon') ? f.geometry.coordinates : [f.geometry.coordinates];
                    polys.forEach(function (py) {
                        var gcj = py.map(function (ring) {
                            return ring.map(function (pt) { return wgs84togcj02(pt[0], pt[1]); });
                        });
                        var norm = normalizeBoundsPolygon(gcj);
                        if (norm) {
                            c.polygons.push(norm);
                            addPolygonOverlay(c, norm);
                        }
                    });
                });
                if (!c.polygons.length) {
                    endCircleWork(c);
                    toast('Mapbox 无返回数据（Token/配额/网络原因），可稍后重试');
                    removeCircle(c.id);
                    if (!skipSave) saveState();
                    notify(false, c);
                    return;
                }
                storeGeom(geomSig, c.polygons);
                refreshCircleLabel(c);
                fitCircle(c);
                afterCirclesChanged(false);
                endCircleWork(c);
                notify(true, c);
            }).catch(function () {
                if (c._cancelled) return;
                endCircleWork(c);
                toast('Mapbox 查询失败（Token/配额/网络原因），可稍后重试');
                removeCircle(c.id);
                if (!skipSave) saveState();
                notify(false, c);
            });
        })(circle, mode.slice(7));
    } else if (dataMode === 'precise') {
        // 实时线网圈：现查站点/线路并逐站松弛，再做一轮边界导航复核，约 40~90 秒，独占进度条与按钮
        // departBucket/departPin 传进建圈流程：导航复核要钉出发时刻，缓存键也要用圈自己的桶
        var tCtrl = { aborted: false, departBucket: departBucket, departPin: departPin, stationWalkMax: circle.stationWalkMax };
        var tFinished = false;
        circle._abort = function () {
            if (circle._cancelled) return;
            circle._cancelled = true;
            tCtrl.aborted = true;
            endCircleWork(circle);
            progressHide();
        };
        function onTransitDone(polys, cancelled, errMsg, stats) {
            if (circle._cancelled || tFinished) return;   // 起点已删除：不再装配几何
            tFinished = true;
            endCircleWork(circle);
            progressHide();
            if (cancelled) {
                /* 取消不删条目：把圈留在图上标「待计算」，用户可稍后勾选刷新，
                 * 避免整段计算白费后还要重新设起点、时长和数据源。 */
                circle.pendingCompute = true;
                refreshCircleLabel(circle);
                if (!skipSave) saveState();
                toast('已取消，等时圈已保留为「待计算」');
                notify(false, circle);
                return;
            }
            if (!polys || !polys.length) {
                removeCircle(circle.id);
                if (!skipSave) saveState();
                toast(errMsg || '实时公交圈计算失败，请稍后重试', 4500);
                notify(false, circle);
                return;
            }
            polys.forEach(function (poly) {
                circle.polygons.push(poly);
                addPolygonOverlay(circle, poly);
            });
            storeGeom(geomSig, circle.polygons);
            refreshCircleLabel(circle);
            fitCircle(circle);
            afterCirclesChanged(false);
            if (stats) {
                toast('实时圈完成：' + stats.lines + ' 条线路、' + stats.stations +
                    ' 个可达站点（' + stats.calls + ' 次调用，其中导航复核 ' + (stats.nav || 0) + ' 次）', 4500);
            }
            notify(true, circle);
        }
        beginCircleWork(circle, true);
        /* 重试只重发「当前在途」的高德请求：旧回调与 15s 超时整批作废、换一次新请求，
         * 调用方仍停在原状态，进度条与已查线路/已复核导航样本都不会丢。 */
        function retryTransit() {
            if (apiRetryInFlight()) { toast('已重发当前高德请求，查询继续'); return; }
            toast('当前没有待重发的高德请求：可能正在本地重算模型，请稍候');
        }
        progressShow('实时' + MODE_LABEL[mode] + '圈计算中…', function () {
            tCtrl.aborted = true;
            onTransitDone(null, true);
        }, retryTransit);
        buildTransitPreciseRing(comp, mode, minutes, function (d, total, text) {
            progressUpdate(d, total, text);
        }, onTransitDone, tCtrl);
    } else {
        toast('到达圈查询中…');
        beginCircleWork(circle, false);
        circle._abort = function () {
            if (circle._cancelled) return;
            circle._cancelled = true;
            endCircleWork(circle);
        };
        amapRequest('到达圈', {
            run: function (cb) {
                // 每个圈独立实例，避免并发查询互相取消
                var ar = new AMap.ArrivalRange();
                ar.search(comp.lnglat, minutes, cb, { policy: mode });
            },
            // 注意：JSAPI 2.0 的 ArrivalRange 成功时 status 也可能返回 'no_data'，
            // 必须以 result.bounds 为准（官方示例同样不检查 status）
            isSuccess: function (s, result) { return !!(result && result.bounds && result.bounds.length); },
            onDone: function (status, result) {
                if (circle._cancelled) return;
                if (status !== 'success') {
                    endCircleWork(circle);
                    toast(status === 'empty'
                        ? '该区域暂无公交到达圈数据'
                        : '到达圈查询失败（配额或网络原因），可稍后重试');
                    removeCircle(circle.id);
                    if (!skipSave) saveState();
                    notify(false, circle);
                    return;
                }
                for (var i = 0; i < result.bounds.length; i++) {
                    // bounds[i] 形态各版本不一：可能是单环 [pt,...]，也可能是多环 [[pt,...],...]
                    // 统一归一化为单个 Polygon（环数组），否则下游交集计算输入错误
                    var poly = normalizeBoundsPolygon(result.bounds[i]);
                    if (poly) {
                        circle.polygons.push(poly);
                        addPolygonOverlay(circle, poly);
                    }
                }
                if (!circle.polygons.length) {
                    endCircleWork(circle);
                    toast('到达圈数据异常（无可用多边形），请重试');
                    removeCircle(circle.id);
                    if (!skipSave) saveState();
                    notify(false, circle);
                    return;
                }
                storeGeom(geomSig, circle.polygons);
                refreshCircleLabel(circle);
                fitCircle(circle);
                afterCirclesChanged(false);
                endCircleWork(circle);
                notify(true, circle);
            }
        });
    }
    if (!skipSave) saveState();
}

function addPolygonOverlay(circle, rings) {
    var polygon = new AMap.Polygon({
        path: rings,
        fillColor: circle.color,
        fillOpacity: 0.2,
        strokeColor: circle.color,
        strokeOpacity: 0.9,
        strokeWeight: 2,
        zIndex: 50
    });
    polygon.setMap(map);
    if (circle.visible === false || regionsActive()) polygon.hide();
    circle.overlays.push(polygon);
}

/* ============ 孔洞面积标注 ============
 * 圈几何里 poly[0] 是外环，poly[1..] 是洞。这里只读 polygons 算面积/质心，
 * 不改变几何、不触发重算；标记随勾选、交集/差集模式、删除和换色统一重建。 */
function holeRingCentroid(ring) {
    var a = 0, cx = 0, cy = 0;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        var f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
        a += f;
        cx += (ring[j][0] + ring[i][0]) * f;
        cy += (ring[j][1] + ring[i][1]) * f;
    }
    a *= 0.5;
    if (Math.abs(a) < 1e-12) return null;
    return { lng: cx / (6 * a), lat: cy / (6 * a) };
}

// 凹洞的质心可能落在洞外：退到包围盒网格里找最靠近质心的内点。
// 细长/凹形洞在 3×3 上可能一个内点都碰不到，逐级加密到 5×5、9×9、17×17。
function holeLabelPoint(ring, c) {
    if (pointInRing([c.lng, c.lat], ring)) return [c.lng, c.lat];
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    ring.forEach(function (p) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
    });
    var grids = [3, 5, 9, 17];
    for (var g = 0; g < grids.length; g++) {
        var best = null, bd = Infinity;
        var n = grids[g];
        for (var ix = 1; ix < n; ix++) {
            for (var iy = 1; iy < n; iy++) {
                var pt = [minX + (maxX - minX) * ix / n, minY + (maxY - minY) * iy / n];
                if (!pointInRing(pt, ring)) continue;
                var d = tpDist(pt, [c.lng, c.lat]);
                if (d < bd) { bd = d; best = pt; }
            }
        }
        if (best) return best;
    }
    return null;
}

function formatHoleArea(m2) {
    if (!(m2 > 0)) return '0 m²';
    if (m2 >= 1e5) return (m2 / 1e6).toFixed(2) + ' km²';
    if (m2 >= 1e4) return (m2 / 1e6).toFixed(3) + ' km²';
    return Math.round(m2) + ' m²';
}

function circleHoleAreas(c) {
    var out = [];
    (c.polygons || []).forEach(function (poly) {
        for (var i = 1; i < poly.length; i++) {
            var ring = poly[i];
            if (!ring || ring.length < 3) continue;
            var ctr = holeRingCentroid(ring);
            if (!ctr) continue;
            var area = Math.abs(tpRingArea2(ring)) * tpMetersPerLngDeg(ctr.lat) * TP_M_PER_LAT_DEG;
            if (!(area > 0)) continue;
            var pt = holeLabelPoint(ring, ctr);
            if (!pt) continue;
            out.push({ area: area, lng: pt[0], lat: pt[1] });
        }
    });
    out.sort(function (a, b) { return b.area - a.area; });
    return out;
}

function clearHoleAreaLabels() {
    holeAreaLabels.forEach(function (o) { o.setMap(null); });
    holeAreaLabels = [];
}

function renderHoleAreaLabels() {
    clearHoleAreaLabels();
    var info = document.getElementById('holeAreaInfo');
    if (!showHoleAreas) { if (info) info.textContent = ''; return; }
    if (regionsActive()) {
        if (info) info.textContent = '交集/差集模式下不显示孔洞';
        return;
    }
    var sels = circles.filter(function (c) {
        return c.visible !== false && c.polygons && c.polygons.length;
    });
    if (!sels.length) {
        if (info) info.textContent = '请先勾选等时圈';
        return;
    }
    var count = 0;
    sels.forEach(function (c) {
        circleHoleAreas(c).forEach(function (h) {
            var marker = new AMap.Marker({
                map: map,
                position: [h.lng, h.lat],
                content: '<div class="hole-label"><span class="dot" style="background:' +
                    escapeHtml(c.color) + '"></span>孔洞 ' + formatHoleArea(h.area) + '</div>',
                anchor: 'center',
                zIndex: 120,
                clickable: false,
                title: c.label
            });
            if (typeof marker.setAnchor === 'function') marker.setAnchor('center');
            holeAreaLabels.push(marker);
            count++;
        });
    });
    if (info) info.textContent = count ? ('已标出 ' + count + ' 个孔洞') : '选中圈没有孔洞';
}

// setFitView 避让边距（顺序 [上, 下, 左, 右]）：桌面避开左侧面板，竖排避开底部抽屉面板
function fitAvoid() {
    if (window.innerWidth <= 768) {
        return [60, document.getElementById('panel').offsetHeight + 16, 60, 60];
    }
    return [60, 60, 420, 60];
}

function fitCircle(circle) {
    if (circle.overlays.length) {
        map.setFitView(circle.overlays, false, fitAvoid());
    }
}

function circleRing(center, radiusMeters, n) {
    var ring = [];
    var latRad = center.lat * Math.PI / 180;
    for (var i = 0; i < n; i++) {
        var a = 2 * Math.PI * i / n;
        ring.push([
            center.lng + radiusMeters * Math.cos(a) / (111320 * Math.cos(latRad)),
            center.lat + radiusMeters * Math.sin(a) / 110540
        ]);
    }
    return ring;
}

function renderCircleList() {
    var box = document.getElementById('circleList');
    box.innerHTML = '';
    circles.forEach(function (c) {
        var div = document.createElement('div');
        div.className = 'circle-item';
        var label = document.createElement('span');
        label.className = 'label';
        label.textContent = c.label;
        if (isFinite(c.createdAt) && c.createdAt > 0) label.title = '创建时间：' + fmtCreatedTime(c.createdAt);
        var dot = document.createElement('span');
        dot.className = 'dot';
        dot.style.background = c.color;
        var check = document.createElement('input');
        check.type = 'checkbox';
        check.title = '显示该等时圈（未勾选则隐藏，也不参与交集/差集与导出）';
        check.checked = c.visible !== false;
        check.onchange = function () {
            c.visible = check.checked;
            div.style.opacity = c.visible ? '1' : '0.5';
            refreshRegions();
            saveState();
        };
        var delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'warn';
        delBtn.textContent = '删';
        delBtn.setAttribute('aria-label', '删除等时圈 ' + c.label);
        delBtn.onclick = function () {
            if (c._busy || searchRunning || batchRunning) { toast('有任务正在进行，请稍候'); return; }
            removeCircle(c.id);
            saveState();
        };
        div.appendChild(check);
        div.appendChild(dot);
        div.appendChild(label);
        div.appendChild(delBtn);
        if (c.visible === false) div.style.opacity = '0.5';
        box.appendChild(div);
    });
    updateActionStates();
}

function regionsActive() {
    // 任一独占显示生效（开关开且有结果）：原圈隐藏，只显示交集/差集层
    return (intersectOnly && !!intersectGeom) || (diffOnly && !!(diffGeomA || diffGeomB));
}

function applyCircleVisibility(c) {
    if (regionsActive()) {
        c.overlays.forEach(function (o) { o.hide(); });
        return;
    }
    c.overlays.forEach(function (o) { c.visible ? o.show() : o.hide(); });
}

function applyAllVisibility() {
    circles.forEach(applyCircleVisibility);
    intersectOverlays.forEach(function (o) { (intersectOnly && intersectGeom) ? o.show() : o.hide(); });
    diffOverlays.forEach(function (o) { (diffOnly && (diffGeomA || diffGeomB)) ? o.show() : o.hide(); });
    renderHoleAreaLabels();
}

function removeCircle(id) {
    var idx = circles.findIndex(function (c) { return c.id === id; });
    if (idx < 0) return;
    circles[idx].overlays.forEach(function (o) { o.setMap(null); });
    circles.splice(idx, 1);
    renderCircleList();
    afterCirclesChanged(true);
}

function clearIntersectOverlays() {
    intersectOverlays.forEach(function (o) { o.setMap(null); });
    intersectOverlays = [];
    intersectGeom = null;
    document.getElementById('intersectInfo').textContent = '';
}

function toPair(p) {
    // ArrivalRange 返回的坐标可能是字符串；统一转 number，避免下游 + 号退化成字符串拼接
    return (p && p.lng !== undefined && p.lat !== undefined)
        ? [Number(p.lng), Number(p.lat)]
        : [Number(p[0]), Number(p[1])];
}

function isCoordPair(p) {
    return !!p && ((typeof p.lng === 'number' && typeof p.lat === 'number') ||
        (Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number'));
}

// ArrivalRange 在不同版本/形态下 bounds[i] 可能是单环 [pt,...]，也可能是多环 [[pt,...],...]
// （pt 为 LngLat 或 [lng,lat]）。统一归一化为单个 Polygon（环数组），并过滤退化环。
function normalizeBoundsPolygon(item) {
    if (!item || !item.length) return null;
    var rings = [];
    if (isCoordPair(item[0])) {
        // 单环形态：整个 item 就是一个环
        rings = [dedupeRing(item.map(toPair))];
    } else {
        // 多环形态：item 是环的数组；对非数组元素做容错
        item.forEach(function (ring) {
            if (Array.isArray(ring)) {
                rings.push(dedupeRing(ring.map(toPair)));
            } else if (isCoordPair(ring)) {
                rings.push(dedupeRing([toPair(ring)]));
            }
        });
    }
    rings = rings.filter(function (r) {
        return r && r.length >= 3 && r.every(function (pt) {
            return pt && isFinite(pt[0]) && isFinite(pt[1]);
        });
    });
    return rings.length ? rings : null;
}

function dedupeRing(ring) {
    // 到达圈服务端多边形常含连续重复点，会干扰裁剪算法；先去重，尾点交由 closeRing 统一闭合
    var out = [];
    for (var i = 0; i < ring.length; i++) {
        var p = ring[i];
        var q = out[out.length - 1];
        if (!q || q[0] !== p[0] || q[1] !== p[1]) out.push(p);
    }
    while (out.length > 1) {
        var a = out[0], b = out[out.length - 1];
        if (a[0] === b[0] && a[1] === b[1]) out.pop();
        else break;
    }
    return out;
}

function closeRing(ring) {
    if (!ring.length) return ring;
    var a = ring[0], b = ring[ring.length - 1];
    if (a[0] === b[0] && a[1] === b[1]) return ring;
    return ring.concat([[a[0], a[1]]]);
}

function toClosedMP(polygons) {
    // polygons: MultiPolygon coords [[[lng,lat]...]] -> 去重点+闭合环版本（交集计算输入）
    return polygons.map(function (poly) {
        return poly.map(function (ring) { return closeRing(dedupeRing(ring)); });
    });
}

function checkedCircles() {
    // 勾选（显示）的圈：交集与导出都以勾选为准；交集要求几何已加载完成
    return circles.filter(function (c) {
        return c.visible !== false && c.polygons && c.polygons.length;
    });
}

function ringArea2(ring) {
    var s = 0;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        s += (ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1]);
    }
    return s / 2;
}

// 经纬度环面积（平方米，本地平面近似）：|deg²| × 每度米数（经度按纬度收缩）
function ringAreaM2(ring, latRef) {
    var lat = (typeof latRef === 'number' && isFinite(latRef)) ? latRef
        : ((ring.length && typeof ring[0][1] === 'number') ? ring[0][1] : 31);
    return Math.abs(ringArea2(ring)) * 111320 * Math.cos(lat * Math.PI / 180) * 110540;
}

// 等时圈总面积 = 各块（外环减洞）之和；c 只需带 {polygons, companyId}
function circleAreaM2(c) {
    if (!c || !c.polygons || !c.polygons.length) return 0;
    var latRef = null;
    try {
        var comp0 = companies[c.companyId];
        if (comp0 && comp0.lnglat) latRef = comp0.lnglat.lat;
    } catch (e) { /* ignore */ }
    var total = 0;
    c.polygons.forEach(function (poly) {
        if (!poly || !poly.length) return;
        total += ringAreaM2(poly[0], latRef);
        for (var h = 1; h < poly.length; h++) total -= ringAreaM2(poly[h], latRef);
    });
    return Math.max(total, 0);
}

function fmtArea(m2) {
    if (m2 == null || !isFinite(m2) || m2 <= 0) return '';
    if (m2 >= 1e6) return (m2 / 1e6).toFixed(1) + 'km²';
    if (m2 >= 10000) return (m2 / 1e6).toFixed(2) + 'km²';
    return Math.round(m2) + 'm²';
}

function circleLabel(comp, mode, minutes, approx, precise, areaM2, dataMode, stationWalkMax, departBucket, departPin) {
    var s = comp.name + ' · ' + MODE_LABEL[mode] + ' ' + minutes + ' 分钟' + (approx ? '(近似)' : (precise ? '(路网)' : ''));
    var isTransit = (mode !== 'walk' && mode !== 'ride' && mode.indexOf('mapbox-') !== 0);
    if (isTransit) {
        // 时段口径：钉住时刻要连同时分一起标（早高峰 08:00 与「现在出发的早高峰」不是一回事），
        // 避免用户拿早高峰的圈当全天结论；旧存档没有 departBucket 就只写「实时」
        var dep = (dataMode === 'precise') ? tpDepartLabel(departBucket) : '';
        if (dep && departPin) dep += ' ' + departPin;
        s += (dataMode === 'precise') ? ('(实时' + (dep ? '·' + dep : '') + ')') : '(旧数据)';
        if (dataMode === 'precise' && stationWalkMax) s += ' · 下车后步行上限' + stationWalkMax + 'm';
    }
    var a = fmtArea(areaM2);
    if (a) s += ' · ' + a;
    return s;
}

// 几何落定后刷新标签（含面积）并重绘列表
function refreshCircleLabel(c) {
    var comp = companies[c.companyId];
    if (!comp) return;
    c.areaM2 = circleAreaM2(c);
    // 有几何就不再是「待计算」；恢复存档时缺几何的圈靠这个标记提示用户手动重算
    if (c.polygons && c.polygons.length) c.pendingCompute = false;
    c.label = circleLabel(comp, c.mode, c.minutes, c.approx, c.precise, c.areaM2, c.dataMode, c.stationWalkMax, c.departBucket, c.departPin);
    if (c.pendingCompute) c.label += ' · 待计算';
    renderCircleList();
}

// 严格数值坐标：裁剪库 RingIn 对每个坐标做 typeof==="number" 强校验，
// 而 isFinite("121.5")===true 会让数值字符串混过宽松检查、然后在库里抛错。
// 这里统一转成有限 number，不合法的点返回 null（由调用方剔除）。
function numPair(pt) {
    if (!pt) return null;
    var x, y;
    if (typeof pt.lng === 'number' && typeof pt.lat === 'number') { x = pt.lng; y = pt.lat; }
    else if (Array.isArray(pt)) { x = Number(pt[0]); y = Number(pt[1]); }
    else return null;
    return (isFinite(x) && isFinite(y)) ? [x, y] : null;
}

// 裁剪库遇到空多边形/空环会直接抛错；中间结果也可能带出这类脏结构。
// 统一消毒：去掉空洞结构、坏点、<3点环、近零面积环（约 <1e-12 平方度，远小于真实地块）。
// stats 可选，用于记录剔除量以便诊断：{ringsIn, ringsOut, ptsDropped}
function cleanMP(mp, stats) {
    if (!mp || !mp.length) return null;
    var out = [];
    for (var i = 0; i < mp.length; i++) {
        var poly = mp[i];
        if (!poly || !poly.length) { if (stats) stats.polysDropped++; continue; }
        var rings = [];
        for (var j = 0; j < poly.length; j++) {
            var r = poly[j];
            if (stats && r) stats.ringsIn++;
            if (!r || !r.length) { if (stats) stats.ringsDropped++; continue; }
            var pts = [];
            for (var k = 0; k < r.length; k++) {
                var q = numPair(r[k]);
                if (q) pts.push(q);
                else if (stats) stats.ptsDropped++;
            }
            if (pts.length < 3) { if (stats) stats.ringsDropped++; continue; }
            if (Math.abs(ringArea2(pts)) < 1e-12) { if (stats) stats.ringsDropped++; continue; }
            rings.push(pts);
        }
        if (rings.length) out.push(rings);
        else if (stats) stats.polysDropped++;
    }
    return out.length ? out : null;
}

function intersectStats(sels) {
    return sels.map(function (c) {
        var npts = 0;
        (c.polygons || []).forEach(function (poly) {
            (poly || []).forEach(function (ring) { npts += (ring || []).length; });
        });
        return c.label + ': ' + (c.polygons || []).length + '块/' + npts + '点';
    }).join(' | ');
}

// 计算所有勾选圈的公共交集（同时被每个勾选圈包含的区域）。
// 只勾选1个圈时交集即其自身。返回 {geom}；圈不足/无库返回 {reason}；裁剪抛错则直接 throw 由调用方展示。
function computeCheckedIntersection() {
    var sels = checkedCircles();
    if (!sels.length) return { geom: null, reason: 'needSel' };
    if (typeof polygonClipping === 'undefined') return { geom: null, reason: 'nolib' };
    var stats = { ringsIn: 0, ringsDropped: 0, polysDropped: 0, ptsDropped: 0 };
    var acc = cleanMP(toClosedMP(sels[0].polygons), stats);
    for (var i = 1; i < sels.length && acc; i++) {
        var nxt = cleanMP(toClosedMP(sels[i].polygons), stats);
        if (!nxt) { acc = null; break; }
        acc = cleanMP(polygonClipping.intersection(acc, nxt), stats);
    }
    if (stats.ringsDropped || stats.polysDropped || stats.ptsDropped) {
        console.warn('[intersect] sanitize dropped', stats, intersectStats(sels));
    }
    if (!acc || !acc.length) return { geom: null, reason: 'empty' };
    return { geom: acc, reason: null };
}

function clearDiffOverlays() {
    diffOverlays.forEach(function (o) { o.setMap(null); });
    diffOverlays = [];
    diffGeomA = null;
    diffGeomB = null;
    document.getElementById('diffInfo').textContent = '';
}

// 计算刚好2个勾选圈的对称差集：a = A有B无（A色），b = B有A无（B色）。
// 圈数不是2时返回 {reason:'need2'}（调用方只提示，不断开关勾选）。
function computeCheckedDifference() {
    var sels = checkedCircles();
    if (sels.length !== 2) return { a: null, b: null, reason: 'need2', sels: sels };
    if (typeof polygonClipping === 'undefined') return { a: null, b: null, reason: 'nolib', sels: sels };
    var stats = { ringsIn: 0, ringsDropped: 0, polysDropped: 0, ptsDropped: 0 };
    var A = cleanMP(toClosedMP(sels[0].polygons), stats);
    var B = cleanMP(toClosedMP(sels[1].polygons), stats);
    if (!A || !B) return { a: null, b: null, reason: 'empty', sels: sels };
    var a = cleanMP(polygonClipping.difference(A, B), stats);
    var b = cleanMP(polygonClipping.difference(B, A), stats);
    if (stats.ringsDropped || stats.polysDropped || stats.ptsDropped) {
        console.warn('[diff] sanitize dropped', stats, intersectStats(sels));
    }
    if (!a && !b) return { a: null, b: null, reason: 'empty', sels: sels };
    return { a: a, b: b, reason: null, sels: sels };
}

function shortCircle(c) {
    var nm = '';
    try { nm = (companies[c.companyId] || {}).name || ''; } catch (e) { /* ignore */ }
    if (nm.length > 6) nm = nm.slice(0, 6) + '…';
    return nm + MODE_LABEL[c.mode] + c.minutes + '′';
}

// 统一刷新交集与差集显示：两开关可同时开（交集灰色、差集各自圈色，可拼出完整 Venn）。
function refreshRegions() {
    clearIntersectOverlays();
    clearDiffOverlays();
    var needLib = (intersectOnly && checkedCircles().length) || (diffOnly && checkedCircles().length === 2);
    if (needLib && typeof polygonClipping === 'undefined') {
        toast('交集库加载失败，请检查网络后刷新（cdn.jsdelivr.net）');
        if (intersectOnly) document.getElementById('intersectInfo').textContent = '交集库未加载';
        if (diffOnly) document.getElementById('diffInfo').textContent = '交集库未加载';
        applyAllVisibility();
        renderPoiList();
        return;
    }
    if (intersectOnly) {
        refreshIntersectPart();
    }
    if (diffOnly) {
        refreshDiffPart();
    }
    var shown = intersectOverlays.concat(diffOverlays);
    if (shown.length && regionsActive()) {
        try { map.setFitView(shown, false, fitAvoid()); } catch (e) { /* ignore */ }
    }
    applyAllVisibility();
    renderPoiList();
}

function refreshIntersectPart() {
    var sels = checkedCircles();
    if (!sels.length) {
        document.getElementById('intersectInfo').textContent = '请勾选已加载的等时圈';
        return;
    }
    var res;
    try {
        res = computeCheckedIntersection();
    } catch (e) {
        console.error('[intersect] clip throw', e, intersectStats(sels));
        document.getElementById('intersectInfo').textContent = '交集计算失败：' + (e && e.message ? e.message : e);
        return;
    }
    if (!res.geom) {
        intersectGeom = null;
        document.getElementById('intersectInfo').textContent = '所选圈无交集';
        return;
    }
    intersectGeom = res.geom;
    try {
        intersectGeom.forEach(function (poly) {
            var p = new AMap.Polygon({
                path: poly,
                fillColor: '#111827',
                fillOpacity: 0.35,
                strokeColor: '#111827',
                strokeOpacity: 1,
                strokeWeight: 2,
                strokeStyle: 'dashed',
                zIndex: 80
            });
            p.setMap(map);
            intersectOverlays.push(p);
        });
        var infoArea = fmtArea(circleAreaM2({ polygons: intersectGeom, companyId: sels[0].companyId }));
        document.getElementById('intersectInfo').textContent =
            '交集：' + sels.length + ' 个圈，' + intersectGeom.length + ' 块多边形' + (infoArea ? '，' + infoArea : '');
    } catch (e) {
        console.error('[intersect] render throw', e);
        clearIntersectOverlays();
        document.getElementById('intersectInfo').textContent = '交集绘制失败：' + (e && e.message ? e.message : e);
    }
}

function refreshDiffPart() {
    var sels = checkedCircles();
    if (sels.length !== 2) {
        document.getElementById('diffInfo').textContent =
            '差集需刚好勾选2个已加载的圈（当前' + sels.length + '个），开关已保留';
        return;
    }
    var res;
    try {
        res = computeCheckedDifference();
    } catch (e) {
        console.error('[diff] clip throw', e, intersectStats(sels));
        document.getElementById('diffInfo').textContent = '差集计算失败：' + (e && e.message ? e.message : e);
        return;
    }
    if (!res.a && !res.b) {
        document.getElementById('diffInfo').textContent = '两圈无差集区域（完全重合或数据异常）';
        return;
    }
    diffGeomA = res.a;
    diffGeomB = res.b;
    try {
        renderDiffSide(diffGeomA, res.sels[0].color);
        renderDiffSide(diffGeomB, res.sels[1].color);
        var aArea = fmtArea(circleAreaM2({ polygons: diffGeomA || [], companyId: res.sels[0].companyId }));
        var bArea = fmtArea(circleAreaM2({ polygons: diffGeomB || [], companyId: res.sels[1].companyId }));
        document.getElementById('diffInfo').innerHTML =
            '差集：<br>' + escapeHtml(shortCircle(res.sels[0])) + '：' + (aArea || '0m²') +
            '<br>' + escapeHtml(shortCircle(res.sels[1])) + '：' + (bArea || '0m²');
    } catch (e) {
        console.error('[diff] render throw', e);
        clearDiffOverlays();
        document.getElementById('diffInfo').textContent = '差集绘制失败：' + (e && e.message ? e.message : e);
    }
}

function renderDiffSide(geom, color) {
    (geom || []).forEach(function (poly) {
        var p = new AMap.Polygon({
            path: poly,
            fillColor: color,
            fillOpacity: 0.3,
            strokeColor: color,
            strokeOpacity: 1,
            strokeWeight: 2,
            zIndex: 79
        });
        p.setMap(map);
        diffOverlays.push(p);
    });
}

function exportIntersectGeoJSON() {
    if (!intersectGeom || !intersectGeom.length) {
        // 若当前未开启交集模式，尝试即时计算一次以便导出
        var sels = checkedCircles();
        if (!sels.length) { toast('请先勾选等时圈'); return; }
        if (typeof polygonClipping === 'undefined') { toast('交集库未加载'); return; }
        try {
            var res = computeCheckedIntersection();
            if (!res.geom) { toast('所选圈无交集'); return; }
            intersectGeom = res.geom;
        } catch (e) {
            console.error('[intersect] export clip throw', e, intersectStats(sels));
            toast('交集计算失败：' + (e && e.message ? e.message : e));
            return;
        }
    }
    var toWGS = document.getElementById('coord').value === 'WGS84';
    var coords = intersectGeom.map(function (poly) {
        return poly.map(function (ring) {
            return ring.map(function (pt) { return toWGS ? gcj02towgs84(pt[0], pt[1]) : [pt[0], pt[1]]; });
        });
    });
    var sels2 = checkedCircles();
    var interArea = (sels2.length && intersectGeom) ? circleAreaM2({ polygons: intersectGeom, companyId: sels2[0].companyId }) : 0;
    downloadFile(JSON.stringify({
        type: 'FeatureCollection',
        features: [{
            type: 'Feature',
            properties: { circles: sels2.map(function (c) { return c.label; }), area_m2: Math.round(interArea) },
            geometry: { type: 'MultiPolygon', coordinates: coords }
        }]
    }), '等时圈交集.geojson', 'application/geo+json');
}

function afterCirclesChanged(notify) {
    // 圈变化只重算候选归属与区域：通勤结果本身仍然有效，不能把用户花配额查到的 POI 清掉。
    // notify 仅保留给既有调用方，圈变化不再删除任何候选。
    refreshMembership();
    refreshRegions();
}

/* ============ 几何：点是否在任一圈 ============ */
function pointInRing(pt, ring) {
    var inside = false, x = Number(pt[0]), y = Number(pt[1]);
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        var xi = Number(ring[i][0]), yi = Number(ring[i][1]);
        var xj = Number(ring[j][0]), yj = Number(ring[j][1]);
        if (((yi > y) !== (yj > y)) &&
            (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) {
            inside = !inside;
        }
    }
    return inside;
}

// 点在多边形内：poly[0] 是外环，其余环是洞（实时线网圈与到达圈都可能带洞）
function pointInPolygon(pt, poly) {
    if (!poly || !poly.length || !pointInRing(pt, poly[0])) return false;
    for (var h = 1; h < poly.length; h++) {
        if (pointInRing(pt, poly[h])) return false;
    }
    return true;
}

function circlesOf(lnglat) {
    var pt = [lnglat.lng, lnglat.lat];
    var ids = [];
    circles.forEach(function (c) {
        var hit = c.polygons.some(function (poly) { return pointInPolygon(pt, poly); });
        if (hit) ids.push(c.id);
    });
    return ids;
}

function refreshMembership() {
    Object.values(communities).forEach(function (item) {
        item.circleIds = new Set(circlesOf(item.poi.location));
    });
}
