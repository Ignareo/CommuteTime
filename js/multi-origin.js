/* ============ 多目的地公交地铁最优出发点 ============
 * 目标：在若干地点、各自方向与时刻的约束下，找公交/地铁总耗时最短的出发点。
 * 做法：① 每个地点周边检索 1 次站点 POI；② 合并站点途经线路，按线路缓存加载站序；
 *      ③ 建一张共享的站点-线路图，对每个地点做一次本地松弛；
 *      ④ 对全图站点 + 地点本身用「步行 + 站点时间」评分，取多个空间上分离的局部最优；
 *      ⑤ 只对少数局部最优候选做真实 AMap.Transfer 复核（约 10~20 次），标在地图上。
 * 方向口径：
 *   dir='to'   该地点是到达点：候选点 → 该地点（导航查 P→L）
 *   dir='from' 该地点是出发点：该地点 → 候选点（导航查 L→P）
 * 每个地点独立保存出发/到达时刻，缓存键按方向与时段隔离。 */
var MULTI_PLACES_KEY = 'house_tool_multi_places';
var MULTI_NAV_KEY = 'house_tool_multi_nav_cache';
var MULTI_NAV_TTL = 3 * 24 * 3600 * 1000;
var MULTI_NAV_NOSOL_TTL = 12 * 3600 * 1000;
var MULTI_AREA_RADIUS = 1200;          // 每个地点周边站点检索半径（米）
var MULTI_MAX_LINES = 80;              // 最多加载的线路数，避免线路查询失控
var MULTI_MAX_VERIFY_CALLS = 18;       // 真实导航复核总调用上限（候选数 × 地点数）
var MULTI_MIN_PICK_DIST = 700;         // 多个局部最优候选的最小间距（米）
var MULTI_NAV_CACHE_MAX = 200;         // 导航/步行缓存条目上限，控制 localStorage 体积

var multiPlaces = loadJson(MULTI_PLACES_KEY, []);
if (!Array.isArray(multiPlaces)) multiPlaces = [];
var multiPlaceSeq = 0;
var multiRunning = false;
var multiRunSeq = 0;
var multiCancelFlag = false;
var multiOverlays = [];
var multiActiveCity = '';
var multiNavCache = loadJson(MULTI_NAV_KEY, {});
if (!multiNavCache || typeof multiNavCache !== 'object') multiNavCache = {};

(function normalizeMultiPlaces() {
    var out = [];
    multiPlaces.forEach(function (p) {
        if (!p || !isFinite(Number(p.lng)) || !isFinite(Number(p.lat))) return;
        var q = {
            id: p.id || '',
            name: String(p.name || '未命名地点'),
            lng: Number(p.lng),
            lat: Number(p.lat),
            city: String(p.city || ''),
            dir: p.dir === 'from' ? 'from' : 'to',
            mode: p.mode || 'wd-am',
            time: p.time || '08:00',
            weights: []
        };
        if (q.mode !== 'now' && !TP_DEPART_PRESET[q.mode]) q.mode = 'wd-am';
        q.time = tpNormalizeHm(q.time) || (TP_DEPART_PRESET[q.mode] && TP_DEPART_PRESET[q.mode].hm) || '08:00';
        (Array.isArray(p.weights) ? p.weights : []).forEach(function (r) {
            if (!Array.isArray(r) || r.length < 2) return;
            var mn = Number(r[0]), w = Number(r[1]);
            if (isFinite(mn) && mn >= 0 && isFinite(w) && w >= 0) q.weights.push([mn, w]);
        });
        if (!q.id) q.id = 'mp' + (++multiPlaceSeq);
        else {
            var n = parseInt(String(q.id).replace(/\D/g, ''), 10);
            if (isFinite(n) && n > multiPlaceSeq) multiPlaceSeq = n;
        }
        out.push(q);
    });
    multiPlaces = out;
})();

function multiSavePlaces() {
    // 只写非空字段，权重用 [阈值, 权重] 紧凑数组，减少 localStorage 占用
    var data = multiPlaces.map(function (p) {
        var o = { id: p.id, name: p.name, lng: p.lng, lat: p.lat, dir: p.dir, mode: p.mode, time: p.time };
        if (p.city) o.city = p.city;
        if (p.weights && p.weights.length) o.weights = p.weights;
        return o;
    });
    saveJson(MULTI_PLACES_KEY, data);
}

/* 权重：默认 1；命中「耗时 > 阈值」的规则里取阈值最大的一条 */
function multiPlaceWeight(p, sec) {
    if (sec == null || !isFinite(sec) || !p.weights || !p.weights.length) return 1;
    var w = 1, bestMin = -Infinity;
    for (var i = 0; i < p.weights.length; i++) {
        var r = p.weights[i];
        if (!r) continue;
        var mn = Number(r[0]), val = Number(r[1]);
        if (!isFinite(mn) || !isFinite(val)) continue;
        if (sec > mn * 60 && mn > bestMin) { bestMin = mn; w = val; }
    }
    return w;
}

function multiNowHm() {
    var d = new Date();
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
}

/* 搜索名字添加地点时，同时确保它也出现在 ① 起点位置里；已有同坐标起点则不重复添加 */
function multiEnsureCompany(name, lng, lat, city) {
    if (typeof addCompany !== 'function' || !window.AMap || !window.map) return;
    var list = (typeof companyList === 'function') ? companyList() : [];
    for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (c && c.lnglat && tpDist([c.lnglat.lng, c.lnglat.lat], [lng, lat]) < 20) return;
    }
    addCompany(new AMap.LngLat(lng, lat), name, false, null, {
        noCenter: true, city: city || ''
    });
}

function multiPlaceTiming(p) {
    var mode = p.mode || 'now';
    if (mode === 'now') {
        var b0 = tpDepartBucket();
        return { bucket: b0, pin: '', tag: tpDepartTag(b0, ''), label: '现在出发' };
    }
    var preset = TP_DEPART_PRESET[mode];
    var bucket = preset ? mode : 'wd-am';
    var pin = (preset && preset.hm) || tpNormalizeHm(p.time) || '08:00';
    return {
        bucket: bucket, pin: pin, tag: tpDepartTag(bucket, pin),
        label: (tpDepartLabel(bucket) || '自定义') + ' ' + pin
    };
}

function multiClearResult() {
    var box = document.getElementById('multiResult');
    if (box) box.innerHTML = '';
    multiOverlays.forEach(function (m) {
        try { m.setMap(null); } catch (e) { /* ignore */ }
    });
    multiOverlays = [];
}

