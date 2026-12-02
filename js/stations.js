
/* ============ 附近车站与途经线路（步行可达 → 线路走向） ============
 * 流程：PlaceSearch 找公交站/地铁站 → AMap.Walking 逐站算真实步行时间
 *      → 站点 address 里的线路名 → AMap.LineSearch 取折线 → 画线。
 * 公交站 POI 的 address 即途经线路列表（如「167路;18路」）；地铁站为线路名
 * （如「1号线;2号线;8号线」），查询时加「地铁」前缀更准。
 * 线路走向按「城市|线路名」用 lz-string 压缩缓存，换起点重复查询可直接复用。 */
var STATION_BUS_COLORS = ['#0891b2', '#7c3aed', '#c026d3', '#db2777', '#ea580c', '#65a30d', '#2563eb', '#b45309'];
var STATION_METRO_COLORS = ['#e4002b', '#00a650', '#f7b500', '#8e44ad', '#0087c8', '#ef7c00', '#a0a0a0', '#00b3b0'];
var STATION_MAX_CANDIDATES = 24;   // 最多对 24 个候选站做步行路径计算（控制配额与耗时）
var STATION_MAX_LINES = 50;        // 最多取 50 条线路走向（按步行时间由近到远优先）
var STATION_LINE_CACHE_KEY = 'house_tool_station_line_cache_v2'; // v2：附带 via_stops 沿途站点
var STATION_LINE_CACHE_OLD_KEY = 'house_tool_station_line_cache';
var STATION_LINE_CACHE_MAX = 120;
var STATION_LINE_CACHE_TTL = 30 * 24 * 3600 * 1000;
var stationLineCache = {};
var stationLineCacheWarned = false;
var STATION_WALK_CACHE_KEY = 'house_tool_station_walk_cache';
var stationWalkCache = loadJson(STATION_WALK_CACHE_KEY, {});

function loadStationLineCache() {
    stationLineCache = {};
    try { localStorage.removeItem(STATION_LINE_CACHE_OLD_KEY); } catch (e) { /* ignore */ }
    try {
        var o = JSON.parse(localStorage.getItem(STATION_LINE_CACHE_KEY) || '{}') || {};
        var now = Date.now(), changed = false;
        Object.keys(o).forEach(function (k) {
            var e = o[k];
            if (!e || !e.g || !e.t || now - e.t > STATION_LINE_CACHE_TTL) { changed = true; return; }
            stationLineCache[k] = e;
        });
        var keys = Object.keys(stationLineCache).sort(function (a, b) { return stationLineCache[a].t - stationLineCache[b].t; });
        while (keys.length > STATION_LINE_CACHE_MAX) { delete stationLineCache[keys.shift()]; changed = true; }
        if (changed) persistStationLineCache();
    } catch (e) { stationLineCache = {}; }
}

function persistStationLineCache() {
    try {
        localStorage.setItem(STATION_LINE_CACHE_KEY, JSON.stringify(stationLineCache));
    } catch (e) {
        // 配额超限：丢掉较旧的一半再试一次，仍失败则本次会话只留内存
        var keys = Object.keys(stationLineCache).sort(function (a, b) { return stationLineCache[a].t - stationLineCache[b].t; });
        keys.slice(0, Math.ceil(keys.length / 2)).forEach(function (k) { delete stationLineCache[k]; });
        try {
            localStorage.setItem(STATION_LINE_CACHE_KEY, JSON.stringify(stationLineCache));
        } catch (e2) {
            if (!stationLineCacheWarned) {
                stationLineCacheWarned = true;
                toast('线路走向缓存已满，本次不再写入（不影响使用）', 4000);
            }
        }
    }
}

function stationLineCacheKey(city, line) {
    return line.kind + '|' + String(city || '').replace(/市$/, '').trim() + '|' + line.name;
}

function readStationLineCache(key) {
    var e = stationLineCache[key];
    if (!e || !e.g) return null;
    if (Date.now() - e.t > STATION_LINE_CACHE_TTL) { delete stationLineCache[key]; persistStationLineCache(); return null; }
    try {
        var s = LZString.decompressFromUTF16(e.g);
        return s ? JSON.parse(s) : null;
    } catch (err) {
        delete stationLineCache[key];
        persistStationLineCache();
        return null;
    }
}

function writeStationLineCache(key, val) {
    if (typeof LZString === 'undefined') return;
    try {
        stationLineCache[key] = { t: Date.now(), g: LZString.compressToUTF16(JSON.stringify(val)) };
        var keys = Object.keys(stationLineCache).sort(function (a, b) { return stationLineCache[a].t - stationLineCache[b].t; });
        while (keys.length > STATION_LINE_CACHE_MAX) { delete stationLineCache[keys.shift()]; }
        persistStationLineCache();
    } catch (e) { /* 压缩/存储失败时只影响缓存，不影响绘制 */ }
}

function normalizeLinePath(path) {
    if (!path) return null;
    if (typeof path === 'string') path = path.split(';');
    if (!Array.isArray(path)) return null;
    var out = [];
    path.forEach(function (p) {
        var lng, lat;
        if (Array.isArray(p) && p.length >= 2) {
            lng = parseFloat(p[0]); lat = parseFloat(p[1]);
        } else if (typeof p === 'string') {
            var q = p.split(',');
            lng = parseFloat(q[0]); lat = parseFloat(q[1]);
        } else if (p && typeof p === 'object') {
            lng = parseFloat(p.lng); lat = parseFloat(p.lat);
        }
        if (isFinite(lng) && isFinite(lat)) out.push([lng, lat]);
    });
    return out.length >= 2 ? out : null;
}

// 高德 uicolor 可能是「E3002A」或「#E3002A」，统一成 6 位十六进制
function normalizeHexColor(c) {
    if (typeof c !== 'string') return '';
    c = c.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(c)) return c;
    if (/^[0-9a-fA-F]{6}$/.test(c)) return '#' + c;
    return '';
}

