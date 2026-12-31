/* 主流程：附近站点 → 逐站松弛（线路表未知时补检索）→ 几何。
 * onDone(polygons, cancelled, errorMsg, stats) */
function buildTransitPreciseRing(comp, mode, minutes, onProgress, onDone, ctrl) {
    // 每个圈只在本圈临时速度表上学样本；失败/取消也由 terminate 释放，绝不写回基线
    tpSpeedBeginCircle();
    var origin = [comp.lnglat.lng, comp.lnglat.lat];
    // 反向圈：origin 作为固定终点，所有导航查询改成「站点 → origin」，模型/几何口径不变
    var reverse = !!(ctrl && ctrl.reverse);
    var want = mode;
    var targetSec = minutes * 60;
    // 软地平线：多算 18%，让「模型判为略超时」的站也留下估值，边界复核才有对象可比
    var horizonSec = Math.round(Math.min(targetSec * TP_HORIZON_RATIO, targetSec + 20 * 60));
    var walkMs = currentWalkSpeed() / 3.6;
    // 本圈自己的下车后步行上限（圈上快照），不能用全局值：恢复旧圈时输入框可能已改，
    // 用全局会把几何按新值重算、标签却写着旧值。
    var stationRadius = (ctrl && isFinite(Number(ctrl.stationWalkMax)) && Number(ctrl.stationWalkMax) > 0)
        ? (clampStationRadius(ctrl.stationWalkMax) || TP_STATION_RADIUS_MAX)
        : TP_STATION_RADIUS_MAX;

    var nodes = {}, byName = {}, grid = {};
    var routes = {}, queryState = {};
    var areaCenters = [], remotePicked = [], busRescuePicked = [];
    var areaUsed = 0, lineMetro = 0, lineBus = 0, calls = 0, finished = false;
    var areaMax = want === 'SUBWAY' ? TP_MAX_AREA_METRO : TP_MAX_AREA;
    var areaCap = Math.min(areaMax, 12 + Math.round(minutes * 0.5));
    // 首遍按到达顺序展开，预算容易在起点附近耗尽；留一半给收敛后的远端补查
    var firstAreaCap = Math.ceil(areaCap * 0.5);
    var busCap = Math.min(TP_MAX_LINE_BUS, 6 + Math.round(minutes * 0.55));
    var busAreaUsed = 0, lineBusRescue = 0, busPhaseDone = false;
    var busAreaCap = want === 'SUBWAY' ? 0
        : Math.min(TP_MAX_BUS_AREA, 2 + Math.round(minutes * 0.1));
    // 地铁站名探测：按站名补全周边公交站的线路表（不占区域检索预算）
    var metroProbeUsed = 0, metroProbeDone = false, metroProbeCacheHits = 0, metroProbeStopN = 0;
    var metroProbePicked = [], metroProbeLines = [], metroProbeDirty = false;
    var metroProbeCandidatesDebug = [], probeScreenDebug = [], termCandidatesDebug = [], probeFastDebug = [];
    var metroProbeCap = want === 'SUBWAY' ? 0 : TP_MAX_METRO_PROBE;
    var heap = tpMakeHeap();
    var kx = tpMetersPerLngDeg(origin[1]);
    /* 诊断采样：数组只保留前 limit 条，避免长时间建圈时 __tpDebug 无限增长 */
    function pushDiag(arr, value, limit, dedup) {
        if (arr.length >= limit || (dedup && arr.indexOf(value) >= 0)) return;
        arr.push(value);
    }
    function round3(x) { return Math.round(x * 1000) / 1000; }
    var searchCity = comp.city || cityName || '';
    var cityKey = String(searchCity || '').replace(/市$/, '').trim();
    /* 本圈的出发时段：圈把时段快照在 departBucket/departPin 上（见 addCircleFrom），
     * 导航缓存键与 leaveAt 都用它，不能读全局选择——建圈期间用户改了选择也会混进两套口径。 */
    var departBucket = (ctrl && ctrl.departBucket) || tpDepartBucket();
    var departPin = (ctrl && typeof ctrl.departPin === 'string') ? ctrl.departPin : '';
    // 缓存键里的时段片段（桶@时刻）：同一时段、不同分钟各自一份样本
    var departTag = tpDepartTag(departBucket, departPin);
    // 本圈的出发时刻（分钟）：钉住时刻优先，否则取当前时刻。首末班判断与导航请求用同一口径。
    var departMin = (function () {
        var hm = String(departPin || '').match(/^(\d{1,2}):(\d{2})/);
        if (hm) return (+hm[1]) * 60 + (+hm[2]);
        var d = new Date();
        return d.getHours() * 60 + d.getMinutes();
    })();
    // 步行范围内的地铁站与公交站分开检索：地铁站是骨架；公交站最多取四页——
    // 单页最多 50 条，起点错开百来米就会拿到不同线路集；实际翻不翻页由「满页 + 本页
    // 带出新线路」动态决定（实测市区 1.4km 内 70 个公交站两页即可覆盖）。
    var nearRadius = Math.max(300, Math.min(1400, Math.round(targetSec * walkMs / TP_DETOUR * 0.92)));
    /* 地铁查询用 keyword=「地铁站」：只召回父站，避免 50 条结果被「X号口」占满。
     * 公交站没有这个问题，保持空关键字、最多四页。 */
    var nearQueries = want === 'SUBWAY'
        ? [{ type: '150500', keyword: TP_METRO_KEYWORD, pages: 1 }]
        : (want === 'BUS'
            ? [{ type: '150700', keyword: '', pages: 4 }]
            : [{ type: '150500', keyword: TP_METRO_KEYWORD, pages: 1 },
                { type: '150700', keyword: '', pages: 4 }]);
    var nearPois = [], nearOk = 0, nearLineSeen = {}, nearStationSeen = {}, nearPages = 0;
    // 周边检索的诊断：每次请求带回多少 POI/新站、满页几次，用来判断半径与关键字召回是否有效
    var nearStats = { fetch: 0, area: 0, busArea: 0, pois: 0, newStations: 0, fullPages: 0 };
    // 地铁区域检索连续没有新线路的计数：达到阈值就停止补查，避免为已饱和的线网反复花配额
    var areaDry = 0;
    // 地铁站稀疏时放大区域检索半径；startExpansion 里按起点实际站数决定
    var areaRadius = TP_AREA_RADIUS;
    var ucRejected = [];   // 本轮被在建/规划/线路名不匹配过滤掉的线路（诊断用）
    var estMax = 0;

    function aborted() { return !!(ctrl && ctrl.aborted); }
    /* 排查摘要挂 window.__tpDebug：预算、调用次数、可达站到达分钟一目了然，不必临时加日志 */
    function debugInfo(extra) {
        var info = {
            origin: origin, minutes: minutes, mode: want, reverse: reverse, walkSpeed: currentWalkSpeed(),
            // 出发时段：pin 为空表示按调用时刻规划，否则导航查询都钉在该时刻
            depart: { bucket: departBucket, pin: departPin || '', tag: departTag },
            nearRadius: Math.round(nearRadius), pois: nearPois.length, nearPages: nearPages,
            nearStats: {
                fetch: nearStats.fetch, area: nearStats.area, busArea: nearStats.busArea,
                pois: nearStats.pois, newStations: nearStats.newStations, fullPages: nearStats.fullPages,
                dry: areaDry, areaRadius: Math.round(areaRadius)
            },
            nodes: Object.keys(nodes).length, calls: calls, areaUsed: areaUsed,
            remotePicked: remotePicked, busRescuePicked: busRescuePicked,
            busArea: { used: busAreaUsed, cap: busAreaCap, lines: lineBusRescue },
            probe: {
                used: metroProbeUsed, cap: metroProbeCap, cacheHits: metroProbeCacheHits,
                picked: metroProbePicked, candidates: metroProbeCandidatesDebug,
                screened: probeScreenDebug, lines: metroProbeLines, stops: metroProbeStopN,
                fast: probeFastDebug,
                term: termCandidatesDebug
            },
            horizon: Math.round(horizonSec / 60),
            caps: { area: areaCap, metro: TP_MAX_LINE_METRO, bus: busCap, nav: navCap },
            lines: { metro: lineMetro, bus: lineBus },
            // 本次建图实际采用的逐线运行速度/候车/每站罚时。kmh 是不含停站与候车的
            // 运行速度，hop 是每个站间区间的停站+加减速秒数；没学到的走制式先验。
            lineSpeeds: (function () {
                var o = {};
                Object.keys(routes).forEach(function (q2) {
                    (routes[q2] || []).forEach(function (rt2) {
                        if (!rt2 || !rt2.spd) return;
                        var nm = String(rt2.name || q2).replace(/[(（].*$/, '');
                        o[nm] = {
                            kmh: Math.round(rt2.spd * 10) / 10,
                            hop: Math.round(rt2.hop || 0),
                            dwell: Math.round(rt2.dwell || 0),
                            wait: Math.round(rt2.wait || 0),
                            cls: rt2.speedClass || '',
                            n: rt2.speedN || 0,
                            // 与圈同时段桶的样本数：为 0 说明这条线用的是其它时段的
                            // 速度或先验（公交已不再跨桶套用，见 tpSpeedInfoFromEntry）
                            bn: rt2.speedBucketN || 0,
                            express: !!rt2.busExpress,
                            learned: !!rt2.learned
                        };
                    });
                });
                return o;
            })(),
            metroGaps: { tried: gapTried, loaded: gapLoaded, skipped: gapSkipped, ucRejected: ucRejected },
            // 城市级速度先验：0 表示样本不足、退回制式先验
            cityPrior: {
                SUBWAY: Math.round(tpCitySpeedPrior(cityKey, 'SUBWAY', departBucket) * 10) / 10,
                BUS: Math.round(tpCitySpeedPrior(cityKey, 'BUS', departBucket) * 10) / 10,
                EXPRESSBUS: Math.round(tpCitySpeedPrior(cityKey, 'EXPRESSBUS', departBucket) * 10) / 10
            },
            // 逐圈速度隔离自检：isolated=true 表示本次建图只读写临时表
            speedCtx: { isolated: tpSpeedLocalDepth > 0, lines: Object.keys(tpSpeedActive).length },
            nav: {
                calls: navCalls, hits: navHits, anchors: navAnchors, learnedLines: learnedLines,
                speedRefresh: learnedRefresh,
                calNames: navCalNames, calSkip: navCalSkip, midNames: navMidNames,
                xferEdges: xferEdges,
                pruned: navPruned, cal: navCal, refineGroups: navRefineGroups,
                refineSkipped: navRefineSkipped, refineLineSkipped: navRefineLineSkipped,
                hubRefined: navHubRefined, midRefined: navMidRefined, uncalRefined: navUncalRefined,
                edgeAudited: navEdgeAudited, edgeNames: navEdgeNames,
                boundaryNames: navBoundaryNames,
                farSkipped: navFarSkipped,
                nosolHits: navNoSolHits, nosolWrites: navNoSolWrites,
                rejectedKind: navRejectedKind,
                // 导航步行速度观测：只做诊断，暂不参与 tpWalkSec。站内换乘步行也混在
                // 里面，p90 明显低于配置配速说明导航给的是「理想步行」而非绕行估计。
                walk: navWalkObs.n ? {
                    n: navWalkObs.n, kmhP50: navWalkPct(0.5), kmhP90: navWalkPct(0.9),
                    avg: Math.round(navWalkObs.d / navWalkObs.t * 360) / 100,
                    config: Math.round(currentWalkSpeed() * 10) / 10
                } : null,
                biasSamples: navBiasSamples, midAnchors: navMidAnchors, midRaised: navMidRaised,
                biasStats: navBiasStats, biasByKind: {
                    metro: round3(navBiasByKind.metro),
                    bus: round3(navBiasByKind.bus)
                },
                extraLines: navExtraLoaded,
                extraChecked: navExtraCheckNames,
                holes: holeDiag,
                holeRounds: holeRound,
                holeLines: holeLoaded,
                holeLinesTried: holeLineTried,
                holeAnchors: holeAnchors,
                lineSeen: (function () {
                    var a = [];
                    Object.keys(navLineSeen).forEach(function (q) {
                        var e = navLineSeen[q];
                        a.push(e.nm + '/' + e.mode + '/' + Math.round(e.dist / 100) / 10 + 'km/' + e.n);
                    });
                    return a.slice(0, 20);
                })(),
                lineScales: lineScalesDebug()
            }
        };
        Object.keys(extra || {}).forEach(function (k) { info[k] = extra[k]; });
        window.__tpDebug = info;
    }
    function terminate(cancelled, msg, stats) {
        if (finished) return;
        finished = true;
        tpPersistSpeeds();            // 圈外调用才可能落盘；本圈样本到此作废
        tpSpeedEndCircle();
        if (cancelled) { onDone(null, true); return; }
        debugInfo({ error: msg || '' });
        onDone(null, false, msg, stats);
    }
    /* 圈类型 → 允许的站点类型与乘车方式。两处过滤共用同一份判断，避免只改一处：
     * SUBWAY 只认地铁站与轨道方案，BUS 只认公交站与公交方案，'SUBWAY,BUS' 两者都要。 */
    var noBus = want === 'SUBWAY', noMetro = want === 'BUS';
    function kindAllowed(kind) {
        return kind === 'metro' ? !noMetro : (kind === 'bus' ? !noBus : false);
    }
    /* 还没复核过、且模型估值可用的站：首轮采样/近失补查共用，避免任一池子口径漂移。 */
    function pendingNode(n) {
        return kindAllowed(n.kind) && isFinite(n.best) && !n.navSec && !n.navNoSol;
    }
    function modeAllowed(m) {
        if (m === 'SUBWAY') return !noMetro;
        if (m === 'BUS') return !noBus;
        return !noBus && !noMetro;
    }
    function report(text) {
        if (!onProgress) return;
        // 预估总量只增不减：堆大小随松弛波动，若跟着算进度条会来回跳
        /* 进度估算：堆里是所有已注册站点（含补进来的整条线路），与实际请求数不是线性关系，
         * 0.7 的系数在补完 15~20 号线后会估成上千次、进度条长时间停在个位数。 */
        estMax = Math.max(estMax, calls + Math.min(300, Math.round(heap.size() * 0.06)) + 1, calls + 1);
        onProgress(calls, estMax, text || '探测公交走廊');
    }
    /* 本地重算（不产生 API 请求）期间也刷新文案：否则进度条长时间停在
     * 「补查导航线路 155/235」，看起来像卡死，用户点重试时又确实没有在途请求。 */
    function stage(text) {
        if (!onProgress) return;
        onProgress(calls, Math.max(estMax, calls + 1), text);
    }

    function gridIdx(lng, lat) {
        return Math.floor((lng - origin[0]) * kx / TP_XFER_RADIUS) + '|' +
            Math.floor((lat - origin[1]) * TP_M_PER_LAT_DEG / TP_XFER_RADIUS);
    }
    function gridAdd(node) {
        var k = gridIdx(node.lng, node.lat);
        (grid[k] || (grid[k] = [])).push(node.key);
    }
    function neighborsAround(lng, lat, radius) {
        var out = [];
        var bx = Math.floor((lng - origin[0]) * kx / TP_XFER_RADIUS);
        var by = Math.floor((lat - origin[1]) * TP_M_PER_LAT_DEG / TP_XFER_RADIUS);
        for (var dx = -1; dx <= 1; dx++) {
            for (var dy = -1; dy <= 1; dy++) {
                var list = grid[(bx + dx) + '|' + (by + dy)];
                if (!list) continue;
                for (var i = 0; i < list.length; i++) {
                    var n = nodes[list[i]];
                    if (!n) continue;
                    var d = tpDist([n.lng, n.lat], [lng, lat]);
                    if (d <= radius) out.push({ node: n, dist: d });
                }
            }
        }
        return out;
    }

    /* 登记站点：同名且相距 ≤ TP_NODE_MERGE 视为同一站（多出口/多线换乘） */
    function registerNode(kind, rawName, lng, lat) {
        var name = String(rawName || '').replace(/\s+/g, '');
        if (!name || !isFinite(lng) || !isFinite(lat)) return null;
        var nk = stationGroupKey(kind, name);
        var list = byName[nk];
        if (!list) list = byName[nk] = [];
        var mergeR = TP_NODE_MERGE[kind] || 200;
        for (var i = 0; i < list.length; i++) {
            var n0 = nodes[list[i]];
            if (n0 && tpDist([n0.lng, n0.lat], [lng, lat]) <= mergeR) return n0;
        }
        var node = {
            key: nk + (list.length ? '#' + (list.length + 1) : ''),
            kind: kind, name: stationDisplayName(kind, name),
            lng: lng, lat: lat, lines: {}, known: false, areaTried: false, best: Infinity,
            // 模型遍的原始估值：best 在第二遍会被导航锚点地板改写，反推系数要留这一份
            modelBest: Infinity
        };
        nodes[node.key] = node;
        list.push(node.key);
        gridAdd(node);
        var cached = cityKey ? tpStopCacheGet(cityKey, kind, node.name, lng, lat) : null;
        if (cached && cached.length) {
            cached.forEach(function (ln) { node.lines[lineQuery(kind, ln)] = true; });
            node.known = true;
        }
        return node;
    }

    /* via = 最后乘坐的线路（q），rideSec = 该路径累计乘车时间（未缩放），
     * sure = 路径上所有线路都已有导航反算速度，lineCount = 途经线路数
     * （逐线修正只用单线路径的样本，避免把多条线的误差记到最后一条线上） */
    function touch(key, sec, via, rideSec, sure, lineCount) {
        if (!key) return;
        var n = nodes[key];
        if (!n || !kindAllowed(n.kind)) return;
        /* 已经验证过的到站时刻必须当地板：模型比它快就是模型乐观，不能带着这个乐观值
         * 继续往下游传播。复核过的站用「导航到站时刻」，只有方案内锚点的站用 navMid
         * （确实在这个时刻经过这一站）。否则锚点只在自身圆盘生效、松弛时又按更快的模型
         * 值重算：实测机场方案给出 55 分钟，模型仍按 46 分钟传播，海天三路被算成 54
         * 分钟落进 60 分钟圈，圈面积反而比必须途经的机场大。
         * 预跑（preRun）例外：它专门用来「不带锚点、不缩放」重算模型以反推偏差系数，
         * 带上地板会让每个复核站的比值恒为 1，navBias 直接退化成 1。 */
        var floorSec = preRun ? Infinity
            : (navTrusted(n) ? navArriveSec(n) : (isFinite(n.navMid) ? n.navMid : Infinity));
        if (isFinite(floorSec) && sec < floorSec) sec = floorSec;
        if (sec >= n.best) return;
        n.best = sec;
        /* 模型遍（首遍/预跑/补线重跑）另存一份原始估值：第二遍之后 best 已被锚点
         * 地板改写为导航到站时刻，再拿它反推 navBias/逐线因子会让比值恒为 1。 */
        if (navPass < 2) n.modelBest = sec;
        n.via = via || '';
        n.rideSec = rideSec || 0;
        n.sure = sure !== false;
        n.lineCount = lineCount || 0;
        heap.push({ key: key, sec: sec, p: sec + (n.kind === 'bus' ? TP_BUS_QUEUE_BONUS : 0) });
    }

    /* 线路已查到站序 → 把线路写回沿途站点。站点线路表只该用来补「别的线路」，
     * 已经查过的线路不必再靠区域检索才能换乘；否则区域检索预算一用完，换乘就整片消失。
     * 站点已出过队时要重新入队一次，否则新补的线路永远不会被松弛。 */
    function addLineTo(node, q) {
        if (!node || !q || node.lines[q]) return;
        node.lines[q] = true;
        if (isFinite(node.best) && node.best < horizonSec) {
            heap.push({ key: node.key, sec: node.best, p: node.best + (node.kind === 'bus' ? TP_BUS_QUEUE_BONUS : 0) });
        }
    }

    function areaCovered(node) {
        for (var i = 0; i < areaCenters.length; i++) {
            var c = areaCenters[i];
            if (tpDist([c.lng, c.lat], [node.lng, node.lat]) <= c.r - 50) return true;
        }
        return false;
    }

    /* 查询半径内是否还有没查过线路表的地铁站：有就不能靠「零产出」放大覆盖，
     * 否则这些站的换乘线路会被一起跳过去。 */
    function hasUnknownMetroNear(center, r2) {
        var found = false;
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (found || n.kind !== 'metro' || n.known) return;
            if (tpDist(center, [n.lng, n.lat]) <= r2) found = true;
        });
        return found;
    }

    /* 一次站点线路表区域检索；首遍与远端补查共用，结果写回站点线路后回调。
     * type 缺省查地铁站，并用 keyword=「地铁站」只召回父站（出入口会占满 50 条名额）；
     * 公交补线传 150700 并走独立预算——公交站太多，共用地铁额度会把它挤光。
     * radius 可选：公交补查用一个街区的大半径，一次吸收整片站点的线路名。 */
    function areaLookup(n0, label, cb, type, radius) {
        var isBus = type === '150700';
        if (isBus) busAreaUsed++; else areaUsed++;
        calls++;
        if (isBus) nearStats.busArea++; else nearStats.area++;
        report(label);
        var rad = radius || (isBus ? TP_AREA_RADIUS : areaRadius);
        var ps = new AMap.PlaceSearch({
            type: type || '150500',
            pageSize: TP_AREA_PAGE, pageIndex: 1, extensions: 'all'
        });
        amapRequest('站点线路', {
            run: function (c2) { ps.searchNearBy(isBus ? '' : TP_METRO_KEYWORD, [n0.lng, n0.lat], rad, c2); },
            isSuccess: function (s, r) { return s === 'complete' && !!(r && r.poiList && r.poiList.pois); },
            onDone: function (st, result) {
                if (aborted()) { terminate(true); return; }
                var pois = (st === 'success' && result && result.poiList && result.poiList.pois) || [];
                var beforeNodes = Object.keys(nodes).length;
                var fresh = pois.length ? absorbPois(pois) : 0;
                if (!isBus && st === 'success' && pois.length) {
                    areaDry = fresh > 0 ? 0 : areaDry + 1;
                }
                nearStats.pois += pois.length;
                if (pois.length >= TP_AREA_PAGE) nearStats.fullPages++;
                nearStats.newStations += Math.max(0, Object.keys(nodes).length - beforeNodes);
                /* 覆盖半径按实际返回的最后一条 POI 距离算：结果按距离排序，前 N 条就覆盖到
                 * 第 N 条；没触到 pageSize 上限时最远一条之外已无站点。若直接写查询半径，
                 * 只回几条出入口的那次也会被当成「2000m 已查」，后续中心全被跳过。 */
                if (!isBus && pois.length) {
                    var last = 0;
                    pois.forEach(function (p) {
                        var d = Number(p.distance);
                        if (isFinite(d) && d > last) last = d;
                    });
                    /* 触到 pageSize 上限说明结果被截断：last 只是第 50 条的距离，它之外
                     * 还有没返回的站，覆盖半径要往回收（否则会把没查过的站算成已覆盖）。
                     * 未满页则说明半径内的地铁父站已全部返回，可以按查询半径记覆盖；
                     * 留 10% 余量，避免关键词/边界站漏检时把整片区域误判成已查。 */
                    var cover = (pois.length >= TP_AREA_PAGE)
                        ? last * 0.7
                        : Math.max(last + TP_AREA_COVER_PAD, rad * 0.9);
                    /* 这一片没带出任何新线路，说明线路表在这里已经饱和：放大覆盖半径，
                     * 省掉相邻中心的重复查询。前提是范围内已没有线路表未知的地铁站。 */
                    if (!fresh && !hasUnknownMetroNear([n0.lng, n0.lat], rad)) {
                        cover = Math.max(cover, Math.min(rad, rad * 0.85));
                    }
                    areaCenters.push({
                        lng: n0.lng, lat: n0.lat,
                        r: Math.max(TP_AREA_COVER_MIN, Math.min(rad, cover))
                    });
                }
                // error（配额/网络/超时）不能记为已查，否则该枢纽后续补查会被永久跳过
                if (st !== 'error') {
                    n0.known = true;
                    n0.areaTried = true;
                }
                cb();
            }
        });
    }

    /* 城市以起点附近站点 POI 的 cityname 为准（比启动期 getCity/逆地理可靠）：
     * LineSearch 按城市查询，用错城市会取到外城同名线路，缓存后整圈都错 */
    function resolveCityFromPois(pois) {
        for (var i = 0; i < (pois || []).length; i++) {
            var cn = pois[i] && pois[i].cityname;
            if (!cn) continue;
            searchCity = cn;
            cityKey = String(cn).replace(/市$/, '').trim();
            return true;
        }
        return false;
    }

    /* PlaceSearch 结果并入站点表：站点 POI 的 address 即途经线路名。
     * 返回「带出了几条还没加载、也没查过的线路」——区域检索靠它判断这片区是否还有新信息。 */
    function absorbPois(pois) {
        if (!pois || !pois.length) return 0;
        var fresh = 0;
        var byKind = { bus: [], metro: [] };
        pois.forEach(function (p) {
            if (!p || !p.location) return;
            var kind = poiKind(p);
            if (!kindAllowed(kind)) return;
            byKind[kind].push(p);
        });
        // 地铁站 POI 的 address（含子 POI）会写「(在建)20号线一期东段」：先把这类线标记下来，
        // LineSearch 即使把在建线路当普通线路返回，也会被 tpFilterLineVariants 拦掉。
        byKind.metro.forEach(function (p) {
            var addr = poiAddressText(p);
            if (!/在建|规划|拟建|暂缓|未开通/.test(addr)) return;
            // 连同「一期东段/二期」一起捕获，交给 tpUcKey 区分整条线与分期段
            var re = /(?:在建|规划|拟建|暂缓|未开通)([^;；,，、|/]+)/g;
            var m;
            while ((m = re.exec(addr))) tpUcMark('strong', cityKey, m[1], p.name);
        });
        ['bus', 'metro'].forEach(function (kind) {
            groupStationPois(byKind[kind], kind).forEach(function (g) {
                var node = registerNode(kind, g.name, g.location.lng, g.location.lat);
                if (!node) return;
                if (g.lineNames.length) {
                    node.known = true;
                    g.lineNames.forEach(function (ln) {
                        var q = lineQuery(kind, ln);
                        if (q && !routes[q] && !queryState[q]) fresh++;
                        node.lines[q] = true;
                    });
                    // 公交 POI 的 address 就是完整线路表，等同查过一次，别再花补查额度
                    if (kind === 'bus') node.areaTried = true;
                }
                if (cityKey) tpStopCachePut(cityKey, kind, node.name, node.lng, node.lat, Object.keys(node.lines));
            });
        });
        return fresh;
    }

    function lineQuery(kind, name) {
        var nm = String(name || '').replace(/\s+/g, '');
        if (!nm) return '';
        /* 电车/轻轨/磁浮被高德归在公交站（150700），address 里写的是轨道线路名；
         * 这类名字即使来自公交站也要按轨道线归一（专名表 → 剥方向/分期括号 → 剥
         * 环线内外圈），否则「松江有轨电车2号线内圈」会被原样拿去 LineSearch，查不到
         * 还白占额度。只认制式判据（tpSpeedClassFor 非 BUS/FERRY），避免「地铁接驳专线」
         * 这类公交名字被当成地铁加前缀。 */
        var railLike = kind === 'metro';
        if (!railLike) {
            var nmCls = tpSpeedClassFor(cityKey, 'BUS', nm);
            railLike = nmCls !== 'BUS' && nmCls !== 'FERRY';
        }
        if (railLike) {
            /* 先按专名线路表归一：站点地址里的「S3(资阳)线」「轨道交通浦江线」
             * 必须落回建圈时用的规范名，否则同一条线会以两个键重复加载。 */
            var se = tpSpecialEntry(cityKey, nm);
            if (se) return se.n;
            // 去掉「(二期)」「(莘庄--富锦路)」这类方向和分期后缀，保证与线路缓存同键；
            // 只剥结尾括号组（支持嵌套），不从第一个左括号截断（否则 S3(资阳)线 会变成 S3）
            nm = tpStripTailParens(nm);
            if (!nm) return '';
            se = tpSpecialEntry(cityKey, nm);
            if (se) return se.n;
            // 市域机场线/机场联络线是同一制式线路，统一成站点 address 的写法
            if (tpLineNorm(nm, cityKey) === '市域机场线') return '市域机场线';
            if (/^(地铁|轨道交通|轨道)/.test(nm)) return nm;
            // 环线运营名带「内圈/外圈」（松江有轨电车2号线内圈）不是查询串
            nm = nm.replace(/(内圈|外圈)$/, '');
            // 有轨电车/云巴/空轨等名字里也有「N号线」，但它们不是地铁，别加地铁前缀
            return (/\d+号线/.test(nm) && !tpRailName(nm)) ? '地铁' + nm : nm;
        }
        return nm.replace(/[（(].*$/, '');
    }

    /* 线路名 → LineSearch（站序 + 折线），按「城市|线路名」缓存。
     * 缓存命中与新响应都走 tpFilterLineVariants，避免在建线路混入线网。
     * opts.gap 仅由编号缺口补查传入。 */
    function loadLineVariants(q, cb, opts) {
        var gap = !!(opts && opts.gap);
        // 专名线路的查询串可能与规范名不同（资阳线、机场线、S1、S4号线…）
        var alias = tpQueryAlias(cityKey, q);
        var ck = cityKey + '|' + q;
        function noteRejected(f) {
            (f.rejected || []).forEach(function (nm) {
                pushDiag(ucRejected, nm, 20, true);
            });
        }
        var hit = tpLineCache.get(ck);
        if (hit) {
            var f0 = tpFilterLineVariants(cityKey, q, hit, gap, false);
            noteRejected(f0);
            cb(f0.list.length ? f0.list : null, 'filtered');
            return;
        }
        if (!AMap.LineSearch || !searchCity) { cb(null, 'error'); return; }
        amapRequest('线路查询', {
            run: function (c2) {
                var ls = new AMap.LineSearch({
                    city: searchCity, extensions: 'all',
                    // 别名查询（机场线/S1）会带回几十条同词公交，放宽到 50 条保证目标线在首页
                    pageSize: (alias && alias !== q) ? TP_AREA_PAGE : 20, pageIndex: 1
                });
                ls.search(alias || q, c2);
            },
            isSuccess: function (s, r) { return s === 'complete' && !!(r && r.lineInfo && r.lineInfo.length); },
            onDone: function (st, result) {
                if (st !== 'success') { cb(null, 'error'); return; }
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
                    // 只存有值的字段，控制 160 条线路缓存的体积
                    if (it.status !== undefined && it.status !== null) v.st = it.status;
                    if (it.stime || it.start_time) v.stime = it.stime || it.start_time;
                    if (it.etime || it.end_time) v.etime = it.etime || it.end_time;
                    out.push(v);
                });
                // 请求完成但完全没有线路：给编号缺口做负面缓存，避免每次建圈重花请求
                if (!out.length) { cb(null, 'empty'); return; }
                var f = tpFilterLineVariants(cityKey, q, out, gap, true);
                noteRejected(f);
                /* 别名查询会带回同名片段的一堆公交线（机场四线/七线/八线…），只保留
                 * 规范名对应的轨道线；市域机场线后通段这类 status 非运营的变体已先被过滤。
                 * 用宽松归一并只要求相等（不是包含）：S3(资阳)线 与 S3资阳线 要认成同一条，
                 * 而「机场四线」这种要挡掉。 */
                if (alias && alias !== q) {
                    var wantLoose = tpNameLoose(q);
                    f.list = f.list.filter(function (v) { return tpNameLoose(v.n) === wantLoose; });
                }
                // 全被拒时不写空缓存：弱证据可能误判「只是缺时刻数据」的真实线路
                if (!f.list.length) { cb(null, 'filtered'); return; }
                tpLineCache.set(ck, f.list);
                cb(f.list);
            }
        });
    }

    /* 查一条已加载线路的逐线速度与候车。LineSearch 没有 transit_mode，只能靠名字
     * 判方式；速度表键只含「城市|速度制式|线路」，mode 只影响制式判定。不要跨 mode
     * 回退：公交段一旦被导航误标成 SUBWAY，就会借用地铁运行速度（25~120km/h）把公交圈画大。 */
    function routeSpeedInfo(mode, lineName, queryName, lineType) {
        return tpLineSpeedInfo(cityKey, mode, lineName, departBucket, lineType)
            || tpLineSpeedInfo(cityKey, mode, queryName, departBucket, lineType);
    }

    /* 把 LineSearch 结果转成可松弛的有向线路：站序 + 区间累计用时。
     * 站序只有一个方向，反方向也要补一条，否则从中间站没法往另一端坐车。 */
    function buildRoutes(q, variants) {
        var list = [];
        function addOne(v, stops, path) {
            // 与 navLearn 用同一套判据：名字或 type 里出现任一轨道关键词都算地铁。
            // 高德 LineSearch 的 type 在不同城市写法不一，只看「地铁」会漏掉轨道交通、
            // 轻轨、单轨与磁浮；这些线路在速度层再细分成 SUBWAY/MAGLEV/LIGHTRAIL。
            /* 港岛线/文湖线这类没有「地铁/轨道」字样的线路只靠名字判不出轨道，
             * 但它们在专名线路表里，按表归类（只认变体自己的名字，避免把
             * 「空港线」查询带回的机场巴士一起算成轨道）。 */
            var m = (tpRailName(v.n, v.t) || tpSpecialEntry(cityKey, v.n)) ? 'SUBWAY' : 'BUS';
            if (!modeAllowed(m)) return;
            // 速度优先取导航反算的逐线运行速度（18 号线、11 号线、慢速公交都能覆盖），
            // 学不到才退回该制式先验；同一线路不同变体（上下行）共用同一条记录。
            var info = routeSpeedInfo(m, v.n, q, v.t);
            var cls = info ? info.cls : tpSpeedClassFor(cityKey, m, v.n, v.t);
            // 没有导航样本、但名字/站距像 BRT/快速公交时，按快速公交先验建图。
            // 速度键仍用 cls（BUS），导航学到样本后 buildRoutes/refreshLearnedSpeeds
            // 会优先采用 info，不会出现两套键。
            var expressHint = !info && cls === 'BUS' && tpBusExpressLikely(v.n, stops);
            var specCls = expressHint ? 'EXPRESSBUS' : cls;
            var spec = TP_SPEED_SPEC[specCls] || TP_SPEED_SPEC[m] || TP_SPEED_SPEC.SUBWAY;
            var learned = !!info;
            // 没学到逐线速度时，先用同城同制式的逐线中位速度（零请求），
            // 仍没有足够样本才退回制式先验（磁浮再按线路名区分长沙/北京）
            var spd = info ? info.speed
                : (expressHint
                    ? (tpCitySpeedPrior(cityKey, 'EXPRESSBUS', departBucket) || tpSpeedPriorFor(cityKey, 'EXPRESSBUS', v.n))
                    : (tpCitySpeedPrior(cityKey, cls, departBucket) || tpSpeedPriorFor(cityKey, cls, v.n)));
            var wait = info ? info.wait : spec.wait;
            // 每过一个站间区间加一次停站/加减速罚时：运行速度相同、站距越小旅速越低。
            // 终点站停站不计入乘客乘车时间，relaxRoutes 里每趟车再减一次 dwell。
            var hopSec = info ? info.hop : spec.hop;
            var dwellSec = tpSpeedDwellSec(specCls);
            var vms = spd * 1000 / 3600;
            var keys = [], pos = [], cum = [], t = 0, prev = null, prevNp = null;
            for (var i = 0; i < stops.length; i++) {
                var st = stops[i];
                var p = [st[1], st[2]];
                var np = (path && path.length >= 2) ? nearestOnPath(path, p) : null;
                if (prev) {
                    var segM = (np && prevNp) ? routeRunMeters(path, prevNp, np, tpDist(prev, p))
                        : tpDist(prev, p);
                    t += segM / vms + hopSec;
                }
                prev = p;
                prevNp = np;
                var nd = registerNode(m === 'SUBWAY' ? 'metro' : 'bus', st[0], p[0], p[1]);
                if (nd) addLineTo(nd, q);
                keys.push(nd ? nd.key : null);
                pos.push(p);
                cum.push(t);
            }
            list.push({
                id: q + '#' + list.length, name: v.n, type: v.t, mode: m, learned: learned, spd: spd,
                hop: hopSec, dwell: dwellSec, wait: wait, waitLearned: !!(info && info.waitLearned),
                speedClass: cls, busExpress: expressHint,
                speedN: info ? info.n : 0, speedBucketN: info ? (info.bucketN || 0) : 0,
                // 首末班：夜间圈不能把已停运的线路算成可达（LineSearch 已返回，零额外请求）
                stime: v.stime || '', etime: v.etime || '',
                keys: keys, pos: pos, cum: cum, path: path
            });
        }
        variants.forEach(function (v) {
            addOne(v, v.s, v.p);
            addOne(v, v.s.slice().reverse(), (v.p && v.p.length >= 2) ? v.p.slice().reverse() : []);
        });
        routes[q] = list;
    }

    /* 导航在本轮反算出的逐线速度/候车要回填到已建线路：cum 是按建图时的速度累计的，
     * 第二遍若继续沿旧值，冷启动那一圈永远吃不到刚学到的真实值（只能靠全局系数硬拉）。
     * 重建只用缓存 variants，零请求；返回重建条数供 __tpDebug 核对。 */
    function refreshLearnedSpeeds() {
        var n = 0;
        Object.keys(routes).forEach(function (q) {
            var variants = tpLineCache.get(cityKey + '|' + q);
            if (!variants || !variants.length) return;
            var changed = false;
            (routes[q] || []).forEach(function (rt) {
                var info = routeSpeedInfo(rt.mode, rt.name, q, rt.type);
                if (!!info !== !!rt.learned) changed = true;
                if (info) {
                    if (Math.abs(info.speed - (rt.spd || info.speed)) > 0.05) changed = true;
                    if (Math.abs(info.wait - (rt.wait || info.wait)) > 0.5) changed = true;
                    if (Math.abs(info.hop - (rt.hop || 0)) > 0.5) changed = true;
                    if (!!info.waitLearned !== !!rt.waitLearned) changed = true;
                }
            });
            if (!changed) return;
            buildRoutes(q, variants);
            n++;
        });
        return n;
    }

    /* 第二遍的接驳/候车系数：路径含未校准线路时用最大修正上限保守化，
     * 不能沿用可能偏乐观的 navBias；路径可靠时按站点类型分层取分位。
     * 第一遍与预跑（navPass < 2）仍用 1，保持纯模型。 */
    function accessScale(node) {
        if (navPass < 2) return timeScale;
        return node.sure === false ? maxNavScale : biasFor(node.kind);
    }

    /* 首末班：etime/stime 是高德 LineSearch 返回的线路运营时刻（HH:mm 或 HHmm）。
     * 出发时刻已过末班（或早于首班、模型又没计入等待）时整条线跳过，
     * 否则夜间圈会把已停运线路画成可达。跨零点运营（first > last）按两段判断。 */
    function tpClockMin(s) {
        var t = String(s || '').trim();
        var m = /^(\d{1,2}):(\d{2})/.exec(t) || /^(\d{3,4})$/.exec(t);
        if (!m) return NaN;
        if (m[0].indexOf(':') >= 0) return (+m[1]) * 60 + (+m[2]);
        var v = +m[1];
        return Math.floor(v / 100) * 60 + (v % 100);
    }
    function tpServiceOpen(rt) {
        var first = tpClockMin(rt.stime), last = tpClockMin(rt.etime);
        if (!isFinite(first) && !isFinite(last)) return true;   // 无时刻数据，不限制
        // wait 是秒，departMin 是分钟：统一成分钟后比较
        var waitMin = (Number(rt.wait) || 0) / 60;
        if (isFinite(first) && isFinite(last) && first > last) {
            // 跨零点运营：23:00–00:30 这类，出发落在两段任一段内即可
            return departMin >= first - waitMin || departMin <= last + waitMin;
        }
        if (isFinite(first) && departMin + waitMin < first) return false;
        if (isFinite(last) && departMin + waitMin > last) return false;
        return true;
    }

    function relaxRoutes(node, q, sec) {
        var list = routes[q] || [];
        // 接驳/候车按 accessScale；乘车时间优先用逐线修正因子
        var baseScale = accessScale(node);
        for (var r = 0; r < list.length; r++) {
            var rt = list[r];
            if (!tpServiceOpen(rt)) continue;
            /* 乘车系数：有逐线因子就用它；没有时——该线速度已经由导航反算过（learned）
             * 就不再乘接驳系数，速度本身是校准过的，再乘 p60 等于把真实值又拉慢 50%
             * （实测 18 号线 26.9km/h × 1.5 ≈ 14km/h，60 分钟圈因此硬生生少 6 站）；
             * 没学到速度的线路仍按 baseScale 保守化，宁可少画也不要漏进圈。 */
            var rideScale = lineScales[q] || (rt.learned ? 1 : baseScale);
            // 学到候车的线路，W 已经是该时段导航实测的加性开销，不再乘接驳系数；
            // 没学到的线路仍用制式先验并保守放大。
            var waitScale = (rt.learned && rt.waitLearned) ? 1 : baseScale;
            for (var i = 0; i < rt.keys.length; i++) {
                if (rt.keys[i] !== node.key) continue;
                // 从站体走到该线的站台（同名异线的站点坐标可能相距百余米）
                var board = (tpWalkSec(tpDist(rt.pos[i], [node.lng, node.lat]), walkMs) + TP_PLATFORM) * baseScale;
                // 候车由 buildRoutes 保证是有限数（学到的逐线值或该制式先验），不必再兜底
                var t0 = sec + rt.wait * waitScale + board;
                if (t0 >= horizonSec) continue;
                for (var j = i + 1; j < rt.keys.length; j++) {
                    // 逐站罚时含终点站停站，但下车那一刻不计这站；每趟车减一次 dwell
                    var ride = Math.max(0, rt.cum[j] - rt.cum[i] - (rt.dwell || 0));
                    var arr = t0 + ride * rideScale;
                    if (arr > horizonSec) break;
                    touch(rt.keys[j], arr, q, (node.rideSec || 0) + ride,
                        node.sure !== false && !!rt.learned,
                        (node.lineCount || 0) + (q !== node.via ? 1 : 0));
                }
            }
        }
    }

    function relaxWalk(node, sec) {
        var list = neighborsAround(node.lng, node.lat, TP_XFER_RADIUS);
        var scale = accessScale(node);
        for (var i = 0; i < list.length; i++) {
            if (list[i].node.key === node.key) continue;
            if (!kindAllowed(list[i].node.kind)) continue;
            var cost = sec + (tpWalkSec(list[i].dist, walkMs) + TP_PLATFORM) * scale;
            if (cost < horizonSec) { xferEdges++; touch(list[i].node.key, cost, node.via, node.rideSec, node.sure, node.lineCount); }
        }
    }

    function expand(node, sec) {
        // 圈类型不允许的站点不会有估值；这里判一次就够，不必每查一条线路重复判
        if (!kindAllowed(node.kind)) { relaxWalk(node, sec); return true; }
        var names = Object.keys(node.lines);
        var i = 0;
        /* 逐条线路推进必须是循环，不能 next() 递归：原先 step → expand → next → step
         * 每展开一个站就叠一层，上海 60 分钟圈动辄上千站、大站又挂几十条公交线，
         * 深栈会 RangeError（或在 SDK 回调里被吞掉），表现就是停在「重算模型」且没有在途请求。
         * loadLineVariants 命中缓存时回调是同步的：只记 syncDone 交回本层循环；
         * 真正异步的回调才从新栈调用 step() 继续。 */
        function next() {
            for (;;) {
                if (aborted()) { terminate(true); return false; }
                if (i >= names.length) { relaxWalk(node, sec); return true; }
                var nm = names[i++];
                var q = lineQuery(node.kind, nm);
                if (!q) continue;
                if (queryState[q] === 'failed') continue;
                if (queryState[q] === 'done') { relaxRoutes(node, q, sec); continue; }
                // 缓存命中的线路零请求，不该占线路检索额度：否则热缓存下明明有数据也用不上
                var cachedLine = !!tpLineCache.get(cityKey + '|' + q);
                if (!cachedLine) {
                    if (node.kind === 'metro') {
                        if (lineMetro >= TP_MAX_LINE_METRO) continue;
                        lineMetro++;
                    } else {
                        if (lineBus >= busCap) {
                            // 公交补线新发现的线路走独立名额：冷启动时 busCap 常已被首轮线路用光，
                            // 没有这条豁免，补查到的 108 路这类换乘线永远加载不了
                            if (!busPhaseDone || lineBusRescue >= TP_MAX_BUS_AREA) continue;
                            lineBusRescue++;
                        }
                        lineBus++;
                    }
                    calls++;
                    report('检索线路');
                }
                var syncCb = true, syncDone = false;
                loadLineVariants(q, function (variants) {
                    if (aborted()) { terminate(true); return; }
                    if (!variants) {
                        queryState[q] = 'failed';
                    } else {
                        queryState[q] = 'done';
                        buildRoutes(q, variants);
                        relaxRoutes(node, q, sec);
                    }
                    if (syncCb) { syncDone = true; return; }
                    if (next() === true) step();
                });
                syncCb = false;
                if (aborted()) return false;
                if (syncDone) continue;
                return false;
            }
        }
        return next();
    }

    /* 重跑模型前的复位：清 best；只有不带锚点的预跑/补线遍才清 modelBest。
     * 第二遍必须保留 modelBest——computeNavBias/computeLineScales 靠它反推系数。 */
    function resetForPass(clearModel) {
        Object.keys(nodes).forEach(function (k) {
            nodes[k].best = Infinity;
            if (clearModel) nodes[k].modelBest = Infinity;
        });
        heap = tpMakeHeap();
        seedNodes();
    }

    function step() {
        for (;;) {
            if (aborted()) { terminate(true); return; }
            var item = heap.pop();
            if (!item) { onModelConverged(); return; }
            var node = nodes[item.key];
            if (!node || item.sec > horizonSec) continue;
            if (item.sec > node.best + 0.5) continue;
            if (!kindAllowed(node.kind)) continue;
            if (!node.known) {
                // 只有地铁站值得再查一次线路表（换乘骨架）；公交站只扩已由 POI 给出的线路，
                // 否则每坐一条公交线就会带出几十个待查站，配额瞬间打满。
                // 地铁圈连续多次区域检索都没带出新线路，说明线网已饱和，不再花配额确认。
                // 综合圈不能套这个信号：实测厦门北站 60 分钟圈在 4 次「本地已加载线路」
                // 后就 dry，而 1 号线沿线的换乘站（湖滨东路/五缘湾）在 40~50 分钟处，
                // 提前停止会漏掉 2/3 号线，圈面积少 9.4%（274.5 vs 303.0 km²）。
                if (node.kind !== 'metro' || areaUsed >= firstAreaCap || areaCovered(node) ||
                    (want === 'SUBWAY' && areaDry >= TP_AREA_DRY_STOP)) {
                    node.known = true;
                    if (expand(node, item.sec) === false) return;
                    continue;
                }
                areaLookup(node, '检索站点线路', function () {
                    if (aborted()) { terminate(true); return; }
                    if (expand(node, item.sec) === true) step();
                });
                return;
            }
            if (expand(node, item.sec) === false) return;
        }
    }

    /* ===== 导航复核：让导航决定边界，模型只负责拓扑 =====
     * 模型跑完一遍后，所有可能进圈的站（估值 ≤ 软地平线）都是候选，估值大的先查；
     * 数量超上限时按「最远站优先 + 各时长层等距抽样」取舍，避免模型偏快时真实很远的站
     * 因为被估成近站而躲开采样。查到的站作为锚点，清空后重跑一遍松弛，
     * 使修正沿线传播到它的下游站。 */
    var navPass = 0, navQueue = [], navFar = [], navIdx = 0;
    var navCalls = 0, navHits = 0, navAnchors = 0, navCap = 0, learnedLines = 0, navBias = 1;
    // 负缓存：命中「该构成无方案」省下的站数 / 本轮新增确认的条数，写进 __tpDebug 核对
    var navNoSolHits = 0, navNoSolWrites = 0;
    // 被方案构成过滤拒绝的套数（打车/城际铁路/纯步行），写进 __tpDebug 核对
    var navRejectedKind = 0;
    var navBiasSamples = 0;
    // 地铁/公交的接驳误差量级不同，样本足够时分开取分位；否则退回全局值
    var navBiasByKind = { metro: 1, bus: 1 }, navBiasStats = null;
    var maxNavScale = Math.max(TP_NAV_BIAS_MAX, TP_LINE_BIAS_MAX);
    function biasFor(kind) { return navBiasByKind[kind] || navBias || 1; }
    /* 与第二遍松弛一致：该站路径全部由已校准线路组成时，乘车时间不再乘偏差系数；
     * 含未校准线路才保守放大。近失分组的估值必须用同一口径，否则已校准线路上的站
     * 会被高估后提前剪掉，复核名额分不到真正的边界站。 */
    function rideScaleFor(n) {
        return lineScales[n.via] || (n.sure !== false ? 1 : biasFor(n.kind));
    }
    var navRefined = false;
    // 候选剪枝 / 校准样本 / 近失分组 / 远端跳过的统计，写进 __tpDebug 便于核对预算
    var navPruned = 0, navCal = 0, navRefineGroups = 0, navRefineSkipped = 0, navFarSkipped = 0;
    var navRefineLineSkipped = 0, navHubRefined = 0, navMidRefined = 0, navUncalRefined = 0;
    var navEdgeAudited = 0, navEdgeNames = [];
    // 几何落定前的线端补查（最多两轮）：名字只用于 __tpDebug 核对到底补了哪条线
    var navBoundaryRounds = 0, navBoundaryNames = [];
    var navMidAnchors = 0, navMidRaised = 0, navCalNames = [], navCalSkip = [], navMidNames = [];
    // 方案内锚点实际写入次数：孔洞补查用它判断「没补到线但补到了站」也要重跑
    var navMidWrites = 0;
    // 速度回填：导航学到的逐线速度在本轮重建线路后，需要一次不带锚点/缩放的预跑，
    // 否则旧 navBias/lineScales（按旧速度反推）会和新速度叠加成双重修正
    var learnedRefresh = 0, preRun = false, preRunDone = false;
    // 导航方案里出现、但线网还没加载的线路：真实换乘路径就是最好的「还有哪条线」证据，
    // 补一次 LineSearch 写回沿线站点，第二遍松弛就能沿它传播（导航学到的速度也已缓存）。
    var navLineSeen = {}, navLineLoads = 0, navLinesDone = false, navExtraLoaded = [];
    var navExtraKeys = {}, navExtraChecked = false, navExtraCheckNames = [];
    // 几何落定后的大洞补查：按轮次复查，变小/裂开后的洞会再问一轮；新线只写本圈临时线网
    var holeRerun = false, holeDiag = [], holeLoaded = [], holeLineTried = 0, holeAnchors = 0;
    // 已探测过的洞（点 + 探测时面积）与轮次：判断复查后是否变小、大洞是否裂成多个小洞
    var holeProbes = [], holeRound = 0, holeProbeSeq = 0;
    // 站间步行换乘成功松弛的次数（诊断用：TP_XFER_RADIUS 放大后核对是否误连）
    var xferEdges = 0;
    // 第二遍松弛统一把各项耗时乘这个系数。不能在 finish() 里对最终 time 再乘一次：
    // 那时 best 已被导航锚点重新计算过，再乘会使「已锚定 + 又被系数收紧」双重修正，
    // 临界站（例如 18 号线御桥）会被无端推出圈。
    var timeScale = 1;
    // 逐线乘车修正因子：computeLineScales() 之后生效，未复核的线路沿用 timeScale
    var lineScales = {};

    /* 方案构成：1 = 全程轨道、2 = 全程公交、0 = 混合或纯步行。
     * Transfer 不能限定「只坐地铁」，混入公交的方案会比纯地铁快，不能拿来当纯地铁圈的准。 */
    /* Transfer 乘车段的线路列表在高德 JSAPI 2.0 是 transit.lines（数组，含 name/type），
     * 旧版可能是 buslines/line 或单个对象；线路名也有 name/line_name/busline.name 多种写法。
     * 三处统一在这里归一，避免某处漏改导致导航复核静默失效。 */
    function navSegLines(sg) {
        var box = sg.transit || sg.bus;
        var list = (box && (box.lines || box.buslines || box.line)) || [];
        return Array.isArray(list) ? list : (list ? [list] : []);
    }
    function navLineName(bl) {
        return String(bl.name || bl.line_name || (bl.busline && bl.busline.name) || '');
    }
    /* 乘车段交通方式唯一判据：高德官方枚举优先（BUS/SUBWAY/METRO_RAIL/WALK/RAILWAY/TAXI），
     * 线路名/类型 regex 只兜底。METRO_RAIL 同样是城市轨道；RAILWAY 通常是火车，不能混入
     * 地铁圈速度；WALK/TAXI 也不参与逐线学习。
     * 例外：市域铁路（市域机场线/未来的市域嘉闵线）与浦江线这类 APM 常被高德标成
     * RAILWAY/BUS；整段线路名都是轨道判据时按 SUBWAY 处理，否则地铁圈会把整段方案丢掉。
     * 京沪高铁等国家铁路名称不含这些判据，仍保留 RAILWAY。 */
    function navSegModeKey(sg) {
        var tm = String((sg && sg.transit_mode) || '').toUpperCase();
        var lines = navSegLines(sg || {});
        if ((tm === 'BUS' || tm === 'RAILWAY') && lines.length) {
            var rail = true;
            for (var i = 0; i < lines.length; i++) {
                if (!tpRailName(navLineName(lines[i]), lines[i].type)) { rail = false; break; }
            }
            if (rail) return 'SUBWAY';
        }
        if (tm === 'SUBWAY' || tm === 'METRO_RAIL' || tm === 'RAIL') return 'SUBWAY';
        if (tm === 'BUS') return 'BUS';
        if (tm === 'WALK' || tm === 'RAILWAY' || tm === 'TAXI') return tm;
        if (!lines.length) return '';
        var bl = lines[0];
        return tpRailName(navLineName(bl), bl.type) ? 'SUBWAY' : 'BUS';
    }

    /* 方案构成扫描：navPlanKind 与 navPlanUsable 必须共用同一判据，否则同一套方案
     * 在一个地方算「纯地铁」、另一个地方算「混乘」，锚点与圈类型会互相打架。 */
    function planComposition(plan) {
        var metro = false, bus = false, other = false;
        (plan.segments || []).forEach(function (sg) {
            var key = navSegModeKey(sg);
            if (key === 'SUBWAY') metro = true;
            else if (key === 'BUS') bus = true;
            // 火车/出租车与步行不同：它们会改变方案构成，不能让「地铁+火车」冒充全程地铁。
            else if (key === 'RAILWAY' || key === 'TAXI') other = true;
        });
        return { metro: metro, bus: bus, other: other };
    }
    function navPlanKind(plan) {
        var c = planComposition(plan);
        if (c.other) return 0;
        if (c.metro && !c.bus) return 1;
        if (c.bus && !c.metro) return 2;
        return 0;
    }

    /* 方案是否可用于本圈构成：综合圈也不能采信「地铁+打车」「地铁+城际铁路」
     * 或纯步行——打车/国家铁路的时间与公交地铁不可比，混进锚点会把圈画大，
     * 还会污染接驳偏差与逐线因子。navSegModeKey 已把市域/城市轨道归成 SUBWAY，
     * 仍标 RAILWAY 的是国家铁路。 */
    function navPlanUsable(plan, wantMode) {
        var c = planComposition(plan);
        if (c.other) return false;
        if (wantMode === 'SUBWAY') return c.metro && !c.bus;
        if (wantMode === 'BUS') return c.bus && !c.metro;
        return c.metro || c.bus;
    }

    /* 乘车段的交通工具类型；拿不到线路名时返回空串（无法判断，不登记锚点） */
    function navSegMode(sg) {
        var key = navSegModeKey(sg);
        return key === 'SUBWAY' ? 'metro' : (key === 'BUS' ? 'bus' : '');
    }

    /* 反向导航方案是「站点 → 固定终点」：方案开头从站点走到首个上车点的步行不属于
     * 「从站点出发」的耗时，与正向末尾「下车后步行」对称，作为 navTail 扣掉。 */
    function navPlanHead(plan) {
        var h = 0, segs = (plan && plan.segments) || [];
        for (var i = 0; i < segs.length; i++) {
            var sg = segs[i];
            if (!sg) continue;
            if (sg.transit || sg.bus) break;
            h += Number(sg.transit_time || sg.time) || 0;
        }
        return h;
    }

    /* 把方案里每个乘车段的下车站登记成「免费锚点」：段用时（秒）累加即该站的门到门
     * 上界。Transfer 一次返回多段，换乘站因此无需额外请求就能拿到一个真实到达时刻；
     * 上车站与下一段的上车站重复，只取下车站。同名站可能不止一个（公交站常见），
     * 优先用下车站坐标就近匹配，坐标缺失时只接受名字唯一的站——宁可漏登，不可错登。
     * 途经站也按段内位置摊销出到站时刻：高德方案已经给出整条乘车段的站序，只登记
     * 下车站会让「快到终点才被锚定」的中间站漏在圈外（实测去申迪东路购物村走 51 路
     * 经过生态园路站，旧逻辑只锚定购物村，生态园路只有模型估值 60 分钟被挡在圈外）。
     * 有坐标时按累计距离占比，坐标缺失时按站数均分；不增加任何请求。
     * 反向口径：方案从站点出发到固定终点，站点耗时取「从该站到终点」的后缀时间
     * （方案总时长 − 从方案起点到该站的累计时刻），与模型反向松弛的估值同向。 */
    function navPlanStops(plan, targetKey, registerUnknown, reverse) {
        var t = 0, broken = false, targetMid = Infinity;
        var segs = plan.segments || [];
        var planSec = Number(plan.time) || 0;
        if (reverse && !(planSec > 0)) {
            segs.forEach(function (sg) {
                planSec += Number(sg.transit_time || sg.time) || 0;
            });
        }
        function stopLoc(stop) {
            var loc = stop && stop.location, lng, lat;
            if (Array.isArray(loc)) { lng = parseFloat(loc[0]); lat = parseFloat(loc[1]); }
            else if (loc && typeof loc === 'object') { lng = parseFloat(loc.lng); lat = parseFloat(loc.lat); }
            return (isFinite(lng) && isFinite(lat)) ? [lng, lat] : null;
        }
        function nodeOfStop(stop, mode) {
            if (!stop) return null;
            var nm = stop.name || stop.stop_name;
            if (!mode || !nm) return null;
            var bk = stationGroupKey(mode, nm);
            var list = byName[bk] || [];
            var n = null;
            var p = stopLoc(stop);
            if (p) {
                var bd = Infinity;
                list.forEach(function (kk) {
                    var nn = nodes[kk];
                    var d = tpDist([nn.lng, nn.lat], p);
                    if (d < bd) { bd = d; n = nn; }
                });
                if (bd > 300) n = null;
            } else if (list.length === 1) {
                n = nodes[list[0]];
            }
            /* 孔洞补查的方案里常出现线网还没加载的公交站（763 路在星中路下车换乘，
             * 但 763 本身没进网）。以前这里直接返回 null，导航给出的 57 分钟到站时刻
             * 就整段丢失。方案已经给出站名/坐标/到达时刻，直接登记成可达站即可：
             * 不查 LineSearch、不占搜索额度，只需要它的步行盘参与几何。 */
            if (!n && registerUnknown && p) {
                var before = (byName[bk] || []).length;
                n = registerNode(mode, nm, p[0], p[1]);
                // 只用来铺导航已证明的到站时刻，不再触发这个站的线路表检索
                if (n && (byName[bk] || []).length > before) n.known = true;
            }
            return (n && kindAllowed(n.kind)) ? n : null;
        }
        function put(n, sec) {
            if (targetKey && n.key === targetKey && sec < targetMid) targetMid = sec;
            if (!isFinite(n.navMid) || sec < n.navMid) {
                n.navMid = sec;
                navMidWrites++;
                pushDiag(navMidNames, n.name + '/' + Math.round(sec / 60), 30);
            }
        }
        /* 途经站只在能改善现有锚点时登记：已经有直达复核（navSec）或更早的过路锚点
         * 的站，不被后来的慢方案抬高——navArriveSec 优先取 navMid，无条件覆盖会
         * 把一次好样本换成一次差样本；模型已经更快的站也不登记，避免途经时刻反过来
         * 抬高 best（终点站方案是按终点最优的，不代表中间站的最快值）。 */
        function putVia(n, sec) {
            if (isFinite(n.navSec)) {
                var cur = navArriveSec(n);
                if (isFinite(cur) && sec >= cur) return;
            } else if (isFinite(n.navMid)) {
                if (sec >= n.navMid) return;
            } else if (isFinite(n.best) && sec >= n.best) {
                return;
            }
            put(n, sec);
        }
        segs.forEach(function (sg) {
            if (broken) return;
            var segSec = Number(sg.transit_time || sg.time) || 0;
            // 乘车段缺用时会让后续累加整体偏小，宁可从这里起不再登记
            if (segSec <= 0) {
                if (sg.transit) broken = true;
                return;
            }
            if (sg.transit) {
                var mode = navSegMode(sg);
                /* 反向方案从查询点出发，第一个上车站才是靠近查询点的站（孔洞探针尤其如此：
                 * 正向方案把洞心当终点，靠 off_station 登记缺失站；反向方案洞心在起点，
                 * 不登记 on_station 就会漏掉「金汇快速公交站」这类只出现在上车站的站）。 */
                var on = sg.transit.on_station;
                if (reverse && mode && on && (on.name || on.stop_name)) {
                    var onNode = nodeOfStop(on, mode);
                    if (onNode) putVia(onNode, Math.max(0, planSec - t));
                }
                var off = sg.transit.off_station;
                if (mode && off && (off.name || off.stop_name)) {
                    var vias = sg.transit.via_stops || [];
                    if (vias.length) {
                        var chain = [sg.transit.on_station].concat(vias, [off]);
                        var pts = chain.map(stopLoc);
                        var allGeo = pts.every(function (p) { return !!p; });
                        var cum = [0], total = 0, k;
                        if (allGeo) {
                            for (k = 1; k < pts.length; k++) {
                                total += tpDist(pts[k - 1], pts[k]);
                                cum.push(total);
                            }
                        }
                        vias.forEach(function (v, vi) {
                            var frac = (allGeo && total > 0) ? cum[vi + 1] / total : (vi + 1) / (vias.length + 1);
                            var nv = nodeOfStop(v, mode);
                            if (nv) {
                                var viaSec = reverse
                                    ? Math.max(0, planSec - (t + segSec * frac))
                                    : (t + segSec * frac);
                                putVia(nv, viaSec);
                            }
                        });
                    }
                    var n = nodeOfStop(off, mode);
                    if (n) {
                        var offSec = reverse
                            ? Math.max(0, planSec - (t + segSec))
                            : (t + segSec);
                        put(n, offSec);
                    }
                }
            }
            t += segSec;
        });
        if (reverse && targetKey && nodes[targetKey] && kindAllowed(nodes[targetKey].kind)) {
            // 方案起点就是被查询的站点：站点到终点耗时 = 方案总时长 − 开头步行
            put(nodes[targetKey], Math.max(0, planSec - navPlanHead(plan)));
        }
        return targetMid;
    }

    /* 从导航方案反算逐线运行速度：乘车段给的是真实运营时间，比自己套均速可靠。
     * 2.0 把 distance/time 放在 segment 上、线路项只有名字与类型；只有单线路段才
     * 能把整段距离/用时归属给那一条线，并行线路段宁可不学。
     * 同时取 TransitDetails.via_num（途经站数，不含上下车站）→ 区间数 = via_num+1；
     * 回归时扣掉每站罚时，留下的斜率才是运行速度。via_num 是高德已返回的字段，
     * 不额外花请求；取不到就跳过这条样本，避免把含停站均速当成运行速度。
     * 模式判定与建图共用 navSegModeKey / tpRailName，并把当前出发时段桶一起存入样本，
     * 供候车按时段估计；火车/步行/出租车不参与逐线学习。样本只落本圈临时表。 */
    function navLearn(plan) {
        (plan.segments || []).forEach(function (sg) {
            var lines = navSegLines(sg);
            if (!lines.length) return;
            var segDist = Number(sg.distance) || 0;
            var segSec = Number(sg.transit_time || sg.time) || 0;
            var tr = sg.transit || sg.bus || {};
            var viaN = Number(tr.via_num);
            var segHops = 0;
            if (isFinite(viaN) && viaN >= 0) segHops = viaN + 1;
            else if (tr.via_stops && tr.via_stops.length) segHops = tr.via_stops.length + 1;
            var modeKey = navSegModeKey(sg);
            if (modeKey !== 'SUBWAY' && modeKey !== 'BUS') return;
            lines.forEach(function (bl) {
                var nm = navLineName(bl);
                var mode = modeKey;
                var dist = Number(bl.distance) || (lines.length === 1 ? segDist : 0);
                var sec = Number(bl.time) || Number(bl.duration) || (lines.length === 1 ? segSec : 0);
                if (!nm || !dist || !sec) return;
                // 单线路段：via_num 明确属于这条线。并行线路段没有逐线站数，跳过学习。
                var hops = segHops;
                if (lines.length > 1) {
                    var bn = Number(bl.via_num);
                    hops = (isFinite(bn) && bn >= 0) ? bn + 1 : 0;
                }
                if (!hops) return;
                // 只写本圈临时速度表：同样本不会外泄给下一个圈
                if (tpLearnLineSpeed(cityKey, mode, nm, dist, sec, departBucket, bl.type, hops)) learnedLines++;
            });
        });
    }

    /* 记录导航方案里的未知线路。只记规划时间仍在地平线内的方案——一条只在
     * 两小时绕路方案里出现的线，对 60 分钟圈没有意义。按累计乘车距离排序，
     * 长区间更能影响可达范围。 */
    function navNoteLines(plan) {
        var pt = Number(plan.time) || 0;
        if (!(pt > 0) || pt > horizonSec * 1.15) return;
        (plan.segments || []).forEach(function (sg) {
            var lines = navSegLines(sg);
            if (!lines.length) return;
            var segDist = Number(sg.distance) || 0;
            var mode = navSegModeKey(sg);
            // 火车/步行/出租车不是可补查的城市线路，不能按 BUS 塞进公交线网
            if (mode !== 'SUBWAY' && mode !== 'BUS') return;
            if (!modeAllowed(mode)) return;
            lines.forEach(function (bl) {
                // 导航给的线路名带方向后缀（「地铁1号线(莘庄--富锦路)」），归一成线网里的名字，
                // 否则会把已经在网里的线当成新线重复 LineSearch。
                var nm = navLineName(bl).replace(/[（(][^()（）]*[)）]\s*$/, '').trim();
                if (!nm) return;
                var q = lineQuery(mode === 'SUBWAY' ? 'metro' : 'bus', nm);
                if (routes[q] || queryState[q]) return;
                var dist = Number(bl.distance) || (lines.length === 1 ? segDist : 0);
                var e = navLineSeen[q];
                if (!e) e = navLineSeen[q] = { nm: nm, mode: mode, dist: 0, n: 0 };
                e.dist += dist;
                e.n++;
            });
        });
    }

    /* 未知线路按累计乘车距离取前几个补查；只在导航阶段结束后执行一次。
     * 不占首遍的地铁/公交线路额度——这是复核给出的强证据，额度单列并设小上限。 */
    function navLineCandidates(onlyUnloaded, limit) {
        var arr = [];
        Object.keys(navLineSeen).forEach(function (q) {
            if (onlyUnloaded && (routes[q] || queryState[q])) return;
            var e = navLineSeen[q];
            if (!e.dist) return;
            arr.push({ q: q, nm: e.nm, mode: e.mode, dist: e.dist, n: e.n });
        });
        arr.sort(function (a, b) { return b.dist - a.dist || b.n - a.n; });
        return limit ? arr.slice(0, limit) : arr;
    }

    /* 导航补进来的新线路在第二遍里才有估值，之前没有复核机会。第二遍收敛后，
     * 每条新线补核一个站：否则一条从未校准的线（如 3 号线）只按全局限幅系数收紧，
     * 像友谊路这种模型 58、真实 62 的站会原样漏进圈。
     * 选「模型确实靠这条线跑了一段」里乘车最长的站，且单线路径优先——线路误差在总时间里
     * 占比最大，采样才反推得出这条线的因子；单线路径才能把误差归因到该线。
     * 不能只按「离边界最近」选：名额会被同几条线占满、也会挑到换乘站（实测闵行12路挑到
     * 莘朱路伟业路，模型只坐 4 分钟、导航正好同分钟，白查一场，真正的误差在华展路乘车 20 分钟）。 */
    function navExtraCandidates() {
        var per = {};
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!pendingNode(n)) return;
            var q = n.via || '';
            if (!navExtraKeys[q] || n.best > horizonSec) return;
            // 深在圈内的站不浪费请求：这条线最长的乘车也离边界 15% 以上，影响不到圈边
            if (n.best < targetSec * TP_NAV_EDGE_AUDIT_NEAR) return;
            var x = { key: k, sec: n.best, ride: n.rideSec || 0, single: (n.lineCount || 0) <= 1 };
            var cur = per[q];
            if (!cur || (x.single !== cur.single ? x.single : (x.ride !== cur.ride ? x.ride > cur.ride
                : Math.abs(x.sec - targetSec) < Math.abs(cur.sec - targetSec)))) {
                per[q] = x;
            }
        });
        var out = Object.keys(per).map(function (q) { return per[q]; });
        out.sort(function (a, b) { return Math.abs(a.sec - targetSec) - Math.abs(b.sec - targetSec); });
        return out;
    }

    function loadNavLines(list, cb) {
        var i = 0;
        function next() {
            if (aborted()) { terminate(true); return; }
            if (i >= list.length) { cb(); return; }
            var x = list[i++];
            if (routes[x.q] || queryState[x.q]) { next(); return; }
            navLineLoads++;
            calls++;
            report('补查导航线路');
            navExtraLoaded.push(x.nm + '/' + (Math.round(x.dist / 100) / 10) + 'km');
            navExtraKeys[x.q] = 1;
            loadLineVariants(x.q, function (variants) {
                if (!variants || !variants.length) { queryState[x.q] = 'failed'; next(); return; }
                queryState[x.q] = 'done';
                buildRoutes(x.q, variants);
                next();
            });
        }
        next();
    }

    /* 从已完成几何里挑出值得复查的大洞。tpIsochronePolygons 返回 [外环, 洞, 洞...]，
     * 洞内没有任何可达站的步行盘——它既可能是水面，也可能是「缺一条接驳线」。面积阈值
     * 把水面边角的小洞滤掉，按面积取前几个；洞心用多边形质心，凹洞质心落在洞外时退到
     * 包围盒网格里最靠近质心的内点，保证导航目的地确实在洞里。 */
    function collectHoles(polys) {
        var out = [];
        (polys || []).forEach(function (poly) {
            for (var i = 1; i < poly.length; i++) {
                var c = tpRingCentroid(poly[i]);
                if (!c) continue;
                var pt = tpInteriorPoint(poly[i], c, [4]);
                if (!pt) continue;
                var areaM2 = c.areaDeg * tpMetersPerLngDeg(c.lat) * TP_M_PER_LAT_DEG;
                if (areaM2 < TP_HOLE_MIN_AREA_M2) continue;
                out.push({ pt: pt, area: areaM2, ring: poly[i] });
            }
        });
        out.sort(function (a, b) { return b.area - a.area; });
        return out.slice(0, TP_MAX_HOLE_PROBES);
    }
    /* 从当前几何的洞里挑出「还没探过」或「复查后变小」的：
     * - 不含任何已探测点的洞算新洞——大洞裂成多个小洞时，每个子洞各自成新洞；
     * - 含旧探测点但面积比探测时小 TP_HOLE_RESHRINK_RATIO 以上，说明上一轮只补上了一部分，
     *   残余洞换个内点再问一次，才能把剩下的缺失线路带出来。
     * 洞变大不复查：多半是模型变保守，同一片区再问只会重复上一轮的方案。 */
    function selectHoleCandidates(holes) {
        var room = TP_MAX_HOLE_PROBES - holeProbes.length;
        if (room <= 0) return [];
        var cand = [];
        holes.forEach(function (h) {
            var prior = 0;
            for (var i = 0; i < holeProbes.length; i++) {
                var p = holeProbes[i];
                if (p.area > prior && tpPointInRing(p.pt, h.ring)) prior = p.area;
            }
            if (!prior) {
                cand.push({ pt: h.pt, area: h.area, ring: h.ring, why: 'new' });
            } else if (h.area < prior * (1 - TP_HOLE_RESHRINK_RATIO)) {
                cand.push({ pt: h.pt, area: h.area, ring: h.ring, why: 'shrink', prior: prior });
            }
        });
        cand.sort(function (a, b) { return b.area - a.area; });
        return cand.slice(0, room);
    }

    /* 对着洞心问导航：navSearch 已经统一做 leaveAt、方案过滤、逐线速度学习与未知线路
     * 登记，这里不另写一套。洞心不是站点，不注册进 nodes、不写导航缓存——只要它把
     * 「哪条线还没进网」的证据带回来就够；新线仍由 loadNavLines 补到本圈线网里。 */
    function probeGeometryHoles(holes, cb) {
        if (aborted()) { terminate(true); return; }
        if (!AMap.Transfer || !searchCity || !holes.length) { cb(false); return; }
        estMax = Math.max(estMax, calls + holes.length + TP_HOLE_MAX_LINES + 1);
        var seenBefore = {};
        var midBefore = navMidWrites;
        Object.keys(navLineSeen).forEach(function (q) { seenBefore[q] = 1; });
        /* 已见、但还没加载/没查过的线路：不能因为「上一阶段见过」就跳过——常规导航
         * 只加载 TP_MAX_NAV_LINES 条，其余的都留在这里；孔洞探针正是把这些线捞回来的
         * 兜底。`before` 只用于单洞诊断，不参与可加载集合。 */
        function linesSince(before) {
            return navLineCandidates(true, 0).filter(function (x) { return !before[x.q]; });
        }
        function snapshot() {
            var o = {};
            Object.keys(navLineSeen).forEach(function (q) { o[q] = 1; });
            return o;
        }
        var i = 0;
        function next() {
            if (aborted()) { terminate(true); return; }
            if (i >= holes.length) {
                var anchorsNow = navMidWrites - midBefore;
                holeAnchors += anchorsNow;
                /* 补线总数跨轮次封顶：TP_HOLE_MAX_LINES 是整圈预算，不是每轮预算。
                 * 按「尝试数」而不是「成功数」计——查不到的线路会写 queryState='failed'
                 * 不再重试，但不该把额度省给下一轮，否则多轮下来总请求仍会超。 */
                var room = TP_HOLE_MAX_LINES - holeLineTried;
                var fresh = room > 0 ? navLineCandidates(true, room) : [];
                // 没补到新线也可能补到了方案内的公交站：这些 navMid 必须进第二遍，
                // 否则 57 分钟的真实方案只停在调试里，几何还是原来的洞。
                if (!fresh.length) { cb(anchorsNow > 0); return; }
                holeLineTried += fresh.length;
                estMax = Math.max(estMax, calls + fresh.length + 1);
                loadNavLines(fresh, function () {
                    var loadedNow = fresh.filter(function (x) { return !!routes[x.q]; }).map(function (x) {
                        return x.nm + '/' + (Math.round(x.dist / 100) / 10) + 'km';
                    });
                    loadedNow.forEach(function (s) { holeLoaded.push(s); });
                    cb(loadedNow.length > 0 || anchorsNow > 0);
                });
                return;
            }
            var h = holes[i++];
            /* 先登记再请求：请求失败也不在同一轮反复重试同一个洞；面积按「探测时」记，
             * 下一轮拿它判断洞是不是变小了。 */
            holeProbes.push({ pt: [h.pt[0], h.pt[1]], area: h.area, round: holeRound });
            var d = {
                lng: Math.round(h.pt[0] * 1e5) / 1e5,
                lat: Math.round(h.pt[1] * 1e5) / 1e5,
                areaKm2: Math.round(h.area / 10000) / 100,
                round: holeRound,
                why: h.why || 'new',
                lines: [],
                min: null
            };
            if (h.prior) d.priorKm2 = Math.round(h.prior / 10000) / 100;
            holeDiag.push(d);
            var beforeThis = snapshot();
            var mid0 = navMidWrites;
            navCalls++;
            calls++;
            report('探测等时圈空洞');
            navSearch({ key: '__hole__' + (++holeProbeSeq), lng: h.pt[0], lat: h.pt[1] }, function (sec, kind) {
                if (aborted()) { terminate(true); return; }
                d.min = isFinite(sec) ? Math.round(sec / 60) : null;
                d.kind = kind || null;
                d.anchors = navMidWrites - mid0;
                d.lines = linesSince(beforeThis).map(function (x) { return x.nm; });
                next();
            }, { registerUnknown: true });
        }
        next();
    }

    /* 导航步行速度观测：只记录、不参与计算。Transfer 的步行段带着 distance/time，
     * 与配置的 walk_speed 对比几轮，确认分布稳定后再决定要不要用它替换 tpWalkSec。
     * 按「每次查询一个样本」统计，站内换乘步行也混在里面，故只作量级参考。 */
    var navWalkObs = { n: 0, d: 0, t: 0, kmh: [] };
    function navPlanWalk(plan) {
        var d = 0, t = 0;
        (plan.segments || []).forEach(function (sg) {
            // 2.0 的步行段用 transit_mode='WALK' 标识，没有 walking 对象
            //（文档里的 walking.distance/time 一并兼容，缺字段就跳过）
            var w = sg.walking;
            if (w && Number(w.distance) > 0 && Number(w.time) > 0) {
                d += Number(w.distance);
                t += Number(w.time);
                return;
            }
            if (String(sg.transit_mode || '').toUpperCase() !== 'WALK') return;
            var wd = Number(sg.distance) || 0, wt = Number(sg.time) || 0;
            if (wd > 0 && wt > 0) { d += wd; t += wt; }
        });
        return (d > 0 && t > 0) ? { d: d, t: t } : null;
    }
    function navNoteWalk(plan) {
        var w = navPlanWalk(plan);
        if (!w) return;
        navWalkObs.n++;
        navWalkObs.d += w.d;
        navWalkObs.t += w.t;
        pushDiag(navWalkObs.kmh, w.d / w.t * 3.6, 120);
    }
    function navWalkPct(p) {
        var a = navWalkObs.kmh.slice().sort(function (x, y) { return x - y; });
        if (!a.length) return null;
        return Math.round(a[Math.floor((a.length - 1) * p)] * 100) / 100;
    }

    function navSearch(node, cb, opts) {
        // 公交圈用 NO_SUBWAY，保证导航给的也是「只坐公交」的时间；常量取不到时退回字面值。
        // 地铁圈与综合圈共用 LEAST_TIME——同一份响应本来就含多套方案，缓存才能跨圈复用。
        var policy = want === 'BUS'
            ? ((AMap.TransferPolicy && AMap.TransferPolicy.NO_SUBWAY != null) ? AMap.TransferPolicy.NO_SUBWAY : 5)
            : ((AMap.TransferPolicy && AMap.TransferPolicy.LEAST_TIME != null) ? AMap.TransferPolicy.LEAST_TIME : 0);
        var policyTag = want === 'BUS' ? 'NS' : 'LT';
        var ts = new AMap.Transfer({ city: searchCity, policy: policy, extensions: 'all' });
        // 钉住「本圈时段」的时刻（选「现在出发」时 departPin 为空，行为与原来一致）。
        // bucket 决定取哪一天：自定义工作日 10:00 不能按时刻反查成「周末 10:00」。
        tpApplyLeaveAt(ts, departPin, departBucket);
        // 反向圈把查询方向反过来：从站点（或孔洞点）到固定终点 origin
        var from = reverse ? [node.lng, node.lat] : origin;
        var to = reverse ? origin : [node.lng, node.lat];
        amapRequest('导航复核', {
            run: function (c2) { ts.search(from, to, c2); },
            isSuccess: function (s, r) { return s === 'complete' && !!(r && r.plans && r.plans.length); },
            onDone: function (st, r) {
                if (st !== 'success' || !r || !r.plans || !r.plans.length) {
                    // 只有 empty（接口确认无数据）才记负缓存；error（配额/网络）不能记，
                    // 否则一次临时失败会让这个站半天内不再重试
                    cb(null, 0, Infinity, 0, { q: want, p: policyTag, noSol: st === 'empty' });
                    return;
                }
                // 高德一次会给多套方案，第一套未必真的最快（尤其混了公交时）。同一份响应里
                // 挑符合圈类型且用时最短的，不额外花调用；所有方案都拿来学逐线速度。
                // b 按构成记下每类的最快时间：命中缓存的另一个圈类型（如地铁圈↔综合圈）
                // 只需要这份数据，不必为同一站再花一次请求。
                var bestSec = Infinity, bestKind = 0, bestPlan = null;
                var b = [null, null, null], rejected = 0;
                r.plans.forEach(function (p) {
                    var sec = Number(p.time);
                    if (!isFinite(sec) || sec <= 0) return;
                    var kind = navPlanKind(p);
                    var usable = navPlanUsable(p, want);
                    /* b 按构成存每类最快，供跨圈复用；只有「纯轨道/纯公交/有效混乘」
                     * 才配写进桶里——打车、城际铁路、纯步行的 b[0] 一旦被综合圈回放，
                     * 等于又把这些构成当成可用时间，收紧方案过滤就白做了。 */
                    var bOk = kind === 1 || kind === 2 ||
                        (kind === 0 && navPlanUsable(p, 'SUBWAY,BUS'));
                    if (bOk && (!(b[kind] > 0) || sec < b[kind])) b[kind] = sec;
                    if (!usable) rejected++;
                    if (usable && sec < bestSec) { bestSec = sec; bestKind = kind; bestPlan = p; }
                    navLearn(p);
                    navNoteLines(p);
                });
                if (bestSec === Infinity) {
                    navRejectedKind += rejected;
                    /* 有响应但没有符合本圈构成的方案：不能写 12h 负缓存——换乘构成随
                     * 时段变化（纯地铁圈某次只回混乘，另一时段可能就有全程轨道），写死
                     * 会让这个站半天内彻底不复核。只有接口确认无方案（empty）才记 nq。 */
                    cb(null, 0, Infinity, 0, { b: b, q: want, p: policyTag, noSol: false });
                    return;
                }
                var mid = navPlanStops(bestPlan, node.key, !!(opts && opts.registerUnknown), reverse);
                // 最后一段步行（正向）或开头一段步行（反向）：navSec 是门到门，
                // 外推接驳系数时必须扣掉不属于站点耗时的那段步行，否则「真实接驳」会偏大。
                var tail;
                if (reverse) {
                    tail = navPlanHead(bestPlan);
                } else {
                    tail = (isFinite(mid) && mid > 0) ? Math.max(0, Number(bestPlan.time) - mid) : 0;
                }
                navNoteWalk(bestPlan);
                cb(bestSec, bestKind, mid, tail, { b: b, q: want, p: policyTag });
            }
        });
    }

    /* 已有的可信导航样本：数量 + 已被单线样本覆盖的线路。
     * 校准采样与远端桶取舍都靠它判断「再查这个站有没有新信息」。 */
    function trustedStats() {
        var out = { n: 0, lines: {} };
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!navTrusted(n) || !isFinite(n.best)) return;
            out.n++;
            if (n.via && (n.lineCount || 0) <= 1) out.lines[n.via] = 1;
        });
        return out;
    }

    function navCandidates() {
        var cap = Math.min(TP_NAV_CAP_MAX, 16 + Math.round(minutes * 1.2));
        var trust = trustedStats();
        var maxBias = maxNavScale;
        var certain = [], boundary = [];
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!pendingNode(n)) return;
            // 不设窄带：模型偏快时真实 80 分钟的站会被估成 45 分钟，只查「接近目标」的站
            // 永远碰不到它。所有可能进圈的站都进候选池，只是分成两类。
            if (n.best > horizonSec) return;
            var x = { key: k, sec: n.best };
            /* 确定在内：按最大可能修正（全局偏差或逐线因子的较大者）放大后仍进圈，
             * 且整条路径的线路速度都已校准。这类站查了也改变不了边界，只影响偏差估计，
             * 不占边界名额；给少量校准样本即可。 */
            if (n.sure && n.best * maxBias <= targetSec) certain.push(x);
            else boundary.push(x);
        });
        /* 校准样本只补「还没有单线样本的线路」（取估值最长的，长区间比值噪声小）：
         * 已覆盖的线路再查一遍没有新信息。整体样本不足 6 个时偏差分位不稳，
         * 才从确定站里再补几个，保证分位有足够样本。 */
        var calMax = Math.min(TP_NAV_CAL_MAX, Math.max(4, Math.round(cap * 0.25)));
        certain.sort(function (a, c) { return c.sec - a.sec; });
        var cal = [], seen = {};
        certain.forEach(function (x) {
            if (cal.length >= calMax) return;
            var v = nodes[x.key].via || '';
            if (!v || seen[v] || trust.lines[v]) return;
            seen[v] = 1;
            cal.push(x);
            navCalNames.push('C:' + nodes[x.key].name + '/' + Math.round(x.sec / 60) + '/' + v);
        });
        if (trust.n < 6) {
            var calKey = {};
            cal.forEach(function (x) { calKey[x.key] = 1; });
            for (var i = 0; i < certain.length && cal.length < Math.min(calMax, 4); i++) {
                if (calKey[certain[i].key]) continue;
                calKey[certain[i].key] = 1;
                cal.push(certain[i]);
            }
        }
        /* 边界池里的「未校准线路」同样是高价值样本：某条线还没有单线样本时，它的
         * 真实速度只能靠这条线的导航方案反算。优先查圈内最接近目标的站——导航一旦
         * 更慢就直接改变边界（如银南大厦→友谊路，模型 59、导航 62）；圈内没有才退到
         * 圈外最近的一个。每条未校准线路只取一个，避免同线重复。 */
        var boundaryCal = [];
        if (cal.length < calMax) {
            var inside = [], outside = [];
            boundary.forEach(function (x) { (x.sec <= targetSec ? inside : outside).push(x); });
            inside.sort(function (a, c) { return c.sec - a.sec; });
            outside.sort(function (a, c) { return a.sec - c.sec; });
            inside.concat(outside).forEach(function (x) {
                if (cal.length + boundaryCal.length >= calMax) return;
                var v = nodes[x.key].via || '';
                if (!v || seen[v] || trust.lines[v]) {
                    pushDiag(navCalSkip, nodes[x.key].name + '/' + Math.round(x.sec / 60) + '/' + (v || '-') + '/' + (seen[v] || trust.lines[v] ? 'dup' : 'novia'), 16);
                    return;
                }
                seen[v] = 1;
                boundaryCal.push(x);
                navCalNames.push('B:' + nodes[x.key].name + '/' + Math.round(x.sec / 60) + '/' + v);
            });
        }
        if (boundaryCal.length) {
            var bKey = {};
            boundaryCal.forEach(function (x) { bKey[x.key] = 1; });
            boundary = boundary.filter(function (x) { return !bKey[x.key]; });
        }
        navPruned = certain.length - cal.length;
        navCal = cal.length + boundaryCal.length;
        var budget = Math.max(0, cap - navCal);
        if (boundary.length <= budget) return { main: cal.concat(boundaryCal, boundary), far: [] };
        /* 按固定时间桶分层，而不是按候选排名切：相邻起点估值差一两分钟时，排名会大幅
         * 漂移、采样到不同站点；桶边界由 horizonSec 固定，同类站仍落在同一桶，采样集合稳定。
         * 桶数固定、远端桶名额递增（最远段最容易被高估），同时覆盖 (0, horizonSec] 全区间，
         * 保证「模型 30 分钟、实际 90 分钟」的离群站仍在候选内。桶内按估值降序、key 兜底。
         * 最远一桶（模型已超目标 3% 以上）单独成队、延后决定：它最可能只是「确认到不了」，
         * 等主波样本算出偏差与逐线因子后，校准后仍超时的直接跳过，省下信息量最低的请求。 */
        var BUCKETS = 8;
        var buckets = [];
        for (var b = 0; b < BUCKETS; b++) buckets.push([]);
        boundary.forEach(function (x) {
            var i = Math.min(BUCKETS - 1, Math.floor(x.sec / horizonSec * BUCKETS));
            buckets[i].push(x);
        });
        buckets.forEach(function (arr) {
            arr.sort(function (a, c) {
                /* 路径含未校准线路的站误差可能远大于几分钟的估值差（实测模型 27 / 实际 35），
                 * 先于「估值更大但线路已校准」的站采样；同类内仍按估值降序。 */
                var sa = nodes[a.key].sure ? 1 : 0;
                var sc = nodes[c.key].sure ? 1 : 0;
                if (sa !== sc) return sa - sc;
                return (c.sec - a.sec) || (a.key < c.key ? -1 : (a.key > c.key ? 1 : 0));
            });
        });
        var wsum = BUCKETS * (BUCKETS + 1) / 2;            // 1..8
        var farCap = Math.round(budget * BUCKETS / wsum);
        /* 远端桶里最接近目标的站最可能翻进圈；未校准线路同样优先 */
        var far = buckets[BUCKETS - 1].slice().sort(function (a, c) {
            var sa = nodes[a.key].sure ? 1 : 0;
            var sc = nodes[c.key].sure ? 1 : 0;
            if (sa !== sc) return sa - sc;
            return (a.sec - c.sec) || (a.key < c.key ? -1 : (a.key > c.key ? 1 : 0));
        }).slice(0, farCap);
        var mainCap = budget - far.length;
        var picked = [];
        for (var i = 0; i < BUCKETS - 1; i++) {
            var quota = Math.round(budget * (i + 1) / wsum);
            for (var j = 0; j < buckets[i].length && j < quota && picked.length < mainCap; j++) picked.push(buckets[i][j]);
        }
        // 主波某桶不足额时由远及近补给，避免浪费导航额度
        for (var i = BUCKETS - 2; i >= 0 && picked.length < mainCap; i--) {
            for (var j = 0; j < buckets[i].length && picked.length < mainCap; j++) {
                if (picked.indexOf(buckets[i][j]) < 0) picked.push(buckets[i][j]);
            }
        }
        return { main: cal.concat(boundaryCal, picked), far: far };
    }

    /* 导航缓存只回放「时间证据」，不再回放 v（逐线速度样本）：那份样本属于当初
     * 写缓存的那个圈，回放给另一个圈就等于把 A 的速度传给 B。最新鲜的速度只从
     * 本圈这次 navSearch 的乘车段学习，写进本圈临时表。
     * w（最后一段步行）与方案构成无关——都是下车后走到目标，跨圈照常回放：nearMiss
     * 外推接驳要扣掉它，缺了会让「真实接驳」系统性偏大；m 是「该方案途经此站的时刻」，
     * 混合方案的下车时刻对纯地铁圈不可比，只在同圈类型时当 navMid 回放。 */
    function replayNav(e, node) {
        if (!e) return;
        if (isFinite(e.w) && e.w > 0) node.navTail = e.w;
        if (e.q === want && isFinite(e.m) && (!isFinite(node.navMid) || e.m < node.navMid)) node.navMid = e.m;
    }

    /* 缓存条目 → 节点。返回 true 表示这站已有结论、不需要再发请求：
     * 有本圈可用的时间就设锚点；确认过「该构成无方案」的负缓存则直接跳过。 */
    function takeNavHit(e, node) {
        if (!e) return false;
        if (navNoSolLive(e, want)) { node.navNoSol = 1; navNoSolHits++; return true; }
        var hit = navHit(e, want);
        if (!isFinite(hit.sec) || hit.sec <= 0) return false;
        node.navSec = hit.sec;
        node.navKind = hit.kind;
        // w 量的是「当时采信那套方案」的最后步行；跨构成复用 b 值时配的是另一套方案，
        // 扣它会把到达时刻算早，保守起见只在构成一致时允许扣
        node.navTailUsable = !!(e.mo === node.navKind);
        replayNav(e, node);
        navHits++;
        return true;
    }

    /* 先把起点网格内已有的导航缓存灌进节点：缓存里的站即使没进采样名额，也能当锚点、
     * 参与偏差与逐线因子估计；同时把这些站从候选池剔除，名额全给没查过的站。 */
    function applyNavCache() {
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            /* 模型估值超目标的站也要回放缓存：导航已证明可达时（模型偏悲观，或该线
             * 模型压根没接上），跳过它就等于让缓存锚点失效、圈被画小。回放零请求。 */
            if (!kindAllowed(n.kind) || n.navSec || !isFinite(n.best)) return;
            /* 圈边站的缓存只存「到该站」的时刻，没有沿途站；直接回放会让中间站
             * 永远拿不到锚点（实测去申迪东路购物村的缓存会跳过 51 路经过的生态园路站）。
             * 这类站不回放，留给后面的线端补查重新问一次——只占个位数名额，
             * 却能把整段途经站的到站时刻一次性补齐。 */
            if (n.best >= targetSec * TP_NAV_EDGE_AUDIT_NEAR &&
                n.best <= targetSec * TP_NAV_CACHE_RECHECK_MAX) return;
            takeNavHit(tpNavGet(tpNavKey(cityKey, origin, n, departTag, reverse)), n);
        });
    }

    /* true = 已排入异步复核（收敛后再收尾）；false = 无可复核，直接收尾 */
    function verifyBoundary() {
        if (!AMap.Transfer || !searchCity) return false;
        applyNavCache();
        var list = navCandidates();
        navQueue = list.main;
        navFar = list.far;
        navCap = navQueue.length + navFar.length;
        navIdx = 0;
        estMax = Math.max(estMax, calls + navCap + 1);
        if (!navCap) {
            var haveAnchor = false;
            Object.keys(nodes).forEach(function (k) {
                if (!haveAnchor && navTrusted(nodes[k])) haveAnchor = true;
            });
            // 没有新站要查，但缓存锚点仍要跑第二遍（偏差/逐线因子都在这遍生效）
            if (!haveAnchor) return false;
        }
        pumpNav();
        return true;
    }

    function pumpNav() {
        for (;;) {
            if (aborted()) { terminate(true); return; }
            if (navIdx >= navQueue.length) {
                if (navFar.length) {
                    var far = navFar;
                    navFar = [];
                    /* 远端桶（模型估值已超目标 3% 以上）延后到这里才决定：先按主波样本
                     * 算偏差与逐线因子，若校准后估值只会更远（两项系数都 ≥1），导航
                     * 也翻不进圈，那批请求信息量最低，直接跳过；模型偏悲观（系数 <1）
                     * 或样本不足 6 个时才继续查，避免漏掉被模型高估的站。
                     * 线路还没有任何单线样本的远端站留下——否则这条线本轮学不到速度。 */
                    computeNavBias();
                    computeLineScales();
                    var keep = far;
                    if (navBiasSamples >= 6) {
                        var st = trustedStats();
                        keep = far.filter(function (x) {
                            var n = nodes[x.key];
                            var ride = n.rideSec || 0;
                            var base = biasFor(n.kind);
                            var scale = (n.via && lineScales[n.via]) || base;
                            var est = Math.max(0, n.best - ride) * base + ride * scale;
                            /* 超目标 15% 以内仍查：线级因子是乘车段的加权平均，掩盖个体差异
                             * ——18 号线整体 1.003、模型对御桥却多估了 8 分钟（实际正好 60），
                             * 按平均系数剪掉就整站漏掉。再远的站才真的没有翻进圈的可能。 */
                            return est <= targetSec * TP_NAV_FAR_MARGIN ||
                                !!(n.via && !st.lines[n.via] && (n.lineCount || 0) <= 1);
                        });
                        navFarSkipped += far.length - keep.length;
                    }
                    if (keep.length) {
                        navQueue = keep;
                        navIdx = 0;
                        estMax = Math.max(estMax, calls + keep.length + 1);
                        continue;
                    }
                }
                afterNav();
                return;
            }
            var node = nodes[navQueue[navIdx++].key];
            if (!node || node.navSec || node.navNoSol) continue;
            var ck = tpNavKey(cityKey, origin, node, departTag, reverse);
            if (takeNavHit(tpNavGet(ck), node)) continue;
            navCalls++;
            calls++;
            report('导航复核');
            (function (n0, key0) {
                navSearch(n0, function (sec, kind, mid, tail, info) {
                    if (aborted()) { terminate(true); return; }
                    info = info || {};
                    if (sec) {
                        n0.navSec = sec;
                        n0.navKind = kind | 0;
                        // 本次采信方案的最后一段步行，与 navSec 同一套方案，扣得动
                        if (tail > 0) n0.navTail = tail;
                        n0.navTailUsable = true;
                        tpNavPut(key0, sec, kind | 0, {
                            m: mid, w: tail, b: info.b, q: info.q, p: info.p
                        });
                    } else if (info.noSol) {
                        // 确认「本圈构成没有方案」：写短 TTL 负缓存，半天内不再重花配额
                        navNoSolWrites++;
                        n0.navNoSol = 1;
                        tpNavPut(key0, 0, 0, { b: info.b, q: info.q, p: info.p, noSol: true });
                    }
                    pumpNav();
                });
            })(node, ck);
            return;
        }
    }

    /* 导航时间能否覆盖该站到达时刻：地铁圈只认全程轨道的方案（混入公交会偏快），
     * 公交圈只认纯公交方案；综合圈要求方案至少含一段公交/地铁——navSearch 已经用
     * navPlanUsable 拒掉打车/城际铁路/纯步行，能写进 navSec 的都是合格构成。 */
    function navTrusted(n) {
        if (!isFinite(n.navSec)) return false;
        if (want === 'SUBWAY') return n.navKind === 1;
        if (want === 'BUS') return n.navKind === 2;
        return n.navKind === 0 || n.navKind === 1 || n.navKind === 2;
    }

    /* 「到站时刻」= 下车那一刻，不含高德方案末尾那段「下车后步行」。目标本身就是车站时，
     * 这段步行是出站/绕站体的估计（实测 18 号线航头：下车点与目标相距 5m，仍给 217m/218s），
     * 圈里到站即下车、剩余时间自己按配速外扩，把它算进来会平白吃掉两三分钟。
     * 优先 navMid（方案内该站的下车时刻）；否则扣掉 navTail——只在那段步行确属本次采信
     * 方案时才扣（跨构成复用的 b 值配的是另一套方案的最后步行，扣了会把圈画大）。 */
    function navArriveSec(n) {
        if (!n || !isFinite(n.navSec)) return Infinity;
        var a = (n.navTailUsable && n.navTail > 0) ? Math.max(0, n.navSec - n.navTail) : n.navSec;
        if (isFinite(n.navMid) && n.navMid < a) a = n.navMid;
        return a;
    }
    /* 该站的到站时刻：复核过就用导航，没复核就用模型 */
    function arrivalOf(n) { return navTrusted(n) ? navArriveSec(n) : n.best; }

    /* 偏差分位用的三个小工具：放在 computeNavBias 外面，省得每次调用都重建一遍 */
    function tpBiasQuantile(arr, p) {
        if (!arr.length) return NaN;
        var a = arr.slice().sort(function (x, y) { return x - y; });
        return a[Math.floor((a.length - 1) * p)];
    }
    function tpBiasPct(arr, p) {
        var q = tpBiasQuantile(arr, p);
        return isFinite(q) ? round3(q) : null;
    }
    function tpClampBias(v) {
        return Math.max(TP_NAV_BIAS_MIN, Math.min(TP_NAV_BIAS_MAX, v));
    }

    /* 从「导航接驳 / 模型接驳」比值反推整体偏差：未能逐个复核的站也要按同一系数收紧。
     * 不能用总时间比值——系数只作用在接驳/候车上，乘车段会把它稀释：乘车 30 分钟、
     * 接驳 20 分钟时，接驳实际慢 50% 只让总比值升到 1.2，乘回接驳仍少 6 分钟。
     * 取 60% 分位而不是最大值，避免个别导航绕路样本把整个圈压得过小；样本不足时
     * 用固定安全余量，导航全失败也不能放任模型原样高估。
     * 地铁/公交的接驳误差量级不同（公交候车与步行更不确定），样本足够时分开取分位；
     * 分位序列一并挂到 __tpDebug，用来判断系数是否撞限、样本分布是否健康。 */
    function computeNavBias() {
        var all = [], byKind = { metro: [], bus: [] };
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!navTrusted(n) || !isFinite(n.navSec)) return;
            /* 用模型遍留下的原始估值，不能用 n.best：第二遍之后它已被锚点地板改写为
             * 导航到站时刻，比值恒为 1，navBias 会退化成 1（本函数在补查后还会再调用）。 */
            var model = n.modelBest;
            if (!isFinite(model) || model < 300 || n.navSec < 60) return;   // 极近站比值噪声大，不参与
            var ride = Math.max(0, n.rideSec || 0);
            var access = Math.max(0, model - ride);
            // 接驳占比太小（几乎全程在车上）时，比值主要由乘车误差决定，不能当接驳系数
            if (access < 180) return;
            // 分母是模型接驳，分子也必须只取接驳：导航到站时刻扣掉模型乘车
            var r = (navArriveSec(n) - ride) / access;
            if (!isFinite(r) || r <= 0) return;
            all.push(r);
            if (byKind[n.kind]) byKind[n.kind].push(r);
        });
        navBiasSamples = all.length;
        if (all.length >= 6) {
            navBias = tpClampBias(tpBiasQuantile(all, 0.6));
        } else if (navCalls > 0) {
            navBias = TP_NAV_BIAS_DEFAULT;
        }
        /* 地铁样本 ≥8 才独立取分位；公交误差更大且方向单一（模型偏快），
         * 5 个样本就比沿用「地铁主导」的全局值可靠，否则 5~7 个已复核公交站的信息被浪费。 */
        navBiasByKind.metro = byKind.metro.length >= 8 ? tpClampBias(tpBiasQuantile(byKind.metro, 0.6)) : navBias;
        navBiasByKind.bus = byKind.bus.length >= 5 ? tpClampBias(tpBiasQuantile(byKind.bus, 0.6)) : navBias;
        navBiasStats = {
            n: all.length, p50: tpBiasPct(all, 0.5), p60: tpBiasPct(all, 0.6),
            p75: tpBiasPct(all, 0.75), p90: tpBiasPct(all, 0.9),
            metro: { n: byKind.metro.length, p60: tpBiasPct(byKind.metro, 0.6) },
            bus: { n: byKind.bus.length, p60: tpBiasPct(byKind.bus, 0.6) }
        };
    }

    /* 第二轮只补「被偏差系数挤出圈、且只超出一点」的站：它们本来在圈外，导航是唯一能把它
     * 拉回来的依据。单线路径按「最后乘坐线路」每组 1 个：线路误差沿整条线高度相关，同线多查边际信息量低。
     * 多线换乘路径单独成组：误差主要来自站内步行（龙阳路这类枢纽 TP_PLATFORM 严重低估），
     * 不能靠单线因子覆盖，另给一层总额上限。方案内锚点已证明超时、模型却说在圈内的站
     * 再单独补一小批——不查就会原样漏进圈。圈内的站只有「圈边内侧」池会补（每线最靠边的
     * 一个），目的是修正模型偏快导致的误收，不是找遗漏。 */
    /* 按线路分组后每组取最接近边界的一个站，再按 gap 全局排序。
     * 换乘枢纽、未校准线路、圈边内侧三个池子口径相同，只有名额和后续诊断不同。 */
    function perLineNearest(groups) {
        var out = [];
        Object.keys(groups).forEach(function (v) {
            var arr = groups[v].sort(function (a, b) { return a.gap - b.gap; });
            if (arr.length) out.push(arr[0]);
        });
        out.sort(function (a, b) { return a.gap - b.gap; });
        return out;
    }
    /* 按 gap 升序占用名额：跳过已选站并登记 seen。midDoubt/uncal/edge 三处共用。 */
    function takeCapped(cands, cap, seen) {
        var picked = [];
        for (var i = 0; i < cands.length && picked.length < cap; i++) {
            if (seen[cands[i].key]) continue;
            seen[cands[i].key] = 1;
            picked.push(cands[i]);
        }
        return picked;
    }
    function nearMissCandidates() {
        var margin = Math.max(8 * 60, Math.round(targetSec * 0.2));
        var anchors = {};
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!navTrusted(n) || !n.via || (n.lineCount || 0) > 1) return;
            if (!isFinite(n.best) || !isFinite(n.navSec) || n.best < 300 || n.navSec < 60) return;
            if ((n.rideSec || 0) < 300) return;
            var a = anchors[n.via];
            if (!a || n.best > a.best) anchors[n.via] = n;
        });
        var groups = {}, hubGroups = {}, midDoubt = [], uncalGroups = {}, edgeGroups = {}, total = 0;
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!pendingNode(n)) return;
            // 与第二遍松弛同口径：接驳/候车按站点类型的偏差，乘车按该线的修正因子
            var ride = n.rideSec || 0;
            var access = Math.max(0, n.best - ride);
            var accScale = biasFor(n.kind);
            var a = anchors[n.via];
            if (a) {
                var aRide = a.rideSec || 0;
                var aAccess = Math.max(0, a.best - aRide);
                // 真实接驳 = 导航到站时刻（已扣下车后步行）- 该线缩放后的乘车；口径与 aAccess 对齐
                var aReal = navArriveSec(a) - aRide * rideScaleFor(a);
                if (aAccess >= 180 && aReal > 0) {
                    var r = aReal / aAccess;
                    if (isFinite(r)) accScale = Math.max(TP_NAV_BIAS_MIN, Math.min(TP_NAV_BIAS_MAX, r));
                }
            }
            var est = access * accScale + ride * rideScaleFor(n);
            /* 方案内锚点已证明至少 navMid 分钟、模型却仍在圈内：模型可能虚构了更快的
             * 换乘路径，这类站不查就会原样漏进圈。 */
            if (isFinite(n.navMid) && n.navMid > targetSec && n.best <= targetSec) {
                midDoubt.push({ key: k, gap: n.navMid - targetSec });
            }
            if (est <= targetSec) {
                /* 三不管：模型说在圈内，但路径含未校准线路、既没导航也没方案内锚点。
                 * 近失池只收圈外站、navMid 池只收有锚点的站，它们两头都不沾，只能按
                 * 「未校准线路」每条线取一个最接近边界的补查，否则整条线系统性低估。 */
                if (n.sure === false && !isFinite(n.navMid)) {
                    var uv = n.via || '';
                    (uncalGroups[uv] || (uncalGroups[uv] = [])).push({ key: k, gap: targetSec - est });
                }
                /* 线路速度已校准、模型说在内，但离边界不足 8%：这条线的圈边没有导航
                 * 锚点，模型偏快时整段会原样留在圈里。每条线取最接近边界的一个补查。 */
                if (n.sure !== false && !isFinite(n.navMid) && n.via &&
                        est >= targetSec * TP_NAV_EDGE_AUDIT_NEAR) {
                    (edgeGroups[n.via] || (edgeGroups[n.via] = [])).push({ key: k, gap: targetSec - est });
                }
                return;
            }
            if (est > targetSec + margin) return;
            total++;
            var v = n.via || '';
            var bucket = (n.lineCount || 0) > 1 ? hubGroups : groups;
            (bucket[v] || (bucket[v] = [])).push({ key: k, gap: est - targetSec });
        });
        var out = [];
        Object.keys(groups).forEach(function (v) {
            var arr = groups[v].sort(function (a, b) { return a.gap - b.gap; });
            // 该线已有可信锚点、外推又明显超时：查了也推不回圈，省下这次请求
            if (anchors[v] && arr[0].gap > margin * 0.6) {
                navRefineLineSkipped += arr.length;
                return;
            }
            for (var i = 0; i < arr.length && i < TP_NAV_REFINE_PER_LINE; i++) out.push(arr[i]);
        });
        var hubOut = perLineNearest(hubGroups);
        navHubRefined = Math.min(hubOut.length, TP_NAV_REFINE_HUB_MAX);
        out = out.concat(hubOut.slice(0, TP_NAV_REFINE_HUB_MAX));
        var seen = {};
        out.forEach(function (x) { seen[x.key] = 1; });
        midDoubt.sort(function (a, b) { return a.gap - b.gap; });
        var midPicked = takeCapped(midDoubt, TP_NAV_MID_REFINE_MAX, seen);
        navMidRefined = midPicked.length;
        out = out.concat(midPicked);
        /* 三不管站：按未校准线路分组，每组取最接近边界的一个，总量另限 */
        var uncalOut = perLineNearest(uncalGroups);
        var uncalPicked = takeCapped(uncalOut, TP_NAV_UNCAL_REFINE_MAX, seen);
        navUncalRefined = uncalPicked.length;
        out = out.concat(uncalPicked);
        /* 圈边内侧：每条线最接近边界的那个已校准站。已有同线导航/方案内锚点的站
         * 在上一轮就设了 navSec/navMid，不会进池；这里只补「模型说在内、其实没人核过」的边。 */
        var edgeOut = perLineNearest(edgeGroups);
        var edgePicked = takeCapped(edgeOut, TP_NAV_EDGE_AUDIT_MAX, seen);
        edgePicked.forEach(function (x) {
            pushDiag(navEdgeNames, nodes[x.key].name + '/' +
                Math.round(nodes[x.key].best / 60) + '/' + (nodes[x.key].via || '-'), 20);
        });
        navEdgeAudited = edgePicked.length;
        out = out.concat(edgePicked);
        navRefineGroups = Object.keys(groups).length + Object.keys(hubGroups).length;
        out.sort(function (a, b) { return a.gap - b.gap; });
        var picked = out.slice(0, TP_NAV_REFINE_CAP);
        var edgeInPicked = 0;
        edgePicked.forEach(function (x) { if (picked.indexOf(x) >= 0) edgeInPicked++; });
        navRefineSkipped = Math.max(0, total -
            (picked.length - midPicked.length - uncalPicked.length - edgeInPicked));
        return picked;
    }

    /* 圈边线端补查：每条线离目标最近的那个站决定这条走廊的边界，它的步行盘半径
     * 直接由「目标 − 到站时刻」决定。剩余时间只有几分钟时，模型差 3 分钟就是 2~4 倍
     * 的面积差：实测 60 分钟圈里同一个站真实 54 分钟，拿到锚点时半径 362m，只有模型
     * 估值（57~59 分钟）时 169m / 120m——两个起点因此画出明显不同的汇臻路片区。
     * 近失/圈边内侧候选按估值挑，预算一紧或估值一抖就整条线漏掉；这里按线路
     * 分组各补一个，地铁优先（走廊骨架，误差会整段传播），最多两轮，避免来回震荡。
     * 方案内已有 navMid 的站是真实到站时刻，不重复查。 */
    function boundaryAuditCandidates(insideOnly) {
        var per = {};
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!pendingNode(n) || isFinite(n.navMid) || !n.via) return;
            var arr = arrivalOf(n);
            /* 只补圈边：离目标还差 15% 以上的站，步行盘早已顶到 stationRadius 上限，
             * 再准也改不了边界，查了只是白花配额（与圈边内侧补查同一口径）。
             * 上限取软地平线：模型 61 分钟、真实 54 分钟的线端也得能翻进圈。 */
            if (!isFinite(arr) || arr > horizonSec || arr < targetSec * TP_NAV_EDGE_AUDIT_NEAR) return;
            if (insideOnly && arr > targetSec) return;
            /* 按「线路 + 站类」分组：公交站 address 里也会写上地铁线名（三鲁公路沿线的
             * 公交站就写着浦江线），混在一起会挑到公交站，真正的地铁线端（东城一路）
             * 反而轮不到。每组取离目标最近的一个：圈外那一侧也可能是真实可达的线端，
             * 只收圈内会让「模型说 61、实际 54」的终到站永远拿不到锚点。 */
            var q = n.via + '|' + n.kind;
            var gap = Math.abs(arr - targetSec);
            var cur = per[q];
            if (!cur || gap < cur.gap) {
                per[q] = { key: k, sec: arr, gap: gap, metro: n.kind === 'metro' ? 1 : 0 };
            }
        });
        var out = Object.keys(per).map(function (q) { return per[q]; });
        out.sort(function (a, b) { return (b.metro - a.metro) || (a.gap - b.gap); });
        return out.slice(0, TP_NAV_BOUNDARY_AUDIT_MAX);
    }

    function lineScalesDebug() {
        var out = {};
        Object.keys(lineScales).forEach(function (q) {
            out[q] = round3(lineScales[q]);
        });
        return out;
    }

    /* 从已复核站反推逐线乘车修正：导航时间 ≈ 全局系数×接驳 + 线路因子×乘车。
     * 每个样本解出该线应有的乘车因子，按乘车时长加权合并，再向全局系数收缩，
     * 避免单站异常把整条线带偏。未复核的线路不写入，继续沿用全局系数。 */
    function computeLineScales() {
        var acc = {};
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!navTrusted(n) || !isFinite(n.navSec) || !n.via) return;
            // 只用单线路径：多线路径的误差分不清该记给哪条线
            if ((n.lineCount || 0) > 1) return;
            // 同 computeNavBias：必须用模型遍的原始估值，n.best 在第二遍后已是锚点时间
            var model = n.modelBest;
            if (!isFinite(model) || model < 300 || n.navSec < 60) return;
            var ride = Math.max(0, n.rideSec || 0);
            // 乘车占比太低时，导航差值主要来自接驳/候车，解不出可靠的线路因子
            if (ride < 300 || ride < navArriveSec(n) * 0.35) return;
            var access = Math.max(0, model - ride);
            var base = biasFor(n.kind);
            // 导航到站时刻（不含下车后步行）反解逐线因子：不然那段出站步行会被算进乘车时间，
            // 整条线被推成「车开得更慢」
            var f = (navArriveSec(n) - base * access) / ride;
            // f ≤ 0 说明导航比「接驳×基准系数」还短，样本自相矛盾，不参与逐线估计
            if (!isFinite(f) || f <= 0) return;
            f = Math.max(TP_LINE_BIAS_MIN, Math.min(TP_LINE_BIAS_MAX, f));
            var e = acc[n.via] || (acc[n.via] = { w: 0, sum: 0, base: base });
            e.w += ride;
            e.sum += f * ride;
        });
        lineScales = {};
        Object.keys(acc).forEach(function (q) {
            var e = acc[q];
            var f = e.sum / e.w;
            // 乘车 10 分钟约给一半权重；样本越多越敢偏离基准系数
            var w = e.w / (e.w + 600);
            lineScales[q] = e.base + (f - e.base) * w;
        });
    }

    /* 复核完：可信的导航时间当锚点，清空重跑一遍松弛。
     * 必须清空重跑——就地 push 只能让时间变小，「导航说更慢」的修正传播不下去；
     * 第二遍线网已在内存（queryState 全 done），只有新出现的未知站点才补请求。 */
    function afterNav() {
        tpPersistSpeeds();
        stage('校准导航系数');
        computeNavBias();
        /* 先补导航方案证明存在的未知线路，再谈近失与第二遍：新线路的站点还没有估值，
         * 必须等第二遍展开后才能参与边界判断；放在这里也让近失分组看到它们。 */
        if (!navLinesDone) {
            navLinesDone = true;
            var extra = navLineCandidates(false, TP_MAX_NAV_LINES);
            if (extra.length) {
                estMax = Math.max(estMax, calls + extra.length + 1);
                loadNavLines(extra, afterNav);
                return;
            }
        }
        /* 速度回填：本轮导航反算出的逐线速度要在第二遍真正生效。只重建线路不够——
         * 旧 navBias/lineScales 是按旧速度反推的，直接叠加等于双重修正。先不带锚点、
         * 不缩放跑一遍，用新速度刷新模型估值，再重新反推系数（纯内存，零 API）。
         * 预跑收敛会回到这里，此时近失候选用的已是新速度下的估值。 */
        if (!preRunDone) {
            stage('校准线路速度');
            learnedRefresh = refreshLearnedSpeeds();
            if (learnedRefresh) {
                preRunDone = true;
                lineScales = {};
                timeScale = 1;
                preRun = true;
                stage('重算模型');
                resetForPass(true);
                step();
                return;
            }
        }
        if (!navRefined) {
            navRefined = true;
            // 近失分组的估值口径要和第二遍一致（接驳×navBias、乘车×逐线因子），
            // 先按当前样本算一版；补查完会再算一次
            computeLineScales();
            var extras = nearMissCandidates();
            if (extras.length) {
                navCap += extras.length;
                navQueue = extras;
                navIdx = 0;
                estMax = Math.max(estMax, calls + extras.length + 1);
                pumpNav();
                return;
            }
        }
        finishPass();
    }

    /* 正式第二遍：清空 best，用导航锚点与方案内锚点重新种子，带 timeScale/lineScales 松弛 */
    function finishPass() {
        var anchors = 0;
        stage('重算模型');
        Object.keys(nodes).forEach(function (k) { if (navTrusted(nodes[k])) anchors++; });
        navAnchors = anchors;
        navPass = 2;
        /* 第二轮补查（近失/圈边内侧）的样本也要进偏差分位：它们只锚定自己，
         * 若不分给未复核站，同一片区的相邻站会一个被拉出圈、一个留在圈里
         * （实测世纪大道 60.5 被核出圈、向城路 64 却因模型偏快留下）。 */
        computeNavBias();
        // 近失补查完成后才能定逐线因子：它依赖最终一批锚点
        computeLineScales();
        // 偏差在第二遍松弛里统一生效，锚点站仍以导航原始时间为准（touch 在下面覆盖）
        timeScale = navBias;
        // 即使一个锚点都没有也要重跑：偏差系数是在这第二遍里生效的，直接 finish 就等于没修正
        resetForPass(false);
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            // 锚点必须是「到站时刻」：门到门时间末尾那段下车后步行不算进圈内时间
            if (navTrusted(n)) touch(k, navArriveSec(n), n.via, n.rideSec, n.sure, n.lineCount);
        });
        /* 方案内换乘站锚点：导航方案里每个乘车段的下车站都有一条真实路线走到，
         * 累加段用时就是该站的下车站时刻（不含最后一次步行）。这是零请求的额外锚点。
         * 必须无条件采用：只当「更早到达的种子」会让模型低估的站永远抬不起来——
         * 实测向城路方案已给出 32 分钟、模型估 26 分钟，圈因此虚大一圈。 */
        var mids = 0;
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!isFinite(n.navMid)) return;
            mids++;
            /* 已复核站的地板就是 navArriveSec（≤ navMid），不能再被更晚的 navMid 抬高：
             * navMid 可能来自另一套更慢的方案，抬高会改慢已核实的到站时刻并污染逐线因子。 */
            if (navTrusted(n)) return;
            if (n.navMid < n.best) {
                touch(k, n.navMid, '', 0, true, 0);
            } else if (n.navMid > n.best) {
                n.best = n.navMid;
                navMidRaised++;
                heap.push({ key: k, sec: n.navMid, p: n.navMid + (n.kind === 'bus' ? TP_BUS_QUEUE_BONUS : 0) });
            }
        });
        navMidAnchors = mids;
        step();
    }

    /* 首遍按到达时间从小到大展开，区域预算容易在起点附近用光，远处换乘站（如龙阳路的
     * 18 号线）永远没机会被发现。收敛后用剩余预算补查已知换乘站——单线末端站查了也没用，
     * 而挂了多条线的站才有未发现的线路。新线路写回站点后，导航复核的第二遍松弛会
     * 自动 expand 加载并传播到沿线各站。 */
    function discoverRemoteTransfers(cb) {
        if (busPhaseDone) { cb(); return; }
        busPhaseDone = true;
        var cands = [];
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (n.kind !== 'metro' || n.areaTried || areaCovered(n)) return;
            if (!isFinite(n.best) || n.best > targetSec) return;
            var ln = Object.keys(n.lines).length;
            if (ln < 2) return;
            cands.push({ key: k, sec: n.best, ln: ln });
        });
        cands.sort(function (a, b) { return (b.ln - a.ln) || (a.sec - b.sec); });
        var i = 0;
        function next() {
            if (aborted()) { terminate(true); return; }
            while (i < cands.length && areaUsed < areaCap &&
                !(want === 'SUBWAY' && areaDry >= TP_AREA_DRY_STOP)) {
                var n = nodes[cands[i++].key];
                if (!n || n.areaTried || areaCovered(n)) continue;
                remotePicked.push(n.name + '/' + Math.round(n.best / 60));
                areaLookup(n, '补查换乘线路', next);
                return;
            }
            busNext();
        }
        /* 公交补线只在「可达、还剩足够乘车时间、离起点足够远」的单线站做：
         * 起点附近的线路首轮已全部载入，远端单线站才是横向换乘线的接入点。
         * 按方位分 8 个扇区、每区取最远的一个候选：公交线网是全向的，单纯按距离取最远
         * 的 8 个会全落在同一条快速走廊上（实测 8 次全在虹口/杨浦），西北方向的换乘断点
         * 永远轮不到。补查半径放大到 1000m 后，一次会吸收整片站点（并标记 areaTried），
         * 所以每轮重新挑当前最远的未查站，而不是先固定一张名单。 */
        var busSectors = {};
        function busNext() {
            if (aborted()) { terminate(true); return; }
            if (want === 'SUBWAY' || busAreaUsed >= busAreaCap) { cb(); return; }
            var pick = null;
            Object.keys(nodes).forEach(function (k) {
                var n = nodes[k];
                if (n.kind !== 'bus' || n.areaTried) return;
                if (!isFinite(n.best) || n.best > targetSec * TP_BUS_AREA_RATIO) return;
                if (Object.keys(n.lines).length > 1) return;
                var d = tpDist(origin, [n.lng, n.lat]);
                if (d < TP_BUS_AREA_MIN_M) return;
                var ang = Math.atan2(n.lat - origin[1], n.lng - origin[0]);
                if (ang < 0) ang += Math.PI * 2;
                var si = Math.min(7, Math.floor(ang / (Math.PI * 2) * 8));
                if (busSectors[si]) return;
                // 同扇区取最远：优先摸到首遍展开不到的外围走廊
                if (!pick || d > pick.dist) pick = { key: k, sec: n.best, dist: d, si: si };
            });
            if (!pick) { cb(); return; }
            busSectors[pick.si] = 1;
            var n = nodes[pick.key];
            busRescuePicked.push(n.name + '/' + Math.round(n.best / 60) + '/' + (Math.round(pick.dist / 100) / 10) + 'km');
            areaLookup(n, '补查公交线路', busNext, '150700', TP_BUS_AREA_RADIUS);
        }
        next();
    }

    /* 地铁站名探测：公交站 address 按方向拆成多个 POI，区域检索吸收到的那个可能只列
     * 单向线路（浦星公路芦恒路图里 2 条、实际 6 条，闵行12路整条线因此进不了网）。
     * StationSearch 按站名取同名站的全部 buslines，再按坐标搜周边公交站，补上名字里
     * 没有地铁站名、address 却写着接驳线的站（宝安公路站 241m 处的红林路蕰川公路）。
     * 远端带仍是「单线、≥8km、模型 ≤ 目标」里最早到的 10 个（芦恒路这类地铁末端站）；
     * 另设 3–6km 短程带 4 个独立名额，补进宝安公路这类内圈接驳线接入点。两带分开排序，
     * 避免短程站挤掉芦恒路、让沁兰园退回圈外。
     * 线端带：已加载轨道线的首末站再单列名额。迪士尼这类度假区终点站的 POI 地址只写
     * 轨道线（还夹着在建 21 号线），过不了「挂线数 ≤1」，也挤不进「最早到的 10 个」；
     * 但国际旅游度假区1路/浦东51路只能从这里进网，否则整片度假区到不了。 */
    function probeRadius(n) {
        var remain = Math.max(0, targetSec - n.best);
        return Math.max(TP_METRO_PROBE_MIN_RADIUS, Math.round(Math.min(stationRadius, remain * walkMs / TP_DETOUR)));
    }
    function metroProbeCandidates() {
        var far = [], mid = [], near = [], term = [], seenFar = {}, seenMid = {}, seenNear = {}, seenTerm = {};
        function valid(k) {
            var n = nodes[k];
            return n && n.kind === 'metro' && isFinite(n.best) && n.best <= targetSec &&
                Object.keys(n.lines).length <= 1;
        }
        // 远端带：原来的 8km 外、最早到站优先。它承担芦恒路这类地铁末端站的接入线。
        Object.keys(nodes).forEach(function (k) {
            if (!valid(k)) return;
            var n = nodes[k], d = tpDist(origin, [n.lng, n.lat]);
            if (d < TP_METRO_PROBE_MIN_M) return;
            var gk = stationGroupKey('metro', n.name);
            if (seenFar[gk]) return;
            seenFar[gk] = 1;
            far.push({ key: k, sec: n.best, dist: d, radius: probeRadius(n), band: 'far' });
        });
        // 短程带：3–6km、已经走过 45% 目标时长的单线站，带内按距离×剩余时间排序。独立名额，
        // 不参与远端排序，避免把芦恒路挤出名单；宝安公路就是这一带接出宝山32路。
        var nearCap = metroProbeCap ? TP_METRO_PROBE_NEAR_CAP : 0;
        var midCap = metroProbeCap ? TP_METRO_PROBE_MID_CAP : 0;
        var termCap = metroProbeCap ? TP_METRO_PROBE_TERMINAL_CAP : 0;
        if (nearCap) Object.keys(nodes).forEach(function (k) {
            if (!valid(k)) return;
            var n = nodes[k], d = tpDist(origin, [n.lng, n.lat]);
            if (d < TP_METRO_PROBE_NEAR_MIN_M || d >= TP_METRO_PROBE_NEAR_MAX_M) return;
            if (n.best < targetSec * TP_METRO_PROBE_NEAR_MIN_RATIO) return;
            var gk = stationGroupKey('metro', n.name);
            if (seenFar[gk] || seenNear[gk]) return;
            seenNear[gk] = 1;
            near.push({ key: k, sec: n.best, dist: d, radius: probeRadius(n),
                score: d * (targetSec - n.best), band: 'near' });
        });
        /* 中环带：6–8km。短程带到 6km 为止、远端带从 8km 起，中间 2km 原本是空档：
         * 实测凌兆新村 7.75km / 21 分钟（8 号线换 873 路过江的接入点）两边都不收，
         * 873 路整条线进不了网，华泾四村因此漏出 60 分钟圈。中环带单列名额，
         * 既不挤占远端带的芦恒路，也不挤占短程带的宝安公路。 */
        if (midCap) Object.keys(nodes).forEach(function (k) {
            if (!valid(k)) return;
            var n = nodes[k], d = tpDist(origin, [n.lng, n.lat]);
            if (d < TP_METRO_PROBE_MID_MIN_M || d >= TP_METRO_PROBE_MID_MAX_M) return;
            var gk = stationGroupKey('metro', n.name);
            if (seenFar[gk] || seenNear[gk] || seenMid[gk]) return;
            seenMid[gk] = 1;
            mid.push({ key: k, sec: n.best, dist: d, radius: probeRadius(n),
                score: d * (targetSec - n.best), band: 'mid' });
        });
        far.sort(function (a, b) { return (a.sec - b.sec) || (b.dist - a.dist); });
        // 中环带按「离起点多远 × 还剩多少时间」降序：两样都大的站最可能接出横向线
        mid.sort(function (a, b) { return (b.score - a.score) || (a.sec - b.sec); });
        // 短程带内部按「离起点多远 × 还剩多少时间」降序：两样都大的站才最可能接出
        // 新的横向线。这个排序只作用于独立名额，不参与远端带的芦恒路选择。
        near.sort(function (a, b) { return (b.score - a.score) || (a.sec - b.sec); });
        var chosenFar = far.slice(0, metroProbeCap);
        var chosenMid = mid.slice(0, midCap);
        var chosenNear = near.slice(0, nearCap);
        var chosen = chosenFar.concat(chosenMid, chosenNear);
        /* 线端带：已加载轨道线的首末站。不能按 node.lines 判「单线」——迪士尼站 POI
         * 地址写「(在建)21号线;11号线」，会把自己伪装成双线换乘站；按线路站序的首末站
         * 识别才可靠。远端带先按最早到的 9 个挑，46 分钟的迪士尼排不进去，故线端单列
         * 3 个名额，按「离起点距离 × 剩余步行半径」降序：距离远说明是度假区/新城末端，
         * 剩余时间长说明接出去还能走远。国际旅游度假区1路/浦东51路只能从这里进网。
         * 第 3 个名额补进地铁终点站旁的 BRT（沈杜公路实测排第 3，只探 2 个永远漏掉
         * 奉浦快线）；名额来自远端带 10→9 的腾挪，总探测站数不变。 */
        if (termCap) {
            var taken = {};
            chosen.forEach(function (c) { taken[c.key] = 1; });
            var termKeys = {};
            Object.keys(routes).forEach(function (q) {
                (routes[q] || []).forEach(function (rt) {
                    if (!rt || rt.mode !== 'SUBWAY' || !rt.keys || rt.keys.length < 2) return;
                    termKeys[rt.keys[0]] = 1;
                    termKeys[rt.keys[rt.keys.length - 1]] = 1;
                });
            });
            Object.keys(termKeys).forEach(function (k) {
                var n = nodes[k];
                if (!n || n.kind !== 'metro' || !isFinite(n.best) || n.best > targetSec) return;
                var d = tpDist(origin, [n.lng, n.lat]);
                if (d < TP_METRO_PROBE_MIN_M) return;
                var gk = stationGroupKey('metro', n.name);
                if (taken[k] || seenTerm[gk]) return;
                seenTerm[gk] = 1;
                var r = probeRadius(n);
                // 周边已有线路信息的公交站数：只进诊断，帮助判断线端是不是公交孤岛
                var busNear = 0;
                Object.keys(nodes).forEach(function (bk) {
                    var b = nodes[bk];
                    if (b.kind !== 'bus' || !isFinite(b.best) || !Object.keys(b.lines).length) return;
                    if (tpDist([n.lng, n.lat], [b.lng, b.lat]) <= r) busNear++;
                });
                term.push({ key: k, sec: n.best, dist: d, radius: r, bus: busNear, band: 'term' });
            });
            term.sort(function (a, b) { return (b.dist * b.radius) - (a.dist * a.radius); });
            termCandidatesDebug = term.map(function (c) {
                return { n: nodes[c.key] && nodes[c.key].name, min: Math.round(c.sec / 60),
                    d: Math.round(c.dist), bus: c.bus, r: c.radius };
            });
            chosen = chosen.concat(term.slice(0, termCap));
        }
        metroProbeCandidatesDebug = chosen.map(function (c) {
            return { n: nodes[c.key] && nodes[c.key].name, min: Math.round(c.sec / 60),
                d: Math.round(c.dist), score: c.score ? Math.round(c.score / 1000) : 0,
                band: c.band, r: c.radius };
        });
        return chosen;
    }

    /* 地铁站自己的 buslines 是轨道线（芦恒路→地铁8号线），并入公交节点会造出假站。 */
    function probeBusLines(names) {
        var out = [];
        (names || []).forEach(function (ln) {
            if (!ln) return;
            var cls = tpSpeedClassFor(cityKey, 'BUS', ln);
            if (cls === 'SUBWAY' || cls === 'REGIONAL' || cls === 'MAGLEV') return;
            if (out.indexOf(ln) < 0) out.push(ln);
        });
        return out;
    }
    /* src 记这个站是哪条通道召回的：'s' = StationSearch 按地铁站名召回的同名站（站在
     * 地铁站正面，换乘证据强）；'n' = PlaceSearch 周边补搜（站名不含地铁站名，证据弱）。
     * 线路排序要用它区分「枢纽旁边的环线」和「真正穿过枢纽的线」。 */
    function probeStop(x, n, radius, out, src) {
        if (!x || !x.location) return;
        if (tpDist([n.lng, n.lat], [x.location.lng, x.location.lat]) > radius) return;
        var lines = probeBusLines(x.buslines ? (x.buslines || []).map(function (b) { return b && b.name; }) : poiLineNames(x));
        if (!lines.length) return;
        // 站点 POI 的类型会写「快速公交站」，比线路名更可靠：奉浦快线的 LineSearch
        // type 为空，只能靠这个标记在候选排序里压过一堆两站共挂的本地线。
        var fast = /快速公交|BRT/i.test(String(x.type || '') + String(x.name || '')) ? 1 : 0;
        out.push([
            String(x.name || '').replace(/[（(]公交站[)）]$/, ''),
            x.location.lng, x.location.lat, lines.slice(0, TP_PROBE_STOP_LINES), src || 'n', fast
        ]);
    }
    /* StationSearch 与 PlaceSearch 会返回同一个站；不去掉重会让站数虚高，
     * 也让「被几站共挂」的线路排序被单站重复计数带偏。 */
    function dedupeProbeStops(stops) {
        var seen = {}, out = [];
        (stops || []).forEach(function (x) {
            if (!x || !isFinite(x[1]) || !isFinite(x[2])) return;
            var k = String(x[0] || '') + '|' + x[1].toFixed(5) + '|' + x[2].toFixed(5);
            var hit = seen[k];
            if (hit) {
                // 同一个站可能同时被站名检索与周边补搜召回：保留「站名召回」这个更强的证据
                if (x[4] === 's') hit[4] = 's';
                // 快速公交标记也要合并：同一坐标先被普通检索收录时不能丢掉 BRT 证据
                if (x[5]) hit[5] = 1;
                return;
            }
            seen[k] = x;
            out.push(x);
        });
        return out;
    }
    /* 按「挂接 Probe 站数」计数，onlyNamed 时只数站名召回的同名站。 */
    function probeLineUse(stops, onlyNamed) {
        var use = {};
        (stops || []).forEach(function (x) {
            if (onlyNamed && x[4] !== 's') return;
            var inStop = {};
            (x[3] || []).forEach(function (ln) {
                var q = lineQuery('bus', ln);
                if (!q || inStop[q]) return;
                inStop[q] = 1;
                use[q] = (use[q] || 0) + 1;
            });
        });
        return use;
    }
    /* 快速公交站上的线路：奉浦快线这种只挂 1 个站的跨区长线，按站数排序永远进不了
     * 预查名单。站点类型已写「快速公交站」，比线路名更可靠，单独给高权重。 */
    function probeLineFast(stops) {
        var fast = {};
        (stops || []).forEach(function (x) {
            if (!x[5]) return;
            (x[3] || []).forEach(function (ln) {
                var q = lineQuery('bus', ln);
                if (q) fast[q] = 1;
            });
        });
        return fast;
    }
    /* 候选排序：总站数 + 2 × 站名召回的同名站数 + 快速公交线优先 + 快线名微调。
     * 周边补搜的站只是弱证据——芦恒路实测 1122路/浦东37路是「芦恒路枢纽站—附近小区」
     * 的环线，900m 内有 6 个站、却只有 1 个同名站；跨江的闵行12路只有 5 个站、其中
     * 2 个同名站。旧口径只看总站数，闵行12路排第三，2 个名额被前两条环线吃掉。
     * 现在还要保住「1 站挂 21km 的奉浦快线」：fast=1 直接置顶，名字含快线/快速/BRT
     * 再加 4 分（老探测缓存没有 fast 字段时仍能进预查名单）。这里只决定「先查谁」，
     * 真正的取舍交给 probeReach（站序最远站）。 */
    function probeLineScore(use, named, fast, q) {
        return (fast && fast[q] ? 100 : 0) +
            (/(快线|快速|BRT)/i.test(q) ? 4 : 0) +
            (use[q] || 0) + 2 * (named[q] || 0);
    }
    function rankProbeLines(fresh, use, named, fast) {
        return (fresh || []).slice().sort(function (a, b) {
            return (probeLineScore(use, named, fast, b) - probeLineScore(use, named, fast, a)) ||
                ((use[b] || 0) - (use[a] || 0));
        });
    }
    /* 这条线能把可达范围延伸多远：站序里离探测中心最远的那一站。绕枢纽的接驳线在本盘
     * 里站点很多，整条线却只有两三公里；跨区线在盘里只有两三个站，最远站却在十几
     * 公里外。只读已经拿到的站序，不产生请求。 */
    function probeReach(center, variants) {
        var far = 0;
        (variants || []).forEach(function (v) {
            (v.s || []).forEach(function (s) {
                if (!isFinite(s[1]) || !isFinite(s[2])) return;
                var d = tpDist([center.lng, center.lat], [s[1], s[2]]);
                if (d > far) far = d;
            });
        });
        return far;
    }

    /* 把探测到的公交站并回线网：registerNode 会与既有同名站（200m 内）合并，
     * 对向站/枢纽站的线路因此并到同一节点；只并线路，不把站点标成 areaTried，
     * 后续仍可被公交补查看作未查站点。返回本次新出现、还没加载的线路。 */
    function applyProbeStops(center, radius, stops) {
        var fresh = [];
        (stops || []).forEach(function (x) {
            var nm = String((x && x[0]) || '');
            var lng = Number(x && x[1]), lat = Number(x && x[2]);
            if (!nm || !isFinite(lng) || !isFinite(lat)) return;
            if (tpDist([center.lng, center.lat], [lng, lat]) > radius) return;
            var node = registerNode('bus', nm, lng, lat);
            if (!node) return;
            (x[3] || []).forEach(function (ln) {
                var q = lineQuery('bus', ln);
                if (!q) return;
                if (!node.lines[q]) { node.lines[q] = true; metroProbeDirty = true; }
                if (!routes[q] && !queryState[q] && fresh.indexOf(q) < 0) fresh.push(q);
            });
            node.known = true;
        });
        return fresh;
    }

    /* 探测带出的新线路：与导航补线同口径，独立小名额，不受 busCap 限制。
     * 名额只有 TP_MAX_PROBE_LINES 条，而枢纽站一次能带回六七条「新」线。先按站数
     * （probeLineScore）取前 TP_PROBE_SCREEN 条查站序——只花线路检索（LineSearch），
     * **不增加「搜索周边」调用**——再按 probeReach（最远站）挑真正能延伸的两条。
     * 这样既保住「按共挂站数优先宝山32路、压过单站 DZ 定制线」的旧意图，又不会让
     * 绕枢纽的短环线把跨区长线的名额吃光。预查失败的线路不写 queryState，
     * 后续站点展开时命中缓存还能补上。 */
    function loadProbeLines(list, center, cb) {
        var cands = (list || []).slice(0, TP_PROBE_SCREEN).map(function (q, i) {
            return { q: q, i: i, reach: 0, variants: null };
        });
        if (!cands.length) { cb(); return; }
        var k = 0;
        function pick() {
            var ok = cands.filter(function (c) { return c.variants; });
            // 最远站从远到近；同远时沿用候选顺序（站数多的先），保证结果可复现
            ok.sort(function (a, b) { return (b.reach - a.reach) || (a.i - b.i); });
            probeScreenDebug = probeScreenDebug.concat(ok.map(function (c) {
                return c.q + '/' + (Math.round(c.reach / 100) / 10) + 'km';
            }));
            ok.slice(0, TP_MAX_PROBE_LINES).forEach(function (c) {
                queryState[c.q] = 'done';
                buildRoutes(c.q, c.variants);
                metroProbeLines.push(c.q);
                // 探测带出的线路没有导航样本，第二遍后要和导航补线一样补核临界站
                navExtraKeys[c.q] = 1;
            });
            cb();
        }
        function next() {
            if (aborted()) { terminate(true); return; }
            if (k >= cands.length) { pick(); return; }
            var c = cands[k++];
            if (routes[c.q] || queryState[c.q]) { next(); return; }
            calls++;
            report('补查公交线路');
            loadLineVariants(c.q, function (variants, reason) {
                if (aborted()) { terminate(true); return; }
                if (variants && variants.length) {
                    c.variants = variants;
                    c.reach = probeReach(center, variants);
                } else if (reason === 'empty' || reason === 'filtered') {
                    // 接口确认没有这条线：记失败，免得站点展开时再花一次请求
                    queryState[c.q] = 'failed';
                }
                next();
            });
        }
        next();
    }

    function probeMetroStops(cb) {
        if (metroProbeDone) { cb(); return; }
        metroProbeDone = true;
        if (!metroProbeCap || !searchCity) { cb(); return; }
        var cands = metroProbeCandidates();
        if (!cands.length) { cb(); return; }
        estMax = Math.max(estMax, calls + cands.length * 2 + 2);
        var i = 0;
        /* 按坐标补搜周边公交站：名字里没有地铁站名、address 却写着接驳线的站只有这条通道
         * 能拿到。满页才翻第 2 页，不满页不额外花请求。 */
        function nearby(c, stops, done) {
            if (!AMap.PlaceSearch) { done(stops); return; }
            var page = 1, paged = false;
            function ask() {
                metroProbeUsed++;
                calls++;
                report('补查地铁站周边');
                var ps = new AMap.PlaceSearch({
                    city: searchCity, type: '150700', pageSize: TP_AREA_PAGE,
                    pageIndex: page, extensions: 'all'
                });
                amapRequest('周边站点', {
                    run: function (c2) { ps.searchNearBy('', [c.node.lng, c.node.lat], c.radius, c2); },
                    isSuccess: function (s, r) { return s === 'complete' && !!(r && r.poiList && r.poiList.pois); },
                    onDone: function (st, r) {
                        if (aborted()) { terminate(true); return; }
                        var pois = (st === 'success' && r && r.poiList) ? [].concat(r.poiList.pois || []) : [];
                        pois.forEach(function (p) { probeStop(p, c.node, c.radius, stops, 'n'); });
                        if (pois.length >= TP_AREA_PAGE && !paged && page === 1) {
                            paged = true; page = 2; ask(); return;
                        }
                        done(stops);
                    }
                });
            }
            ask();
        }
        function finish(c, stops) {
            stops = dedupeProbeStops(stops);
            /* 单站线路少的先吸收：换乘枢纽的十几条线往往已在网，先吸收会把
             * 线路加载名额占满，真正缺失的那条横向线反而轮不到。 */
            stops.sort(function (a, b) { return a[3].length - b[3].length; });
            if (!stops.length) { next(); return; }
            tpProbeCachePut(cityKey, c.nm, c.lng, c.lat, c.radius, stops);
            metroProbeStopN += stops.length;
            var use = probeLineUse(stops), named = probeLineUse(stops, true);
            var fast = probeLineFast(stops);
            if (Object.keys(fast).length) probeFastDebug.push(c.nm + ':' + Object.keys(fast).join('/'));
            var fresh = rankProbeLines(applyProbeStops(c.node, c.radius, stops), use, named, fast);
            if (fresh.length) loadProbeLines(fresh, c.node, next); else next();
        }
        function next() {
            if (aborted()) { terminate(true); return; }
            if (i >= cands.length) { cb(); return; }
            var cand = cands[i++], n = nodes[cand.key];
            if (!n) { next(); return; }
            var c = { node: n, nm: n.name, lng: n.lng, lat: n.lat, radius: cand.radius };
            var cached = cityKey ? tpProbeCacheGet(cityKey, c.nm, c.lng, c.lat, c.radius) : null;
            if (cached) {
                metroProbeCacheHits++;
                metroProbeStopN += cached.length;
                var use0 = probeLineUse(cached), named0 = probeLineUse(cached, true);
                var fast0 = probeLineFast(cached);
                if (Object.keys(fast0).length) probeFastDebug.push(n.name + '(cache):' + Object.keys(fast0).join('/'));
                var fresh0 = rankProbeLines(applyProbeStops(n, c.radius, cached), use0, named0, fast0);
                if (fresh0.length) loadProbeLines(fresh0, c.node, next); else next();
                return;
            }
            var stops = [];
            // 插件没加载（旧页面）时静默跳过，不能把整圈卡住
            if (!AMap.StationSearch) { nearby(c, stops, function () { finish(c, stops); }); return; }
            metroProbeUsed++;
            calls++;
            metroProbePicked.push(n.name + '/' + Math.round(n.best / 60) + 'min/r' + c.radius + '/' + cand.band);
            report('补查公交站名');
            var ss = new AMap.StationSearch({ city: searchCity, pageSize: 50, pageIndex: 1 });
            amapRequest('公交站名', {
                run: function (c2) { ss.search(n.name, c2); },
                isSuccess: function (s, r) { return s === 'complete' && !!(r && r.stationInfo); },
                onDone: function (st, r) {
                    if (aborted()) { terminate(true); return; }
                    var arr = (st === 'success' && r && r.stationInfo) ? [].concat(r.stationInfo) : [];
                    arr.forEach(function (x) { probeStop(x, n, c.radius, stops, 's'); });
                    nearby(c, stops, function () { finish(c, stops); });
                }
            });
        }
        next();
    }

    /* 地铁线路按编号补缺：区域检索再怎么撒也可能整条线一次都不出现（60 分钟圈实测漏掉
     * 15 号线，双柏路因此根本不在节点表里，圈怎么调都覆盖不到）。已加载线路名里的空号就是
     * 候选，每个空号一次 LineSearch，命中缓存的不占请求；补到的线路会把沿途站点写回
     * （`addLineTo`），换乘站天然与已加载线路接通，清空重跑就能延伸过去。
     * 上限不能只看已加载的最大编号——首遍只到 14 号线时 15/18 号永远补不到，所以没有
     * 城市级上限缓存时向外多探几个编号，探到哪儿缓存下来（见 tpMetroMax）。
     * 单轮名额被截断时记 `more`，下一轮从前沿继续，避免 18 号线因名额先被低编号用光而永远轮不到。 */
    var gapDone = false, gapTried = [], gapLoaded = [], gapSkipped = [];
    function metroMaxCached() {
        var e = tpMetroMax[cityKey];
        if (e && e.n > 0 && Date.now() - (e.t || 0) < TP_METRO_MAX_TTL) return e;
        return null;
    }
    function metroMaxEntry() {
        var e = tpMetroMax[cityKey];
        if (!e || Date.now() - (e.t || 0) > TP_METRO_MAX_TTL) {
            e = tpMetroMax[cityKey] = { n: 0, none: {}, t: Date.now() };
        }
        return e;
    }
    function metroGapQueries() {
        var seen = {}, maxN = 0, pcount = {}, prefix = '';
        Object.keys(routes).concat(Object.keys(queryState)).forEach(function (q) {
            var m = /^(地铁|轨道交通|轨道)(\d+)号线/.exec(q);
            if (!m) return;
            pcount[m[1]] = (pcount[m[1]] || 0) + 1;
            var n = parseInt(m[2], 10);
            if (!(n > 0)) return;
            seen[n] = 1;
            if (n > maxN) maxN = n;
        });
        // 命名前缀按已加载线路里出现最多的那个（上海/北京「地铁」、重庆「轨道交通」）
        Object.keys(pcount).forEach(function (p) { if (!prefix || pcount[p] > pcount[prefix]) prefix = p; });
        if (!prefix || !maxN) return { list: [], probed: 0, truncated: false };
        var cached = metroMaxCached();
        var raw = tpMetroMax[cityKey];
        // 旧/过期缓存也保留它记的已探测编号，从该前沿继续向外探，避免高编号线丢线索
        var rawN = raw && raw.n > 0 ? raw.n : 0;
        var scanMax = cached ? Math.max(cached.n, maxN) : (Math.max(maxN, rawN) + 6);
        // 上一轮被缺口上限截断：从缓存前沿继续向外探，否则 18 号线这类高编号永远轮不到
        if (cached && cached.more) scanMax = Math.max(scanMax, cached.n + 6);
        var none = (cached && cached.none) || {};
        var out = [], probed = 0;
        for (var i = 1; i <= scanMax; i++) {
            if (out.length >= TP_MAX_METRO_GAPS) break;
            probed = i;
            if (seen[i]) continue;
            var q = prefix + i + '号线';
            // 近期确认「查不到这条线」的编号直接跳过；负面缓存 7 天后自动重试
            if (none[i] && Date.now() - none[i] < TP_METRO_NONE_TTL) { gapSkipped.push(q); continue; }
            // 同一会话内已确认在建/规划（或盲查无首末班）的编号不再重复补查
            if (tpUcBlocked(cityKey, q, true)) { gapSkipped.push(q); continue; }
            out.push(q);
        }
        var truncated = i <= scanMax && out.length >= TP_MAX_METRO_GAPS;
        if (!truncated) probed = scanMax;
        return { list: out, probed: probed, truncated: truncated };
    }
    function noteMetroNone(q) {
        var m = /(\d+)号线/.exec(q || '');
        if (!m) return;
        metroMaxEntry().none[parseInt(m[1], 10)] = Date.now();
    }
    /* 把「已探测到的最大编号」记到城市缓存：之后各圈只补到这儿，不再盲试更大的不存在的线。
     * probed 是本轮完整枚举到的最大编号（被缺口上限截断时只到最后一个实际查过的号）；
     * 不能再拿「已加载最大编号」当上限——某条线一次失败就会把自己永久钉在缓存之外。
     * 只有前沿真的增长时才刷新 t；否则每次建圈都续期会让 30 天 TTL 永不到期，新开的线永远发现不了。 */
    function noteMetroMax(probed, truncated) {
        var top = 0;
        Object.keys(routes).forEach(function (q) {
            var m = /^(地铁|轨道交通|轨道)(\d+)号线/.exec(q);
            if (m) top = Math.max(top, parseInt(m[2], 10) || 0);
        });
        var e = metroMaxEntry();
        var grew = false;
        if (top > e.n) { e.n = top; grew = true; }
        if (probed > e.n) { e.n = probed; grew = true; }
        if (!(e.n > 0)) return;
        e.more = !!truncated;
        if (grew || !e.t) e.t = Date.now();
        if (!tpSpeedLocalDepth) saveJson(TP_METRO_MAX_KEY, tpMetroMax);
    }
    /* 专名线路是否已作为某个变体进网：LineSearch 的模糊匹配会顺带带回同族线路
     * （查「港岛线」返回南港岛线、查「有轨电车蓉2号线」返回支线、查「佛山2号线」
     * 返回佛山地铁2号线），这些线不必再按名字补查一遍。 */
    function tpRouteHasLine(name) {
        var want = tpNameLoose(name);
        if (!want) return false;
        var qs = Object.keys(routes);
        for (var i = 0; i < qs.length; i++) {
            var list = routes[qs[i]] || [];
            for (var j = 0; j < list.length; j++) {
                if (tpNameLoose(list[j].name) === want) return true;
            }
        }
        return false;
    }
    function namedLineQueries() {
        var out = [];
        (TP_NAMED_LINES[tpCityNorm(cityKey)] || []).forEach(function (q) {
            if (!q || routes[q] || queryState[q] || tpUcBlocked(cityKey, q, true)) return;
            if (tpRouteHasLine(q)) return;
            out.push(q);
        });
        return out;
    }
    function rescueMetroGaps(cb) {
        if (gapDone) { cb(false); return; }
        gapDone = true;
        if (want === 'BUS' || !modeAllowed('SUBWAY')) { cb(false); return; }
        // 编号缺口用盲查规则；专名线路（浦江线）本身就不是编号，不能套盲查的名字/时刻校验
        var gapInfo = metroGapQueries();
        var list = gapInfo.list.map(function (q) { return { q: q, gap: true }; })
            .concat(namedLineQueries().map(function (q) { return { q: q, gap: false }; }));
        var probed = gapInfo.probed;
        if (!list.length) { noteMetroMax(probed, gapInfo.truncated); cb(false); return; }
        estMax = Math.max(estMax, calls + list.length);
        var i = 0;
        function next() {
            if (aborted()) { terminate(true); return; }
            if (i >= list.length) { noteMetroMax(probed, gapInfo.truncated); cb(gapLoaded.length > 0); return; }
            var item = list[i++];
            var q = item.q;
            gapTried.push(q);
            calls++;
            report('编号补查');
            loadLineVariants(q, function (variants, reason) {
                if (aborted()) { terminate(true); return; }
                if (variants && variants.length) {
                    var before = Object.keys(routes).length;
                    buildRoutes(q, variants);
                    queryState[q] = 'done';
                    if (Object.keys(routes).length > before) gapLoaded.push(q);
                } else {
                    // 确认查不到这条线：写 7 天负面缓存，避免每圈都为不存在的编号重花请求
                    if (reason === 'empty') noteMetroNone(q);
                    // 记失败，免得远端换乘补查再为这个空号花一次请求
                    queryState[q] = 'failed';
                }
                next();
            }, { gap: item.gap });
        }
        next();
    }

    function startNavPhase() {
        navPass = 1;
        discoverRemoteTransfers(function () {
            if (verifyBoundary()) return;
            finish();
        });
    }
    function onModelConverged() {
        if (preRun) {
            preRun = false;
            // 新速度下的 best 已就绪：afterNav 会重算系数并继续近失/正式第二遍
            afterNav();
            return;
        }
        /* 孔洞补线后的重算走的是第二遍口径（锚点地板 + timeScale/lineScales 都还在），
         * 不再重复近失/线端补查，直接按新线网出几何；finish() 会按新几何判断洞里是否
         * 还有没探过的部分（变小/裂开），有就再问一轮，轮次由 holeRound 封顶。 */
        if (holeRerun) {
            holeRerun = false;
            finish();
            return;
        }
        if (navPass === 0) {
            /* 首遍收敛后先补查换乘线路（地铁 + 少量公交）。公交补查会写回新线路，
             * 必须清空 best 用内存线网重跑一遍，新线路才能真正参与松弛；没有补到
             * 新线路就直接进入导航复核，不额外跑空遍。 */
            if (!busPhaseDone) {
                discoverRemoteTransfers(function () {
                    rescueMetroGaps(function (gapLoadedAny) {
                        probeMetroStops(function () {
                            if (busRescuePicked.length || gapLoadedAny ||
                                metroProbeDirty || metroProbeLines.length) {
                                resetForPass(true);
                                step();
                                return;
                            }
                            startNavPhase();
                        });
                    });
                });
                return;
            }
            startNavPhase();
            return;
        }
        /* 第二遍（含新补线路）收敛后，再核一小批新线临界站；核完 afterNav 会再跑一遍，
         * navExtraChecked 保证只追加这一轮，不会来回震荡。 */
        if (!navExtraChecked && (navLineLoads > 0 || metroProbeLines.length > 0)) {
            navExtraChecked = true;
            var extraCands = navExtraCandidates();
            if (extraCands.length) {
                extraCands.forEach(function (x) {
                    navExtraCheckNames.push(nodes[x.key].name + '/' + Math.round(x.sec / 60));
                });
                navCap += extraCands.length;
                navQueue = extraCands;
                navIdx = 0;
                navPass = 3;
                estMax = Math.max(estMax, calls + extraCands.length + 1);
                pumpNav();
                return;
            }
        }
        /* 第二遍收敛后再补线端：前面所有采样都是按估值挑的，几何一旦按「目标 − 模型
         * 到站」铺步行盘，边界就会被未复核的线端站定住。补完回到 afterNav 重新算系数
         * 并再跑一遍松弛；系数一变线端会换站（浦江线实测：第一轮补的是 57 分钟的东城
         * 一路，补完后汇臻路才从 61 降到 59 变成新线端），所以允许第二轮只补圈内线端，
         * 两轮都只补没复核过的站，不会来回震荡。 */
        if (navBoundaryRounds < 2) {
            var ends = boundaryAuditCandidates(navBoundaryRounds > 0);
            navBoundaryRounds++;
            if (ends.length) {
                ends.forEach(function (x) {
                    navBoundaryNames.push(nodes[x.key].name + '/' +
                        Math.round(x.sec / 60) + '/' + (nodes[x.key].via || '-'));
                });
                navCap += ends.length;
                navQueue = ends;
                navIdx = 0;
                navPass = 3;
                estMax = Math.max(estMax, calls + ends.length + 1);
                pumpNav();
                return;
            }
        }
        finish();
    }

    function nearestOnPath(path, pt) {
        if (!path || !path.length) return { idx: -1, along: 0, off: 0 };
        if (path.length === 1) return { idx: 0, along: 0, off: tpDist(path[0], pt) };
        /* 返回 {idx, along, off}：idx 为最近线段的起点，along 为该段起点的沿线累计
         * 里程，off 为点到线段的垂距（投影落在端点外时取端点距离）。支线站不在主线
         * 折线上时，off 就是「主线投影 → 支线站」的折返距离，不能只用顶点索引差。 */
        var best = { idx: 0, along: 0, off: Infinity }, cum = 0;
        for (var i = 0; i < path.length - 1; i++) {
            var a = path[i], b = path[i + 1];
            var seg = tpDist(a, b);
            var lat = (a[1] + b[1]) * Math.PI / 360;
            var kx = 111320 * Math.cos(lat), ky = TP_M_PER_LAT_DEG;
            var ax = (a[0] - pt[0]) * kx, ay = (a[1] - pt[1]) * ky;
            var bx = (b[0] - pt[0]) * kx, by = (b[1] - pt[1]) * ky;
            var dx = bx - ax, dy = by - ay;
            var l2 = dx * dx + dy * dy;
            var t = l2 > 0 ? -(ax * dx + ay * dy) / l2 : 0;
            t = Math.max(0, Math.min(1, t));
            var dx0 = ax + t * dx, dy0 = ay + t * dy;
            var off = Math.sqrt(dx0 * dx0 + dy0 * dy0);
            if (off < best.off) best = { idx: i, along: cum + seg * t, off: off };
            cum += seg;
        }
        return best;
    }

    /* 按线路折线累计两站之间的实际里程。站点直线相连会低估弯折线路（尤其过江、绕行段），
     * 同样的均速算下来时间偏短，整圈向外多扩一两站；折线缺失或站序对不上才退回直线。
     * 支线站不在折线上：区间里程 = 沿线投影差 + 两端偏离折线的折返距离，
     * 不能只用顶点索引差（D 在支线上时 A→D 会被算成主线相邻两站）。
     * 偏离小于 80m 视为坐标噪声，不计折返，避免普通地铁短站距被逐站放大。 */
    function routeRunMeters(path, a, b, fallback) {
        if (!path || path.length < 2 || !a || !b || a.idx < 0 || b.idx < 0) return fallback;
        var offA = a.off > 80 ? a.off : 0;
        var offB = b.off > 80 ? b.off : 0;
        var sum = Math.abs(b.along - a.along) + offA + offB;
        return sum > 0 ? sum : fallback;
    }

    function finish() {
        if (finished) return;
        stage('生成等时圈');
        var stList = [];
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!kindAllowed(n.kind)) return;
            // 复核过的站以「导航到站时刻」为准（下车那刻，扣掉高德的下车后步行）；没复核的站
            // 按样本反推的偏差系数收紧——模型系统性偏快时，没来得及复核的站不能原样进圈。
            // navMid 是方案里途经该站的下车时刻，直接导航偶尔给出更慢的一套，两者取更优。
            var trusted = navTrusted(n);
            var arr = arrivalOf(n);
            // 同 touch 里的地板：第三轮补查/补线之后才学到的 navMid 没经过第二遍松弛
            if (!trusted && isFinite(n.navMid) && arr < n.navMid) arr = n.navMid;
            // 目标时长留 TP_TARGET_GRACE_SEC 余量：高德真实方案 60.1 分钟的站按分钟展示就是
            // 60，严格 >3600s 会把「显示 60 分钟」的终点站挡在圈外（实测比斯特购物村酒店）。
            if (!isFinite(arr) || arr > targetSec + TP_TARGET_GRACE_SEC) return;
            // 到站即下车：剩余时间全部折成「从这里出发的步行半径」，不沿用高德的出站步行
            var remain = Math.max(0, targetSec - arr);
            stList.push({
                name: n.name, kind: n.kind, lng: n.lng, lat: n.lat, arrival: arr,
                lines: Object.keys(n.lines).length, areaTried: n.areaTried, nav: trusted,
                via: n.via || '', lineCount: n.lineCount || 0, sure: n.sure !== false,
                navMid: n.navMid,
                // 半径从站台中心量起，加 TP_STATION_RADIUS_PAD 补出站/上地面的几十米：
                // 剩余 1~2 分钟时最小半径 120m 会差这几十米，酒店/小区常在圈外。
                radius: tpStationDiskRadius(remain, walkMs, stationRadius)
            });
        });
        if (!stList.length) { terminate(false, '目标时长内没有可达的公交/地铁站点'); return; }
        /* 到站表就是几何的全部输入：存下来后既能派生子圈，也能重算主几何（v2 缓存）。
         * 坐标保留原精度（高德给的就是 6 位左右，取整没有收益），到站秒记到 0.1 秒，
         * 对应步行半径误差 <0.1m，比 30m 的简化容差小三个量级。 */
        var arrivals = stList.map(function (s) {
            return [s.lng, s.lat, Math.round(s.arrival * 10) / 10];
        });
        var originR = targetSec * walkMs / TP_DETOUR;
        // 覆盖只从「能下车的地方」辐射：起点步行盘 + 各可达站的剩余步行盘，不填线路走廊
        var polys = tpIsochronePolygons(origin, originR, stList);
        if (!polys || !polys.length) { terminate(false, '等时圈几何生成失败，请稍后重试'); return; }
        /* 几何已成：对着大洞问导航，把缺失线路补进本圈。补到线就重跑第二遍；复查后
         * 洞变小或裂成多个小洞时，用新洞的内点再问一轮（见 selectHoleCandidates）。
         * 轮次与总探测数双重封顶：模型来回抖动也不会无限复查。探测点先登记再请求，
         * 取消/失败不会在下一轮重复同一个洞。 */
        if (holeRound < TP_HOLE_MAX_ROUNDS && holeProbes.length < TP_MAX_HOLE_PROBES) {
            var holes = collectHoles(polys);
            var cand = selectHoleCandidates(holes);
            if (cand.length) {
                holeRound++;
                probeGeometryHoles(cand, function (changed) {
                    if (aborted()) return;
                    if (changed) {
                        holeRerun = true;
                        finishPass();
                    } else {
                        finish();
                    }
                });
                return;
            }
        }
        // 按线路名计数（一条线的上下行是两个变体，别重复计）
        var routeCount = 0;
        Object.keys(routes).forEach(function (q) { if (routes[q].length) routeCount++; });
        var failedQueries = 0;
        Object.keys(queryState).forEach(function (q) { if (queryState[q] === 'failed') failedQueries++; });
        // 没查过线路表、且只挂了一条线路的站：这些站可能还有别的线路没被发现（换乘缺失的口径说明）
        var blind = [];
        stList.forEach(function (s) {
            if (s.areaTried || s.lines > 1) return;
            blind.push(s.name);
        });
        stList.sort(function (x, y) { return x.arrival - y.arrival; });
        // 近失站诊断：圈外但很接近的站，记录模型估值/导航值/系数，用来区分「真到不了」
        // 与「被全局偏差系数误伤」（例如 18 号线御桥这类应当可达的站）
        var rejected = [];
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!kindAllowed(n.kind) || !isFinite(n.best)) return;
            var trusted = navTrusted(n);
            var arr = arrivalOf(n);
            if (!isFinite(arr) || arr <= targetSec + TP_TARGET_GRACE_SEC || arr > targetSec * 1.4) return;
            rejected.push({
                name: n.name,
                model: Math.round(n.best / 60),
                nav: isFinite(n.navSec) ? Math.round(navArriveSec(n) / 60) : null,
                verified: trusted ? 1 : 0,
                final: Math.round(arr / 60)
            });
        });
        rejected.sort(function (a, b) { return a.final - b.final; });
        debugInfo({
            bias: round3(navBias), routes: routeCount, failedQueries: failedQueries,
            rejected: rejected.slice(0, 24),
            areaLeft: areaCap - areaUsed, blindCount: blind.length, blindSample: blind.slice(0, 8),
            loadedLines: Object.keys(routes),
            stations: stList.map(function (s) {
                return {
                    name: s.name, kind: s.kind, min: Math.round(s.arrival / 60),
                    r: Math.round(s.radius), ln: s.lines, nav: s.nav ? 1 : 0,
                    lng: Math.round(s.lng * 1e5) / 1e5, lat: Math.round(s.lat * 1e5) / 1e5,
                    via: s.via || '', lc: s.lineCount || 0, sure: s.sure ? 1 : 0,
                    mid: isFinite(s.navMid) ? Math.round(s.navMid / 60) : null
                };
            })
        });
        tpPersistSpeeds();
        tpSpeedEndCircle();
        finished = true;
        onDone(polys, false, null, {
            lines: routeCount, stations: stList.length, calls: calls, nav: navCalls,
            // 几何输入：到站表 + 起点/目标秒/配速/下车步行上限，随几何一起进缓存（不额外请求）
            arrivals: arrivals, walkMs: walkMs,
            origin: origin, targetSec: targetSec, stationRadius: stationRadius
        });
    }

    /* 本页带来多少条「没见过」的线路名 / 站名。公交线路在市区高度重叠，一页 50 条里
     * 可能全是同几条线的不同站点；这种页翻下去只是重复站点，不值得再花一次搜索配额。
     * 但必须「线路和站名都没有新增」才敢停——只按线路判断会漏掉「某条已知线路在远端
     * 还有新站点」的情况（新站点可能带出别的换乘线）。 */
    function noteNearLines(list) {
        var fresh = 0;
        (list || []).forEach(function (p) {
            poiLineNames(p).forEach(function (ln) {
                var k = String(ln).replace(/\s+/g, '');
                if (!k || nearLineSeen[k]) return;
                nearLineSeen[k] = 1;
                fresh++;
            });
        });
        return fresh;
    }
    function noteNearStations(list, type) {
        var fresh = 0;
        var kind = type === '150700' ? 'bus' : 'metro';
        (list || []).forEach(function (p) {
            var nm = String((p && p.name) || '').replace(/\s+/g, '');
            if (!nm) return;
            // 按「站名组」去重：children 没生效时，同一站的多个出入口不应各算一个新站
            var k = stationGroupKey(kind, nm);
            if (nearStationSeen[k]) return;
            nearStationSeen[k] = 1;
            fresh++;
        });
        return fresh;
    }

    // 先地铁后公交，逐页取；任一查询失败也继续下一个，避免一处失败整圈作废
    function fetchNear(qi, page) {
        if (qi >= nearQueries.length) { startExpansion(); return; }
        var q = nearQueries[qi];
        calls++;
        nearPages++;
        nearStats.fetch++;
        var ps = new AMap.PlaceSearch({
            type: q.type, pageSize: TP_AREA_PAGE, pageIndex: page, extensions: 'all'
        });
        amapRequest('附近站点', {
            run: function (cb) { ps.searchNearBy(q.keyword || '', origin, nearRadius, cb); },
            isSuccess: function (s, r) { return s === 'complete' && !!(r && r.poiList && r.poiList.pois); },
            onDone: function (st, result) {
                if (aborted()) { terminate(true); return; }
                var list = st === 'success' ? ((result.poiList && result.poiList.pois) || []) : [];
                if (st === 'success') nearOk++;
                nearPois = nearPois.concat(list);
                nearStats.pois += list.length;
                if (list.length >= TP_AREA_PAGE) nearStats.fullPages++;
                var fresh = st === 'success' ? noteNearLines(list) : 0;
                var freshSt = st === 'success' ? noteNearStations(list, q.type) : 0;
                nearStats.newStations += freshSt;
                /* 翻页判据：满页（还有更多）且未到上限；公交再要求本页确实带出新线路或
                 * 新站名（两者都没有说明这页纯属重复）。地铁站固定单页——步行半径内的
                 * 父站一次基本取全，多翻只会重复同一批站。 */
                var more = list.length >= TP_AREA_PAGE && page < q.pages &&
                    (q.type === '150700' ? (fresh > 0 || freshSt > 0) : false);
                if (more) { fetchNear(qi, page + 1); return; }
                fetchNear(qi + 1, 1);
            }
        });
    }

    /* 起点步行可达的站入队；复核后的第二遍松弛也复用它（那时堆和 best 已被清空） */
    function seedNodes() {
        var seeded = 0;
        Object.keys(nodes).forEach(function (k) {
            var n = nodes[k];
            if (!kindAllowed(n.kind)) return;
            var ws = tpWalkSec(tpDist(origin, [n.lng, n.lat]), walkMs) *
                (navPass >= 2 ? biasFor(n.kind) : timeScale);
            if (ws > horizonSec) return;
            seeded++;
            touch(n.key, ws, '', 0, true, 0);
        });
        return seeded;
    }

    function startExpansion() {
        areaUsed++;
        // 只认作「已覆盖」内圈：外圈受单页 50 条 POI 限制，可能漏站
        areaCenters.push({ lng: origin[0], lat: origin[1], r: Math.round(nearRadius * 0.7) });
        resolveCityFromPois(nearPois);
        absorbPois(nearPois);
        /* 起点附近地铁站稀疏时，2000m 的常规半径可能只覆盖一两个站；
         * 这时放大到 3000m，让一次区域检索能带回更多独立站点。密集区维持 2000m，
         * 避免把大量远端站点和线路拉进图里。 */
        areaRadius = TP_AREA_RADIUS;
        if (want !== 'BUS') {
            var metroCount = 0;
            Object.keys(nodes).forEach(function (k) {
                if (nodes[k].kind === 'metro') metroCount++;
            });
            if (metroCount < TP_AREA_SPARSE_STATIONS) areaRadius = TP_AREA_RADIUS_SPARSE;
        }
        var seeded = seedNodes();
        if (!seeded) {
            terminate(false, nearPois.length
                ? ('步行 ' + minutes + ' 分钟内未找到公交/地铁站点')
                : (nearOk ? '起点附近没有公交/地铁站点，请加大时长或改用高德到达圈'
                    : '附近站点检索失败（配额或网络原因），请稍后重试'));
            return;
        }
        // 线路查询按城市检索，缺城市宁可早失败，也别拿错城市的同名线路算出假圈
        if (!searchCity) { terminate(false, '无法确定起点城市，请改用高德到达圈数据源'); return; }
        step();
    }

    if (!AMap.LineSearch || !AMap.PlaceSearch) { terminate(false, '高德线路/站点检索组件未加载，请刷新页面'); return; }
    fetchNear(0, 1);
}