function multiRenderCompanySelect() {
    var sel = document.getElementById('multiCompanySel');
    if (!sel) return;
    var prev = sel.value;
    var list = (typeof companyList === 'function') ? companyList() : [];
    sel.innerHTML = '';
    if (!list.length) {
        var none = document.createElement('option');
        none.value = '';
        none.textContent = '暂无已设置的起点';
        sel.appendChild(none);
        sel.disabled = true;
        return;
    }
    sel.disabled = multiRunning;
    list.forEach(function (c) {
        var opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = c.name;
        sel.appendChild(opt);
    });
    if (prev && list.some(function (c) { return c.id === prev; })) sel.value = prev;
}

function multiHasPlaceAt(lng, lat, skip) {
    return multiPlaces.some(function (p) {
        return p !== skip && tpDist([p.lng, p.lat], [lng, lat]) < 15;
    });
}

function multiAddFromCompany() {
    if (multiRunning) return;
    var sel = document.getElementById('multiCompanySel');
    var comp = sel && companies[sel.value];
    if (!comp || !comp.lnglat) { toast('请先在 ① 设置起点位置'); return; }
    var lng = comp.lnglat.lng, lat = comp.lnglat.lat;
    if (multiHasPlaceAt(lng, lat)) { toast('该起点已在多目的地列表中'); return; }
    multiAddPlace({
        name: comp.name, lng: lng, lat: lat,
        city: comp.city || cityName || ''
    });
}

/* 把已有目的地替换为 ① 中已设起点，保留其方向、时刻与权重规则 */
function multiReplacePlaceWithCompany(p, comp) {
    if (multiRunning || !comp || !comp.lnglat) return;
    var lng = comp.lnglat.lng, lat = comp.lnglat.lat;
    if (tpDist([p.lng, p.lat], [lng, lat]) < 15) return;
    if (multiHasPlaceAt(lng, lat, p)) { toast('该起点已在多目的地列表中'); return; }
    p.name = comp.name;
    p.lng = lng;
    p.lat = lat;
    p.city = comp.city || cityName || '';
    multiSavePlaces();
    multiRenderList();
    multiClearResult();
    toast('已修改为：' + p.name);
}

function multiRenderList() {
    multiRenderCompanySelect();
    var box = document.getElementById('multiList');
    if (!box) return;
    box.innerHTML = '';
    if (!multiPlaces.length) {
        var empty = document.createElement('div');
        empty.className = 'hint';
        empty.textContent = '添加多个地点；每个地点可单独设置「到达 / 出发」方向和时刻，计算总耗时最短的出发点。';
        box.appendChild(empty);
        return;
    }
    multiPlaces.forEach(function (p) {
        var item = document.createElement('div');
        item.className = 'multi-item';

        var head = document.createElement('div');
        head.className = 'multi-item-head';
        // 目的地名字本身就是下拉框：首项固定为当前地点，其余为 ① 中已设起点
        var nameSel = document.createElement('select');
        nameSel.className = 'multi-name';
        nameSel.title = '点击从 ① 起点位置选择地点替换当前目的地（保留方向、时刻与权重规则）';
        var curOpt = document.createElement('option');
        curOpt.value = 'cur';
        curOpt.textContent = p.name;
        curOpt.title = p.name + '（' + p.lng.toFixed(5) + ', ' + p.lat.toFixed(5) + '）';
        nameSel.appendChild(curOpt);
        ((typeof companyList === 'function') ? companyList() : []).forEach(function (c) {
            if (!c.lnglat || tpDist([p.lng, p.lat], [c.lnglat.lng, c.lnglat.lat]) < 15) return;
            var opt = document.createElement('option');
            opt.value = c.id;
            opt.textContent = c.name;
            opt.title = c.name + '（' + c.lnglat.lng.toFixed(5) + ', ' + c.lnglat.lat.toFixed(5) + '）';
            nameSel.appendChild(opt);
        });
        nameSel.disabled = multiRunning || nameSel.options.length === 1;
        nameSel.onchange = function () {
            var id = nameSel.value;
            if (id !== 'cur' && !multiRunning) multiReplacePlaceWithCompany(p, companies[id]);
            nameSel.value = 'cur';
        };
        var del = document.createElement('button');
        del.type = 'button';
        del.className = 'ghost';
        del.textContent = '删除';
        del.onclick = function () {
            if (multiRunning) return;
            multiPlaces = multiPlaces.filter(function (x) { return x.id !== p.id; });
            multiSavePlaces();
            multiRenderList();
            multiClearResult();
        };
        head.appendChild(nameSel);
        head.appendChild(del);
        item.appendChild(head);

        var row = document.createElement('div');
        row.className = 'multi-item-row';

        var dirSel = document.createElement('select');
        dirSel.title = '该地点是到达点还是出发点';
        [['to', '到达：候选点 → 此处'], ['from', '出发：此处 → 候选点']].forEach(function (o) {
            var opt = document.createElement('option');
            opt.value = o[0];
            opt.textContent = o[1];
            dirSel.appendChild(opt);
        });
        dirSel.value = p.dir;
        dirSel.onchange = function () {
            if (multiRunning) return;
            p.dir = dirSel.value;
            multiSavePlaces();
            multiClearResult();
        };

        var timeSel = document.createElement('select');
        timeSel.title = '该地点的出发/到达时刻';
        TP_DEPART_OPTIONS.forEach(function (o) {
            var opt = document.createElement('option');
            opt.value = o[0];
            opt.textContent = o[1];
            timeSel.appendChild(opt);
        });
        timeSel.value = p.mode;

        var timeInp = document.createElement('input');
        timeInp.type = 'time';
        timeInp.step = '60';
        timeInp.value = p.mode === 'now'
            ? multiNowHm()
            : ((TP_DEPART_PRESET[p.mode] && TP_DEPART_PRESET[p.mode].hm) || p.time);
        timeInp.title = '任意分钟时刻（修改后自动切换为自定义工作日/周末）';
        timeSel.onchange = function () {
            if (multiRunning) return;
            var oldMode = p.mode;
            p.mode = timeSel.value;
            if (p.mode !== 'now' && !TP_DEPART_PRESET[p.mode]) p.mode = 'wd-am';
            if (tpIsCustomPick(p.mode)) {
                if (!tpIsCustomPick(oldMode)) {
                    var curHm = tpNormalizeHm(timeInp.value);
                    if (curHm) p.time = curHm;
                }
                if (!tpNormalizeHm(p.time)) p.time = '08:00';
                timeInp.value = p.time;
            } else if (p.mode === 'now') {
                timeInp.value = multiNowHm();
            } else {
                timeInp.value = TP_DEPART_PRESET[p.mode].hm;
            }
            multiSavePlaces();
            multiClearResult();
        };
        timeInp.onchange = function () {
            if (multiRunning) return;
            var hm = tpNormalizeHm(timeInp.value);
            if (!hm) {
                timeInp.value = p.mode === 'now'
                    ? multiNowHm()
                    : ((TP_DEPART_PRESET[p.mode] && TP_DEPART_PRESET[p.mode].hm) || p.time);
                toast('请输入有效的时刻，格式 HH:mm');
                return;
            }
            p.time = hm;
            if (!tpIsCustomPick(p.mode)) {
                p.mode = 'custom-wd';
                timeSel.value = p.mode;
            }
            multiSavePlaces();
            multiClearResult();
        };

        row.appendChild(dirSel);
        item.appendChild(row);

        var timeRow = document.createElement('div');
        timeRow.className = 'multi-item-row';
        timeRow.appendChild(timeSel);
        timeRow.appendChild(timeInp);
        item.appendChild(timeRow);

        var wHead = document.createElement('div');
        wHead.className = 'multi-item-row multi-weight-head';
        var wHint = document.createElement('span');
        wHint.className = 'hint';
        wHint.textContent = '权重规则（默认 1）';
        wHint.title = '超过设定分钟数后按对应权重计入总代价；命中多条时取阈值最大的一条';
        var wAdd = document.createElement('button');
        wAdd.type = 'button';
        wAdd.className = 'ghost';
        wAdd.textContent = '＋规则';
        wAdd.onclick = function () {
            if (multiRunning) return;
            if (!p.weights) p.weights = [];
            var last = p.weights[p.weights.length - 1];
            p.weights.push(last ? [Number(last[0]) + 15, Number(last[1]) * 2] : [0, 1]);
            multiSavePlaces();
            multiRenderList();
            multiClearResult();
        };
        wHead.appendChild(wHint);
        wHead.appendChild(wAdd);
        item.appendChild(wHead);

        (p.weights || []).forEach(function (rule, idx) {
            var wr = document.createElement('div');
            wr.className = 'multi-item-row multi-weight-rule';
            var t1 = document.createElement('span');
            t1.textContent = '超过';
            var minInp = document.createElement('input');
            minInp.type = 'number';
            minInp.min = '0';
            minInp.step = '1';
            minInp.value = rule[0];
            minInp.title = '阈值（分钟）';
            var t2 = document.createElement('span');
            t2.textContent = '分钟→权重';
            var wInp = document.createElement('input');
            wInp.type = 'number';
            wInp.min = '0';
            wInp.step = '0.1';
            wInp.value = rule[1];
            wInp.title = '权重';
            var delW = document.createElement('button');
            delW.type = 'button';
            delW.className = 'ghost';
            delW.textContent = '✕';
            delW.title = '删除该权重规则';
            function applyWeightRule() {
                if (multiRunning) return;
                var mn = Number(minInp.value), val = Number(wInp.value);
                if (!isFinite(mn) || mn < 0 || !isFinite(val) || val < 0) {
                    toast('阈值和权重需为非负数字');
                    minInp.value = p.weights[idx][0];
                    wInp.value = p.weights[idx][1];
                    return;
                }
                p.weights[idx] = [mn, val];
                multiSavePlaces();
                multiClearResult();
            }
            minInp.onchange = applyWeightRule;
            wInp.onchange = applyWeightRule;
            delW.onclick = function () {
                if (multiRunning) return;
                p.weights.splice(idx, 1);
                multiSavePlaces();
                multiRenderList();
                multiClearResult();
            };
            wr.appendChild(t1);
            wr.appendChild(minInp);
            wr.appendChild(t2);
            wr.appendChild(wInp);
            wr.appendChild(delW);
            item.appendChild(wr);
        });
        box.appendChild(item);
    });
}

