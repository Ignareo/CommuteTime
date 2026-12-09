/* ============ 真实通勤时间（任意多起点，带缓存、重试与小并发） ============ */
var infoItem = null;

function computeCommute(item, onDone) {
    // 同一候选连点/Marker+列表同时点会重复发整组请求，先在途的直接吞掉
    if (item._computing) { if (onDone) onDone(); return; }
    var actives = companyList();
    if (!actives.length) { toast('请先添加起点位置'); if (onDone) onDone(); return; }
    item._computing = true;
    var pk = poiKey(item.poi);
    var from = [item.poi.location.lng, item.poi.location.lat];
    var mainId = actives[0].id;
    var mainComp = actives[0];
    var toMain = [mainComp.lnglat.lng, mainComp.lnglat.lat];
    var mkey = coordKey(mainComp.lnglat);
    // 出发时段按当前选择钉住（与 ③ 的实时圈共用同一设置）。选「现在出发」时 depTag 为空，
    // 缓存键与行为完全保持原样——否则升级后所有旧通勤缓存都会被判失效、白花一遍配额。
    var depPin = tpDepartPickHm();
    var depTag = depPin ? (tpDepartTag(tpDepartPick, depPin) + '|') : '';
    // 每个起点1次公交 + 最近地铁1次 + 首个起点骑行步行各1次（控制配额）
    var tasks = [];

    actives.forEach(function (comp) {
        var to = [comp.lnglat.lng, comp.lnglat.lat];
        var okey = coordKey(comp.lnglat);
        // 公交路径规划必须指定城市，优先用该起点自身的城市（支持跨城多起点）
        var transferCity = comp.city || cityName || '全国';
        tasks.push({
            // 城市纳入缓存键：逆地理是异步的，若首次以 '全国' 查询，城市名补齐后键会变化并重新查询，
            // 避免把「按错误城市得到的无方案」永久缓存下来
            key: 'T|' + transferCity + '|' + depTag + okey + '|' + pk,
            label: '公交规划',
            run: function (cb) {
                var ts = new AMap.Transfer({ city: transferCity, policy: AMap.TransferPolicy.LEAST_TIME });
                tpApplyLeaveAt(ts, depPin, tpDepartPick);
                ts.search(from, to, cb);
            },
            isSuccess: function (s, r) { return s === 'complete' && !!(r && r.plans && r.plans.length); },
            ok: function (r) {
                var plan = r.plans[0];
                var segs = (plan.segments || []).filter(function (sg) { return sg.transit; });
                return {
                    mins: Math.round(plan.time / 60),
                    transfers: segs.length > 0 ? segs.length - 1 : 0,
                    walkKm: ((plan.walking_distance || 0) / 1000).toFixed(1)
                };
            },
            empty: { mins: null },           // 完成但无公交方案：可缓存，之后不再浪费配额
            fail: { mins: null, err: true }, // 配额/网络失败：不缓存，点击重试
            assign: function (v) { item.data[comp.id] = v; }
        });
    });

    // 最近地铁站（步行到站距离是租房关键指标）；每次新建实例，避免并发查询互相取消
    tasks.push({
        key: 'S|' + pk,
        label: '附近地铁',
        run: function (cb) {
            var ps = new AMap.PlaceSearch({ type: '150500', pageSize: 1, extensions: 'base' });
            ps.searchNearBy('', item.poi.location, 3000, cb);
        },
        isSuccess: function (s, r) { return s === 'complete' && !!(r && r.poiList && r.poiList.pois.length); },
        ok: function (r) {
            var st = r.poiList.pois[0];
            return { name: st.name, dist: Math.round(AMap.GeometryUtil.distance(st.location, item.poi.location)) };
        },
        empty: null, fail: null,
        assign: function (v) { item.data.subway = v; }
    });
    tasks.push({
        key: 'R|' + mkey + '|' + pk,
        label: '骑行规划',
        run: function (cb) { new AMap.Riding().search(from, toMain, cb); },
        isSuccess: function (s, r) { return s === 'complete' && !!(r && r.routes && r.routes.length); },
        ok: function (r) { return Math.round(r.routes[0].time / 60); },
        empty: null, fail: null,
        assign: function (v) { item.data.ride = v; item.data.rideTo = mainId; }
    });
    tasks.push({
        key: 'W|' + mkey + '|' + pk,
        label: '步行规划',
        run: function (cb) { new AMap.Walking().search(from, toMain, cb); },
        isSuccess: function (s, r) { return s === 'complete' && !!(r && r.routes && r.routes.length); },
        ok: function (r) { return Math.round(r.routes[0].time / 60); },
        empty: null, fail: null,
        assign: function (v) { item.data.walk = v; item.data.walkTo = mainId; }
    });

    var pending = 0;
    function finishIfDone() {
        if (pending !== 0) return;
        item._computing = false;
        updateItemView(item);
        schedulePersistCache();
        if (onDone) onDone(); else openInfo(item);
    }
    tasks.forEach(function (t) {
        if (commuteCache[t.key] !== undefined) { t.assign(commuteCache[t.key]); return; }
        pending++;
        amapRequest(t.label, {
            run: t.run,
            isSuccess: t.isSuccess,
            onDone: function (status, result) {
                var v = status === 'success' ? t.ok(result) : (status === 'empty' ? t.empty : t.fail);
                if (status !== 'error') commuteCache[t.key] = v;   // 失败不缓存，保留重试机会
                t.assign(v);
                pending--;
                finishIfDone();
            }
        });
    });
    finishIfDone();   // 全部命中缓存时直接完成
}

