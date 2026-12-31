/* ============ 导出 ============ */
/* 圈口径摘要：写入 GeoJSON/CSV，导出文件单独打开也能看出数据源、出发时段与步行上限 */
function circleSpecText(c) {
    var source = c.dataMode === 'precise' ? '实时线网'
        : ((c.mode === 'walk' || c.mode === 'ride') ? (c.approx ? '近似' : '精确')
            : (String(c.mode || '').indexOf('mapbox-') === 0 ? 'Mapbox 等时圈' : '高德到达圈'));
    // 导出给外部看：写中文口径而不是内部时段键（wd-am 等）
    var depart = c.departPin ? ((tpDepartLabel(c.departBucket) || '') + ' ' + c.departPin).trim()
        : (tpDepartLabel(c.departBucket) || '现在出发');
    var walk = c.stationWalkMax ? (c.stationWalkMax + 'm') : '默认';
    var dir = c.reverse ? '反向（到达该点）' : '出发';
    return source + '；' + dir + ' ' + depart + '；下车后步行≤' + walk;
}

function exportGeoJSON() {
    var sels = circles.filter(function (c) { return c.visible !== false; });
    if (!sels.length) { toast('没有选中的等时圈（请先勾选）'); return; }
    // 待计算圈 polygons 为空，导出会得到空几何；跳过并明确告知，避免用户以为已留档
    var ready = sels.filter(function (c) { return c.polygons && c.polygons.length; });
    var pending = sels.length - ready.length;
    if (!ready.length) {
        toast(pending ? '选中的圈都在待计算，暂无可导出的几何' : '没有可导出的等时圈');
        return;
    }
    var toWGS = document.getElementById('coord').value === 'WGS84';
    var features = ready.map(function (c) {
        var comp = companies[c.companyId];
        var polys = c.polygons.map(function (rings) {
            return rings.map(function (ring) {
                return ring.map(function (pt) { return toWGS ? gcj02towgs84(pt[0], pt[1]) : [pt[0], pt[1]]; });
            });
        });
        return {
            type: 'Feature',
            properties: {
                company: c.companyId,
                mode: c.mode, minutes: c.minutes, approx: c.approx,
                data_mode: c.dataMode || '', depart_bucket: c.departBucket || '',
                depart_pin: c.departPin || '', station_walk_max_m: c.stationWalkMax || 0,
                reverse: !!c.reverse,
                created_at: c.createdAt || 0, spec: circleSpecText(c),
                area_m2: Math.round(c.areaM2 != null ? c.areaM2 : circleAreaM2(c)),
                center: comp ? (toWGS ? gcj02towgs84(comp.lnglat.lng, comp.lnglat.lat)
                    : [comp.lnglat.lng, comp.lnglat.lat]) : null,
                center_name: comp ? comp.name : null
            },
            geometry: { type: 'MultiPolygon', coordinates: polys }
        };
    });
    downloadFile(JSON.stringify({ type: 'FeatureCollection', features: features }), '通勤等时圈.geojson', 'application/geo+json');
    toast('已导出 GeoJSON（' + features.length + ' 个圈' +
        (pending ? '，跳过 ' + pending + ' 个待计算圈' : '') + '）');
}