function multiUpdateButtons() {
    ['multiRunBtn', 'multiAddBtn', 'multiAddCompanyBtn', 'multiClearBtn'].forEach(function (id) {
        var el = document.getElementById(id);
        if (el) el.disabled = multiRunning;
    });
    multiRenderList();
    if (typeof updateActionStates === 'function') updateActionStates();
}

function multiAddPlace(place) {
    place.id = 'mp' + (++multiPlaceSeq);
    place.dir = place.dir === 'from' ? 'from' : 'to';
    place.mode = place.mode || 'wd-am';
    place.time = place.time || '08:00';
    multiPlaces.push(place);
    multiSavePlaces();
    multiRenderList();
    multiClearResult();
    toast('已添加地点：' + place.name);
}

function multiAddFromInput() {
    if (multiRunning) return;
    var inp = document.getElementById('multiPlaceInput');
    if (!inp) return;
    var raw = inp.value.trim();
    if (!raw) { toast('请输入地点名或经纬度'); return; }
    var m = raw.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (m) {
        var lng = parseFloat(m[1]), lat = parseFloat(m[2]);
        if (!(lng >= -180 && lng <= 180 && lat >= -90 && lat <= 90)) { toast('经纬度超出范围'); return; }
        multiAddPlace({ name: lng.toFixed(5) + ',' + lat.toFixed(5), lng: lng, lat: lat, city: cityName || '' });
        inp.value = '';
        return;
    }
    if (!window.AMap || !AMap.PlaceSearch) { toast('地图尚未加载完成，请稍候'); return; }
    var city = cityName || '';
    var cached = geocodeCache[geoKey(raw, city)];
    if (cached) {
        var cp = poiFromEntry(cached);
        var cName = cp.name || raw, cLng = cp.location.lng, cLat = cp.location.lat;
        multiAddPlace({ name: cName, lng: cLng, lat: cLat, city: city });
        multiEnsureCompany(cName, cLng, cLat, city);
        inp.value = '';
        return;
    }
    amapRequest('地点检索', {
        run: function (cb) {
            var ps = new AMap.PlaceSearch({ city: city || '', citylimit: !!city, pageSize: 1, extensions: 'base' });
            ps.search(raw, cb);
        },
        isSuccess: function (s, r) { return s === 'complete' && !!(r && r.poiList && r.poiList.pois && r.poiList.pois.length); },
        onDone: function (status, result) {
            if (status !== 'success') { toast('地点定位失败，请尝试更完整的名称或直接输入经纬度'); return; }
            var poi = result.poiList.pois[0];
            rememberPoi(poi, raw, city);
            var pName = poi.name || raw, pLng = poi.location.lng, pLat = poi.location.lat;
            var pCity = poi.cityname || city;
            multiAddPlace({ name: pName, lng: pLng, lat: pLat, city: pCity });
            multiEnsureCompany(pName, pLng, pLat, pCity);
            inp.value = '';
        }
    });
}