function maxMins(item) {
    var vals = companyList()
        .map(function (c) { return item.data[c.id]; })
        .filter(function (d) { return d; })
        .map(function (d) { return d.mins; })
        .filter(function (v) { return v != null; });
    return vals.length ? Math.max.apply(null, vals) : null;
}

function badgeClass(mins) {
    if (mins == null) return '';
    if (mins <= 30) return 'g';
    if (mins <= 45) return 'y';
    if (mins <= 60) return 'o';
    return 'r';
}

function commuteHTML(item) {
    var parts = [];
    if (item.state === 'wait') parts.push('<span class="badge">等待中</span>');
    if (item.state === 'run') parts.push('<span class="badge">计算中…</span>');
    companyList().forEach(function (comp) {
        var d = item.data[comp.id];
        var shortName = escapeHtml(comp.name.length > 6 ? comp.name.slice(0, 6) + '…' : comp.name);
        if (!d) { parts.push('<span class="badge">' + shortName + ' 未计算</span>'); return; }
        if (d.err) { parts.push('<span class="badge r info-retry" role="button" tabindex="0">' + shortName + ' 计算失败·点我重试</span>'); return; }
        if (d.mins == null) { parts.push('<span class="badge">' + shortName + ' 无公交方案</span>'); return; }
        parts.push('<span class="badge ' + badgeClass(d.mins) + '">' + shortName + ' 公交 ' + d.mins + '′ 换乘' + d.transfers + '</span>');
    });
    var rideName = item.data.rideTo && companies[item.data.rideTo] ? companies[item.data.rideTo].name : '';
    var walkName = item.data.walkTo && companies[item.data.walkTo] ? companies[item.data.walkTo].name : '';
    if (item.data.ride != null) parts.push('<span class="badge">骑行' + (rideName ? escapeHtml(rideName.slice(0, 4)) : '') + ' ' + item.data.ride + '′</span>');
    if (item.data.walk != null) parts.push('<span class="badge">步行' + (walkName ? escapeHtml(walkName.slice(0, 4)) : '') + ' ' + item.data.walk + '′</span>');
    return parts.join('');
}

function setInfoContent(item) {
    var box = document.createElement('div');
    box.style.cssText = 'font-size:13px;padding:4px 6px;max-width:260px';
    var sub = item.data.subway ? ('🚇 最近地铁：' + escapeHtml(item.data.subway.name) + ' ' + item.data.subway.dist + 'm<br>') : '';
    box.innerHTML = '<b>' + escapeHtml(item.poi.name) + '</b><br>' + sub + commuteHTML(item);
    var retries = box.querySelectorAll('.info-retry');
    Array.prototype.forEach.call(retries, function (el) {
        el.style.cursor = 'pointer';
        var retry = function () {
            if (batchRunning) { toast('批量计算中，本次不重复发起请求'); return; }
            if (item._computing) { toast('该地点正在计算中'); return; }
            computeCommute(item);
        };
        el.onclick = retry;
        el.onkeydown = function (ev) {
            if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); retry(); }
        };
    });
    infoWindow.setContent(box);
}

function updateItemView(item) {
    // 标记点着色
    var m = maxMins(item);
    var color = m == null ? '#9ca3af' : (m <= 30 ? '#059669' : m <= 45 ? '#d97706' : m <= 60 ? '#ea580c' : '#dc2626');
    item.marker.setContent('<div class="mdot" style="background:' + color + '"></div>');
    if (item.dom) renderPoiRow(item);
    // 已打开的详情窗跟着结果刷新，避免行里已出结果、弹窗还停在「计算中」
    if (infoItem === item && infoWindow) setInfoContent(item);
}