// via_stops 里含每站名称与 LngLat，直接复用，不额外消耗配额
function normalizeLineStops(via) {
    if (!Array.isArray(via)) return [];
    var out = [];
    via.forEach(function (s) {
        if (!s) return;
        var name = String(s.name || '').trim();
        var loc = s.location, lng, lat;
        if (Array.isArray(loc)) {
            lng = parseFloat(loc[0]); lat = parseFloat(loc[1]);
        } else if (loc && typeof loc === 'object') {
            lng = parseFloat(loc.lng); lat = parseFloat(loc.lat);
        }
        if (!name || !isFinite(lng) || !isFinite(lat)) return;
        out.push({ name: name, location: [lng, lat] });
    });
    return out;
}

// bus stop 的 address 是「167路;18路…」，地铁站是「1号线;2号线」；只保留像线路名的片段
function looksLikeLineName(s) {
    /* 先剥方向后缀再判长度：公交 address 常带「(中山公园地铁站--金汇南路吴中路)」，
     * 整串超过 20 字会被直接丢掉，857路/陆家嘴金融城4路这类线路因此整条漏检。 */
    var t = tpStripTailParens(String(s || '').trim());
    if (!t || t.length > 40) return false;
    if (/[市区县镇街道号]$/.test(t)) return false;
    if (/在建|规划|拟建|暂缓/.test(t)) return false;   // 站点 address 里会混入「(在建)19号线」
    return /路|线/.test(t);
}

/* ---------- 在建/规划线路过滤 ----------
 * 高德 LineSearch 对在建线路也可能返回站序（上海 20 号线车站 POI 的 address 直接
 * 写作「(在建)20号线一期东段」）。不拦的话，编号缺口补查会把 20 号线当成可乘坐
 * 地铁建进线网，凭空造出一条快速通道，等时圈会明显偏大。
 *
 * 证据分两档，都只存在内存里，刷新页面即清空：
 *   strong —— 名称/类型含在建标记、status 非运营、站点 POI 地址明确写「(在建)…号线」；
 *             对所有线路加载路径生效。
 *   weak   —— 编号缺口盲查的新响应完全没有首末班时间；只拦同一会话里的盲查，
 *             不拦站点地址/导航证据加载，也不写空缓存，避免把「只是缺时刻数据」的
 *             真实线路在 30 天缓存期内永久拉黑。 */
var tpUcState = { strong: {}, weak: {}, phaseStops: {} };
/* 线路编号只代表「整条线」；分期段（18号线二期）必须单独成键，否则会把运营中的
 * 18 号线主线一起拉黑。上海 18 号线二期在建、主线正常运营，实测整条 18 号线消失后
 * 银南大厦连御桥/下沙都到不了。 */