function multiClearAll() {
    if (multiRunning) return;
    if (multiPlaces.length && !confirm('清空全部多目的地地点和计算结果？')) return;
    multiPlaces = [];
    multiSavePlaces();
    multiRenderList();
    multiClearResult();
    var inp = document.getElementById('multiPlaceInput');
    if (inp) inp.value = '';
}

/* ---------- 线路查询（复用 tpLineCache / tpFilterLineVariants，与等时圈同口径） ---------- */
function multiLineQuery(cityKey, kind, raw) {
    var nm = String(raw || '').replace(/\s+/g, '');
    if (!nm) return '';
    var railLike = kind === 'metro';
    if (!railLike) {
        var nmCls = tpSpeedClassFor(cityKey, 'BUS', nm);
        railLike = nmCls !== 'BUS' && nmCls !== 'FERRY';
    }
    if (railLike) {
        var se = tpSpecialEntry(cityKey, nm);
        if (se) return se.n;
        nm = tpStripTailParens(nm);
        if (!nm) return '';
        se = tpSpecialEntry(cityKey, nm);
        if (se) return se.n;
        if (tpLineNorm(nm, cityKey) === '市域机场线') return '市域机场线';
        if (/^(地铁|轨道交通|轨道)/.test(nm)) return nm;
        nm = nm.replace(/(内圈|外圈)$/, '');
        return (/\d+号线/.test(nm) && !tpRailName(nm)) ? ('地铁' + nm) : nm;
    }
    return nm.replace(/[（(].*$/, '');
}

function multiLoadLine(cityKey, searchCity, q, cb) {
    var ck = cityKey + '|' + q;
    var hit = tpLineCache.get(ck);
    if (hit) {
        var f0 = tpFilterLineVariants(cityKey, q, hit, false, false);
        cb(f0.list.length ? f0.list : null);
        return;
    }
    if (!AMap.LineSearch || !searchCity) { cb(null); return; }
    var alias = tpQueryAlias(cityKey, q);
    amapRequest('线路查询', {
        run: function (cb2) {
            var ls = new AMap.LineSearch({
                city: searchCity, extensions: 'all',
                pageSize: (alias && alias !== q) ? TP_AREA_PAGE : 20, pageIndex: 1
            });
            ls.search(alias || q, cb2);
        },
        isSuccess: function (s, r) { return s === 'complete' && !!(r && r.lineInfo && r.lineInfo.length); },
        onDone: function (st, result) {
            if (st !== 'success') { cb(null); return; }
            var out = [];
            (result.lineInfo || []).forEach(function (it) {
                var stops = normalizeLineStops(it.via_stops);
                if (stops.length < 2) return;
                var v = {
                    n: String(it.name || q),
                    t: String(it.type || ''),
                    s: stops.map(function (x) { return [x.name, x.location[0], x.location[1]]; }),
                    p: normalizeLinePath(it.path) || []
                };
                if (it.status !== undefined && it.status !== null) v.st = it.status;
                if (it.stime || it.start_time) v.stime = it.stime || it.start_time;
                if (it.etime || it.end_time) v.etime = it.etime || it.end_time;
                out.push(v);
            });
            if (!out.length) { cb(null); return; }
            var f = tpFilterLineVariants(cityKey, q, out, false, true);
            if (alias && alias !== q) {
                var wantLoose = tpNameLoose(q);
                f.list = f.list.filter(function (v) { return tpNameLoose(v.n) === wantLoose; });
            }
            if (!f.list.length) { cb(null); return; }
            tpLineCache.set(ck, f.list);
            cb(f.list);
        }
    });
}

/* ---------- 共享线网图 ---------- */
function multiBuildGraph(cityKey, stationMap, loadedLines, walkMs) {
    var nodes = {}, nodeList = [], routes = [], inc = {};
    function ensureNode(kind, name, lng, lat) {
        var key = stationGroupKey(kind, name);
        if (!key || key.slice(-1) === '|') return null;
        var n = nodes[key];
        if (!n) {
            n = nodes[key] = {
                key: key, kind: kind, name: stationDisplayName(kind, name),
                lng: Number(lng), lat: Number(lat)
            };
            nodeList.push(n);
        }
        return n;
    }
    Object.keys(stationMap).forEach(function (k) {
        var s = stationMap[k];
        ensureNode(s.kind, s.name, s.lng, s.lat);
    });
    loadedLines.forEach(function (v) {
        var stops = v.s || [];
        if (stops.length < 2) return;
        var mode = (tpRailName(v.n, v.t) || tpSpecialEntry(cityKey, v.n)) ? 'SUBWAY' : 'BUS';
        var cls = tpSpeedClassFor(cityKey, mode, v.n, v.t);
        var expressHint = cls === 'BUS' && tpBusExpressLikely(v.n, v.s);
        var base = {
            name: String(v.n || ''), type: String(v.t || ''), mode: mode,
            cls: cls, expressHint: expressHint, params: {}
        };
        function addVariant(seqStops) {
            var keys = [], coords = [], segM = [], prev = null;
            seqStops.forEach(function (st) {
                var p = [Number(st[1]), Number(st[2])];
                if (!isFinite(p[0]) || !isFinite(p[1])) {
                    keys.push(null); coords.push(null); segM.push(0); prev = null; return;
                }
                var nd = ensureNode(mode === 'SUBWAY' ? 'metro' : 'bus', st[0], p[0], p[1]);
                keys.push(nd ? nd.key : null);
                coords.push(p);
                segM.push(prev ? tpDist(prev, p) : 0);
                prev = p;
            });
            routes.push({ base: base, keys: keys, coords: coords, segM: segM });
        }
        addVariant(stops);
        addVariant(stops.slice().reverse());
    });

    function routeParams(r, bucket) {
        var bk = bucket || '';
        if (r.params && r.params[bk]) return r.params[bk];
        var b = r.base;
        var info = tpLineSpeedInfo(cityKey, b.mode, b.name, bucket, b.type);
        var cls = info ? info.cls : b.cls;
        var expressHint = !info && b.cls === 'BUS' && b.expressHint;
        var specCls = expressHint ? 'EXPRESSBUS' : cls;
        var spec = TP_SPEED_SPEC[specCls] || TP_SPEED_SPEC[b.mode] || TP_SPEED_SPEC.SUBWAY;
        var spd = info ? info.speed
            : (expressHint
                ? (tpCitySpeedPrior(cityKey, 'EXPRESSBUS', bucket) || tpSpeedPriorFor(cityKey, 'EXPRESSBUS', b.name))
                : (tpCitySpeedPrior(cityKey, cls, bucket) || tpSpeedPriorFor(cityKey, cls, b.name)));
        if (!(spd > 0)) spd = spec.prior;
        var wait = info ? info.wait : spec.wait;
        var hop = info ? info.hop : spec.hop;
        var dwell = tpSpeedDwellSec(specCls);
        var vms = spd * 1000 / 3600;
        var cum = [0];
        for (var i = 1; i < r.keys.length; i++) {
            cum[i] = cum[i - 1] + (r.segM[i] || 0) / vms + hop;
        }
        var p = { wait: wait, hop: hop, dwell: dwell, spd: spd, cls: cls, cum: cum };
        if (!r.params) r.params = {};
        r.params[bk] = p;
        return p;
    }

    routes.forEach(function (r) {
        for (var i = 0; i < r.keys.length; i++) {
            var k = r.keys[i];
            if (!k) continue;
            if (!inc[k]) inc[k] = [];
            inc[k].push({ r: r, idx: i });
        }
    });

    var CELL = 0.006;
    var grid = {};
    function cellKey(lng, lat) {
        return Math.floor(lng / CELL) + ',' + Math.floor(lat / CELL);
    }
    nodeList.forEach(function (n) {
        var ck = cellKey(n.lng, n.lat);
        if (!grid[ck]) grid[ck] = [];
        grid[ck].push(n);
    });
    function nearNodes(lng, lat, radiusM) {
        var out = [];
        var rlat = radiusM / 111320;
        var rlng = radiusM / (111320 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));
        var x0 = Math.floor((lng - rlng) / CELL), x1 = Math.floor((lng + rlng) / CELL);
        var y0 = Math.floor((lat - rlat) / CELL), y1 = Math.floor((lat + rlat) / CELL);
        for (var x = x0; x <= x1; x++) {
            for (var y = y0; y <= y1; y++) {
                var arr = grid[x + ',' + y];
                if (!arr) continue;
                for (var i = 0; i < arr.length; i++) {
                    var d = tpDist([lng, lat], [arr[i].lng, arr[i].lat]);
                    if (d <= radiusM) out.push({ node: arr[i], dist: d });
                }
            }
        }
        return out;
    }

    var TRANSFER_WALK_M = 300;
    var walkAdj = {};
    nodeList.forEach(function (n) {
        var arr = nearNodes(n.lng, n.lat, TRANSFER_WALK_M);
        var edges = [];
        arr.forEach(function (x) {
            if (x.node.key === n.key) return;
            edges.push({ k: x.node.key, cost: tpWalkSec(x.dist, walkMs) });
        });
        walkAdj[n.key] = edges;
    });

    function dijkstra(place, bucket, seedRadius) {
        var dist = {};
        var heap = tpMakeHeap();
        var seeds = nearNodes(place.lng, place.lat, seedRadius);
        seeds.forEach(function (s) {
            var c = tpWalkSec(s.dist, walkMs);
            var k = s.node.key;
            if (!(dist[k] <= c)) { dist[k] = c; heap.push({ p: c, k: k }); }
        });
        while (heap.size()) {
            var it = heap.pop();
            if (it.p > (dist[it.k] || Infinity) + 1e-6) continue;
            var we = walkAdj[it.k];
            if (we) {
                for (var wi = 0; wi < we.length; wi++) {
                    var ncw = it.p + we[wi].cost;
                    if (ncw < (dist[we[wi].k] || Infinity)) {
                        dist[we[wi].k] = ncw;
                        heap.push({ p: ncw, k: we[wi].k });
                    }
                }
            }
            var list = inc[it.k];
            if (!list) continue;
            for (var li = 0; li < list.length; li++) {
                var incItem = list[li], r = incItem.r;
                var p = routeParams(r, bucket);
                var baseCost = it.p + p.wait + TP_PLATFORM;
                var startCum = p.cum[incItem.idx];
                for (var j = incItem.idx + 1; j < r.keys.length; j++) {
                    var kj = r.keys[j];
                    if (!kj) continue;
                    var ride = p.cum[j] - startCum - p.dwell;
                    if (ride < 0) ride = 0;
                    var nc = baseCost + ride;
                    if (nc < (dist[kj] || Infinity)) {
                        dist[kj] = nc;
                        heap.push({ p: nc, k: kj });
                    }
                }
            }
        }
        return dist;
    }

    return {
        nodes: nodes, nodeList: nodeList, nearNodes: nearNodes, dijkstra: dijkstra
    };
}

