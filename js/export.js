/* ============ 导出 ============ */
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
                area_m2: Math.round(c.areaM2 != null ? c.areaM2 : circleAreaM2(c)),
                center: comp ? [comp.lnglat.lng, comp.lnglat.lat] : null,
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
    var header = ['名称', '地址', '来源', '圈内标签'];
    comps.forEach(function (c) { header.push(c.name + '公交分钟', c.name + '换乘'); });
    var first = firstCompany();
    header.push('直线距首起点(km)', '骑行分钟', '步行分钟', '最近地铁站', '距地铁(m)', '经度', '纬度');
    var rows = [header];
    list.forEach(function (item) {
        var p = item.poi;
        var tags = Array.from(item.circleIds).map(function (cid) {
            var c = circles.find(function (x) { return x.id === cid; });
            return c ? c.label : '';
        }).filter(Boolean).join('|') || '圈外';
        var sub = item.data.subway || {};
        var row = [p.name, p.address || '', item.source === 'import' ? '导入' : 'POI', tags];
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
        return r.map(function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; }).join(',');
    }).join('\r\n');
    downloadFile(csv, '候选地点通勤结果.csv', 'text/csv');
    toast('已导出 CSV（' + list.length + ' 条）');
}

function downloadFile(content, filename, mime) {
    var blob = new Blob([content], { type: (mime || 'text/plain') + ';charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
}

/* ============ 方案保存 / 恢复（N起点，兼容老A/B格式） ============ */
/* v4：相对 v3 增加每圈 dataMode（公交/地铁旧到达圈 vs 高精度实时换乘）——
 * dataMode 参与圈签名（circleSig），缺失会导致恢复/导入时几何缓存 miss、白耗配额重查 */
function buildState() {
    return {
        v: 4,
        companySeq: companySeq,
        circleSeq: circleSeq,
        intersectOnly: intersectOnly,
        diffOnly: diffOnly,
        walkSpeed: currentWalkSpeed(),
        rideSpeed: currentRideSpeed(),
        companies: companyList().map(function (c) {
            return { id: c.id, seq: c.seq, name: c.name, lng: c.lnglat.lng, lat: c.lnglat.lat, city: c.city || '' };
        }),
        circles: circles.map(function (c) {
            return {
                id: c.id, companyId: c.companyId, mode: c.mode, minutes: c.minutes,
                color: c.color, visible: c.visible, precise: !!c.precise,
                dataMode: c.dataMode || '', geomSig: c.geomSig || '', stationWalkMax: c.stationWalkMax || 0,
                departBucket: c.departBucket || '', departPin: c.departPin || ''
            };
        })
    };
}

var stateSaveWarned = false;
function saveState() {
    try {
        localStorage.setItem('house_tool_state', JSON.stringify(buildState()));
    } catch (e) {
        // 存档失败不能静默：本地缓存已满时用户以为自动保存了，刷新后方案全丢
        if (!stateSaveWarned) {
            stateSaveWarned = true;
            toast('本地存档写入失败（浏览器存储可能已满），请点「导出方案包」留档', 6000);
        }
    }
}

/* 逆地理成功后只回写存档中同坐标起点的 city 字段：下次恢复即可跳过重复逆地理请求。
 * 不动圈数据，避免恢复过程中（未命中缓存的圈还在 400ms 排队）整体 saveState 把圈丢掉。 */
function persistCompanyCity(item) {
    try {
        var raw = localStorage.getItem('house_tool_state');
        if (!raw) return;
        var state = JSON.parse(raw);
        if (!Array.isArray(state.companies)) return;
        var key = coordKey(item.lnglat);
        var changed = false;
        state.companies.forEach(function (c) {
            if (!c || c.city) return;
            var ck = Number(c.lng).toFixed(5) + ',' + Number(c.lat).toFixed(5);
            if (ck === key) { c.city = item.city; changed = true; }
        });
        if (changed) localStorage.setItem('house_tool_state', JSON.stringify(state));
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
    var res = { addedCompanies: 0, addedCircles: 0, skipped: 0, queued: 0, hit: 0 };
    if (!state || typeof state !== 'object') return res;
    // 交集/差集开关先恢复：圈是异步加载的，每个圈加载完 afterCirclesChanged 都会重算
    if (state.intersectOnly !== undefined) {
        intersectOnly = !!state.intersectOnly;
        document.getElementById('onlyIntersect').checked = intersectOnly;
    }
    if (state.diffOnly !== undefined) {
        diffOnly = !!state.diffOnly;
        document.getElementById('onlyDiff').checked = diffOnly;
    }
    // 方案包导入（merge）时速度随包走：circleSig 含速度，先落全局配速变量，
    // 回放圈的签名才与包内嵌的几何缓存一致（零配额恢复）。
    // 本机恢复（!merge）则不应用存档速度——配速的唯一来源是 config.yaml，
    // 避免旧 localStorage 存档静默盖过开发者配置。
    if (merge) {
        if (state.walkSpeed) applySpeedConfig(state.walkSpeed, null);
        if (state.rideSpeed) applySpeedConfig(null, state.rideSpeed);
    }

    // 迁移老格式 {companies:{A:{...},B:{...}}, circles:[{companyId,mode,minutes}]}（仅本机恢复可达）
    if (!state.v) {
        var idMap0 = {};
        ['A', 'B'].forEach(function (s) {
            var oc = state.companies && state.companies[s];
            if (oc) {
                // 存量“地图选点 …”名含经纬度，迁移为 起点N
                var nm1 = isLegacyMapClickName(oc.name) ? nextDefaultOriginName() : oc.name;
                var added0 = addCompany(new AMap.LngLat(oc.lng, oc.lat), nm1, true);
                idMap0[s] = added0.id;
            }
        });
        (state.circles || []).forEach(function (c, i) {
            var nid = idMap0[c.companyId] || c.companyId;
            // 与 v4 恢复口径一致：老格式没有 geomSig，必然 miss，同样不自动查 API
            res.queued++;
            setTimeout(function () {
                addCircleFrom(nid, c.mode, c.minutes, true, { deferCompute: true });
            }, 400 * (i + 1));
        });
        renderCompanySelects();
        return res;
    }

    // 起点：merge 时按坐标（5 位小数）匹配已有起点并复用其 id，否则新建并建立 包内id→新id 映射
    var idMap = {}, lastAdded = null;
    (state.companies || []).forEach(function (c) {
        if (!c || !isFinite(c.lng) || !isFinite(c.lat) || Math.abs(c.lat) > 90 || Math.abs(c.lng) > 180) {
            res.skipped++;
            return;
        }
        if (merge) {
            var exist = null, key = c.lng.toFixed(5) + ',' + c.lat.toFixed(5);
            Object.keys(companies).forEach(function (k) {
                if (!exist && coordKey(companies[k].lnglat) === key) exist = companies[k];
            });
            if (exist) { idMap[c.id] = exist.id; return; }
        }
        var nm = isLegacyMapClickName(c.name) ? nextDefaultOriginName() : (c.name || nextDefaultOriginName());
        // 恢复/导入的起点城市已随状态保存：不逐点居中、不重复请求逆地理
        var added = addCompany(new AMap.LngLat(c.lng, c.lat), nm, true, null, { noCenter: true, city: c.city });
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
            var sk0 = sigIsStale(c.geomSig) ? '' : (c.geomSig || '');
            existingSigs[sk0 || circleSig(c.companyId, c.mode, c.minutes, !!c.precise, c.dataMode,
                tpDepartTag(c.departBucket, c.departPin), c.stationWalkMax)] = true;
        });
    }
    var savedCircles = state.circles || [];
    var pending = 0;
    var batchOverlays = null, batchCount = 0;
    savedCircles.forEach(function (c) {
        if (!c) return;
        var cid = idMap[c.companyId];
        if (!cid) { res.skipped++; return; }   // 起点缺失（包内脏数据）
        var preciseFlag = (c.precise !== undefined) ? !!c.precise : false;
        var dataMode = (c.dataMode === 'precise') ? 'precise' : 'legacy';
        // 优先用圈保存时的签名：几何就是以它为键存进缓存的。若改用当前参数重算签名，
        // 代码指纹/速度一变就会 miss，把明明已缓存的圈排队重算一次（白耗配额）。
        // 旧存档没有 geomSig 才退回当前签名（一次性 miss，重建后会写入 state）。
        var sig = sigIsStale(c.geomSig) ? '' : (c.geomSig || '');
        sig = sig || circleSig(cid, c.mode, c.minutes, preciseFlag, dataMode,
            tpDepartTag(c.departBucket, c.departPin), c.stationWalkMax);
        if (merge) {
            if (existingSigs[sig]) { res.skipped++; return; }
            existingSigs[sig] = true;
        }
        var opts = { color: c.color, dataMode: dataMode, geomSig: sig, departBucket: c.departBucket || '', departPin: c.departPin || '' };
        if (c.stationWalkMax) opts.stationWalkMax = c.stationWalkMax;
        if (c.precise !== undefined) opts.precise = !!c.precise;   // v2 及更早无此字段 → 沿用勾选框
        if (typeof LZString !== 'undefined' && geomCache[sig] && geomCache[sig].g) {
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
                if (c.visible === false || c.useIntersect === false) nc0.visible = false;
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
            // 兼容旧版：visible=false 或 useIntersect=false 都视为未勾选
            if (c.visible === false || c.useIntersect === false) nc1.visible = false;
        }
    });
    if (batchCount || pending) {
        if (batchOverlays && batchOverlays.length) {
            try { map.setFitView(batchOverlays, false, fitAvoid()); } catch (e) { /* ignore */ }
        }
        afterCirclesChanged(false);   // refreshRegions/applyAllVisibility 内部已做，仅算这一次
    }
    res.queued = pending;
    if (!merge) circleSeq = Math.max(circleSeq, state.circleSeq || 0);
    renderCompanySelects();
    return res;
}

function restoreState() {
    var raw = localStorage.getItem('house_tool_state');
    if (!raw) {
        // 默认起点：东方明珠广播电视塔
        addCompany(new AMap.LngLat(121.4997, 31.2397), '东方明珠广播电视塔', true);
        renderCompanySelects(); renderChips(); return;
    }
    try {
        var state = JSON.parse(raw);
        var circlesN = (state.circles || []).length;
        var res = applyState(state, false);
        // 排查「每次刷新都要重算」：命中/缺失各几个、压缩库是否加载、缓存里有多少条目
        window.__restoreDebug = {
            circles: circlesN, hit: res.hit, miss: res.queued,
            geomEntries: Object.keys(geomCache).length,
            lzString: (typeof LZString !== 'undefined')
        };
        if (circlesN) {
            var msg = '已恢复上次的起点位置与等时圈';
            if (res.queued) {
                msg = '已恢复 ' + res.addedCircles + ' 个等时圈，其中 ' + res.queued +
                    ' 个没有可复用的本地几何，已标「待计算」：勾选后点「刷新选中圈」才会重算（刷新页面不再自动耗配额）';
                // 压缩库没加载时几何永远读不出来，用户只会看到「每次都得重算」，这里点明原因
                if (typeof LZString === 'undefined') msg += '。lz-string 未加载，几何缓存整体不可用';
            }
            // 恢复过程本身不再发请求，提示无需等待
            setTimeout(function () { toast(msg, res.queued ? 9000 : 3000); }, 600);
        }
    } catch (e) { renderCompanySelects(); /* ignore */ }
}

/* ============ 方案包导出 / 导入（纯文本 + lz-string URL 安全压缩） ============
 * 包格式：
 *   # 说明行（导入时剥掉，顺带抵抗聊天工具按宽度自动换行）
 *   CTP1:<LZString.compressToEncodedURIComponent(JSON)>
 * JSON = buildState()（v3） + geom（圈几何缓存原样内嵌，跨设备导入零配额秒恢复）。
 * lz-string 不可用时降级输出裸 JSON；导入端相应「先试解压、失败直接 JSON.parse」。 */

function pad2(n) { return (n < 10 ? '0' : '') + n; }

/* 收集方案内各圈几何：查找与导出键都用圈保存时的签名（几何实际存储键）。
 * 导入端 applyState 同样以 c.geomSig 查缓存，两端统一，跨设备导入直接命中、不重算。 */
function collectGeomForExport(state) {
    var out = {};
    (state.circles || []).forEach(function (c) {
        if (!companies[c.companyId]) return;
        var k0 = sigIsStale(c.geomSig) ? '' : (c.geomSig || '');
        var storedKey = k0 || circleSig(c.companyId, c.mode, c.minutes, !!c.precise, c.dataMode,
            tpDepartTag(c.departBucket, c.departPin), c.stationWalkMax);
        var e = geomCache[storedKey];
        if (!e || !e.g) return;
        out[storedKey] = { t: e.t, g: e.g };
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
        : json;   // lz-string CDN 不可用时降级为裸 JSON（仍是纯文本）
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

/* 解析方案包文本：剥 # 说明行/空行 → 拼回单行 → 按前缀解压或裸 JSON 兜底；失败返回 null */
function parsePackage(raw) {
    var text = String(raw == null ? '' : raw).replace(/^\ufeff/, '').trim();
    if (!text) return null;
    var body = text.split(/\r?\n/).map(function (l) { return l.trim(); })
        .filter(function (l) { return l && l.charAt(0) !== '#'; }).join('');
    if (!body) return null;
    var json = body;
    if (body.indexOf('CTP1:') === 0) {
        if (typeof LZString === 'undefined') return null;
        // 载荷为纯 ASCII 字母表，剥掉一切空白（抵抗聊天工具换行/加空格）
        var b64 = body.slice(5).replace(/\s+/g, '');
        try { json = LZString.decompressFromEncodedURIComponent(b64); } catch (e) { json = null; }
        if (!json) return null;
    }
    try {
        var o = JSON.parse(json);
        if (!o || typeof o !== 'object') return null;
        if (!Array.isArray(o.companies) || !Array.isArray(o.circles)) return null;
        return o;
    } catch (e) { return null; }
}

/* 方案包几何并入本地圈缓存：条目已是压缩串原样收编，沿用 TTL/LRU 上限 */
function mergeGeomCache(geomMap) {
    if (!geomMap || typeof geomMap !== 'object') return 0;
    var added = 0, now = Date.now();
    Object.keys(geomMap).forEach(function (k) {
        var e = geomMap[k];
        if (!e || !e.g || !e.t || (now - e.t) > GEOM_CACHE_TTL) return;
        if (geomCache[k]) return;                 // 本地已有则保留本地版本
        geomCache[k] = { t: now, g: e.g };        // 存入时间以本次导入为准
        added++;
    });
    if (!added) return 0;
    var keys = Object.keys(geomCache).sort(function (a, b) { return geomCache[a].t - geomCache[b].t; });
    while (keys.length > GEOM_CACHE_MAX) { delete geomCache[keys.shift()]; }
    persistGeomCache();
    return added;
}

function showPkgModal() {
    if (searchRunning || batchRunning) { toast('有任务正在进行，请稍候'); return; }
    document.getElementById('pkgText').value = '';
    document.getElementById('pkgFile').value = '';
    document.getElementById('pkgModal').classList.add('show');
    setTimeout(function () { document.getElementById('pkgText').focus(); }, 0);
}
function hidePkgModal() {
    document.getElementById('pkgModal').classList.remove('show');
}

function onImportPackage() {
    if (searchRunning || batchRunning || circlePending > 0) { toast('有任务正在进行，请稍候'); return; }
    var state = parsePackage(document.getElementById('pkgText').value);
    if (!state) {
        toast('方案包解析失败：请确认文本完整（应为 CTP1: 开头的一行，或裸 JSON）', 4500);
        return;
    }
    hidePkgModal();
    var geomN = mergeGeomCache(state.geom);
    var res = applyState(state, true);
    setTimeout(function () {
        saveState();
        var msg = '导入完成：起点 +' + res.addedCompanies + '，等时圈 +' + res.addedCircles +
            '，跳过重复 ' + res.skipped + (geomN ? '，并入圈几何 ' + geomN + ' 条' : '');
        if (res.queued) msg += '；' + res.queued + ' 个圈没有内置几何，已标「待计算」（点「刷新选中圈」重算）';
        toast(msg, res.queued ? 8000 : 4500);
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