function tpUcBaseKey(name) {
    // 先剥掉「(在建)」前缀，否则 tpLineNorm 会从头截断成空串，n:20 之类的键就丢了
    var raw = String(name || '').replace(/\s+/g, '')
        .replace(/^[（(](?:在建|规划|拟建|暂缓|未开通)[）)]/, '');
    var nm = tpLineNorm(raw) || raw;
    /* 只有「[城市/地铁]N号线」这种编号线才归一成 n:N。有轨电车蓉2号线、S1号线
     * 里的数字不是线路编号，套 n:2/n:1 会与同城地铁共键——成都一条 (在建)2号线
     * 曾把有轨电车蓉2号线一起拉黑，S1号线也会被 1 号线的在建标记误伤。 */
    if (/有轨|轻轨|单轨|磁浮|磁悬浮|云巴|空轨|APM|胶轮|捷运|铁路|城际/i.test(nm)) return nm;
    var m = /^(?:[\u4e00-\u9fa5]{2,4})?(\d+)号线/.exec(nm);
    return m ? ('n:' + m[1]) : nm;   // 20号线东延伸 / 地铁20号线 / 成都地铁2号线 → n:20/n:2
}
function tpUcPhase(name) {
    var raw = String(name || '').replace(/\s+/g, '');
    var nm = tpLineNorm(raw);
    var m = /^\D*\d+号线(.*)$/.exec(nm);
    var tail = m ? m[1] : '';
    // tpLineNorm 会把括号连同内容一起剪掉，「18号线(二期)」要回原文再看一眼
    if (!tail) tail = raw.replace(/^.*?\d+号线/, '');
    if (!tail) return '';
    var pm = /(一期|二期|三期|四期|五期|东延|西延|南延|北延|延伸|支线|中段|段)/.exec(tail);
    return pm ? pm[1] : '';
}
function tpUcKey(name) {
    var base = tpUcBaseKey(name);
    var ph = tpUcPhase(name);
    return ph ? (base + '#' + ph) : base;
}
function tpUcBlocked(cityKey, name, includeWeak) {
    if (!cityKey || !name) return false;
    var k = cityKey + '|' + tpUcKey(name);
    return !!(tpUcState.strong[k] || (includeWeak && tpUcState.weak[k]));
}
function tpUcMark(kind, cityKey, name, stopName) {
    if (!cityKey || !name || !tpUcState[kind]) return;
    /* 名称/状态证据（无 stopName）直接拦整条线；站点地址证据只记在建站名，分期段
     * 同时记分期键。整条线是否拦由返回站序是否包含这些在建站决定——否则
     * 「(在建)18号线」这种泛化地址会把运营中的 18 号线主线一起拉黑。 */
    if (!stopName || tpUcPhase(name)) {
        tpUcState[kind][cityKey + '|' + tpUcKey(name)] = 1;
    }
    if (stopName) {
        var bk = cityKey + '|' + tpUcBaseKey(name);
        (tpUcState.phaseStops[bk] || (tpUcState.phaseStops[bk] = {}))[tpUcStopName(stopName)] = 1;
    }
}
function tpUcStopName(name) {
    return stationDisplayName('metro', name)
        .replace(/[（(].*$/, '').replace(/站$/, '');
}
/* 返回站序里出现任一分期在建站 → 这条很可能是「整条在建」的盲查结果。
 * 18 号线主线 26 站、二期通南路等不在其中，因此不会被误判。 */
function tpUcPhaseBlocked(cityKey, name, it) {
    var marks = tpUcState.phaseStops[cityKey + '|' + tpUcBaseKey(name)];
    if (!marks) return false;
    var stops = (it && it.s) || [];
    for (var i = 0; i < stops.length; i++) {
        if (marks[tpUcStopName(stops[i] && stops[i][0])]) return true;
    }
    return false;
}
/* gap=true 表示「编号缺口盲查」：额外要求线路名匹配请求编号，且仅对新响应要求
 * 有首末班时间；站点地址/导航证据加载不套这些规则。 */
function tpFilterLineVariants(cityKey, q, variants, gap, fresh) {
    var out = [], rejected = [];
    var qm = /(\d+)号线/.exec(q || '');
    (variants || []).forEach(function (it) {
        var nm = String((it && it.n) || q || '');
        var label = nm + String((it && it.t) || '');

        // 强证据 1：名称/类型含在建/规划等标记
        if (/在建|规划|拟建|暂缓|未开通|施工中/.test(label)) {
            tpUcMark('strong', cityKey, nm); rejected.push(nm); return;
        }
        // 强证据 2：高德线路状态字段（若返回）非「正常」
        var st = (it && it.st !== undefined) ? String(it.st)
            : ((it && it.status !== undefined) ? String(it.status) : '');
        if (st && st !== '1') {
            tpUcMark('strong', cityKey, nm); rejected.push(nm); return;
        }
        // 强证据 3：站点 POI 地址已标记该线在建（见 absorbPois）
        if (tpUcBlocked(cityKey, nm, gap)) { rejected.push(nm); return; }
        /* 分期段在建不能拉黑整条运营线：只有返回站序真的包含该期在建站，
         * 才说明查到的就是未开通的那一段（20号线一期东段）；18号线主线不含二期站，放行。 */
        if (tpUcPhaseBlocked(cityKey, nm, it)) {
            tpUcMark('strong', cityKey, nm);
            rejected.push(nm); return;
        }

        // 盲查必须真的是请求的那条轨道线，避免「20路」之类模糊命中
        if (gap && qm) {
            var hitNum = new RegExp('(^|\\D)' + qm[1] + '号线').test(nm);
            if (!hitNum || !tpRailName(nm, it && it.t)) { rejected.push(nm); return; }
        }

        // 弱证据：盲查的新响应完全没有首末班时间（在建线路通常如此）。
        // 高德 start_time/end_time 的格式是 "0600"（也兼容 "06:00"）。
        // 只对新响应生效；旧缓存没有这些字段，不能据此误杀真实线路。
        var stime = String((it && (it.stime || it.start_time)) || '').trim();
        var etime = String((it && (it.etime || it.end_time)) || '').trim();
        var hasTime = /^\d{1,2}:\d{2}/.test(stime) || /^\d{3,4}$/.test(stime) ||
            /^\d{1,2}:\d{2}/.test(etime) || /^\d{3,4}$/.test(etime);
        if (gap && fresh && !hasTime) {
            tpUcMark('weak', cityKey, nm); rejected.push(nm); return;
        }
        out.push(it);
    });
    return { list: out, rejected: rejected };
}

function splitStationLines(addr) {
    if (!addr) return [];
    return String(addr).split(/[;；,，、|/]/).map(function (s) { return s.trim(); }).filter(looksLikeLineName);
}

/* children=1 时地铁出入口会挂在父站下面，线路名可能只写在子 POI 的 address 上。
 * 父站与子站都要读，否则父站会被当成「没有线路」再花一次周边搜索。 */
function poiLineNames(p) {
    var out = [];
    function take(x) {
        if (!x) return;
        splitStationLines(x.address).forEach(function (ln) { out.push(ln); });
        if (Array.isArray(x.children)) x.children.forEach(take);
    }
    take(p);
    return out;
}
/* 在建/规划标记也可能写在子 POI 上，判断时不能只看父站 address */
function poiAddressText(p) {
    var parts = [];
    function take(x) {
        if (!x) return;
        if (x.address) parts.push(String(x.address));
        if (Array.isArray(x.children)) x.children.forEach(take);
    }
    take(p);
    return parts.join(';');
}
/* 类型码 1505xx 都是地铁站/出入口；只看 type 文本会漏掉「出入口」这类没有「地铁」字样的 POI */
function poiKind(p) {
    var tc = String((p && p.typecode) || '');
    return (tc.indexOf('1505') === 0 || String((p && p.type) || '').indexOf('地铁') >= 0) ? 'metro' : 'bus';
}

function stationGroupKey(kind, rawName) {
    var n = String(rawName || '').replace(/\s+/g, '');
    if (kind === 'metro') {
        n = n.replace(/[（(]地铁站[)）]/g, '');
        n = n.replace(/地铁站.*$/, '');
        // children 不可用或返回平铺结果时，把「人民广场1号口/出入口」并回「人民广场」
        n = n.replace(/(\d+号口|出入口).*$/, '');
    } else {
        n = n.replace(/[（(]公交站[)）]/g, '');
    }
    return kind + '|' + n;
}

function stationDisplayName(kind, rawName) {
    var n = String(rawName || '').trim();
    if (kind === 'metro') {
        n = n.replace(/[（(]地铁站[)）]/g, '');
        n = n.replace(/地铁站.*$/, '');
        n = n.replace(/(\d+号口|出入口).*$/, '');
        return n;
    }
    return n.replace(/[（(]公交站[)）]/g, '');
}

function groupStationPois(pois, kind) {
    var groups = {};
    (pois || []).forEach(function (p) {
        if (!p || !p.location) return;
        var key = stationGroupKey(kind, p.name);
        var g = groups[key];
        if (!g) {
            g = groups[key] = {
                key: key, kind: kind, name: stationDisplayName(kind, p.name),
                location: p.location, distance: Infinity,
                lineNames: [], _seen: {}
            };
        }
        // 同名站点（如地铁多个出入口、路口两侧公交站）合并；取最近的一个作为步行目标
        var dist = (p.distance != null && isFinite(p.distance)) ? p.distance : Infinity;
        if (dist < g.distance) { g.distance = dist; g.location = p.location; }
        poiLineNames(p).forEach(function (ln) {
            if (g._seen[ln]) return;
            g._seen[ln] = true;
            g.lineNames.push(ln);
        });
    });
    return Object.keys(groups).map(function (k) { return groups[k]; });
}

function stationWalkKey(from, to) {
    return from[0].toFixed(5) + ',' + from[1].toFixed(5) + '|' + to[0].toFixed(5) + ',' + to[1].toFixed(5);
}

function walkTimeToStation(from, to, cb) {
    var key = stationWalkKey(from, to);
    if (stationWalkCache[key] != null) { cb(stationWalkCache[key]); return; }
    amapRequest('步行到站', {
        run: function (cb2) { new AMap.Walking().search(from, to, cb2); },
        isSuccess: function (s, r) { return s === 'complete' && !!(r && r.routes && r.routes.length); },
        onDone: function (status, result) {
            if (status !== 'success') { cb(null); return; }
            var route = result.routes[0];
            var sec = route && route.time != null ? route.time : null;
            if (sec != null) {
                stationWalkCache[key] = sec;
                var keys = Object.keys(stationWalkCache);
                if (keys.length > 400) keys.slice(0, keys.length - 300).forEach(function (k) { delete stationWalkCache[k]; });
                saveJson(STATION_WALK_CACHE_KEY, stationWalkCache);
            }
            cb(sec);
        }
    });
}

function stationWalkLabel(sec) {
    if (sec == null) return '—';
    if (sec < 60) return '＜1′';
    return Math.round(sec / 60) + '′';
}

function pickLineColor(line, idx) {
    if (line.kind === 'metro') {
        var official = normalizeHexColor(line.geom && line.geom.uicolor);
        if (official) return official;
        return STATION_METRO_COLORS[idx % STATION_METRO_COLORS.length];
    }
    return STATION_BUS_COLORS[idx % STATION_BUS_COLORS.length];
}

function searchNearbyPois(type, center, radius, maxPages, cb) {
    var acc = [];
    function page(p) {
        var ps = new AMap.PlaceSearch({ type: type, pageSize: TP_AREA_PAGE, pageIndex: p, extensions: 'all' });
        amapRequest('附近车站检索', {
            run: function (cb2) { ps.searchNearBy('', center, radius, cb2); },
            isSuccess: function (s, r) { return s === 'complete' && !!(r && r.poiList && r.poiList.pois); },
            onDone: function (status, result) {
                if (status !== 'success') { cb(acc); return; }
                var pois = (result.poiList && result.poiList.pois) || [];
                acc = acc.concat(pois);
                if (pois.length >= TP_AREA_PAGE && p < maxPages) {
                    setTimeout(function () { page(p + 1); }, 200);
                    return;
                }
                cb(acc);
            }
        });
    }
    page(1);
}

function fetchStationLineGeom(city, line, ctrl, cb) {
    var ck = stationLineCacheKey(city, line);
    var hit = readStationLineCache(ck);
    if (hit) { cb(hit); return; }
    if (!AMap.LineSearch) { cb(null); return; }
    var searchCity = city || '全国';
    function attempt(query, isFallback) {
        amapRequest('线路走向', {
            run: function (cb2) {
                var ls = new AMap.LineSearch({ city: searchCity, extensions: 'all', pageSize: 10 });
                ls.search(query, cb2);
            },
            isSuccess: function (s, r) { return s === 'complete' && !!(r && r.lineInfo && r.lineInfo.length); },
            onDone: function (status, result) {
                if (ctrl && ctrl.aborted) { cb(null); return; }
                if (status === 'success') {
                    var list = result.lineInfo, pick = null, i;
                    for (i = 0; i < list.length; i++) {
                        if (line.kind === 'metro' && list[i].type === '地铁') { pick = list[i]; break; }
                    }
                    if (!pick && line.kind !== 'metro') {
                        for (i = 0; i < list.length; i++) {
                            if (list[i].type !== '地铁') { pick = list[i]; break; }
                        }
                    }
                    pick = pick || list[0];
                    var path = normalizeLinePath(pick.path);
                    if (!path) { cb(null); return; }
                    var stops = normalizeLineStops(pick.via_stops);
                    var val = {
                        name: pick.name || line.name,
                        start: pick.start_stop || '',
                        end: pick.end_stop || '',
                        uicolor: normalizeHexColor(pick.uicolor),
                        via: stops.length,
                        stops: stops,
                        path: path
                    };
                    writeStationLineCache(ck, val);
                    cb(val);
                    return;
                }
                // 地铁站 address 写作「1号线」，优先按「地铁1号线」查；查不到再退回原名
                if (line.kind === 'metro' && !isFallback && query !== line.name) { attempt(line.name, true); return; }
                cb(null);
            }
        });
    }
    attempt(line.kind === 'metro' ? ('地铁' + line.name) : line.name, false);
}

function fetchAllStationLines(lines, city, ctrl, onProgress, onDone) {
    var total = lines.length, started = 0, finished = 0;
    if (!total) { onDone(); return; }
    function pump() {
        while (!ctrl.aborted && started < total && started - finished < 2) {
            (function (line) {
                started++;
                fetchStationLineGeom(city, line, ctrl, function (val) {
                    finished++;
                    if (val) line.geom = val;
                    onProgress(finished, total);
                    if (finished >= total) {
                        if (!ctrl.aborted) onDone();
                        return;
                    }
                    pump();
                });
            })(lines[started]);
        }
    }
    pump();
}

function drawStationResult(result) {
    var drawn = 0;
    result.lines.forEach(function (line, idx) {
        if (!line.geom || !line.geom.path || line.geom.path.length < 2) return;
        line.color = pickLineColor(line, idx);
        line.baseWeight = line.kind === 'metro' ? 5 : 3;
        line.baseOpacity = line.kind === 'metro' ? 0.85 : 0.55;
        line.baseZ = line.kind === 'metro' ? 130 : 120;
        // 白色描边作为高亮光晕：平时不挂到地图，悬停/选中时显示
        line.halo = new AMap.Polyline({
            path: line.geom.path,
            strokeColor: '#ffffff',
            strokeWeight: line.baseWeight + 6,
            strokeOpacity: 0.95,
            lineJoin: 'round',
            zIndex: 146,
            bubble: false
        });
        var poly = new AMap.Polyline({
            path: line.geom.path,
            strokeColor: line.color,
            strokeWeight: line.baseWeight,
            strokeOpacity: line.baseOpacity,
            lineJoin: 'round',
            zIndex: line.baseZ,
            bubble: false
        });
        poly.setMap(map);
        poly.on('mouseover', function (e) {
            setHoveredStationLine(line);
            mapTipShow((line.kind === 'metro' ? '地铁 ' : '') + line.name, e);
        });
        poly.on('mousemove', function (e) { mapTipMove(e); });
        poly.on('mouseout', function () {
            setHoveredStationLine(null);
            mapTipHide();
        });
        poly.on('click', function (e) {
            mapTipHide();
            selectStationLine(line);
            showStationLineInfo(line, e && e.lnglat);
        });
        line.polyline = poly;
        drawn++;
    });
    result.stations.forEach(function (s) {
        var marker = new AMap.Marker({
            map: map,
            position: s.location,
            zIndex: 150,
            title: s.name,
            bubble: false,
            content: '<div class="st-dot' + (s.kind === 'metro' ? ' metro' : '') + '">' + (s.kind === 'metro' ? '🚇' : '🚌') + '</div>',
            offset: new AMap.Pixel(-11, -11)
        });
        marker.on('mouseover', function (e) { mapTipShow(s.name, e); });
        marker.on('mousemove', function (e) { mapTipMove(e); });
        marker.on('mouseout', function () { mapTipHide(); });
        marker.on('click', function () { mapTipHide(); showStationInfo(s); });
        s.marker = marker;
    });
    buildLineStops(result);
    applyStationFilter();
    result.drawn = drawn;
    if (result.stations.length) {
        map.setFitView(result.stations.map(function (s) { return s.marker; }), false, fitAvoid());
    }
}

/* 线路沿途站点：LineSearch 的 via_stops 已随折线返回，聚合去重后画小白点，零额外请求 */
function buildLineStops(result) {
    var mapStops = {}, stops = [];
    result.lines.forEach(function (line) {
        line.stopRefs = [];
        if (!line.geom || !Array.isArray(line.geom.stops)) return;
        var seen = {};
        line.geom.stops.forEach(function (st) {
            var key = st.name + '|' + st.location[0].toFixed(4) + ',' + st.location[1].toFixed(4);
            var item = mapStops[key];
            if (!item) {
                item = mapStops[key] = {
                    key: key, name: st.name, location: st.location,
                    lines: [], _lineSeen: {}, kinds: { bus: false, metro: false }, kind: line.kind
                };
                stops.push(item);
            }
            if (!item._lineSeen[line.key]) {
                item._lineSeen[line.key] = true;
                item.lines.push(line);
            }
            item.kinds[line.kind] = true;
            if (line.kind === 'metro') item.kind = 'metro';
            if (!seen[key]) { seen[key] = true; line.stopRefs.push(item); }
        });
    });
    result.stops = stops;
    result.stopCount = stops.length;
    stops.forEach(function (st) {
        var marker = new AMap.CircleMarker({
            center: st.location,
            radius: 2.5,
            strokeColor: st.kinds.metro ? '#dc2626' : '#0891b2',
            strokeWeight: 1,
            fillColor: '#ffffff',
            fillOpacity: 0.95,
            zIndex: 132,
            bubble: false
        });
        marker.setMap(map);
        marker.on('mouseover', function (e) { mapTipShow(st.name, e); });
        marker.on('mousemove', function (e) { mapTipMove(e); });
        marker.on('mouseout', function () { mapTipHide(); });
        marker.on('click', function () { mapTipHide(); showLineStopInfo(st); });
        st.marker = marker;
    });
}

/* 悬浮提示：跟随鼠标显示线路名/站名，不产生地图位移 */
function mapTipPoint(e) {
    if (e) {
        var oe = e.originEvent;
        if (oe && typeof oe.clientX === 'number') return { x: oe.clientX, y: oe.clientY };
        if (e.lnglat && map) {
            var p = map.lngLatToContainer(e.lnglat);
            var r = map.getContainer().getBoundingClientRect();
            return { x: r.left + p.getX(), y: r.top + p.getY() };
        }
    }
    return null;
}

function mapTipShow(text, e) {
    if (!mapTipEl) mapTipEl = document.getElementById('mapTip');
    if (!mapTipEl || !text) return;
    mapTipEl.textContent = text;
    mapTipEl.style.display = 'block';
    mapTipW = mapTipEl.offsetWidth;
    mapTipH = mapTipEl.offsetHeight;
    mapTipMove(e);
}

function mapTipMove(e) {
    if (!mapTipEl || mapTipEl.style.display === 'none') return;
    var pt = mapTipPoint(e);
    if (!pt) return;
    var pad = 14;
    var left = pt.x + pad;
    if (left + mapTipW > window.innerWidth - 8) left = pt.x - mapTipW - pad;
    if (left < 8) left = 8;
    var top = pt.y - mapTipH - 12;
    if (top < 8) top = pt.y + 18;
    mapTipEl.style.left = left + 'px';
    mapTipEl.style.top = top + 'px';
}

function mapTipHide() {
    if (!mapTipEl) mapTipEl = document.getElementById('mapTip');
    if (mapTipEl) mapTipEl.style.display = 'none';
}

function ensureStationInfoWindow() {
    if (!stationInfoWindow) {
        stationInfoWindow = new AMap.InfoWindow({ offset: new AMap.Pixel(0, -12), autoMove: false });
    }
    // 与候选点详情互斥，避免两个 InfoWindow 叠在一起
    if (infoWindow) { try { infoWindow.close(); } catch (e) { /* ignore */ } }
    return stationInfoWindow;
}

function showLineStopInfo(st) {
    var iw = ensureStationInfoWindow();
    var badges = st.lines.map(function (l) {
        return '<span class="badge" style="background:' + (l.color || '#6b7280') + '">' + escapeHtml(l.name) + '</span>';
    }).join('');
    iw.setContent(
        '<div style="font-size:13px;padding:4px 6px;max-width:280px">' +
        '<b>' + (st.kind === 'metro' ? '🚇 ' : '🚌 ') + escapeHtml(st.name) + '</b><br>' +
        '<span style="font-size:12px;color:#6b7280">' + st.lines.length + ' 条线路经过</span>' +
        '<div style="margin-top:5px;max-height:140px;overflow:auto">' + badges + '</div>' +
        '</div>'
    );
    iw.open(map, st.location);
}

function setHoveredStationLine(line) {
    if (hoveredStationLine === line) return;
    var prev = hoveredStationLine;
    hoveredStationLine = line;
    refreshStationLineVisual(prev);
    refreshStationLineVisual(line);
}

function selectStationLine(line) {
    var prev = selectedStationLine;
    selectedStationLine = (selectedStationLine === line) ? null : line;
    refreshStationLineVisual(prev);
    refreshStationLineVisual(line);
}

function clearSelectedStationLine() {
    if (!selectedStationLine) return;
    var prev = selectedStationLine;
    selectedStationLine = null;
    refreshStationLineVisual(prev);
}

function applyStationLineVisual(line, active) {
    if (!line || !line.polyline) return;
    var visible = !!stationFilter[line.kind];
    if (active && visible) {
        if (line.halo) line.halo.setMap(map);
        if (line.halo) line.halo.setOptions({ strokeWeight: line.baseWeight + 6, strokeOpacity: 0.95, zIndex: 146 });
        line.polyline.setOptions({ strokeWeight: line.baseWeight + 2, strokeOpacity: 1, zIndex: 147 });
    } else {
        if (line.halo) line.halo.setMap(null);
        line.polyline.setOptions({ strokeWeight: line.baseWeight, strokeOpacity: line.baseOpacity, zIndex: line.baseZ });
    }
    if (line.listItem) line.listItem.classList.toggle('active', active && visible);
    (line.stopRefs || []).forEach(function (st) {
        if (!st.marker) return;
        if (active) {
            st.marker.setOptions({ radius: 4, strokeWeight: 2, strokeColor: line.color, zIndex: 148 });
        } else {
            st.marker.setOptions({
                radius: 2.5, strokeWeight: 1,
                strokeColor: st.kinds.metro ? '#dc2626' : '#0891b2', zIndex: 132
            });
        }
    });
}

function refreshStationLineVisual(line) {
    if (!line) return;
    applyStationLineVisual(line, line === hoveredStationLine || line === selectedStationLine);
}

function applyStationFilter() {
    if (!stationResult) return;
    if (hoveredStationLine && !stationFilter[hoveredStationLine.kind]) mapTipHide();
    stationResult.lines.forEach(function (line) {
        if (!line.polyline) return;
        if (!stationFilter[line.kind] && hoveredStationLine === line) hoveredStationLine = null;
        if (stationFilter[line.kind]) line.polyline.show(); else line.polyline.hide();
        if (line.halo) {
            // 高亮中的线路跟随所属类型显隐
            if (!stationFilter[line.kind] || !(line === hoveredStationLine || line === selectedStationLine)) line.halo.setMap(null);
            else line.halo.setMap(map);
        }
        if (line.listItem) {
            line.listItem.classList.toggle('active', !!stationFilter[line.kind] &&
                (line === hoveredStationLine || line === selectedStationLine));
        }
    });
    stationResult.stations.forEach(function (s) {
        if (!s.marker) return;
        if (stationFilter[s.kind]) s.marker.show(); else s.marker.hide();
    });
    (stationResult.stops || []).forEach(function (st) {
        if (!st.marker) return;
        var kindOn = (stationFilter.bus && st.kinds.bus) || (stationFilter.metro && st.kinds.metro);
        if (stationFilter.stops && kindOn) st.marker.show(); else st.marker.hide();
    });
}

function fitStationLines() {
    if (!stationResult) { toast('请先查询附近车站'); return; }
    var ovs = [];
    stationResult.lines.forEach(function (line) { if (line.polyline) ovs.push(line.polyline); });
    stationResult.stations.forEach(function (s) { if (s.marker) ovs.push(s.marker); });
    if (ovs.length) map.setFitView(ovs, false, fitAvoid());
}

function showStationInfo(s) {
    var iw = ensureStationInfoWindow();
    var badges = s.lines.map(function (l) {
        return '<span class="badge" style="background:' + (l.color || '#6b7280') + '">' + escapeHtml(l.name) + '</span>';
    }).join('');
    iw.setContent(
        '<div style="font-size:13px;padding:4px 6px;max-width:280px">' +
        '<b>' + (s.kind === 'metro' ? '🚇 ' : '🚌 ') + escapeHtml(s.name) + '</b><br>' +
        '<span style="font-size:12px;color:#6b7280">步行 ' + stationWalkLabel(s.walkSec) + ' · ' + s.lines.length + ' 条线路</span>' +
        '<div style="margin-top:5px;max-height:140px;overflow:auto">' + (badges || '<span style="font-size:12px;color:#9ca3af">无线路信息</span>') + '</div>' +
        '</div>'
    );
    iw.open(map, s.location);
}

function stationLinePointNearCenter(line) {
    var c = map.getCenter();
    var best = null, bestD = Infinity;
    (line.geom.path || []).forEach(function (p) {
        var dx = p[0] - c.getLng(), dy = p[1] - c.getLat();
        var d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; best = p; }
    });
    return best || (line.geom.path && line.geom.path[0]);
}