/* ---------- 候选点评分与局部最优 ---------- */
function multiScorePoint(P, distMaps, places, graph, walkMs, walkMax) {
    var total = 0, fails = 0, parts = [];
    var near = graph.nearNodes(P.lng, P.lat, walkMax);
    for (var i = 0; i < places.length; i++) {
        var pl = places[i];
        var best = Infinity;
        var direct = tpDist([P.lng, P.lat], [pl.lng, pl.lat]);
        if (direct <= walkMax) best = tpWalkSec(direct, walkMs);
        var dm = distMaps[i];
        for (var j = 0; j < near.length; j++) {
            var d = dm[near[j].node.key];
            if (d == null || !isFinite(d)) continue;
            var c = d + tpWalkSec(near[j].dist, walkMs);
            if (c < best) best = c;
        }
        if (!isFinite(best)) { fails++; parts.push(Infinity); }
        else {
            total += best * multiPlaceWeight(pl, best);
            parts.push(best);
        }
    }
    return { total: fails ? total + fails * 1e7 : total, rawTotal: total, fails: fails, parts: parts };
}

function multiRefineCandidate(base, distMaps, places, graph, walkMs, walkMax) {
    var best = base;
    var step = 150;
    var dLat = step / 111320;
    var dLng = step / (111320 * Math.max(0.2, Math.cos(base.lat * Math.PI / 180)));
    for (var dx = -1; dx <= 1; dx++) {
        for (var dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            var P = { lng: base.lng + dx * dLng, lat: base.lat + dy * dLat };
            var sc = multiScorePoint(P, distMaps, places, graph, walkMs, walkMax);
            if (sc.fails < best.fails || (sc.fails === best.fails && sc.total < best.total)) {
                best = {
                    lng: P.lng, lat: P.lat, name: base.name + '附近', key: base.key + '@grid',
                    total: sc.total, rawTotal: sc.rawTotal, fails: sc.fails, parts: sc.parts
                };
            }
        }
    }
    return best;
}

