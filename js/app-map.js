/* ============ 深链接与分享 ============ */
function copyText(text, cb) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { cb(true); }, function () { cb(fallbackCopy(text)); });
    } else {
        cb(fallbackCopy(text));
    }
}
function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
}

// 把勾选的等时圈及其起点/设置编码进 URL，对方打开即自动重现方案
function shareLink() {
    var sels = circles.filter(function (c) { return c.visible !== false; });
    if (!sels.length) { toast(circles.length ? '请先勾选要分享的等时圈' : '请先添加等时圈'); return; }
    // 只带勾选圈引用到的起点，并按起点去重后重新编号（circle 的序号指向链接里的 point）
    var origins = [], pos = {};
    sels.forEach(function (c) {
        if (pos[c.companyId] !== undefined || !companies[c.companyId]) return;
        pos[c.companyId] = origins.length;
        origins.push(companies[c.companyId]);
    });
    if (!origins.length) { toast('勾选的等时圈没有对应的起点'); return; }
    var qs = new URLSearchParams();
    origins.forEach(function (c) {
        qs.append('point', c.lnglat.lng.toFixed(6) + ',' + c.lnglat.lat.toFixed(6));
        qs.append('name', c.name);
    });
    qs.set('run', '1');
    // 顶层 mode/min 只给旧版无 circle 参数的链接兜底；新链接取第一个勾选圈的设置，
    // 不再读取「新建等时圈」区域的当前表单值，避免链接里出现与已建圈无关的时长
    qs.set('mode', sels[0].mode);
    qs.set('min', String(sels[0].minutes));
    // 等时圈：起点序号,模式,分钟,精确,数据源,出发桶,钉住时刻,下车后步行上限
    // 后三项不进链接会让固定时段/步行上限的圈被接收端当前设置静默改造
    // 数据源 token：l=旧到达圈，p=实时正向，pr=实时反向（反向标记不新增字段，旧链接解析不变）
    sels.forEach(function (c) {
        var idx = pos[c.companyId];
        if (idx === undefined) return;
        var dmToken = c.dataMode === 'precise' ? (c.reverse ? 'pr' : 'p') : 'l';
        qs.append('circle', [idx, c.mode, c.minutes, c.precise ? '1' : '0',
            dmToken, c.departBucket || '', c.departPin || '', c.stationWalkMax || 0].join(','));
    });
    if (intersectOnly && sels.length >= 2) qs.set('intersect', '1');
    var url = location.href.split('?')[0] + '?' + qs.toString();
    copyText(url, function (ok) {
        toast(ok ? '分享链接已复制（仅含勾选的 ' + sels.length + ' 个等时圈），对方打开后可确认重现方案'
                 : '复制失败，请手动复制：' + url, 4000);
    });
}