function showStationLineInfo(line, at) {
    if (!line.geom) return;
    var iw = ensureStationInfoWindow();
    var g = line.geom;
    // 地图上点击时用点击位置，避免把视野拉到整条线中点；列表点击则用中点
    var pos = at || g.path[Math.floor(g.path.length / 2)];
    iw.setContent(
        '<div style="font-size:13px;padding:4px 6px;max-width:280px">' +
        '<b style="color:' + (line.color || '#111827') + '">' + escapeHtml(g.name) + '</b><br>' +
        '<span style="font-size:12px;color:#6b7280">' + escapeHtml(g.start || '') + (g.start && g.end ? ' → ' : '') + escapeHtml(g.end || '') +
        (g.via ? ' · 途经 ' + g.via + ' 站' : '') + '</span>' +
        '</div>'
    );
    iw.open(map, pos);
}

function renderStationWalkChips() {
    var box = document.getElementById('stationWalkChips');
    if (!box) return;
    box.innerHTML = '';
    [5, 10, 15, 20].forEach(function (m) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'ghost min-chip';
        b.textContent = m + ' 分钟';
        b.onclick = function () { document.getElementById('stationWalkMin').value = m; };
        box.appendChild(b);
    });
}

function renderStationPanel() {
    var box = document.getElementById('stationList');
    if (!box) return;
    box.innerHTML = '';
    var r = stationResult;
    if (!r) {
        box.innerHTML = '<div class="hint" style="padding:6px 2px">查询起点步行可达的公交站/地铁站，并画出途经这些站的全部线路。按真实步行路径计时，会消耗高德配额。</div>';
        updateActionStates();
        return;
    }
    var busStations = r.stations.filter(function (s) { return s.kind === 'bus'; }).length;
    var metroStations = r.stations.length - busStations;
    var busLines = r.lines.filter(function (l) { return l.kind === 'bus'; }).length;
    var metroLines = r.lines.length - busLines;
    var head = document.createElement('div');
    head.className = 'hint';
    head.style.padding = '6px 2px';
    head.textContent = '步行 ≤' + r.walkMinutes + ' 分钟：' + r.stations.length + ' 个车站（公交 ' + busStations +
        ' · 地铁 ' + metroStations + '），' + r.lines.length + ' 条线路（地铁 ' + metroLines + ' · 公交 ' + busLines + '）' +
        (r.stopCount ? '，沿途 ' + r.stopCount + ' 个站' : '') +
        (r.truncated ? '，已截断 ' + r.truncated + ' 条' : '') + (r.candidateTruncated ? '，仅分析最近 ' + STATION_MAX_CANDIDATES + ' 个候选站' : '') +
        (r.failedWalk ? '，' + r.failedWalk + ' 个站点步行计算失败已忽略' : '');
    box.appendChild(head);
    r.stations.forEach(function (s) {
        var row = document.createElement('div');
        row.className = 'poi-item station-row';
        var names = s.lines.map(function (l) { return l.name; });
        var shown = names.slice(0, 8).join('、') + (names.length > 8 ? '…' : '');
        row.innerHTML = '<div><b>' + (s.kind === 'metro' ? '🚇 ' : '🚌 ') + escapeHtml(s.name) + '</b>' +
            ' <span class="meta">步行 ' + stationWalkLabel(s.walkSec) + ' · ' + s.lines.length + ' 条线路</span></div>' +
            '<div class="meta">' + (escapeHtml(shown) || '无线路信息') + '</div>';
        row.onclick = function () {
            map.panTo(s.location);
            showStationInfo(s);
        };
        box.appendChild(row);
    });
    if (r.lines.length) {
        var det = document.createElement('details');
        det.style.marginTop = '6px';
        var sum = document.createElement('summary');
        sum.textContent = '线路清单（已画 ' + (r.drawn || 0) + ' / ' + r.lines.length + ' 条）';
        det.appendChild(sum);
        var list = document.createElement('div');
        list.className = 'line-list';
        r.lines.forEach(function (l) {
            var item = document.createElement('div');
            item.className = 'line-item';
            item.title = l.geom ? (l.geom.start + ' → ' + l.geom.end) : '未取到走向';
            var dot = document.createElement('span');
            dot.className = 'dot';
            dot.style.background = l.color || '#d1d5db';
            var nm = document.createElement('span');
            nm.className = 'nm';
            nm.textContent = (l.kind === 'metro' ? '🚇 ' : '') + l.name + (l.geom ? '' : '（无走向）') +
                (l.geom && l.geom.stops && l.geom.stops.length ? ' · ' + l.geom.stops.length + ' 站' : '');
            item.appendChild(dot);
            item.appendChild(nm);
            l.listItem = item;
            if (l === selectedStationLine) item.classList.add('active');
            item.onmouseenter = function () { setHoveredStationLine(l); };
            item.onmouseleave = function () { setHoveredStationLine(null); };
            item.onclick = function () {
                if (!l.polyline) return;
                mapTipHide();
                selectStationLine(l);
                // 线路已在当前视野内就不动镜头，只就近打开详情
                var inView = false;
                var bounds = map.getBounds();
                for (var pi = 0; pi < l.geom.path.length; pi++) {
                    if (bounds.contains(new AMap.LngLat(l.geom.path[pi][0], l.geom.path[pi][1]))) { inView = true; break; }
                }
                var pos;
                if (inView) {
                    pos = stationLinePointNearCenter(l);
                } else {
                    map.setFitView([l.polyline], false, fitAvoid());
                    pos = l.geom.path[Math.floor(l.geom.path.length / 2)];
                }
                showStationLineInfo(l, pos);
            };
            list.appendChild(item);
        });
        det.appendChild(list);
        box.appendChild(det);
    }
    updateActionStates();
}