function multiPickCandidates(distMaps, places, graph, walkMs, walkMax, verifyMax) {
    var scored = [];
    graph.nodeList.forEach(function (n) {
        var sc = multiScorePoint(n, distMaps, places, graph, walkMs, walkMax);
        sc.lng = n.lng; sc.lat = n.lat; sc.name = n.name; sc.key = n.key;
        scored.push(sc);
    });
    places.forEach(function (pl) {
        var sc = multiScorePoint(pl, distMaps, places, graph, walkMs, walkMax);
        sc.lng = pl.lng; sc.lat = pl.lat; sc.name = pl.name; sc.key = 'place:' + pl.id;
        scored.push(sc);
    });
    scored.sort(function (a, b) {
        if (a.fails !== b.fails) return a.fails - b.fails;
        return a.total - b.total;
    });
    var pickN = Math.min(10, Math.max(verifyMax, verifyMax * 2 + 2));
    var picked = [];
    for (var i = 0; i < scored.length && picked.length < pickN; i++) {
        var s = scored[i];
        var dup = false;
        for (var j = 0; j < picked.length; j++) {
            if (tpDist([s.lng, s.lat], [picked[j].lng, picked[j].lat]) < MULTI_MIN_PICK_DIST) {
                dup = true; break;
            }
        }
        if (!dup) picked.push(s);
    }
    var refined = picked.map(function (c) {
        return multiRefineCandidate(c, distMaps, places, graph, walkMs, walkMax);
    });
    refined.sort(function (a, b) {
        if (a.fails !== b.fails) return a.fails - b.fails;
        return a.total - b.total;
    });
    var out = [];
    for (var k = 0; k < refined.length && out.length < verifyMax; k++) {
        var r = refined[k];
        var nearDup = false;
        for (var m = 0; m < out.length; m++) {
            if (tpDist([r.lng, r.lat], [out[m].lng, out[m].lat]) < MULTI_MIN_PICK_DIST * 0.7) {
                nearDup = true; break;
            }
        }
        if (!nearDup) out.push(r);
    }
    return out;
}

/* ---------- 真实导航复核（带本地缓存） ---------- */
function multiNavGet(key) {
    var e = multiNavCache[key];
    if (!e) return undefined;
    var ttl = e.s == null ? MULTI_NAV_NOSOL_TTL : MULTI_NAV_TTL;
    if (Date.now() - (e.t || 0) > ttl) { delete multiNavCache[key]; return undefined; }
    return e;
}
function multiNavSet(key, sec) {
    var now = Date.now();
    // 写入前顺手清掉过期条目，控制 localStorage 体积
    Object.keys(multiNavCache).forEach(function (k) {
        var e = multiNavCache[k];
        if (!e) { delete multiNavCache[k]; return; }
        var ttl = e.s == null ? MULTI_NAV_NOSOL_TTL : MULTI_NAV_TTL;
        if (now - (e.t || 0) > ttl) delete multiNavCache[k];
    });
    multiNavCache[key] = { t: now, s: sec };
    var keys = Object.keys(multiNavCache);
    if (keys.length > MULTI_NAV_CACHE_MAX) {
        keys.sort(function (a, b) { return (multiNavCache[a].t || 0) - (multiNavCache[b].t || 0); });
        keys.slice(0, keys.length - MULTI_NAV_CACHE_MAX).forEach(function (k) { delete multiNavCache[k]; });
    }
    saveJson(MULTI_NAV_KEY, multiNavCache);
}

/* 无公交/地铁方案时退回纯步行（例如距离近或本来就只有步行可达） */
function multiWalkSec(from, to, cb) {
    var key = 'w|' + from[0].toFixed(4) + ',' + from[1].toFixed(4) + '|' +
        to[0].toFixed(4) + ',' + to[1].toFixed(4);
    var hit = multiNavGet(key);
    if (hit) { cb(hit.s); return; }
    if (!window.AMap || !AMap.Walking) { cb(null); return; }
    amapRequest('多目的地步行', {
        run: function (cb2) { new AMap.Walking().search(from, to, cb2); },
        isSuccess: function (s, r) { return s === 'complete' && !!(r && r.routes && r.routes.length); },
        onDone: function (st, result) {
            var sec = null;
            if (st === 'success' && result && result.routes && result.routes.length) {
                var t = Number(result.routes[0].time);
                if (isFinite(t)) sec = t;
            }
            if (sec != null) multiNavSet(key, sec);
            else if (st === 'empty') multiNavSet(key, null);
            cb(sec);
        }
    });
}

function multiTransfer(place, from, to, cb) {
    if (tpDist(from, to) < 30) { cb(0); return; }
    var tim = multiPlaceTiming(place);
    var city = place.city || cityName || multiActiveCity || '';
    var key = 'v1|' + city + '|' + place.dir + '|' + tim.tag + '|' +
        from[0].toFixed(4) + ',' + from[1].toFixed(4) + '|' +
        to[0].toFixed(4) + ',' + to[1].toFixed(4);
    var hit = multiNavGet(key);
    if (hit) {
        if (hit.s != null) { cb(hit.s); return; }
        // 之前已确认无公交方案，直接查/复用步行
        multiWalkSec(from, to, cb);
        return;
    }
    if (!window.AMap || !AMap.Transfer) { cb(null); return; }
    amapRequest('多目的地导航', {
        run: function (cb2) {
            var ts = new AMap.Transfer({
                city: city || '全国',
                policy: AMap.TransferPolicy.LEAST_TIME
            });
            tpApplyLeaveAt(ts, tim.pin, tim.bucket);
            ts.search(from, to, cb2);
        },
        isSuccess: function (s, r) { return s === 'complete' && !!(r && r.plans && r.plans.length); },
        onDone: function (st, result) {
            var sec = null;
            if (st === 'success' && result && result.plans && result.plans.length) {
                var best = Infinity;
                result.plans.forEach(function (p) {
                    var t = Number(p && p.time);
                    if (isFinite(t) && t < best) best = t;
                });
                if (isFinite(best)) sec = best;
            }
            if (sec != null) { multiNavSet(key, sec); cb(sec); return; }
            if (st === 'empty') {
                multiNavSet(key, null);
                multiWalkSec(from, to, cb);
                return;
            }
            cb(null);
        }
    });
}

/* ---------- 结果渲染与地图标记 ---------- */
function multiFmtMin(sec) {
    if (sec == null || !isFinite(sec)) return '不可达';
    return Math.round(sec / 60) + ' 分钟';
}
function multiFmtCost(sec) {
    if (sec == null || !isFinite(sec)) return '不可达';
    var m = Math.round(sec / 60 * 10) / 10;
    return (m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)) + ' 分钟';
}