function openInfo(item) {
    if (stationInfoWindow) stationInfoWindow.close();
    if (!infoWindow) infoWindow = new AMap.InfoWindow({ offset: new AMap.Pixel(0, -14) });
    infoItem = item;
    setInfoContent(item);
    infoWindow.open(map, item.poi.location);
}

function batchCommute() {
    if (batchRunning) { toast('批量计算正在进行，请稍候'); return; }
    if (searchRunning || stationRunning || importRunning || circlePending > 0) { toast('有任务正在进行，请稍候'); return; }
    // 与列表/导出完全同一口径，但排除正在单点计算的项：否则会被下面的去重分支
    // 立即 onDone 计数，导致批量提前结束、单点结束后又多弹一次详情窗
    var allVisible = visiblePoiList();
    var list = allVisible.filter(function (it) { return !it._computing; });
    if (!list.length) {
        toast(allVisible.length ? '候选地点正在计算中，请稍候' :
            (Object.keys(communities).length ? '当前筛选下没有可计算的候选地点' : '请先检索候选地点'));
        return;
    }
    // 未算出的项优先，组内保持当前列表顺序：否则超过 80 时剩余项会被「通勤时间 99999」永远垫底
    list = list.sort(function (a, b) {
        return (maxMins(a) == null ? 0 : 1) - (maxMins(b) == null ? 0 : 1);
    });
    if (list.length > 80) {
        toast('候选超过 80 个，本次优先计算未算出的，最多 80 个');
        list = list.slice(0, 80);
    }
    batchRunning = true;
    // 每批独立令牌：取消后立刻重启时，旧批次的在飞回调只认自己这批，
    // 不会推进新批次的进度、继续调度旧列表或误把新批次收尾
    var ctrl = { aborted: false, finished: false };
    updateActionStates();
    var total = list.length, doneCount = 0, idx = 0;
    // 行内状态徽标：等待中 → 计算中 → 通勤时间徽标（失败则出现「重试」按钮）
    list.forEach(function (item) { item.state = 'wait'; updateItemView(item); });
    progressShow('批量计算通勤…', function () {
        ctrl.aborted = true;
        finishAll(true);
    });
    function finishAll(cancelled) {
        if (ctrl.finished || !batchRunning) return;   // 本批已收尾 / 已被新批次取代
        ctrl.finished = true;
        batchRunning = false;
        updateActionStates();
        progressHide();
        persistCommuteCache();
        list.forEach(function (item) { item.state = null; });
        renderPoiList();
        toast(cancelled
            ? '已取消（完成 ' + doneCount + '/' + total + '，可重新批量计算）'
            : '批量计算完成，列表已按通勤时间排序');
    }
    function worker() {
        if (ctrl.aborted || ctrl.finished || idx >= list.length) return;
        var item = list[idx++];
        item.state = 'run';
        updateItemView(item);
        computeCommute(item, function () {
            if (ctrl.finished || ctrl.aborted) return;
            doneCount++;
            item.state = null;
            updateItemView(item);
            if (doneCount >= total) { finishAll(false); return; }
            progressUpdate(doneCount, total, '批量计算通勤');
            worker();
        });
    }
    // 3 路并发 + 全局令牌桶限流：总吞吐由限流器约束，并发只降低单点等待
    for (var w = 0; w < Math.min(3, list.length); w++) worker();
}

/* ============ 列表渲染：排序 + 筛选 ============ */
function pointInMP(pt, mp) {
    // mp: MultiPolygon coords; 考虑洞：外环内且不在任一洞内
    for (var i = 0; i < mp.length; i++) {
        var poly = mp[i];
        if (!poly.length) continue;
        if (!pointInRing(pt, poly[0])) continue;
        var inHole = false;
        for (var h = 1; h < poly.length; h++) {
            if (pointInRing(pt, poly[h])) { inHole = true; break; }
        }
        if (!inHole) return true;
    }
    return false;
}

// 当前地图实际显示的区域：交集和差集取并（两开关可同时开拼出完整 Venn）
function inShownRegion(lnglat) {
    var useI = intersectOnly && !!intersectGeom;
    var useD = diffOnly && !!(diffGeomA || diffGeomB);
    if (!useI && !useD) return true;
    var pt = [lnglat.lng, lnglat.lat];
    if (useI && pointInMP(pt, intersectGeom)) return true;
    if (useD && ((diffGeomA && pointInMP(pt, diffGeomA)) || (diffGeomB && pointInMP(pt, diffGeomB)))) return true;
    return false;
}