function clearStationResult() {
    if (stationResult) {
        stationResult.lines.forEach(function (l) {
            if (l.polyline) l.polyline.setMap(null);
            if (l.halo) l.halo.setMap(null);
        });
        stationResult.stations.forEach(function (s) { if (s.marker) s.marker.setMap(null); });
        (stationResult.stops || []).forEach(function (st) { if (st.marker) st.marker.setMap(null); });
    }
    stationResult = null;
    hoveredStationLine = null;
    selectedStationLine = null;
    mapTipHide();
    if (stationInfoWindow) stationInfoWindow.close();
    renderStationPanel();
}

function searchNearbyStations() {
    if (stationRunning || searchRunning || batchRunning || circlePending > 0) { toast('有任务正在进行，请稍候'); return; }
    var companyId = document.getElementById('stationCompany').value;
    var comp = companies[companyId];
    if (!comp) { toast('请先添加起点位置'); return; }
    var walkMin = parseInt(document.getElementById('stationWalkMin').value, 10);
    if (!walkMin || walkMin < 1 || walkMin > 30) { toast('步行时长需为 1-30 分钟'); return; }
    clearStationResult();
    stationRunning = true;
    stationCtrl = { aborted: false };
    var ctrl = stationCtrl;
    updateActionStates();

    var center = [comp.lnglat.lng, comp.lnglat.lat];
    var radius = Math.min(3000, Math.max(400, Math.round(walkMin * 120)));
    var result = {
        companyId: companyId, companyName: comp.name, walkMinutes: walkMin,
        city: comp.city || cityName || '全国',
        stations: [], lines: [], drawn: 0, truncated: 0, failedWalk: 0
    };
    stationResult = result;
    var finished = false;
    function finish(cancelled, msg) {
        if (finished) return;
        finished = true;
        stationRunning = false;
        stationCtrl = null;
        progressHide();
        renderStationPanel();
        if (msg) toast(msg, 4000);
    }
    function cancel() {
        if (finished) return;
        ctrl.aborted = true;
        // 还没画任何线就取消：不留半截结果
        if (stationResult && !stationResult.drawn) stationResult = null;
        finish(true, '已取消附近车站查询');
    }
    progressShow('附近车站检索中…', cancel);

    var searchDone = 0, busPois = [], metroPois = [];
    function afterSearch() {
        if (++searchDone < 2 || ctrl.aborted) return;
        // POI 自带 cityname（如「上海市」），比启动期异步的 getCity/逆地理更可靠，避免跨城同名线路
        var allPois = busPois.concat(metroPois);
        for (var pi = 0; pi < allPois.length; pi++) {
            if (allPois[pi] && allPois[pi].cityname) { result.city = allPois[pi].cityname; break; }
        }
        var cands = groupStationPois(busPois, 'bus').concat(groupStationPois(metroPois, 'metro'));
        var speedMpm = currentWalkSpeed() * 1000 / 60;
        // 步行路径不短于直线距离：先按直线距离粗筛，省掉一批注定超时的步行请求
        cands = cands.filter(function (s) {
            return s.distance == null || !isFinite(s.distance) || s.distance <= walkMin * speedMpm * 1.35 + 80;
        });
        cands.sort(function (a, b) { return (a.distance || 0) - (b.distance || 0); });
        if (cands.length > STATION_MAX_CANDIDATES) {
            result.candidateTruncated = cands.length - STATION_MAX_CANDIDATES;
            cands = cands.slice(0, STATION_MAX_CANDIDATES);
        }
        if (!cands.length) { finish(false, '步行 ' + walkMin + ' 分钟内未找到公交站或地铁站'); return; }

        progressShow('计算步行到站时间（0/' + cands.length + '）…', cancel);
        var included = [], wi = 0, doneWalk = 0, failedWalk = 0;

        function onWalkDone() {
            if (ctrl.aborted) return;
            result.failedWalk = failedWalk;
            result.stations = included.sort(function (a, b) { return a.walkSec - b.walkSec; });
            if (!included.length) { finish(false, '步行 ' + walkMin + ' 分钟内未找到公交站或地铁站'); return; }
            collectStationLines(result);
            if (!result.lines.length) {
                finish(false, '找到 ' + included.length + ' 个车站，但未解析到线路信息（高德站点数据缺少线路字段）');
                return;
            }
            progressShow('获取线路走向（0/' + result.lines.length + '）…', cancel);
            fetchAllStationLines(result.lines, result.city, ctrl, function (done, total) {
                progressUpdate(done, total, '线路走向');
            }, function () {
                if (ctrl.aborted) return;
                drawStationResult(result);
                var msg = '步行 ≤' + walkMin + ' 分钟可达 ' + result.stations.length + ' 个车站，已画出 ' +
                    result.drawn + ' 条线路' + (result.stopCount ? '、' + result.stopCount + ' 个沿途站点' : '') +
                    (result.truncated ? '（另 ' + result.truncated + ' 条超出单次上限未画）' : '');
                finish(false, msg);
            });
        }

        function walkWorker() {
            if (ctrl.aborted || wi >= cands.length) return;
            var s = cands[wi++];
            walkTimeToStation(center, [s.location.lng, s.location.lat], function (sec) {
                if (ctrl.aborted) return;
                if (sec == null) {
                    failedWalk++;
                } else if (sec <= walkMin * 60) {
                    s.walkSec = sec;
                    included.push(s);
                }
                doneWalk++;
                progressUpdate(doneWalk, cands.length, '步行到站');
                if (doneWalk >= cands.length) { onWalkDone(); return; }
                walkWorker();
            });
        }
        for (var w = 0; w < Math.min(3, cands.length); w++) walkWorker();
    }

    searchNearbyPois('150700', center, radius, 2, function (list) { busPois = list; afterSearch(); });
    searchNearbyPois('150500', center, radius, 1, function (list) { metroPois = list; afterSearch(); });
}

/* 站点 → 线路：按步行时间由近到远收集，公交与地铁同名线路分开；超出上限截断 */
function collectStationLines(result) {
    var mapLines = {}, lines = [];
    result.stations.forEach(function (s) {
        s.lines = [];
        s.lineNames.forEach(function (nm) {
            var key = s.kind + '|' + nm;
            if (!mapLines[key]) {
                mapLines[key] = { key: key, name: nm, kind: s.kind, stationNames: [] };
                lines.push(mapLines[key]);
            }
            mapLines[key].stationNames.push(s.name);
            s.lines.push(mapLines[key]);
        });
    });
    // 地铁优先（走向更常用），其余保持按步行时间的站点顺序
    lines.sort(function (a, b) {
        if (a.kind === b.kind) return 0;
        return a.kind === 'metro' ? -1 : 1;
    });
    if (lines.length > STATION_MAX_LINES) {
        result.truncated = lines.length - STATION_MAX_LINES;
        lines = lines.slice(0, STATION_MAX_LINES);
    }
    result.lines = lines;
}
