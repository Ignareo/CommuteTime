/* ============ 候选地点：检索 / 导入 ============ */
function poiKey(p) { return p.id || (p.name + '@' + p.location.lng + ',' + p.location.lat); }

function addCommunity(poi, source) {
    var key = poiKey(poi);
    if (communities[key]) {
        if (source === 'import') communities[key].source = 'import';
        return communities[key];
    }
    var item = { poi: poi, source: source, circleIds: new Set(circlesOf(poi.location)), data: {}, dom: null };
    item.marker = new AMap.Marker({
        map: map,
        position: poi.location,
        zIndex: 100,
        content: '<div class="mdot" style="background:#9ca3af"></div>',
        offset: new AMap.Pixel(-7, -7),
        title: poi.name
    });
    item.marker.on('click', function () {
        map.panTo(poi.location);
        if (batchRunning) { toast('批量计算中，本次不重复发起请求'); return; }
        if (item._computing) { toast('该地点正在计算中'); return; }
        computeCommute(item);
    });
    communities[key] = item;
    return item;
}

function searchCommunities() {
    if (!circles.length) { toast('请先添加至少一个等时圈'); return; }
    // 只检索勾选（显示）的圈；未加载完几何的圈跳过，避免用无效外接矩形检索
    var queue = circles.filter(function (c) { return c.visible !== false && c.polygons && c.polygons.length; });
    if (!queue.length) { toast('请先勾选至少一个已加载的等时圈'); return; }
    if (searchRunning || batchRunning || stationRunning || importRunning || circlePending > 0) { toast('有任务正在进行，请稍候'); return; }
    // 按圈的外接矩形检索（调用次数少、不触限流），再用几何关系精确过滤到多边形内（各圈结果取并集）
    var before = Object.keys(communities).length;
    var total = queue.length, doneCount = 0;
    var ctrl = { aborted: false };
    var finished = false;
    searchRunning = true;
    updateActionStates();
    function finishSearch(cancelled) {
        if (finished) return;
        finished = true;
        searchRunning = false;
        progressHide();
        renderPoiList();
        var grown = Object.keys(communities).length - before;
        var now = Object.keys(communities).length;
        toast(cancelled
            ? '已取消检索，本次新增 ' + grown + ' 个，当前共 ' + now + ' 个候选地点'
            : '检索完成，本次新增 ' + grown + ' 个，当前共 ' + now + ' 个候选地点');
    }
    progressShow('通勤圈内检索中…', function () {
        ctrl.aborted = true;
        finishSearch(true);
    });
    (function nextCircle() {
        if (ctrl.aborted) return;
        if (!queue.length) { finishSearch(false); return; }
        var c = queue.shift();
        var bounds = boundsOfCircle(c);
        rectSearchPaged(bounds, 1, [], ctrl, function (pois) {
            if (ctrl.aborted) return;
            var inside = 0;
            pois.forEach(function (p) {
                if (!p.location) return;
                var pt = [p.location.lng, p.location.lat];
                if (c.polygons.some(function (poly) { return pointInPolygon(pt, poly); })) {
                    addCommunity(p, 'poi');
                    inside++;
                }
            });
            doneCount++;
            progressUpdate(doneCount, total, '通勤圈内检索（本圈 ' + inside + ' 个）');
            setTimeout(nextCircle, 400);
        });
    })();
}

function boundsOfCircle(c) {
    var minLng = 180, minLat = 90, maxLng = -180, maxLat = -90;
    c.polygons.forEach(function (poly) {
        poly[0].forEach(function (pt) {
            minLng = Math.min(minLng, pt[0]); maxLng = Math.max(maxLng, pt[0]);
            minLat = Math.min(minLat, pt[1]); maxLat = Math.max(maxLat, pt[1]);
        });
    });
    return new AMap.Bounds(new AMap.LngLat(minLng, minLat), new AMap.LngLat(maxLng, maxLat));
}

/* 圈内候选点检索：外接矩形分页，单页取满 pageSize 才翻页。
 * 单页 50 + 最多 8 页（400 条）比原来 25×12（300 条）覆盖更多、请求少三成——
 * 这是纯搜索配额的消耗，跟建圈共用同一个每日上限。 */
function rectSearchPaged(bounds, page, acc, ctrl, done) {
    var ps = new AMap.PlaceSearch({
        type: '120300|120301|120302|120303',
        pageSize: TP_AREA_PAGE,
        pageIndex: page,
        extensions: 'base'
    });
    amapRequest('圈内地点检索', {
        run: function (cb) { ps.searchInBounds('', bounds, cb); },
        isSuccess: function (s, result) {
            return s === 'complete' && !!(result && result.poiList && result.poiList.pois && result.poiList.pois.length);
        },
        onDone: function (status, result) {
            if (ctrl && ctrl.aborted) return;   // 取消后不再翻页，省下剩余检索配额
            if (status === 'success') {
                acc = acc.concat(result.poiList.pois);
                if (result.poiList.pois.length >= TP_AREA_PAGE && page < 8) {
                    setTimeout(function () { rectSearchPaged(bounds, page + 1, acc, ctrl, done); }, 200);
                    return;
                }
            }
            done(acc);
        }
    });
}