function exportCSV() {
    // 导出当前列表所见（交集过滤 + 最长通勤筛选 + 排序），所见即所得
    var list = visiblePoiList();
    if (!list.length) { toast(Object.keys(communities).length ? '当前筛选下没有可导出的结果' : '没有可导出的结果'); return; }
    var comps = companyList();
    var header = ['名称', '地址', '来源', '圈内标签', '圈口径'];
    comps.forEach(function (c) { header.push(c.name + '公交分钟', c.name + '换乘'); });
    var first = firstCompany();
    header.push('直线距首起点(km)', '骑行分钟', '步行分钟', '最近地铁站', '距地铁(m)', '经度', '纬度');
    var rows = [header];
    list.forEach(function (item) {
        var p = item.poi;
        var inCircles = Array.from(item.circleIds).map(function (cid) {
            return circles.find(function (x) { return x.id === cid; });
        }).filter(Boolean);
        var tags = inCircles.map(function (c) { return c.label; }).join('|') || '圈外';
        var specs = inCircles.map(function (c) { return c.label + '（' + circleSpecText(c) + '）'; }).join('|');
        var sub = item.data.subway || {};
        var row = [p.name, p.address || '', item.source === 'import' ? '导入' : 'POI', tags, specs];
        comps.forEach(function (c) {
            var d = item.data[c.id] || {};
            row.push(d.mins != null ? d.mins : '', d.transfers != null ? d.transfers : '');
        });
        row.push(
            first ? (AMap.GeometryUtil.distance(p.location, first.lnglat) / 1000).toFixed(2) : '',
            item.data.ride != null ? item.data.ride : '', item.data.walk != null ? item.data.walk : '',
            sub.name || '', sub.dist != null ? sub.dist : '',
            p.location.lng, p.location.lat
        );
        rows.push(row);
    });
    var csv = '\ufeff' + rows.map(function (r) {
        return r.map(function (v) {
            var s = String(v == null ? '' : v);
            // Excel/WPS 会把 = + - @ 等开头的文本当公式执行；数值列（含负经纬度）保持原样
            if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
            return '"' + s.replace(/"/g, '""') + '"';
        }).join(',');
    }).join('\r\n');
    downloadFile(csv, '候选地点通勤结果.csv', 'text/csv');
    toast('已导出 CSV（' + list.length + ' 条）');
}

function downloadFile(content, filename, mime) {
    var blob = new Blob([content], { type: (mime || 'text/plain') + ';charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    // 立刻 revoke 会让部分浏览器取消尚未开始的下载；留到下一轮事件循环再释放
    setTimeout(function () { URL.revokeObjectURL(url); document.body.removeChild(a); }, 1000);
}

/* ============ 方案保存 / 恢复（N起点） ============ */
/* v4 结构：起点数组 + 圈数组，每圈带 dataMode/geomSig/出发时段/创建时间；
 * 恢复与导入只认这一版，避免旧格式重算签名把内置几何白白作废 */
function buildState() {
    return {
        v: 4,
        companySeq: companySeq,
        circleSeq: circleSeq,
        intersectOnly: intersectOnly,
        diffOnly: diffOnly,
        diffCoreOnly: diffCoreOnly,
        walkSpeed: currentWalkSpeed(),
        rideSpeed: currentRideSpeed(),
        companies: companyList().map(function (c) {
            return { id: c.id, seq: c.seq, name: c.name, lng: c.lnglat.lng, lat: c.lnglat.lat, city: c.city || '' };
        }),
        circles: circles.map(function (c) {
            return {
                id: c.id, createdAt: c.createdAt || 0, companyId: c.companyId, mode: c.mode, minutes: c.minutes,
                color: c.color, visible: c.visible, precise: !!c.precise,
                dataMode: c.dataMode || '', geomSig: c.geomSig || '', stationWalkMax: c.stationWalkMax || 0,
                departBucket: c.departBucket || '', departPin: c.departPin || '',
                reverse: !!c.reverse, subStep: c.subStep || 0
            };
        })
    };
}

var stateSaveWarned = false;
function saveState() {
    // 存档失败不能静默：本地缓存已满时用户以为自动保存了，刷新后方案全丢
    if (!saveJson('house_tool_state', buildState()) && !stateSaveWarned) {
        stateSaveWarned = true;
        toast('本地存档写入失败（浏览器存储可能已满），请点「导出方案包」留档', 6000);
    }
}

/* 逆地理成功后只回写存档中同坐标起点的 city 字段：下次恢复即可跳过重复逆地理请求。
 * 不动圈数据，避免恢复过程中（未命中缓存的圈还在 400ms 排队）整体 saveState 把圈丢掉。 */
function persistCompanyCity(item) {
    try {
        var state = loadJson('house_tool_state', null);
        if (!state || !Array.isArray(state.companies)) return;
        var key = coordKey(item.lnglat);
        var changed = false;
        state.companies.forEach(function (c) {
            if (!c || c.city) return;
            var ck = Number(c.lng).toFixed(5) + ',' + Number(c.lat).toFixed(5);
            if (ck === key) { c.city = item.city; changed = true; }
        });
        if (changed) saveJson('house_tool_state', state);
    } catch (e) { /* ignore */ }
}

/* 应用一份方案状态。
 * merge=false：本机恢复（页面初始为空）——保留原序号/城市；
 * merge=true：方案包导入——追加语义：起点按坐标去重复用、圈按签名去重跳过、
 *             id 一律重新分配，避免与现有对象冲突。
 * 圈的回放分两路：几何缓存命中的当场同步装配（毫秒级，统一一次 fitView/refreshRegions）；
 * **未命中的不查 API**——只标「待计算」留在图上，用户点「刷新选中圈」才真正重算。
 * 一次刷新把所有圈重算一遍要几百次导航调用，而缓存写不进时每次刷新都会重演。
 * queued = 待计算的圈数。
 * 返回 {addedCompanies, addedCircles, skipped, queued} */
function applyState(state, merge) {
    // skipped 仍是总数；invalid/duplicate/noSig 用于区分「为什么没导入」，避免一律说成重复
    var res = { addedCompanies: 0, addedCircles: 0, skipped: 0, queued: 0, hit: 0,
        invalid: 0, duplicate: 0, noSig: 0 };
    // 只接受当前 v4 结构；老 A/B 格式与 v-less 包不再迁移，避免无签名圈悄悄排进异步队列
    if (!isUsableState(state)) return res;
    // 交集/差集开关先恢复：圈是异步加载的，每个圈加载完 afterCirclesChanged 都会重算
    var prevIntersect = intersectOnly, prevDiff = diffOnly, prevDiffCore = diffCoreOnly;
    if (state.intersectOnly !== undefined) {
        intersectOnly = !!state.intersectOnly;
        document.getElementById('onlyIntersect').checked = intersectOnly;
    }
    if (state.diffOnly !== undefined) {
        diffOnly = !!state.diffOnly;
        document.getElementById('onlyDiff').checked = diffOnly;
    }
    if (state.diffCoreOnly !== undefined) {
        diffCoreOnly = !!state.diffCoreOnly;
        document.getElementById('onlyDiffCore').checked = diffCoreOnly;
    }
    var switchesChanged = (intersectOnly !== prevIntersect) || (diffOnly !== prevDiff) ||
        (diffCoreOnly !== prevDiffCore);

    // 起点：merge 时按坐标（5 位小数）匹配已有起点并复用其 id，否则新建并建立 包内id→新id 映射
    var idMap = {}, lastAdded = null;
    (state.companies || []).forEach(function (c) {
        // 全局 isFinite 会放行数字字符串，后面 .toFixed 会抛错：先统一转成数字
        var lng = c ? Number(c.lng) : NaN, lat = c ? Number(c.lat) : NaN;
        if (!isFinite(lng) || !isFinite(lat) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
            res.skipped++; res.invalid++;
            return;
        }
        if (merge) {
            var exist = null, key = lng.toFixed(5) + ',' + lat.toFixed(5);
            Object.keys(companies).forEach(function (k) {
                if (!exist && coordKey(companies[k].lnglat) === key) exist = companies[k];
            });
            if (exist) { idMap[c.id] = exist.id; return; }
        }
        var nm = isLegacyMapClickName(c.name) ? nextDefaultOriginName() : (c.name || nextDefaultOriginName());
        // 恢复/导入的起点城市已随状态保存：不逐点居中、不重复请求逆地理
        var added = addCompany(new AMap.LngLat(lng, lat), nm, true, null, { noCenter: true, city: c.city });
        idMap[c.id] = added.id;
        lastAdded = added;
        res.addedCompanies++;
        if (!merge) {
            // 本机恢复保留原序号与城市名
            if (c.seq != null) companies[added.id].seq = c.seq;
            companies[added.id].city = c.city || '';
        }
    });
    // 批量恢复只在末尾摆一次镜头（旧行为是每个起点都 setZoomAndCenter，最后一个生效）
    if (lastAdded) map.setZoomAndCenter(13, lastAdded.lnglat);
    if (!merge) companySeq = Math.max(companySeq, state.companySeq || 0);

    // 圈：merge 时按签名去重（含包内自身重复），非 merge 直接全部回放
    var existingSigs = {};
    if (merge) {
        circles.forEach(function (c) {
            if (c.geomSig && !sigIsStale(c.geomSig)) {
                existingSigs[c.geomSig] = { circle: c, hasGeom: !!(c.polygons && c.polygons.length) };
            }
        });
    }
    var savedCircles = state.circles || [];
    var pending = 0;
    var batchOverlays = null, batchCount = 0;
    savedCircles.forEach(function (c) {
        if (!c) return;
        var cid = idMap[c.companyId];
        if (!cid || typeof c.mode !== 'string' || !c.mode || !isFinite(Number(c.minutes))) {
            res.skipped++; res.invalid++; return;   // 起点缺失/圈字段异常（包内脏数据）
        }
        var dataMode = (c.dataMode === 'precise') ? 'precise' : 'legacy';
        // 几何以圈保存时的签名为键；重算签名会跨版本 miss，反而把内置几何作废。
        // 无签名/已知坏签名的圈直接跳过，不再按当前参数生成「假命中」的待计算圈。
        var sig = sigIsStale(c.geomSig) ? '' : (c.geomSig || '');
        if (!sig) { res.skipped++; res.noSig++; return; }
        if (merge) {
            var ex = existingSigs[sig];
            if (ex && ex.hasGeom) { res.skipped++; res.duplicate++; return; }
            if (ex) {
                // 本地同签名圈还是「待计算」：包内几何已并入缓存时就地补齐，
                // 否则只保留本地那一个，避免重复排队
                // ex.circle 为空表示这条是包内自身的重复，没有本地圈可补
                var polys = ex.circle ? fetchGeom(sig) : null;
                if (polys && polys.length) {
                    ex.circle.polygons = polys;
                    polys.forEach(function (p) { addPolygonOverlay(ex.circle, p); });
                    // 包内圈可能带不同的子圈间隔；几何命中就只重画子圈，不再请求高德
                    ex.circle.subStep = clampSubStep(c.subStep, ex.circle.minutes);
                    var exExtra = fetchGeomExtras(sig);
                    if (exExtra) {
                        ex.circle._arrivals = exExtra.a;
                        ex.circle._walkMs = Number(exExtra.w) || 0;
                    }
                    renderSubRings(ex.circle);
                    refreshCircleLabel(ex.circle);
                    batchOverlays = ex.circle.overlays;
                    batchCount++;
                    res.hit++;
                }
                existingSigs[sig] = { circle: ex.circle, hasGeom: !!(polys && polys.length) };
                res.skipped++; res.duplicate++;
                return;
            }
            existingSigs[sig] = { circle: null, hasGeom: false };
        }
        var opts = { color: c.color, dataMode: dataMode, geomSig: sig, departBucket: c.departBucket || '', departPin: c.departPin || '', reverse: !!c.reverse, subStep: c.subStep || 0 };
        if (c.createdAt) opts.createdAt = c.createdAt;
        if (c.stationWalkMax) opts.stationWalkMax = c.stationWalkMax;
        if (c.precise !== undefined) opts.precise = !!c.precise;   // v2 及更早无此字段 → 沿用勾选框
        if (typeof LZString !== 'undefined' && geomEntryReady(geomCache[sig])) {
            // 缓存命中：本圈不发 API、纯本地解压装配，无需按 400ms 排队。
            // 全部静默装入后统一 fitView + refreshRegions 一次，省掉 N 次交集裁剪与 N 次镜头动画。
            opts.deferFit = true;
            opts.deferRefresh = true;
            var before0 = circles.length;
            res.hit++;
            addCircleFrom(cid, c.mode, c.minutes, true, opts);
            if (circles.length > before0) {
                res.addedCircles++;
                var nc0 = circles[circles.length - 1];
                if (c.visible === false) nc0.visible = false;
                batchOverlays = nc0.overlays;   // 与旧行为一致：镜头落在最后一个圈
                batchCount++;
            }
            return;
        }
        // 未缓存（或缓存失效）：**不自动查 API**，标「待计算」留在图上（见 addCircleFrom 的
        // deferCompute 分支）。一次刷新把所有圈重算一遍 = 几百次调用，且写不进缓存时每次
        // 刷新都会重演；改由用户勾选后点「刷新选中圈」显式触发。
        pending++;
        opts.deferCompute = true;
        opts.deferFit = true;
        opts.deferRefresh = true;
        var before1 = circles.length;
        addCircleFrom(cid, c.mode, c.minutes, true, opts);
        if (circles.length > before1) {
            res.addedCircles++;
            var nc1 = circles[circles.length - 1];
            if (c.visible === false) nc1.visible = false;
        }
    });
    // 即使全部圈重复被跳过，开关变化也要重算交集/差集，否则勾选与实际显示不一致
    if (batchCount || pending || switchesChanged) {
        if (batchOverlays && batchOverlays.length) {
            try { map.setFitView(batchOverlays, false, fitAvoid()); } catch (e) { /* ignore */ }
        }
        afterCirclesChanged(false);   // refreshRegions/applyAllVisibility 内部已做，仅算这一次
        // addCircleFrom 内部已渲染过列表，未勾选标记是在它返回后才改的，这里补一次重绘
        renderCircleList();
    }
    res.queued = pending;
    if (!merge) circleSeq = Math.max(circleSeq, state.circleSeq || 0);
    renderCompanySelects();
    return res;
}

function isUsableState(s) {
    return !!(s && typeof s === 'object' && s.v === 4 &&
        Array.isArray(s.companies) && Array.isArray(s.circles));
}
function parseLegacyState(raw) {
    if (!raw) return null;
    var s;
    try { s = JSON.parse(raw); } catch (e) {
        try { s = JSON.parse(LZString.decompressFromUTF16(raw)); } catch (e2) { return null; }
    }
    return isUsableState(s) ? s : null;
}

function restoreState() {
    var raw = safeLocalGet('house_tool_state');
    var backup = safeLocalGet('house_tool_state_corrupt');
    var state = loadJson('house_tool_state', null);
    var recovered = false, cleaned = false;
    if (!isUsableState(state)) {
        // 旧版裸 JSON 存档（或已备份的旧值）直接按当前格式写回，成功后清掉备份
        state = parseLegacyState(raw) || parseLegacyState(backup);
        if (state) {
            recovered = true;
            if (saveJson('house_tool_state', state)) {
                try { localStorage.removeItem('house_tool_state_corrupt'); cleaned = true; } catch (e) { /* ignore */ }
            }
        }
    }
    if (!state) {
        // 默认起点：东方明珠广播电视塔
        addCompany(new AMap.LngLat(121.4997, 31.2397), '东方明珠广播电视塔', true);
        renderCompanySelects(); renderChips(); return;
    }
    try {
        if (!isUsableState(state)) throw new Error('bad state');
        var circlesN = state.circles.length;
        var res = applyState(state, false);
        // 排查「每次刷新都要重算」：命中/缺失各几个、压缩库是否加载、缓存里有多少条目
        window.__restoreDebug = {
            circles: circlesN, hit: res.hit, miss: res.queued, recovered: recovered, cleaned: cleaned,
            geomEntries: Object.keys(geomCache).length,
            lzString: (typeof LZString !== 'undefined')
        };
        if (circlesN) {
            var msg = cleaned ? '已从旧存档自动恢复并清理备份；'
                : (recovered ? '已从旧存档自动恢复；' : '');
            if (res.queued) {
                msg += '已恢复 ' + res.addedCircles + ' 个等时圈，其中 ' + res.queued +
                    ' 个没有可复用的本地几何，已标「待计算」：勾选后点「刷新选中圈」才会重算（刷新页面不再自动耗配额）';
                // 压缩库没加载时几何永远读不出来，用户只会看到「每次都得重算」，这里点明原因
                if (typeof LZString === 'undefined') msg += '。lz-string 未加载，几何缓存整体不可用';
            } else {
                msg += '已恢复上次的起点位置与等时圈';
            }
            // 恢复过程本身不再发请求，提示无需等待
            setTimeout(function () { toast(msg, res.queued ? 9000 : 3000); }, 600);
        }
    } catch (e) {
        // 坏存档不能静默变成空方案，更不能让后续 saveState 把原值覆盖掉
        if (raw) { try { localStorage.setItem('house_tool_state_corrupt', raw); } catch (e2) { /* ignore */ } }
        if (!companyList().length) addCompany(new AMap.LngLat(121.4997, 31.2397), '东方明珠广播电视塔', true);
        renderCompanySelects(); renderChips();
        window.__restoreDebug = { error: 'bad state', geomEntries: Object.keys(geomCache).length,
            lzString: (typeof LZString !== 'undefined') };
        toast('本地存档损坏，已跳过并载入默认起点；原值备份在 house_tool_state_corrupt，可尝试导入方案包', 7000);
    }
}

/* ============ 方案包导出 / 导入（纯文本 + lz-string URL 安全压缩） ============
 * 包格式：
 *   # 说明行（导入时剥掉，顺带抵抗聊天工具按宽度自动换行）
 *   CTP1:<LZString.compressToEncodedURIComponent(JSON)>
 * JSON = buildState()（v4，含创建时间）+ geom（圈几何缓存原样内嵌，跨设备导入零配额秒恢复）。
 * 页面已本地加载 lz-string；仍保留裸 JSON 兜底，导入端先试解压、失败直接 JSON.parse。 */

function pad2(n) { return (n < 10 ? '0' : '') + n; }

/* 收集方案内各圈几何：查找与导出键都用圈保存时的签名（几何实际存储键）。
 * 导入端 applyState 同样以 c.geomSig 查缓存，两端统一，跨设备导入直接命中、不重算。 */
function collectGeomForExport(state) {
    var out = {};
    (state.circles || []).forEach(function (c) {
        if (!companies[c.companyId]) return;
        var storedKey = sigIsStale(c.geomSig) ? '' : (c.geomSig || '');
        if (!storedKey) return;
        var e = geomCache[storedKey];
        if (!geomEntryReady(e)) return;
        // g（多边形）与 x（实时圈的输入表）各带各的：v2 条目只有 x，旧条目两者都有
        out[storedKey] = { t: e.t };
        if (e.g) out[storedKey].g = e.g;
        if (e.x) out[storedKey].x = e.x;
    });
    return out;
}

function exportPackage() {
    if (searchRunning || batchRunning || circlePending > 0) { toast('有任务正在进行，请稍候'); return; }
    var state = buildState();
    if (!state.companies.length) { toast('请先添加起点位置'); return; }
    state.geom = collectGeomForExport(state);
    var json = JSON.stringify(state);
    var payload = (typeof LZString !== 'undefined')
        ? 'CTP1:' + LZString.compressToEncodedURIComponent(json)
        : json;   // 兜底：库未加载时降级为裸 JSON（仍是纯文本）
    var d = new Date();
    var stamp = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
        '-' + pad2(d.getHours()) + pad2(d.getMinutes());
    var head = '# github.com/Ignareo/CommuteTime 方案包 v1\n# 导出时间: ' + fmtTime(d.getTime()) +
        ' | 起点 ' + state.companies.length + ' | 等时圈 ' + state.circles.length +
        ' | 圈几何 ' + Object.keys(state.geom).length + ' 条（含步行/骑行速度与交集开关，不含密钥与候选点）\n';
    var text = head + payload + '\n';
    downloadFile(text, 'commute-plan-' + stamp + '.txt', 'text/plain');
    copyText(text, function (ok) {
        toast(ok ? '方案包已下载并复制到剪贴板，可直接粘贴给对方'
                 : '方案包已下载（复制到剪贴板失败，可打开文件手动复制）', 4000);
    });
}

/* 解析方案包文本：剥 # 说明行/空行 → 拼回单行 → 按前缀解压或裸 JSON 兜底；失败返回 null。
 * lastPackageError 供导入弹窗区分「文本坏了」与「版本不支持」，避免都提示重新复制。 */
var lastPackageError = '';
function parsePackage(raw) {
    lastPackageError = '';
    var text = String(raw == null ? '' : raw).replace(/^\ufeff/, '').trim();
    if (!text) { lastPackageError = '方案包文本为空'; return null; }
    var body = text.split(/\r?\n/).map(function (l) { return l.trim(); })
        .filter(function (l) { return l && l.charAt(0) !== '#'; }).join('');
    if (!body) { lastPackageError = '方案包只有说明行'; return null; }
    var json = body;
    if (body.indexOf('CTP1:') === 0) {
        if (typeof LZString === 'undefined') { lastPackageError = 'lz-string 未加载，无法解压方案包'; return null; }
        // 载荷为纯 ASCII 字母表，剥掉一切空白（抵抗聊天工具换行/加空格）
        var b64 = body.slice(5).replace(/\s+/g, '');
        try { json = LZString.decompressFromEncodedURIComponent(b64); } catch (e) { json = null; }
        if (!json) { lastPackageError = '方案包解压失败，请确认文本完整'; return null; }
    }
    try {
        var o = JSON.parse(json);
        if (!o || typeof o !== 'object') { lastPackageError = '方案包内容不是有效对象'; return null; }
        if (o.v !== 4) {
            lastPackageError = '方案包版本 ' + (o.v == null ? '未知' : ('v' + o.v)) + ' 不受支持，需要 v4';
            return null;
        }
        if (!Array.isArray(o.companies) || !Array.isArray(o.circles)) {
            lastPackageError = '方案包缺少起点或等时圈列表';
            return null;
        }
        return o;
    } catch (e) { lastPackageError = '方案包不是合法 JSON'; return null; }
}

/* 方案包几何并入本地圈缓存：条目已是压缩串原样收编，按 LRU 上限管理，不因存放时间过期 */
function mergeGeomCache(geomMap) {
    if (!geomMap || typeof geomMap !== 'object') return 0;
    var added = 0, now = Date.now();
    Object.keys(geomMap).forEach(function (k) {
        var e = geomMap[k];
        if (!e || !e.t || !geomEntryReady(e)) return;
        if (geomCache[k]) return;                 // 本地已有则保留本地版本
        geomCache[k] = { t: now };                // 存入时间以本次导入为准
        if (e.g) geomCache[k].g = e.g;
        if (e.x) geomCache[k].x = e.x;            // 实时圈输入表（v2）与子圈表随几何一起导入，无需重算
        added++;
    });
    if (!added) return 0;
    var keys = Object.keys(geomCache).sort(function (a, b) { return geomCache[a].t - geomCache[b].t; });
    while (keys.length > GEOM_CACHE_MAX) { delete geomCache[keys.shift()]; }
    persistGeomCache();
    return added;
}

/* 打开与导入共用同一套忙碌判定：别让用户先选完文件再在点导入时被拒 */
function packageBusy() {
    var importing = typeof importRunning !== 'undefined' && importRunning;
    return searchRunning || batchRunning || stationRunning || importing || circlePending > 0;
}

var pkgTrigger = null;
function showPkgModal() {
    if (packageBusy()) { toast('有任务正在进行，请稍候'); return; }
    pkgTrigger = document.activeElement;
    document.getElementById('pkgText').value = '';
    document.getElementById('pkgFile').value = '';
    document.getElementById('pkgModal').classList.add('show');
    setTimeout(function () { document.getElementById('pkgText').focus(); }, 0);
}
function hidePkgModal() {
    document.getElementById('pkgModal').classList.remove('show');
    if (pkgTrigger && pkgTrigger.focus) pkgTrigger.focus();
    pkgTrigger = null;
}

/* 弹窗级 Tab 循环 + 文档级 Esc：焦点移出弹窗后仍能关闭并回到触发按钮 */
bindModalKeys(document.getElementById('pkgModal'),
    '.modal-box textarea, .modal-box input, .modal-box button, .modal-box a[href]', hidePkgModal, true);

function onImportPackage() {
    if (packageBusy()) { toast('有任务正在进行，请稍候'); return; }
    var state = parsePackage(document.getElementById('pkgText').value);
    if (!state) {
        toast('方案包导入失败：' + (lastPackageError || '请确认文本完整'), 5000);
        return;
    }
    var geomN, res;
    try {
        geomN = mergeGeomCache(state.geom);
        res = applyState(state, true);
    } catch (e) {
        // 脏数据可能在部分应用后才抛错：保留弹窗让用户重试，并明确告知失败
        toast('方案包导入失败：数据字段异常', 5000);
        return;
    }
    hidePkgModal();
    setTimeout(function () {
        saveState();
        var reasons = [];
        if (res.duplicate) reasons.push('跳过重复 ' + res.duplicate);
        if (res.noSig) reasons.push('签名过期/缺失 ' + res.noSig);
        if (res.invalid) reasons.push('数据无效 ' + res.invalid);
        if (!reasons.length && res.skipped) reasons.push('跳过 ' + res.skipped);
        var msg = '导入完成：起点 +' + res.addedCompanies + '，等时圈 +' + res.addedCircles +
            (reasons.length ? '，' + reasons.join('，') : '') +
            (geomN ? '，并入圈几何 ' + geomN + ' 条' : '');
        if (res.queued) msg += '；' + res.queued + ' 个圈没有内置几何，已标「待计算」（点「刷新选中圈」重算）';
        toast(msg, res.queued ? 8000 : 5000);
    }, 700);
}

/* GCJ02/WGS84 互转：偏移量的算法相同，仅方向相反。
 * GCJ02 → WGS84 用于导出 WGS84 坐标；反向用于把 Mapbox 结果转回高德坐标系。 */
function gcjShift(lng, lat, sign) {
    var pi = 3.1415926535897932384626, ee = 0.00669342162296594323, a = 6378245.0;
    var dlat = transformlat(lng - 105.0, lat - 35.0);
    var dlng = transformlng(lng - 105.0, lat - 35.0);
    var radlat = lat / 180.0 * pi;
    var magic = 1 - ee * Math.sin(radlat) * Math.sin(radlat);
    var sqrtmagic = Math.sqrt(magic);
    dlat = (dlat * 180.0) / ((a * (1 - ee)) / (magic * sqrtmagic) * pi);
    dlng = (dlng * 180.0) / (a / sqrtmagic * Math.cos(radlat) * pi);
    return [lng + sign * dlng, lat + sign * dlat];
}
function gcj02towgs84(lng, lat) { return gcjShift(lng, lat, -1); }
function wgs84togcj02(lng, lat) { return gcjShift(lng, lat, 1); }
function transformlat(lng, lat) {
    var pi = 3.1415926535897932384626;
    var ret = -100.0 + 2.0 * lng + 3.0 * lat + 0.2 * lat * lat + 0.1 * lng * lat + 0.2 * Math.sqrt(Math.abs(lng));
    ret += (20.0 * Math.sin(6.0 * lng * pi) + 20.0 * Math.sin(2.0 * lng * pi)) * 2.0 / 3.0;
    ret += (20.0 * Math.sin(lat * pi) + 40.0 * Math.sin(lat / 3.0 * pi)) * 2.0 / 3.0;
    ret += (160.0 * Math.sin(lat / 12.0 * pi) + 320 * Math.sin(lat / 30.0 * pi)) * 2.0 / 3.0;
    return ret;
}
function transformlng(lng, lat) {
    var pi = 3.1415926535897932384626;
    var ret = 300.0 + lng + 2.0 * lat + 0.1 * lng * lng + 0.1 * lng * lat + 0.1 * Math.sqrt(Math.abs(lng));
    ret += (20.0 * Math.sin(6.0 * lng * pi) + 20.0 * Math.sin(2.0 * lng * pi)) * 2.0 / 3.0;
    ret += (20.0 * Math.sin(lng * pi) + 40.0 * Math.sin(lng / 3.0 * pi)) * 2.0 / 3.0;
    ret += (150.0 * Math.sin(lng / 12.0 * pi) + 300.0 * Math.sin(lng / 30.0 * pi)) * 2.0 / 3.0;
    return ret;
}