function multiRenderResult(results, places) {
    var ranked = results.slice().sort(function (a, b) {
        if (a.fails !== b.fails) return a.fails - b.fails;
        return a.weightedTotal - b.weightedTotal;
    });
    var box = document.getElementById('multiResult');
    if (!box) return;
    box.innerHTML = '';
    if (!ranked.length) {
        box.innerHTML = '<div class="hint">未找到可用候选点。</div>';
        return;
    }
    var card = document.createElement('div');
    card.className = 'multi-result-card';
    var best = ranked[0];
    var bestHead = document.createElement('div');
    bestHead.className = 'multi-best';
    bestHead.innerHTML = '最优出发点：<b>' + escapeHtml(best.cand.name) + '</b> · 加权合计 <b>' +
        (best.fails ? (best.weightedTotal > 0 ? multiFmtCost(best.weightedTotal) + '+' : '不可达') : multiFmtCost(best.weightedTotal)) +
        '</b> <span class="hint">（' + best.cand.lng.toFixed(5) + ', ' + best.cand.lat.toFixed(5) + '）</span>';
    card.appendChild(bestHead);

    ranked.forEach(function (r, idx) {
        var item = document.createElement('div');
        item.className = 'multi-res-item';
        var head = document.createElement('div');
        head.className = 'multi-res-head';
        var rank = document.createElement('span');
        rank.className = 'multi-res-rank';
        rank.textContent = idx === 0 ? '最优' : ('候选 ' + (idx + 1));
        var name = document.createElement('span');
        name.className = 'multi-res-name';
        name.textContent = r.cand.name;
        var total = document.createElement('span');
        total.className = 'multi-res-total';
        total.textContent = (r.fails ? (r.weightedTotal > 0 ? multiFmtCost(r.weightedTotal) + '+' : '不可达') : multiFmtCost(r.weightedTotal));
        head.appendChild(rank);
        head.appendChild(name);
        head.appendChild(total);
        item.appendChild(head);
        places.forEach(function (pl, i) {
            var sec = r.parts[i];
            var tim = multiPlaceTiming(pl);
            var line = document.createElement('div');
            line.className = 'multi-res-part';
            var text = pl.name + '（' + (pl.dir === 'to' ? '到达' : '出发') + ' · ' + tim.label + '）：';
            if (sec == null) {
                text += '不可达';
                line.className += ' multi-fail';
            } else {
                var w = multiPlaceWeight(pl, sec);
                text += multiFmtMin(sec);
                if (w !== 1) text += ' × ' + w + ' = ' + multiFmtCost(sec * w);
            }
            line.textContent = text;
            item.appendChild(line);
        });
        card.appendChild(item);
    });
    box.appendChild(card);

    if (window.map && window.AMap && AMap.Marker) {
        ranked.forEach(function (r, idx) {
            var mins = r.fails ? (r.weightedTotal > 0 ? Math.round(r.weightedTotal / 60) + '+' : '不可达') : Math.round(r.weightedTotal / 60);
            var label = (idx === 0 ? '最优 ' : '候选 ' + (idx + 1) + ' ') + mins + '分';
            var marker = new AMap.Marker({
                position: [r.cand.lng, r.cand.lat],
                title: r.cand.name + '：' + label,
                label: { content: '<span class="multi-marker-label">' + escapeHtml(label) + '</span>', direction: 'top' }
            });
            marker.setMap(map);
            multiOverlays.push(marker);
        });
        if (multiOverlays.length) {
            try { map.setFitView(multiOverlays, false, [80, 80, 80, 80]); } catch (e) { /* ignore */ }
        }
    }
}

/* ---------- 主流程 ---------- */
function multiAlive(runId) {
    return multiRunning && multiRunSeq === runId && !multiCancelFlag;
}

function multiCancelRun() {
    multiRunSeq++;
    multiCancelFlag = true;
    multiRunning = false;
    progressHide();
    multiUpdateButtons();
    toast('已取消多目的地公交地铁计算');
}

function multiEnd(runId, msg) {
    if (!multiAlive(runId)) return;
    multiRunning = false;
    progressHide();
    multiUpdateButtons();
    if (msg) toast(msg, 4000);
}