// 解析 ?point=lng,lat(&name=..)(&mode=..)(&min=..)(&run=1)(&intersect=1)，返回是否命中深链接
function applyDeepLink() {
    var qs;
    try { qs = new URLSearchParams(location.search); } catch (e) { return false; }
    var rawPoints = qs.getAll('point');
    if (!rawPoints.length) return false;
    var names = qs.getAll('name');
    var pointDefs = [];
    rawPoints.forEach(function (pstr, i) {
        var parts = String(pstr).split(',');
        var lng = parseFloat(parts[0]), lat = parseFloat(parts[1]);
        if (!isFinite(lng) || !isFinite(lat) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
        pointDefs.push({ lng: lng, lat: lat, name: names[i] || nextDefaultOriginName() });
    });
    if (!pointDefs.length) return false;
    // run=1 的链接在确认或放弃后清掉查询参数，之后刷新走本地存档恢复
    function dropDeepLinkQuery() {
        try { history.replaceState(null, '', location.pathname + location.hash); } catch (e) { /* ignore */ }
    }
    function addOrigins(skipSave) {
        return pointDefs.map(function (p) {
            return addCompany(new AMap.LngLat(p.lng, p.lat), p.name, skipSave);
        });
    }
    if (qs.get('run') !== '1') {
        addOrigins(true);
        return true;
    }
    var mode = qs.get('mode') || 'SUBWAY,BUS';
    if (!MODE_LABEL[mode]) mode = 'SUBWAY,BUS';
    var minutes = parseInt(qs.get('min') || '30', 10);
    if (!isFinite(minutes) || minutes < 1) minutes = 30;
    // 分享链接携带的逐圈设置优先于统一 mode/min。
    // mode 本身可能含逗号（如 SUBWAY,BUS），不能按位置取字段：从尾部倒推固定字段，
    // 剩余中间部分拼回 mode，否则会把 BUS 当分钟数、整条圈参数被丢弃后退回当前表单设置。
    // 旧版链接只有 3 个尾字段（分钟/精确/数据源），新版有 6 个（另有出发桶/时刻/步行上限）。
    var rawCircles = qs.getAll('circle');
    var circleParams = rawCircles.map(function (s) {
        var p = String(s).split(',');
        var tail = p.length >= 8 ? 6 : 3;
        if (p.length < tail + 2) return null;
        var at = p.length - tail;
        var ci = parseInt(p[0], 10), m = parseInt(p[at], 10);
        if (!isFinite(ci) || !isFinite(m) || m < 1 || !pointDefs[ci]) return null;
        var md = p.slice(1, at).join(',') || mode;
        if (!MODE_LABEL[md]) md = mode;
        var walkMax = tail === 6 ? parseInt(p[p.length - 1], 10) : NaN;
        var dmToken = p[at + 2] || '';
        return {
            companyIndex: ci, mode: md, minutes: m,
            precise: p[at + 1] === '1',
            dataMode: (dmToken === 'p' || dmToken === 'pr') ? 'precise' : 'legacy',
            departBucket: tail === 6 ? (p[at + 3] || '') : '',
            departPin: tail === 6 ? (p[at + 4] || '') : '',
            stationWalkMax: isFinite(walkMax) ? walkMax : 0,
            reverse: dmToken === 'pr'
        };
    }).filter(Boolean);
    // 带了 circle 参数却全部无效说明链接损坏：不改当前方案，回落本地存档恢复
    if (rawCircles.length && !circleParams.length) {
        dropDeepLinkQuery();
        toast('分享链接的等时圈参数无法解析，已保留本地方案');
        return false;
    }
    var buildCount = rawCircles.length ? circleParams.length : pointDefs.length;
    if (!buildCount) return false;
    /* 分享链接不能打开就烧配额：先让用户确认，确认前不改动当前方案与表单；
     * 取消时返回 false，由调用方 restoreState() 恢复本地存档。 */
    if (!confirm('该分享链接包含 ' + buildCount + ' 个等时圈，打开后将逐个重建。\n' +
        '实时圈/精确圈会消耗高德配额。现在开始吗？')) {
        dropDeepLinkQuery();
        return false;
    }
    /* 确认后深链接参数已完成使命：清掉地址栏参数，之后刷新走本地存档恢复，
     * 不再重复弹窗或重复消耗额度；构建结果按正常路径写入本地存档。 */
    dropDeepLinkQuery();
    document.getElementById('mode').value = mode;
    document.getElementById('minutes').value = minutes;
    renderMinChips();
    if (circleParams.some(function (x) { return x.precise; })) {
        document.getElementById('preciseChk').checked = true;
    }
    var added = addOrigins(false);
    var builds;
    if (rawCircles.length) {
        builds = circleParams.map(function (x) {
            var comp = added[x.companyIndex];
            return function (done) {
                addCircleFrom(comp.id, x.mode, x.minutes, false, {
                    precise: x.precise, dataMode: x.dataMode,
                    departBucket: x.departBucket, departPin: x.departPin,
                    stationWalkMax: x.stationWalkMax, reverse: x.reverse, onDone: done
                });
            };
        });
    } else {
        builds = added.map(function (comp) {
            return function (done) { addCircleFrom(comp.id, mode, minutes, false, { reverse: false, onDone: done }); };
        });
    }
    var dl = { aborted: false, finished: false, idx: 0 };
    var beforeIds = {};
    circles.forEach(function (c) { beforeIds[c.id] = true; });
    var cancelBtn = document.getElementById('progCancel');
    var cancelText = cancelBtn.textContent;
    cancelBtn.textContent = '取消全部';
    function finishLink(aborted) {
        if (dl.finished) return;
        dl.finished = true;
        cancelBtn.textContent = cancelText;
        // 取消全部时不要再把用户没算完的方案勾成交集；勾选圈可能同属一个起点，
        // 所以按待建圈数判断，而不是起点数
        if (aborted || qs.get('intersect') !== '1' || builds.length < 2) return;
        var tries = 0;
        var iv = setInterval(function () {
            var ready = circles.filter(function (c) {
                return !beforeIds[c.id] && c.polygons && c.polygons.length;
            }).length;
            if (ready >= builds.length || ++tries > 120) {
                clearInterval(iv);
                document.getElementById('onlyIntersect').checked = true;
                intersectOnly = true;
                saveState();
                refreshRegions();
            }
        }, 500);
    }
    (function loop() {
        if (dl.aborted || dl.idx >= builds.length) { finishLink(dl.aborted); return; }
        builds[dl.idx++](function () {
            if (dl.aborted) { finishLink(true); return; }
            setTimeout(loop, 200);
        });
        // addCircleFrom 刚设置了本圈的取消回调：包一层让「取消」同时取消后续排队圈
        var bar = progressBar();
        var prev = bar._onCancel;
        if (prev && !prev._deepLinkWrapped) {
            var wrapped = function () { dl.aborted = true; prev(); };
            wrapped._deepLinkWrapped = true;
            bar._onCancel = wrapped;
        }
    })();
    return true;
}

/* ============ 动态加载高德 JSAPI 2.0 ============ */
/* SDK 的密钥类错误以 console 输出（跨域脚本拿不到 error 事件），这里只做识别，
 * 具体提示由 core.js 的 onKeyProblem 统一处理：显示头部提示条，不自动弹窗。 */
var KEY_ERR_RE = /INVALID_USER_DOMAIN|INVALID_USER_KEY|INVALID_USER_SCODE|USER_KEY_PLAT_NOMATCH|USERKEY_PLAT_NOMATCH/i;
function watchKeyErrors() {
    if (watchKeyErrors._on || typeof console === 'undefined') return;
    watchKeyErrors._on = true;
    ['error', 'warn', 'log'].forEach(function (m) {
        var orig = console[m] ? console[m].bind(console) : null;
        console[m] = function () {
            try {
                var parts = Array.prototype.map.call(arguments, function (a) {
                    if (typeof a === 'string') return a;
                    try { return JSON.stringify(a); } catch (e) { return String(a); }
                });
                var hit = parts.join(' ').match(KEY_ERR_RE);
                if (hit) onKeyProblem(hit[0].toUpperCase());
            } catch (e) { /* ignore */ }
            if (orig) orig.apply(null, arguments);
        };
    });
}

function loadAMap() {
    watchKeyErrors();
    window._AMapSecurityConfig = { securityJsCode: AMAP_CODE };
    var _s = document.createElement('script');
    _s.src = 'https://webapi.amap.com/maps?v=2.0&key=' + encodeURIComponent(AMAP_KEY);
    _s.onload = function () {
        AMap.plugin([
            'AMap.ArrivalRange', 'AMap.PlaceSearch', 'AMap.AutoComplete',
            'AMap.Transfer', 'AMap.Walking', 'AMap.Riding', 'AMap.Geocoder', 'AMap.LineSearch',
            'AMap.StationSearch'
        ], initApp);
    };
    _s.onerror = function () { toast('高德 JSAPI 加载失败，请检查 Key 与安全密钥，以及网络连接', 5000); };
    document.head.appendChild(_s);
}

/* ============ 全局状态 ============ */
var map;
var companies = {};   // id -> {id, name, lnglat, marker, city}
var companySeq = 0;
var cityName = '';
var circles = [];                        // {id,companyId,label,mode,minutes,color,approx,polygons,overlays,visible}，visible 即勾选状态：显示+参与交集/导出
var communities = {};                    // key -> {poi,marker,circleIds:Set,source,data:{},dom}
var circleSeq = 0;
var PALETTE = ['#2563eb', '#ea580c', '#059669', '#7c3aed', '#d97706', '#dc2626', '#0891b2', '#be185d'];
var MODE_LABEL = { 'SUBWAY,BUS': '地铁+公交', 'SUBWAY': '地铁', 'BUS': '公交', 'walk': '步行', 'ride': '骑行', 'mapbox-driving': '驾车(Mapbox)', 'mapbox-cycling': '骑行(Mapbox)', 'mapbox-walking': '步行(Mapbox)' };
var infoWindow = null;
/* 交集状态 */
var intersectOnly = false;
var intersectOverlays = [];
var intersectGeom = null;  // MultiPolygon coordinates in GCJ02
/* 两种「去掉重叠」口径的图层状态，均按各圈颜色单独绘制（需至少 2 个勾选圈；
 * 圈数不足时不渲染也不自动取消勾选）：
 *   exclusive —— 每圈独有：本圈减去其它勾选圈的并集（2 个圈时即对称差集）
 *   core      —— 去掉公共交集：每圈减去所有勾选圈的交集 */
var diffOnly = false;
var diffCoreOnly = false;
var minusLayers = {
    exclusive: { parts: [], overlays: [], infoId: 'diffInfo' },
    core: { parts: [], overlays: [], infoId: 'coreDiffInfo' }
};
/* 附近车站线路状态：结果含 markers/polylines，仅内存，随查询或起点删除清空 */
var stationRunning = false;
var stationCtrl = null;
var stationCancel = null;   // 当前附近车站检索的取消句柄，删起点时级联中止
var stationResult = null;
var stationFilter = { bus: true, metro: true, stops: true };
var hoveredStationLine = null;
var selectedStationLine = null;
var stationInfoWindow = null;   // 车站功能专用：autoMove=false，打开时不挪地图
var mapTipEl = null;
var mapTipW = 0, mapTipH = 0;
var mapTipTarget = null;

/* 前置条件禁用态与移动端抽屉摘要：候选数/圈数/起点数变化时统一刷新 */
var batchRunning = false;
var searchRunning = false;
var circlePending = 0;   // 正在异步生成几何的圈数（精确/公交/Mapbox）
var precisePending = 0;  // 其中精确圈数：重建时长时需等它完成再继续

function beginCircleWork(circle, precise) {
    circle._busy = true;
    circle._preciseWork = !!precise;   // 高精度公交圈不是 circle.precise（那个专指步行/骑行路网圈）
    circlePending++;
    if (precise) precisePending++;
    updateActionStates();
}
function endCircleWork(circle) {
    if (!circle._busy) return;
    circle._busy = false;
    circlePending = Math.max(0, circlePending - 1);
    if (circle._preciseWork) precisePending = Math.max(0, precisePending - 1);
    circle._preciseWork = false;
    updateActionStates();
    // 圈几何补齐后刷新导入点的圈内归属
    if (Object.keys(communities).length) { refreshMembership(); renderPoiList(); }
}

function updatePanelSummary() {
    var el = document.getElementById('panelSummary');
    if (!el) return;
    el.textContent = '起点 ' + companyList().length + ' 个 · 等时圈 ' + circles.length + ' 个 · 候选 ' + Object.keys(communities).length + ' 个';
}

function setBtnState(id, disabled, title) {
    var b = document.getElementById(id);
    b.disabled = disabled;
    if (title !== undefined) b.title = title;
}

function updateActionStates() {
    var count = Object.keys(communities).length;
    // 检索/批量/导入/车站与圈构建互斥：其中 #progBar 是单例，圈构建期间不能再发起新圈。
    // pois.js 在本文件之后加载：启动期第一次调用时 importRunning 还未声明，用 typeof 兜底。
    var importing = typeof importRunning !== 'undefined' && importRunning;
    var taskBusy = searchRunning || batchRunning || stationRunning || importing;
    // multi-origin.js 在本文件之后加载，启动期首次调用用 typeof 兜底
    var anyBusy = taskBusy || circlePending > 0 || (typeof multiRunning !== 'undefined' && multiRunning);
    var busyHint = '有任务正在进行，请稍候';
    setBtnState('addCircleBtn', anyBusy, anyBusy ? busyHint : '');
    setBtnState('retimeBtn', !circles.length || anyBusy, !circles.length ? '请先添加等时圈' : (anyBusy ? busyHint : ''));
    setBtnState('refreshCirclesBtn', !circles.length || anyBusy, !circles.length ? '请先添加等时圈'
        : (anyBusy ? busyHint : '清除选中圈的几何缓存并按当前算法/线网重新计算，会消耗高德配额'));
    setBtnState('recolorCirclesBtn', !circles.length || anyBusy, !circles.length ? '请先添加等时圈'
        : (anyBusy ? busyHint : '随机更换选中圈的颜色，仅改显示不重算几何'));
    setBtnState('batchBtn', !count || anyBusy, !count ? '请先检索候选地点' : (anyBusy ? busyHint : ''));
    // 导入与其它任务共用进度条：运行期间禁用，别的任务运行期间也不让点
    setBtnState('importBtn', anyBusy, anyBusy ? busyHint : '按名单逐个关键词定位，不受等时圈限制');
    setBtnState('importRetryBtn', anyBusy);
    setBtnState('clearPoiBtn', !count || anyBusy, !count ? '暂无候选地点' : (anyBusy ? busyHint : '清空全部候选地点'));
    var hasLoaded = circles.some(function (c) { return c.visible !== false && c.polygons && c.polygons.length; });
    setBtnState('searchPoiBtn', !hasLoaded || anyBusy, !hasLoaded ? '请先添加至少一个等时圈' : (anyBusy ? busyHint : '在已勾选的等时圈范围内检索住宅类地点'));
    var hasCompanies = companyList().length > 0;
    setBtnState('clearCompaniesBtn', !hasCompanies || anyBusy, !hasCompanies ? '暂无起点' : (anyBusy ? busyHint : '删除全部起点及其等时圈'));
    // 附近车站：与其它任务共享进度条，运行期间互斥
    setBtnState('stationSearchBtn', !hasCompanies || anyBusy, !hasCompanies ? '请先添加起点' : (anyBusy ? busyHint : '按真实步行路径找出起点可达的公交站与地铁站，并画出途经线路'));
    setBtnState('stationCompany', !hasCompanies || anyBusy);
    setBtnState('stationFitBtn', !stationResult || anyBusy, !stationResult ? '请先查询附近车站' : (anyBusy ? busyHint : '把视野缩放至全部线路范围'));
    setBtnState('clearStationsBtn', !stationResult || anyBusy, !stationResult ? '暂无车站线路' : (anyBusy ? busyHint : '移除地图上的车站与线路'));
    updatePanelSummary();
}
updateActionStates();

function companyList() {
    return Object.values(companies).sort(function (a, b) { return a.seq - b.seq; });
}
function firstCompany() {
    var list = companyList();
    return list.length ? list[0] : null;
}

// 地图点选新建的起点依次命名为 起点1、起点2…（搜索新建保留 POI 名，恢复时保留存量名）
function nextDefaultOriginName() {
    var max = 0;
    Object.values(companies).forEach(function (c) {
        var m = /^起点(\d+)$/.exec(c.name);
        if (m) max = Math.max(max, parseInt(m[1], 10));
    });
    return '起点' + (max + 1);
}

function isLegacyMapClickName(name) {
    return typeof name === 'string' && name.indexOf('地图选点') === 0;
}

/* ============ 点图浮窗（左键/右键共用）：此处坐标 + 设为起点 / 复制经纬度 ============
 * 左键只有坐标与按钮；右键在下方另挂各勾选圈起点到此处的公交/地铁耗时。
 * 浮窗与临时点都不写存档：点地图别处、换点或「关闭」即移除。 */
var pointIW = null;
var pointBubble = null;   // {token, marker}

function clearPointBubble() {
    if (!pointBubble) return;
    pointBubble.token = null;   // 作废在飞回调：结果不再写进已关闭的浮窗
    if (pointBubble.marker) pointBubble.marker.setMap(null);
    if (pointIW) pointIW.close();
    pointBubble = null;
}

function pointCopyText(point) {
    var txt = point.lng.toFixed(6) + ',' + point.lat.toFixed(6);
    copyText(txt, function (ok) {
        toast(ok ? '已复制经纬度 ' + txt : '复制失败，请手动复制：' + txt, ok ? 2000 : 5000);
    });
}

/* 打开浮窗并返回本次会话令牌；list 为空即左键的纯坐标气泡 */
function openPointBubble(lnglat, list) {
    var point = new AMap.LngLat(Number(lnglat.lng), Number(lnglat.lat));
    if (!isFinite(point.lng) || !isFinite(point.lat)) return null;
    clearPointBubble();
    clearSelectedStationLine();
    if (stationInfoWindow) stationInfoWindow.close();
    mapTipHide();
    var token = {};
    var marker = new AMap.CircleMarker({
        center: point, radius: 6, zIndex: 320, bubble: true,
        strokeColor: '#ffffff', strokeWeight: 2, strokeOpacity: 1,
        fillColor: '#2563eb', fillOpacity: 1
    });
    marker.setMap(map);

    var box = document.createElement('div');
    box.className = 'probe-box';
    box.innerHTML =
        '<div class="probe-head"><b>此处坐标</b>' +
        '<span class="probe-coord">' + point.lng.toFixed(6) + ', ' + point.lat.toFixed(6) + '</span></div>' +
        '<div class="probe-sys">GCJ-02（高德坐标）</div>' +
        '<div class="probe-actions">' +
        '<button type="button" class="probe-ok" title="把此处设为新起点">设为起点</button>' +
        '<button type="button" class="copy" title="复制此处经纬度">复制经纬度</button>' +
        '<button type="button" class="ghost probe-no">关闭</button></div>';
    if (list) box.appendChild(list);
    // 浮窗内的点击不再冒泡到地图：否则点按钮会顺带触发地图左键逻辑
    box.addEventListener('click', function (e) { e.stopPropagation(); });
    box.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    box.querySelector('.probe-ok').onclick = function () {
        var name = nextDefaultOriginName();
        clearPointBubble();
        addCompany(point, name);
        toast('已把此处设为起点「' + name + '」');
    };
    box.querySelector('.copy').onclick = function () { pointCopyText(point); };
    box.querySelector('.probe-no').onclick = clearPointBubble;

    if (!pointIW) {
        pointIW = new AMap.InfoWindow({
            isCustom: true, offset: new AMap.Pixel(0, -12), closeWhenClickMap: false
        });
    }
    pointIW.setContent(box);
    pointIW.open(map, point);
    pointBubble = { token: token, marker: marker };
    return token;
}

/* ============ 右键附加内容：各勾选圈起点到此处的公交/地铁耗时 ============
 * 查询走高德统一封装 amapRequest（全局 3 次/秒令牌桶 + QPS 退避重试），勾选多少个圈
 * 都只是排队；同一「起点 + 出发时段」的多个圈共用一次请求，圈自己的时长只用来判断
 * 圈内/超出几分钟。没有勾选的圈时一次请求也不发。 */
var probeCache = {};     // 同「起点 + 时段 + 目标点」只查一次：反复右键同一处不再花配额

/* 勾选的圈按「起点 + 出发时段 + 方向」分组：时段快照不同的圈（早高峰/平峰）
 * 必须分别查，反向圈与正向圈查询方向相反也不能共用一次查询；只是时长不同的圈
 * 共用一次查询。 */
function probeGroups() {
    var groups = [], seen = {};
    circles.forEach(function (c) {
        if (c.visible === false) return;
        var comp = companies[c.companyId];
        if (!comp || !comp.lnglat) return;
        var bucket = c.departBucket || '';
        var pin = c.departPin || '';
        var tag = bucket ? tpDepartTag(bucket, pin) : 'now';
        var rev = !!c.reverse;
        var key = comp.id + '|' + (comp.city || cityName || '') + '|' + tag + '|' + (rev ? 'rev' : 'fwd');
        var g = seen[key];
        if (!g) {
            g = {
                comp: comp, bucket: bucket, pin: pin, reverse: rev,
                city: comp.city || cityName || '全国', circles: []
            };
            seen[key] = g;
            groups.push(g);
        }
        g.circles.push(c);
    });
    return groups;
}

/* 圈标签：mins 为空时只列时长（结果还没出来/查询失败），否则标出圈内或超出几分钟 */
function probeChips(g, mins) {
    return g.circles.map(function (c) {
        var txt = c.minutes + '′';
        if (mins == null) return '<span>' + txt + '</span>';
        var over = mins - c.minutes;
        return '<span class="' + (over > 0 ? 'over' : 'ok') + '">' + txt +
            (over > 0 ? ' 超 ' + over + '′' : ' ✓') + '</span>';
    }).join(' · ');
}

/* 查询记忆键：起点坐标 + 时段片段 + 目标点（约 10m 网格），同键不再重复请求 */
function probeCacheKey(g, point, tag) {
    return (g.city || '') + '|' + g.comp.lnglat.lng.toFixed(4) + ',' + g.comp.lnglat.lat.toFixed(4) + '|' +
        tag + '|' + (g.reverse ? 'rev' : 'fwd') + '|' + point.lng.toFixed(4) + ',' + point.lat.toFixed(4);
}

function probeApply(row, res) {
    var g = row.g;
    if (!res || !isFinite(res.mins)) {
        row.val.textContent = (res && res.none) ? '无公交/地铁方案' : '查询失败';
        row.val.className = 'probe-val probe-fail';
        row.sub.innerHTML = '圈：' + probeChips(g, null);
        return;
    }
    row.val.className = 'probe-val';
    if (res.walk) {
        // 离起点太近时 Transfer 给不出方案，改报步行时间，圈内/超出仍按同一套判断
        row.val.innerHTML = '<span class="badge ' + badgeClass(res.mins) + '">步行 ' + res.mins + '′</span>';
        row.sub.innerHTML = '无公交/地铁方案 · 圈：' + probeChips(g, res.mins);
        return;
    }
    row.val.innerHTML = '<span class="badge ' + badgeClass(res.mins) + '">' + res.mins + '′</span>';
    row.sub.innerHTML = '换乘 ' + res.transfers + ' 次 · 圈：' + probeChips(g, res.mins);
}

/* 高德一次返回多套换乘方案（换乘次数/线路组合不同），不保证第 0 个最快，
 * 一律按总耗时取最小，避免把更慢的方案当成答案。 */
function probeFastestPlan(plans) {
    var best = null, bestSec = Infinity;
    (plans || []).forEach(function (p) {
        var sec = Number(p && p.time);
        if (!isFinite(sec) || sec <= 0) return;
        if (sec < bestSec) { bestSec = sec; best = p; }
    });
    return best || (plans && plans[0]) || null;
}

function probeRemember(key, res) {
    if (Object.keys(probeCache).length > 120) probeCache = {};
    probeCache[key] = res;
}

/* 记住结果（失败不记，下次右键可重试）并渲染；弹窗已关/已换点时只记不画 */
function probeFinish(row, ck, token, res) {
    if (!res.err) probeRemember(ck, res);
    if (!pointBubble || pointBubble.token !== token) return;
    probeApply(row, res);
}

/* 离起点太近时 Transfer 常给不出方案（「无公交/地铁方案」），此时改查步行。
 * 步行时间与出发时段无关，用单独的记忆键：换时段右键同一处也能复用，不额外花配额。 */
function probeWalkFallback(row, point, token, ck) {
    var g = row.g;
    var wk = probeCacheKey(g, point, 'walk');
    if (probeCache[wk]) { probeFinish(row, ck, token, probeCache[wk]); return; }
    amapRequest('步行规划', {
        run: function (cb) {
            var from = g.reverse ? [point.lng, point.lat] : [g.comp.lnglat.lng, g.comp.lnglat.lat];
            var to = g.reverse ? [g.comp.lnglat.lng, g.comp.lnglat.lat] : [point.lng, point.lat];
            new AMap.Walking().search(from, to, cb);
        },
        isSuccess: function (s, r) { return s === 'complete' && !!(r && r.routes && r.routes.length); },
        onDone: function (status, result) {
            if (status === 'success') {
                var mins = Math.round(Number(result.routes[0].time) / 60);
                if (isFinite(mins)) {
                    var res = { mins: mins, walk: true };
                    probeRemember(wk, res);
                    probeFinish(row, ck, token, res);
                    return;
                }
            }
            if (status === 'empty') { probeFinish(row, ck, token, { none: true }); return; }
            // 步行查询失败（配额/网络）：按无方案展示，但不写记忆，下次右键还能重试
            if (!pointBubble || pointBubble.token !== token) return;
            probeApply(row, { none: true });
        }
    });
}

function probeRun(row, point, token) {
    var g = row.g;
    var ck = probeCacheKey(g, point, g.pin ? tpDepartTag(g.bucket, g.pin) : 'now');
    if (probeCache[ck]) { probeApply(row, probeCache[ck]); return; }   // 命中本页记忆：零请求
    amapRequest('公交导航', {
        run: function (cb) {
            var ts = new AMap.Transfer({ city: g.city, policy: AMap.TransferPolicy.LEAST_TIME });
            tpApplyLeaveAt(ts, g.pin, g.bucket);
            // 反向圈表示「此处到达圈起点」的范围，查询方向也要反过来
            var from = g.reverse ? [point.lng, point.lat] : [g.comp.lnglat.lng, g.comp.lnglat.lat];
            var to = g.reverse ? [g.comp.lnglat.lng, g.comp.lnglat.lat] : [point.lng, point.lat];
            ts.search(from, to, cb);
        },
        isSuccess: function (s, r) { return s === 'complete' && !!(r && r.plans && r.plans.length); },
        onDone: function (status, result) {
            var plan = status === 'success' ? probeFastestPlan(result.plans) : null;
            var mins = plan ? Math.round(Number(plan.time) / 60) : NaN;
            if (isFinite(mins)) {
                var segs = (plan.segments || []).filter(function (sg) { return sg.transit; });
                probeFinish(row, ck, token, { mins: mins, transfers: Math.max(0, segs.length - 1) });
                return;
            }
            // 无公交/地铁方案（多为离起点太近）→ 改查步行；真正的失败才报错
            if (status === 'empty') { probeWalkFallback(row, point, token, ck); return; }
            probeFinish(row, ck, token, { err: true });
        }
    });
}

/* 右键：共用浮窗 + 各勾选圈起点到此处的公交/地铁耗时列表 */
function showRightClickProbe(lnglat) {
    var point = new AMap.LngLat(Number(lnglat.lng), Number(lnglat.lat));
    if (!isFinite(point.lng) || !isFinite(point.lat)) return;
    var groups = probeGroups();
    var list = document.createElement('div');
    list.className = groups.length ? 'probe-list' : 'probe-list probe-empty';
    if (!groups.length) {
        var hasVisible = circles.some(function (c) { return c.visible !== false; });
        list.textContent = hasVisible ? '勾选的等时圈没有可用的起点'
            : (circles.length ? '勾选要对比的等时圈，即可查看起点与此处之间的公交/地铁耗时'
                : '添加并勾选等时圈后，可在此对比起点与此处之间的公交/地铁耗时');
    }
    var rows = groups.map(function (g) {
        var item = document.createElement('div');
        item.className = 'probe-item';
        var row = document.createElement('div');
        row.className = 'probe-row';
        var dot = document.createElement('span');
        dot.className = 'probe-dot';
        dot.style.background = g.circles[0].color;
        var name = document.createElement('span');
        name.className = 'probe-name';
        name.textContent = g.comp.name + (g.reverse ? '（此处→起点）' : '');
        var val = document.createElement('span');
        val.className = 'probe-val';
        val.textContent = '查询中…';
        row.appendChild(dot);
        row.appendChild(name);
        row.appendChild(val);
        var sub = document.createElement('div');
        sub.className = 'probe-sub';
        sub.innerHTML = '圈：' + probeChips(g, null);
        item.appendChild(row);
        item.appendChild(sub);
        list.appendChild(item);
        return { g: g, val: val, sub: sub };
    });
    var token = openPointBubble(point, list);
    rows.forEach(function (r) { probeRun(r, point, token); });
}

function initApp() {
    map = new AMap.Map('container', {
        center: MAP_CENTER,
        zoom: MAP_ZOOM,
        mapStyle: 'amap://styles/light'
    });
    // 两段式建点：左键先显示此处坐标，「设为起点」才真正建点，避免拖拽/误触直接建起点
    map.on('click', function (e) {
        openPointBubble(e.lnglat);
    });
    // 右键：临时坐标点 + 各勾选圈起点到此处的公交/地铁耗时
    map.on('rightclick', function (e) {
        showRightClickProbe(e.lnglat);
    });
    // 右键同时会弹出浏览器菜单盖住浮窗：只在地图容器内禁掉，页面其它区域不受影响
    var mapEl = document.getElementById('container');
    if (mapEl) mapEl.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    map.on('movestart', mapTipHide);
    map.on('zoomstart', mapTipHide);

    var autoComplete = new AMap.AutoComplete({ input: 'companyInput' });
    autoComplete.on('select', function (e) {
        if (e.poi && e.poi.location) {
            addCompany(e.poi.location, e.poi.name);
        } else if (e.poi && e.poi.name) {
            amapRequest('地点检索', {
                run: function (cb) {
                    var ps = new AMap.PlaceSearch({ city: e.poi.district || '', citylimit: true });
                    ps.search(e.poi.name, cb);
                },
                isSuccess: function (s, r) { return s === 'complete' && !!(r && r.poiList && r.poiList.pois.length); },
                onDone: function (status, result) {
                    if (status === 'success') {
                        var p = result.poiList.pois[0];
                        addCompany(p.location, p.name);
                    } else { toast('未找到该地址坐标'); }
                }
            });
        }
        document.getElementById('companyInput').value = '';
    });

    // 各插件按需 new 独立实例（并发调用共享实例会互相取消），这里做 IP 定位兜底城市名
    // （公交路径规划需要 city 参数）；没有起点、部署方也没配 map_center 时顺便把视野落到
    // 用户所在城市，否则全国用户打开就停在默认视野上
    map.getCity(function (info) {
        if (!cityName && info.city) cityName = info.city;
        if (info && info.city && !companyList().length && !mapViewConfigured) map.setCity(info.city);
    });

    document.getElementById('addCircleBtn').onclick = onAddCircle;
    // 数据源下拉：实时线网模式支持「地铁+公交」以及单独的地铁/公交；步行/骑行/驾车保持原逻辑
    (function () {
        var modeSel = document.getElementById('mode');
        var dmSel = document.getElementById('transitDataMode');
        var dmRow = document.getElementById('transitDataRow');
        var dmHint = document.getElementById('transitDataHint');
        var dpRow = document.getElementById('departRow');
        var exRow = document.getElementById('extraLineRow');
        var revWrap = document.getElementById('reverseChkWrap');
        if (!modeSel || !dmSel) return;
        function sync() {
            var transit = modeSel.value === 'SUBWAY,BUS' || modeSel.value === 'SUBWAY' || modeSel.value === 'BUS';
            if (dmRow) dmRow.style.display = transit ? '' : 'none';
            dmSel.disabled = !transit;
            if (!transit) dmSel.value = 'legacy';
            dmSel.title = transit ? '公交/地铁等时圈的数据源' : '仅公交/地铁圈可选数据源';
            if (dmHint) dmHint.style.display = transit ? '' : 'none';
            // 出发时段、补充线路与反向勾选只对实时线网圈有效：高德到达圈接口没有这些能力
            var preciseTransit = transit && dmSel.value === 'precise';
            if (dpRow) dpRow.style.display = preciseTransit ? '' : 'none';
            if (exRow) exRow.style.display = preciseTransit ? '' : 'none';
            if (revWrap) revWrap.style.display = preciseTransit ? '' : 'none';
        }
        // 旧到达圈/Mapbox 上限 60 分钟，实时线网圈与步行/骑行可到 120。只在用户主动切换时
        // 钳制已填时长：初始化时 URL/方案包可能恢复了 90 分钟的实时圈，不能在这里抹掉。
        function clampMinutes() {
            var transit = modeSel.value === 'SUBWAY,BUS' || modeSel.value === 'SUBWAY' || modeSel.value === 'BUS';
            var maxMin = (modeSel.value.indexOf('mapbox-') === 0 || (transit && dmSel.value === 'legacy')) ? 60 : 120;
            var mi = document.getElementById('minutes');
            if (mi && Number(mi.value) > maxMin) mi.value = maxMin;
        }
        modeSel.addEventListener('change', function () { sync(); clampMinutes(); });
        dmSel.addEventListener('change', function () { sync(); clampMinutes(); });
        sync();
    })();
    document.getElementById('selectAllBtn').onclick = onSelectAll;
    document.getElementById('retimeBtn').onclick = onRetimeSelected;
    document.getElementById('refreshCirclesBtn').onclick = onRefreshSelected;
    document.getElementById('recolorCirclesBtn').onclick = onRecolorSelected;
    var holeAreaChk = document.getElementById('holeAreaChk');
    if (holeAreaChk) {
        holeAreaChk.onchange = function () {
            showHoleAreas = this.checked;
            renderHoleAreaLabels();
        };
    }
    var stationWalkInp = document.getElementById('stationWalkMax');
    if (stationWalkInp) {
        stationWalkInp.onchange = onStationWalkMaxChange;
        // 回车即提交（避免输入后还得点别处失焦才生效）
        stationWalkInp.onkeydown = function (e) {
            if (e.key === 'Enter') { e.preventDefault(); stationWalkInp.blur(); }
        };
    }
    document.getElementById('exportBtn').onclick = exportGeoJSON;
    document.getElementById('exportIntersectBtn').onclick = exportIntersectGeoJSON;
    document.getElementById('onlyIntersect').onchange = function () {
        intersectOnly = this.checked;
        refreshRegions();
        saveState();
    };
    document.getElementById('onlyDiff').onchange = function () {
        diffOnly = this.checked;
        refreshRegions();
        saveState();
    };
    document.getElementById('onlyDiffCore').onchange = function () {
        diffCoreOnly = this.checked;
        refreshRegions();
        saveState();
    };
    document.getElementById('searchPoiBtn').onclick = searchCommunities;
    document.getElementById('batchBtn').onclick = batchCommute;
    document.getElementById('clearPoiBtn').onclick = clearCommunities;
    document.getElementById('importBtn').onclick = importCandidates;
    document.getElementById('importRetryBtn').onclick = retryFailedImports;
    document.getElementById('csvBtn').onclick = exportCSV;
    document.getElementById('filterMax').oninput = renderPoiList;
    document.getElementById('sortBy').onchange = renderPoiList;

    document.getElementById('shareBtn').onclick = shareLink;
    document.getElementById('stationSearchBtn').onclick = searchNearbyStations;
    document.getElementById('clearStationsBtn').onclick = clearStationResult;
    document.getElementById('stationFitBtn').onclick = fitStationLines;
    document.getElementById('stationBusChk').onchange = function () {
        stationFilter.bus = this.checked;
        applyStationFilter();
    };
    document.getElementById('stationMetroChk').onchange = function () {
        stationFilter.metro = this.checked;
        applyStationFilter();
    };
    document.getElementById('stationStopChk').onchange = function () {
        stationFilter.stops = this.checked;
        applyStationFilter();
    };
    renderStationWalkChips();
    document.getElementById('clearCompaniesBtn').onclick = clearAllCompanies;
    document.getElementById('exportPkgBtn').onclick = exportPackage;
    document.getElementById('importPkgBtn').onclick = showPkgModal;
    document.getElementById('pkgOkBtn').onclick = onImportPackage;
    document.getElementById('pkgCancelBtn').onclick = hidePkgModal;
    // 点遮罩关闭；Esc/焦点循环由 export.js 统一绑定（焦点移出弹窗也有效）
    document.getElementById('pkgModal').addEventListener('click', function (e) {
        if (e.target === this) hidePkgModal();
    });
    // 文件选择 → 读为文本填入粘贴框（与粘贴走同一条解析路径）
    document.getElementById('pkgFile').onchange = function () {
        var f = this.files && this.files[0];
        if (!f) return;
        var reader = new FileReader();
        reader.onload = function () {
            document.getElementById('pkgText').value = String(reader.result || '');
            toast('已读取文件「' + f.name + '」，点击「导入」确认');
        };
        reader.onerror = function () { toast('文件读取失败，请重试'); };
        reader.readAsText(f);
    };

    initOriginDisplay();
    // 几何缓存先于恢复/深链接加载，使其重建时可直接命中
    loadGeomCache();
    // 深链接（?point=lng,lat&run=1…）优先于本地保存的方案
    if (!applyDeepLink()) restoreState();
    // 导入过的候选点跨会话恢复（用保存的坐标，不再调用检索接口）
    restoreImportedPois();
}

/* ============ 起点位置（任意多个） ============ */
/* ① 的两个显示开关：名字标签与地图点位独立控制，状态跨会话保存 */
var ORIGIN_LABEL_KEY = 'house_tool_origin_label';
var ORIGIN_MARKER_KEY = 'house_tool_origin_marker';
function originLabelContent(name) {
    return document.getElementById('originLabelChk').checked ? '📍 ' + escapeHtml(name) : '';
}
function applyOriginDisplay(comp) {
    if (!comp || !comp.marker) return;
    if (document.getElementById('originMarkerChk').checked) {
        comp.marker.show();
        comp.marker.setOptions({ label: { content: originLabelContent(comp.name), direction: 'top' } });
    } else {
        comp.marker.hide();
    }
}
function initOriginDisplay() {
    var labelChk = document.getElementById('originLabelChk');
    var markerChk = document.getElementById('originMarkerChk');
    labelChk.checked = safeLocalGet(ORIGIN_LABEL_KEY) !== '0';
    markerChk.checked = safeLocalGet(ORIGIN_MARKER_KEY) !== '0';
    function onToggle() {
        try {
            localStorage.setItem(ORIGIN_LABEL_KEY, labelChk.checked ? '1' : '0');
            localStorage.setItem(ORIGIN_MARKER_KEY, markerChk.checked ? '1' : '0');
        } catch (e) { /* ignore */ }
        companyList().forEach(applyOriginDisplay);
    }
    labelChk.onchange = onToggle;
    markerChk.onchange = onToggle;
}

function addCompany(lnglat, name, skipSave, keepId, opts) {
    companySeq++;
    var id = (keepId != null) ? keepId : ('S' + companySeq);
    // keepId 恢复时保证 companySeq 不回退
    if (keepId != null) {
        var m = /^S(\d+)$/.exec(keepId);
        if (m) companySeq = Math.max(companySeq, parseInt(m[1], 10));
    }
    var seq = companySeq;
    var noCenter = !!(opts && opts.noCenter);
    var knownCity = (opts && typeof opts.city === 'string') ? opts.city : '';
    var marker = new AMap.Marker({
        map: map, position: lnglat, zIndex: 200,
        label: { content: originLabelContent(name), direction: 'top' }
    });
    var item = { id: id, seq: seq, name: name, lnglat: lnglat, marker: marker, city: knownCity };
    companies[id] = item;
    applyOriginDisplay(item);
    renderChips();
    renderCompanySelects();
    if (!cityName && knownCity) cityName = knownCity;
    if (!noCenter) map.setZoomAndCenter(13, lnglat);

    // 逆地理取城市名，每个起点独立保存（跨城时公交规划需要各自 city）；
    // 恢复/导入时城市已随方案保存，跳过请求，省 N 次配额也避免启动期镜头连跳
    if (!knownCity) {
        (function (mine) {
            amapRequest('逆地理编码', {
                run: function (cb) { new AMap.Geocoder().getAddress(lnglat, cb); },
                isSuccess: function (s, r) { return s === 'complete' && !!(r && r.regeocode); },
                onDone: function (status, result) {
                    if (status !== 'success') return;
                    var ac = result.regeocode.addressComponent;
                    mine.city = (typeof ac.city === 'string' && ac.city) ? ac.city : ac.province;
                    if (!cityName && mine.city) cityName = mine.city;
                    persistCompanyCity(mine);
                }
            });
        })(item);
    }
    if (!skipSave) saveState();
    return item;
}

function removeCompany(id) {
    var c = companies[id];
    if (!c) return;
    // 级联删除该起点全部等时圈，先确认
    var cascade = circles.filter(function (x) { return x.companyId === id; }).length;
    if (cascade > 0 && !confirm('删除起点「' + c.name + '」将同时删除其 ' + cascade + ' 个等时圈，确定？')) return;
    if (c.marker) c.marker.setMap(null);
    delete companies[id];
    circles.filter(function (x) { return x.companyId === id; }).forEach(function (x) {
        // 级联中止在途查询，否则回调会把结果画到已删除的圈/起点上，留下孤儿覆盖物
        if (x._busy && x._abort) x._abort();
        x.overlays.forEach(function (o) { o.setMap(null); });
    });
    circles = circles.filter(function (x) { return x.companyId !== id; });
    if (stationResult && stationResult.companyId === id) {
        if (stationCancel) stationCancel();
        clearStationResult();
    }
    renderCircleList();
    renderChips();
    renderCompanySelects();
    afterCirclesChanged(true);
    saveState();
}

/* 清空全部起点：与逐个删除等价（级联删圈、清 POI 检索结果），但只确认一次、只刷新一次 */
function clearAllCompanies() {
    var list = companyList();
    if (!list.length) { toast('暂无起点'); return; }
    if (searchRunning || batchRunning || circlePending > 0) { toast('有任务正在进行，请稍候'); return; }
    if (!confirm('确定清空全部 ' + list.length + ' 个起点？其下 ' + circles.length + ' 个等时圈也会一并删除，且不可恢复。')) return;
    list.forEach(function (c) {
        if (c.marker) c.marker.setMap(null);
        delete companies[c.id];
    });
    circles.forEach(function (c) { c.overlays.forEach(function (o) { o.setMap(null); }); });
    circles = [];
    clearStationResult();
    renderCircleList();
    renderChips();
    renderCompanySelects();
    afterCirclesChanged(true);
    saveState();
    toast('已清空全部起点与等时圈');
}

function renderChips() {
    var box = document.getElementById('chipBox');
    box.innerHTML = '';
    var list = companyList();
    var chipColors = PALETTE;
    list.forEach(function (c, idx) {
        var div = document.createElement('div');
        div.className = 'chip';
        div.style.background = '#f9fafb';
        div.style.border = '1px solid #e5e7eb';
        var valid = !!(c.lnglat && isFinite(c.lnglat.lng) && isFinite(c.lnglat.lat));
        var coord = valid
            ? ' <span class="coord">' + Number(c.lnglat.lng).toFixed(4) + ', ' + Number(c.lnglat.lat).toFixed(4) + '</span>'
            : '';
        div.innerHTML = '<span class="dot" style="background:' + chipColors[idx % chipColors.length] + '"></span>' +
            '<span>📍 <b>' + escapeHtml(c.name) + '</b>' + coord + '</span>' +
            '<button type="button" class="x" aria-label="删除起点 ' + escapeHtml(c.name) + '">✕</button>';
        if (valid) {
            div.title = '点击定位到该起点';
            div.onclick = function () { map.panTo(c.lnglat); };
        }
        div.querySelector('.x').onclick = function (e) {
            e.stopPropagation();
            removeCompany(c.id);
        };
        box.appendChild(div);
    });
    if (!list.length) {
        box.innerHTML = '<div class="hint">尚未设置起点位置，搜索或点击地图确认后新建</div>';
    }
    updateActionStates();
}

function fillCompanySelect(sel, list) {
    fillSelect(sel, list, function (c) { return c.id; }, function (c) { return c.name; }, '先添加起点', false);
}
function renderCompanySelects() {
    var list = companyList();
    fillCompanySelect(document.getElementById('circleCompany'), list);
    // 附近车站的起点选择（与等时圈独立）
    fillCompanySelect(document.getElementById('stationCompany'), list);
    // 排序下拉：保留 max/dist，动态追加每个起点
    var sortSel = document.getElementById('sortBy');
    var sortPrev = sortSel.value || 'max';
    sortSel.innerHTML = '';
    function addOpt(v, t) {
        var o = document.createElement('option');
        o.value = v; o.textContent = t;
        sortSel.appendChild(o);
    }
    addOpt('max', '按最长通勤排序');
    list.forEach(function (c) { addOpt('c:' + c.id, '按' + c.name + '通勤排序'); });
    addOpt('dist', '按直线距离排序');
    var hasPrev = Array.from(sortSel.options).some(function (o) { return o.value === sortPrev; });
    sortSel.value = hasPrev ? sortPrev : 'max';
    // 多目的地功能也从 ① 的起点列表取地点：新增/删除/恢复起点后同步刷新（含每项「修改」下拉）
    if (typeof multiRenderList === 'function') multiRenderList();
}