/* 导入：3 次/秒限流仍可能失败，首轮结束后对全部未定位项自动重试一次；
   仍有失败则显示「重试未定位 N 条」，可反复手动重试 */
var importRetryItems = [];
var importRunning = false;

function parseImportLine(line) {
    var p = line.split(/[,，]/).map(function (s) { return s.trim(); });
    return p[0] ? { kw: p[0], city: p[1] || cityName || '全国' } : null;
}

function updateImportRetryBtn() {
    var btn = document.getElementById('importRetryBtn');
    btn.style.display = importRetryItems.length ? '' : 'none';
    btn.textContent = importRetryItems.length ? '重试未定位 ' + importRetryItems.length + ' 条' : '';
}

function importCandidates() {
    var lines = document.getElementById('importText').value.split('\n')
        .map(function (s) { return s.trim(); }).filter(Boolean);
    if (!lines.length) { toast('请先粘贴候选地点清单'); return; }
    if (lines.length > 50) { toast('一次最多导入 50 条'); return; }
    if (importRunning || searchRunning || batchRunning || stationRunning || circlePending > 0) { toast('有任务正在进行，请稍候'); return; }
    var items = lines.map(parseImportLine).filter(Boolean);
    if (items.length) runImportItems(items);
}

function retryFailedImports() {
    if (importRunning || searchRunning || batchRunning || stationRunning || circlePending > 0) { toast('有任务正在进行，请稍候'); return; }
    if (importRetryItems.length) runImportItems(importRetryItems.slice());
}

function runImportItems(items) {
    importRetryItems = [];
    updateImportRetryBtn();
    importRunning = true;
    updateActionStates();
    var pending = items.slice(), retrying = false, finished = false, aborted = false;
    var total = items.length, done = 0, okCount = 0, cachedCount = 0, failItems = [];

    function finish(cancelled) {
        if (finished) return;
        finished = true;
        importRunning = false;
        progressHide();
        refreshMembership();
        renderPoiList();
        importRetryItems = cancelled ? [] : failItems;
        updateImportRetryBtn();
        var msg = (cancelled ? '已取消定位：成功 ' : '定位完成：成功 ') + okCount + ' 条';
        if (cachedCount) msg += '（其中 ' + cachedCount + ' 条来自本地缓存）';
        if (failItems.length) {
            var names = failItems.map(function (it) { return it.kw; });
            msg += '，仍未定位 ' + failItems.length + ' 条（' +
                names.slice(0, 3).join('、') + (names.length > 3 ? '…' : '') + '），可点「重试未定位」继续';
        }
        toast(msg, 4000);
    }

    progressShow('任意地点检索中…', function () {
        aborted = true;
        finish(true);
    });

    function processOne(item, onDone) {
        var cached = geocodeCache[geoKey(item.kw, item.city)];
        if (cached) {
            var cachedPoi = poiFromEntry(cached);
            addCommunity(cachedPoi, 'import');
            rememberPoi(cachedPoi);
            okCount++;
            cachedCount++;
            return onDone();
        }
        amapRequest('地点检索', {
            run: function (cb) {
                var ps = new AMap.PlaceSearch({ city: item.city, citylimit: item.city !== '全国', pageSize: 1, extensions: 'base' });
                ps.search(item.kw, cb);
            },
            isSuccess: function (s, r) {
                return s === 'complete' && !!(r && r.poiList && r.poiList.pois.length);
            },
            onDone: function (status, r) {
                if (aborted) return;
                if (status === 'success') {
                    var poi = r.poiList.pois[0];
                    addCommunity(poi, 'import');
                    rememberPoi(poi, item.kw, item.city);
                    okCount++;
                } else failItems.push(item);
                onDone();
            }
        });
    }

    (function next() {
        if (aborted) return;
        if (!pending.length) {
            if (!retrying && failItems.length) {
                pending = failItems.slice();
                failItems = [];
                retrying = true;
                total = pending.length;
                done = 0;
                progressUpdate(0, total, '首次未定位 ' + total + ' 条，1 秒后自动重试');
                return setTimeout(next, 1200);
            }
            finish(false);
            return;
        }
        var item = pending.shift();
        processOne(item, function () {
            done++;
            var label = retrying ? '重试定位中' : '定位中';
            if (cachedCount) label += '（缓存 ' + cachedCount + ' 条）';
            progressUpdate(done, total, label);
            next();
        });
    })();
}

function clearCommunities() {
    var count = Object.keys(communities).length;
    if (count > 0 && !confirm('清空全部 ' + count + ' 个候选地点？')) return;
    Object.values(communities).forEach(function (item) { item.marker.setMap(null); });
    communities = {};
    // 清空也清掉跨会话保存的导入点；解析缓存保留，方便重新导入时秒回
    importedPois = [];
    importRetryItems = [];
    updateImportRetryBtn();
    try { localStorage.removeItem(IMPORTED_KEY); } catch (e) { /* ignore */ }
    renderPoiList();
}