function multiRun() {
    if (multiRunning) return;
    if (!window.AMap) { toast('地图尚未加载完成，请稍候'); return; }
    if (!multiPlaces.length) { toast('请先添加至少一个地点'); return; }
    if (circlePending > 0 || stationRunning || batchRunning || searchRunning ||
        (typeof importRunning !== 'undefined' && importRunning)) {
        toast('有任务正在进行，请稍候'); return;
    }
    var places = multiPlaces.map(function (p) {
        return {
            id: p.id, name: p.name, lng: p.lng, lat: p.lat,
            city: p.city || '', dir: p.dir, mode: p.mode, time: p.time,
            weights: (p.weights || []).map(function (r) { return [Number(r[0]), Number(r[1])]; })
        };
    });
    var runId = ++multiRunSeq;
    multiRunning = true;
    multiCancelFlag = false;
    multiActiveCity = '';
    for (var ci = 0; ci < places.length; ci++) {
        if (places[ci].city) { multiActiveCity = places[ci].city; break; }
    }
    multiUpdateButtons();
    multiClearResult();
    progressShow('多目的地公交地铁：检索周边站点（0/' + places.length + '）…', function () {
        multiCancelRun();
    });

    var stationMap = {};
    var cityGuess = '';
    var searchCity = '';
    places.forEach(function (p) { if (!searchCity && p.city) searchCity = p.city; });
    if (!searchCity) searchCity = cityName || '';

    function absorbGroup(groups, kind) {
        groups.forEach(function (g) {
            var st = stationMap[g.key];
            if (!st) {
                st = stationMap[g.key] = {
                    key: g.key, kind: kind, name: g.name,
                    lng: g.location.lng, lat: g.location.lat, lineNames: {}
                };
            }
            (g.lineNames || []).forEach(function (ln) { st.lineNames[ln] = 1; });
        });
    }

    var pIdx = 0;
    function searchNextPlace() {
        if (!multiAlive(runId)) return;
        if (pIdx >= places.length) { afterSearch(); return; }
        var p = places[pIdx];
        progressUpdate(pIdx, places.length, '检索周边站点');
        searchNearbyPois('150500|150700', [p.lng, p.lat], MULTI_AREA_RADIUS, 1, function (pois) {
            if (!multiAlive(runId)) return;
            if (pois && pois.length) {
                var busP = [], metroP = [];
                pois.forEach(function (x) {
                    if (!x) return;
                    if (poiKind(x) === 'metro') metroP.push(x);
                    else busP.push(x);
                    if (!cityGuess && x.cityname) cityGuess = x.cityname;
                });
                absorbGroup(groupStationPois(busP, 'bus'), 'bus');
                absorbGroup(groupStationPois(metroP, 'metro'), 'metro');
            }
            pIdx++;
            searchNextPlace();
        });
    }

    function afterSearch() {
        if (!multiAlive(runId)) return;
        if (!searchCity) searchCity = cityGuess || cityName || '';
        if (!multiActiveCity) multiActiveCity = searchCity || cityGuess || '';
        var cityKey = String(searchCity || cityGuess || cityName || '').replace(/市$/, '').trim();
        if (!Object.keys(stationMap).length) {
            multiEnd(runId, '周边 1.2km 未找到公交站或地铁站，请检查地点或稍后重试');
            return;
        }
        var lineReq = {};
        Object.keys(stationMap).forEach(function (k) {
            var st = stationMap[k];
            Object.keys(st.lineNames).forEach(function (raw) {
                var q = multiLineQuery(cityKey, st.kind, raw);
                if (!q) return;
                var lk = st.kind + '|' + q;
                if (!lineReq[lk]) lineReq[lk] = { kind: st.kind, query: q, hits: 0 };
                lineReq[lk].hits++;
            });
        });
        var reqs = Object.keys(lineReq).map(function (k) { return lineReq[k]; });
        reqs.sort(function (a, b) {
            if ((a.kind === 'metro') !== (b.kind === 'metro')) return a.kind === 'metro' ? -1 : 1;
            return b.hits - a.hits;
        });
        if (reqs.length > MULTI_MAX_LINES) reqs = reqs.slice(0, MULTI_MAX_LINES);

        var loaded = [];
        var li = 0, doneCount = 0, active = 0, lineDone = false;
        var lineTotal = reqs.length;
        function afterLines() {
            if (lineDone || !multiAlive(runId)) return;
            lineDone = true;
            buildAndScore();
        }
        function loadNextLine() {
            if (!multiAlive(runId) || lineDone) return;
            while (active < 2 && li < reqs.length) {
                (function (req) {
                    active++;
                    multiLoadLine(cityKey, searchCity, req.query, function (variants) {
                        if (!multiAlive(runId)) return;
                        if (variants) variants.forEach(function (v) { loaded.push(v); });
                        active--;
                        doneCount++;
                        progressUpdate(doneCount, lineTotal, '加载线路');
                        if (doneCount >= lineTotal) { afterLines(); return; }
                        loadNextLine();
                    });
                })(reqs[li++]);
            }
        }
        if (!lineTotal) { afterLines(); return; }
        loadNextLine();

        function buildAndScore() {
            if (!multiAlive(runId)) return;
            var walkMs = currentWalkSpeed() / 3.6;
            var walkMax = Math.max(900, Math.min(2000, Number(TP_STATION_RADIUS_MAX) || 900));
            var graph = multiBuildGraph(cityKey, stationMap, loaded, walkMs);
            if (!graph.nodeList.length) {
                multiEnd(runId, '未加载到可用公交/地铁线路，无法估算');
                return;
            }
            var distMaps = [];
            var di = 0;
            function relaxNext() {
                if (!multiAlive(runId)) return;
                if (di >= places.length) { pickAndVerify(); return; }
                progressUpdate(di, places.length, '本地线网松弛');
                var tim = multiPlaceTiming(places[di]);
                distMaps.push(graph.dijkstra(places[di], tim.bucket, walkMax));
                di++;
                setTimeout(relaxNext, 0);
            }
            relaxNext();

            function pickAndVerify() {
                if (!multiAlive(runId)) return;
                var verifyMax = Math.min(5, Math.max(1, Math.floor(MULTI_MAX_VERIFY_CALLS / places.length)));
                var cands = multiPickCandidates(distMaps, places, graph, walkMs, walkMax, verifyMax);
                if (!cands.length) { multiEnd(runId, '没有找到可达候选点'); return; }
                var results = cands.map(function (c) {
                    return { cand: c, parts: [], fails: 0, actualTotal: 0, weightedTotal: 0 };
                });
                var totalTasks = results.length * places.length;
                var taskDone = 0;
                var ri = 0;
                function nextCand() {
                    if (!multiAlive(runId)) return;
                    if (ri >= results.length) {
                        multiRenderResult(results, places);
                        var best = results.slice().sort(function (a, b) {
                            if (a.fails !== b.fails) return a.fails - b.fails;
                            return a.weightedTotal - b.weightedTotal;
                        })[0];
                        var msg = best && !best.fails
                            ? '最优出发点：' + best.cand.name + '，加权合计 ' + multiFmtCost(best.weightedTotal)
                            : '计算完成，但部分目的地未找到公交或步行方案';
                        multiEnd(runId, msg);
                        return;
                    }
                    var res = results[ri];
                    var pi = 0;
                    function nextPlace() {
                        if (!multiAlive(runId)) return;
                        if (pi >= places.length) { ri++; nextCand(); return; }
                        var pl = places[pi];
                        var from, to;
                        if (pl.dir === 'from') {
                            from = [pl.lng, pl.lat];
                            to = [res.cand.lng, res.cand.lat];
                        } else {
                            from = [res.cand.lng, res.cand.lat];
                            to = [pl.lng, pl.lat];
                        }
                        multiTransfer(pl, from, to, function (sec) {
                            if (!multiAlive(runId)) return;
                            res.parts.push(sec);
                            if (sec == null) res.fails++;
                            else {
                                res.actualTotal += sec;
                                res.weightedTotal += sec * multiPlaceWeight(pl, sec);
                            }
                            pi++;
                            taskDone++;
                            progressUpdate(taskDone, totalTasks, '导航复核');
                            nextPlace();
                        });
                    }
                    nextPlace();
                }
                nextCand();
            }
        }
    }

    searchNextPlace();
}

(function bindMultiUI() {
    var addBtn = document.getElementById('multiAddBtn');
    var addCompanyBtn = document.getElementById('multiAddCompanyBtn');
    var input = document.getElementById('multiPlaceInput');
    var runBtn = document.getElementById('multiRunBtn');
    var clearBtn = document.getElementById('multiClearBtn');
    if (addBtn) addBtn.onclick = multiAddFromInput;
    if (addCompanyBtn) addCompanyBtn.onclick = multiAddFromCompany;
    if (input) {
        input.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { e.preventDefault(); multiAddFromInput(); }
        });
    }
    if (runBtn) runBtn.onclick = multiRun;
    if (clearBtn) clearBtn.onclick = multiClearAll;
    multiUpdateButtons();
})();