function renderPoiRow(item) {
    var p = item.poi;
    var first = firstCompany();
    var distTxt = first ? (AMap.GeometryUtil.distance(p.location, first.lnglat) / 1000).toFixed(1) : null;
    var tags = Array.from(item.circleIds).map(function (cid) {
        var c = circles.find(function (x) { return x.id === cid; });
        return c ? '<span style="background:' + escapeHtml(c.color) + '">' + escapeHtml(c.label) + '</span>' : '';
    }).join('');
    if (!tags && circles.length) tags = '<span style="background:#9ca3af">圈外</span>';
    var sub = item.data.subway ? ' · 🚇' + escapeHtml(item.data.subway.name) + ' ' + item.data.subway.dist + 'm' : '';
    // 失败项不缓存，点「重试」单条重跑（已成功的子项走 commuteCache，不重复消耗配额）
    var hasErr = companyList().some(function (c) { return item.data[c.id] && item.data[c.id].err; });
    item.dom.innerHTML =
        '<div><b>' + escapeHtml(p.name) + '</b>' + (item.source === 'import' ? '<span class="src-tag">导入</span>' : '') + '</div>' +
        '<div class="meta">' + escapeHtml(p.address || '') + (distTxt ? ' · 直线距首起点 ' + distTxt + 'km' : '') + sub + '</div>' +
        '<div class="tags">' + tags + '</div>' +
        '<div class="commute">' + (commuteHTML(item) || '<span class="hint">点击计算通勤时间 →</span>') + '</div>' +
        (hasErr ? '<button type="button" class="ghost retry-btn">重试失败项</button>' : '');
    var retryBtn = item.dom.querySelector('.retry-btn');
    if (retryBtn) {
        retryBtn.onclick = function (ev) {
            ev.stopPropagation();
            if (batchRunning) { toast('批量计算中，本次不重复发起请求'); return; }
            if (item._computing) { toast('该地点正在计算中'); return; }
            computeCommute(item);
        };
    }
}

/* 列表与批量共用的排序：按当前选择排，避免批量截断取到与界面无关的顺序 */
function sortPoiList(list) {
    var sortBy = document.getElementById('sortBy').value;
    list.sort(function (a, b) {
        function key(item) {
            if (sortBy === 'dist') {
                var f = firstCompany();
                return f ? AMap.GeometryUtil.distance(item.poi.location, f.lnglat) : 0;
            }
            if (sortBy.indexOf('c:') === 0) {
                var cid = sortBy.slice(2);
                var d = item.data[cid];
                return (d && d.mins != null) ? d.mins : 99999;
            }
            var m = maxMins(item);
            return m != null ? m : 99999;
        }
        return key(a) - key(b);
    });
    return list;
}

function visiblePoiList() {
    // 当前列表实际显示的候选：显示区域过滤 + 最长通勤筛选 + 排序（导出与列表共用，所见即所得）
    var list = Object.values(communities);

    // 交集/差集独占显示：只保留当前显示区域内的候选
    list = list.filter(function (item) { return inShownRegion(item.poi.location); });

    var filterVal = parseInt(document.getElementById('filterMax').value, 10);
    if (!isNaN(filterVal)) {
        list = list.filter(function (item) {
            var m = maxMins(item);
            return m != null && m <= filterVal;
        });
    }
    return sortPoiList(list);
}

function renderPoiList() {
    var box = document.getElementById('poiList');
    box.innerHTML = '';
    var count = Object.keys(communities).length;
    document.getElementById('poiCount').textContent = count ? ('共 ' + count + ' 个') : '';
    var list = visiblePoiList();

    if (!count) {
        box.innerHTML = '<div class="hint" style="padding:8px 2px">暂无候选地点：先在 ① 设置起点、③ 画等时圈，再点「通勤圈内检索」，或在下方文本框粘贴名单点「任意地点检索」。</div>';
        updateActionStates();
        return;
    }
    if (!list.length) {
        box.innerHTML = '<div class="hint" style="padding:8px 2px">无符合筛选条件的候选地点</div>';
        updateActionStates();
        return;
    }
    list.forEach(function (item) {
        var div = document.createElement('div');
        div.className = 'poi-item';
        div.tabIndex = 0;
        div.setAttribute('role', 'button');
        item.dom = div;
        renderPoiRow(item);
        function activate() {
            map.panTo(item.poi.location);
            if (batchRunning) { toast('批量计算中，本次不重复发起请求'); return; }
            if (item._computing) { toast('该地点正在计算中'); return; }
            computeCommute(item);
        }
        div.onclick = activate;
        div.onkeydown = function (ev) {
            if (ev.target !== div) return;   // 内部「重试」按钮保留原生键盘行为
            if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                activate();
            }
        };
        box.appendChild(div);
    });
    updateActionStates();
}
