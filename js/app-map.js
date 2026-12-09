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
    sels.forEach(function (c) {
        var idx = pos[c.companyId];
        if (idx === undefined) return;
        qs.append('circle', [idx, c.mode, c.minutes, c.precise ? '1' : '0',
            c.dataMode === 'precise' ? 'p' : 'l',
            c.departBucket || '', c.departPin || '', c.stationWalkMax || 0].join(','));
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
    var points = qs.getAll('point');
    if (!points.length) return false;
    var names = qs.getAll('name');
    var added = [];
    points.forEach(function (pstr, i) {
        var parts = String(pstr).split(',');
        var lng = parseFloat(parts[0]), lat = parseFloat(parts[1]);
        if (!isFinite(lng) || !isFinite(lat) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
        added.push(addCompany(new AMap.LngLat(lng, lat), names[i] || nextDefaultOriginName(), true));
    });
    if (!added.length) return false;
    if (qs.get('run') === '1') {
        var mode = qs.get('mode') || 'SUBWAY,BUS';
        if (!MODE_LABEL[mode]) mode = 'SUBWAY,BUS';
        var minutes = parseInt(qs.get('min') || '30', 10);
        if (!isFinite(minutes) || minutes < 1) minutes = 30;
        document.getElementById('mode').value = mode;
        document.getElementById('minutes').value = minutes;
        renderMinChips();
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
            if (!isFinite(ci) || !isFinite(m) || m < 1 || !added[ci]) return null;
            var md = p.slice(1, at).join(',') || mode;
            if (!MODE_LABEL[md]) md = mode;
            var walkMax = tail === 6 ? parseInt(p[p.length - 1], 10) : NaN;
            return {
                company: added[ci], mode: md, minutes: m,
                precise: p[at + 1] === '1',
                dataMode: p[at + 2] === 'p' ? 'precise' : 'legacy',
                departBucket: tail === 6 ? (p[at + 3] || '') : '',
                departPin: tail === 6 ? (p[at + 4] || '') : '',
                stationWalkMax: isFinite(walkMax) ? walkMax : 0
            };
        }).filter(Boolean);
        var builds;
        // 只有完全没带 circle 参数的旧链接才按统一 mode/min 兜底；
        // 带了参数却全部无效说明链接损坏，不能再静默按当前表单设置建圈
        if (rawCircles.length) {
            if (!circleParams.length) { toast('分享链接的等时圈参数无法解析，已只恢复起点'); return true; }
            if (circleParams.some(function (x) { return x.precise; })) {
                document.getElementById('preciseChk').checked = true;
            }
            builds = circleParams.map(function (x) {
                return function (done) {
                    addCircleFrom(x.company.id, x.mode, x.minutes, true, {
                        precise: x.precise, dataMode: x.dataMode,
                        departBucket: x.departBucket, departPin: x.departPin,
                        stationWalkMax: x.stationWalkMax, onDone: done
                    });
                };
            });
        } else {
            builds = added.map(function (comp) {
                return function (done) { addCircleFrom(comp.id, mode, minutes, true, { onDone: done }); };
            });
        }
        if (!builds.length) return true;
        /* 分享链接不能打开就烧配额：先让用户确认，再逐圈构建；进度条「取消」升级为取消全部 */
        if (!confirm('该分享链接包含 ' + builds.length + ' 个等时圈，打开后将逐个重建。\n' +
            '实时圈/精确圈会消耗高德配额。现在开始吗？')) return true;
        var dl = { aborted: false, finished: false, idx: 0 };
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
                var ready = circles.filter(function (c) { return c.polygons && c.polygons.length; }).length;
                if (ready >= builds.length || ++tries > 60) {
                    clearInterval(iv);
                    document.getElementById('onlyIntersect').checked = true;
                    intersectOnly = true;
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
    }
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
    _s.onerror = function () { toast('高德 JSAPI 加载失败，请检查 Key 与安全密钥', 5000); };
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
/* 差集状态（要求刚好2个勾选圈；圈数不符时不渲染也不自动取消勾选） */
var diffOnly = false;
var diffOverlays = [];
var diffGeomA = null;  // 圈A有、B无（A色显示）
var diffGeomB = null;  // 圈B有、A无（B色显示）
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

function updateActionStates() {
    var count = Object.keys(communities).length;
    // 检索/批量/导入/车站与圈构建互斥：其中 #progBar 是单例，圈构建期间不能再发起新圈。
    // pois.js 在本文件之后加载：启动期第一次调用时 importRunning 还未声明，用 typeof 兜底。
    var importing = typeof importRunning !== 'undefined' && importRunning;
    var taskBusy = searchRunning || batchRunning || stationRunning || importing;
    var anyBusy = taskBusy || circlePending > 0;
    var busyHint = '有任务正在进行，请稍候';
    var addBtn = document.getElementById('addCircleBtn');
    addBtn.disabled = anyBusy;
    addBtn.title = anyBusy ? busyHint : '';
    var retimeBtn = document.getElementById('retimeBtn');
    retimeBtn.disabled = !circles.length || anyBusy;
    retimeBtn.title = !circles.length ? '请先添加等时圈' : (anyBusy ? busyHint : '');
    var refreshBtn = document.getElementById('refreshCirclesBtn');
    refreshBtn.disabled = !circles.length || anyBusy;
    refreshBtn.title = !circles.length ? '请先添加等时圈'
        : (anyBusy ? busyHint : '清除选中圈的几何缓存并按当前算法/线网重新计算，会消耗高德配额');
    var recolorBtn = document.getElementById('recolorCirclesBtn');
    recolorBtn.disabled = !circles.length || anyBusy;
    recolorBtn.title = !circles.length ? '请先添加等时圈'
        : (anyBusy ? busyHint : '随机更换选中圈的颜色，仅改显示不重算几何');
    var batchBtn = document.getElementById('batchBtn');
    batchBtn.disabled = !count || anyBusy;
    batchBtn.title = !count ? '请先检索候选地点' : (anyBusy ? busyHint : '');
    // 导入与其它任务共用进度条：运行期间禁用，别的任务运行期间也不让点
    var importBtn = document.getElementById('importBtn');
    importBtn.disabled = anyBusy;
    importBtn.title = anyBusy ? busyHint : '按名单逐个关键词定位，不受等时圈限制';
    var importRetryBtn = document.getElementById('importRetryBtn');
    importRetryBtn.disabled = anyBusy;
    var clearPoiBtn = document.getElementById('clearPoiBtn');
    clearPoiBtn.disabled = !count || anyBusy;
    clearPoiBtn.title = !count ? '暂无候选地点' : (anyBusy ? busyHint : '清空全部候选地点');
    var searchBtn = document.getElementById('searchPoiBtn');
    var hasLoaded = circles.some(function (c) { return c.visible !== false && c.polygons && c.polygons.length; });
    searchBtn.disabled = !hasLoaded || anyBusy;
    searchBtn.title = !hasLoaded ? '请先添加至少一个等时圈' : (anyBusy ? busyHint : '在已勾选的等时圈范围内检索住宅类地点');
    var clearBtn = document.getElementById('clearCompaniesBtn');
    var hasCompanies = companyList().length > 0;
    clearBtn.disabled = !hasCompanies || anyBusy;
    clearBtn.title = !hasCompanies ? '暂无起点' : (anyBusy ? busyHint : '删除全部起点及其等时圈');
    // 附近车站：与其它任务共享进度条，运行期间互斥
    var stBtn = document.getElementById('stationSearchBtn');
    var stSel = document.getElementById('stationCompany');
    stBtn.disabled = !hasCompanies || anyBusy;
    stBtn.title = !hasCompanies ? '请先添加起点' : (anyBusy ? busyHint : '按真实步行路径找出起点可达的公交站与地铁站，并画出途经线路');
    stSel.disabled = !hasCompanies || anyBusy;
    var stFit = document.getElementById('stationFitBtn');
    stFit.disabled = !stationResult || anyBusy;
    stFit.title = !stationResult ? '请先查询附近车站' : (anyBusy ? busyHint : '把视野缩放至全部线路范围');
    var stClear = document.getElementById('clearStationsBtn');
    stClear.disabled = !stationResult || anyBusy;
    stClear.title = !stationResult ? '暂无车站线路' : (anyBusy ? busyHint : '移除地图上的车站与线路');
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

/* 点图建起点两段式确认：单击弹确认层，「设为起点」才真正建点；点取消或地图他处关闭。
 * 不设自动关闭计时，避免键盘用户 Tab 到按钮前窗口已消失。 */
var originConfirm = { iw: null };
function closeOriginConfirm() {
    if (originConfirm.iw) originConfirm.iw.close();
}
function promptAddOrigin(lnglat) {
    clearSelectedStationLine();
    mapTipHide();
    closeOriginConfirm();
    var box = document.createElement('div');
    box.style.cssText = 'font-size:13px;padding:2px 4px';
    var tip = document.createElement('div');
    tip.textContent = '在此设置起点？';
    var row = document.createElement('div');
    row.style.cssText = 'margin-top:8px;text-align:right';
    var okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.textContent = '设为起点';
    okBtn.style.margin = '0';
    var noBtn = document.createElement('button');
    noBtn.type = 'button';
    noBtn.className = 'ghost';
    noBtn.textContent = '取消';
    noBtn.style.margin = '0 0 0 6px';
    okBtn.onclick = function () {
        closeOriginConfirm();
        addCompany(lnglat, nextDefaultOriginName());
    };
    noBtn.onclick = function () { closeOriginConfirm(); };
    row.appendChild(okBtn);
    row.appendChild(noBtn);
    box.appendChild(tip);
    box.appendChild(row);
    if (!originConfirm.iw) {
        originConfirm.iw = new AMap.InfoWindow({ offset: new AMap.Pixel(0, 0), closeWhenClickMap: true });
    }
    originConfirm.iw.setContent(box);
    originConfirm.iw.open(map, lnglat);
    okBtn.focus();
}

function initApp() {
    map = new AMap.Map('container', {
        center: MAP_CENTER,
        zoom: MAP_ZOOM,
        mapStyle: 'amap://styles/light'
    });
    // 两段式建点：单击先弹确认层，避免拖拽/误触直接建起点
    map.on('click', function (e) {
        promptAddOrigin(e.lnglat);
    });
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
        if (!modeSel || !dmSel) return;
        function sync() {
            var transit = modeSel.value === 'SUBWAY,BUS' || modeSel.value === 'SUBWAY' || modeSel.value === 'BUS';
            if (dmRow) dmRow.style.display = transit ? '' : 'none';
            dmSel.disabled = !transit;
            if (!transit) dmSel.value = 'legacy';
            dmSel.title = transit ? '公交/地铁等时圈的数据源' : '仅公交/地铁圈可选数据源';
            if (dmHint) dmHint.style.display = transit ? '' : 'none';
            // 出发时段与补充线路只对实时线网圈有效：高德到达圈接口没有出发时间参数
            if (dpRow) dpRow.style.display = (transit && dmSel.value === 'precise') ? '' : 'none';
            if (exRow) exRow.style.display = (transit && dmSel.value === 'precise') ? '' : 'none';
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

    // 几何缓存先于恢复/深链接加载，使其重建时可直接命中
    loadGeomCache();
    loadStationLineCache();
    // 深链接（?point=lng,lat&run=1…）优先于本地保存的方案
    if (!applyDeepLink()) restoreState();
    // 导入过的候选点跨会话恢复（用保存的坐标，不再调用检索接口）
    restoreImportedPois();
}

/* ============ 起点位置（任意多个） ============ */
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
        label: { content: '📍 ' + escapeHtml(name), direction: 'top' }
    });
    var item = { id: id, seq: seq, name: name, lnglat: lnglat, marker: marker, city: knownCity };
    companies[id] = item;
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
        var coord = (c.lnglat && isFinite(c.lnglat.lng) && isFinite(c.lnglat.lat))
            ? ' <span class="coord">' + Number(c.lnglat.lng).toFixed(4) + ', ' + Number(c.lnglat.lat).toFixed(4) + '</span>'
            : '';
        div.innerHTML = '<span class="dot" style="background:' + chipColors[idx % chipColors.length] + '"></span>' +
            '<span>📍 <b>' + escapeHtml(c.name) + '</b>' + coord + '</span>' +
            '<button type="button" class="x" aria-label="删除起点 ' + escapeHtml(c.name) + '">✕</button>';
        div.querySelector('.x').onclick = function () { removeCompany(c.id); };
        box.appendChild(div);
    });
    if (!list.length) {
        box.innerHTML = '<div class="hint">尚未设置起点位置，搜索或点击地图确认后新建</div>';
    }
    updateActionStates();
}

function fillCompanySelect(sel, list) {
    var prev = sel.value;
    sel.innerHTML = '';
    list.forEach(function (c) {
        var opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = c.name;
        sel.appendChild(opt);
    });
    if (!list.length) {
        var opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '先添加起点';
        sel.appendChild(opt);
    } else if (prev && companies[prev]) {
        sel.value = prev;
    }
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
}
