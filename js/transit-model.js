/* ============ 高精度公交/地铁等时圈（实时线网 + 换乘松弛） ============
 * 旧 ArrivalRange 的线网数据更新滞后（实测上海 18 号线二期整段缺失），这里改用实时检索重建：
 *   ① 起点步行范围内的站点来自 PlaceSearch（150700 公交站 + 150500 地铁站），
 *      站点 POI 的 address 字段即途经线路名；
 *   ② 线路名 → LineSearch(extensions: all)：取站序与线路折线（高德只给一向，反向再补一条），
 *      按站间距与每站罚时折算区间用时；
 *   ③ 以到达时刻为优先级松弛：上车计候车，跨站换乘计步行 + 进出站，下车后按剩余时间步行；
 *      只有「站点线路表未知」时才补一次区域检索，调用次数由预算封顶；
 *   ④ 几何 = 起点步行盘 + 各可达站剩余步行盘 + 实际乘过的区段走廊，栅格化后合并。
 * 时间口径不再用全路网统一的均速：地铁 50km/h、公交 18km/h 运行速度只是**兜底先验**。
 * 实测逐线有效旅速差异极大（18 号线约 37km/h、11 号线约 43km/h、部分公交不到 6km/h，
 * 相差 3~7 倍），任取一个常数都会一半偏快一半偏慢，边界处动辄差掉一整站。所以速度改为
 * 「导航反算 + 导航复核」：
 *   ⑤ 逐线速度：AMap.Transfer 乘车段的 distance/time 反算该线速度，按城市|线路累积进
 *      house_tool_transit_line_speed，建图时优先用；没有样本才退回制式先验。
 *      **单靠一个含停站的均速不够**：同样 60km/h 的运行速度，1km 站间距的有效旅速约 33km/h，
 *      3km 站间距约 47km/h。市区出发的样本站距小、郊区出发的样本站距大，同一条线会学出两个
 *      不同的均速，于是市区→郊区偏慢（圈偏小）、郊区→市区偏快（圈偏大）。故把乘车时间拆成
 *      「区间里程 / 运行速度 + 每站停站/加减速罚时」：运行速度按线学习，罚时按制式取常数，
 *      建图时逐站累加。导航样本记录 Transfer 已返回的 via_num（途经站数），零额外请求。
 *   ⑥ 导航复核：模型跑完后，把所有「可能进圈」的站（估值 ≤ 软地平线）按估值从大到小交给
 *      导航核实——模型若系统性偏快，真实 80 分钟的站可能被估成 45 分钟，早先只查 ±22% 窄带
 *      根本碰不到这种站；先查最远的那批，才能抓住真正决定圈外沿的站点。导航时间覆盖该站，
 *      再把它们当 Dijkstra 锚点重跑一遍（第二遍只读内存线网，零 API）。
 *      候选先剪枝：路径速度已校准、且按偏差上限仍深在圈内的站不会改变边界，只留少量做
 *      校准样本（只补还没有单线样本的线路），其余名额全给「可能翻进/翻出」的站。
 *      最远一桶（模型已超目标 3% 以上）延后到主波结束再决定：校准后仍超时的直接跳过，
 *      模型偏悲观时才继续查，省下信息量最低的一批请求。
 *      导航方案里每个乘车段的下车站也顺带成为免费锚点（段用时累加即该站门到门上界），
 *      作为第二遍种子与站点到达上界，零额外请求。
 *   ⑦ 偏差系数：已复核站的「导航/模型」比值取 60% 分位，作为未复核站的时间修正；模型整体
 *      偏快时，没来得及复核的站也不会原样漏进圈。导航全失败时用固定安全余量兜底。
 *      近失补查按「最后乘坐线路」聚合：每条线只查 1~2 个代表站，其余站用该线的比值修正，
 *      避免同一条线几十个站各花一次请求。
 *   ⑧ 软地平线：模型记录到目标时长的 1.18 倍，否则略超时的站根本不留痕，无从复核。
 *   ⑨ 几何只画「起点步行盘 + 各可达车站的剩余步行盘」：人只能在车站下车，线路折线不能填充成
 *      走廊，否则整条地铁沿线都被算作可达。
 * 区间距离按 LineSearch 的线路折线累计（不是站点直线相连），避免弯折线路被低估里程。
 * 步行按 config.yaml 的 walk_speed 并计 TP_DETOUR 绕行系数。线网与常数都不随日期变化，
 * 故缓存签名用出发时段桶而非具体日期（学到的逐线速度另算指纹，见 tpSpeedSig）。
 * 时段桶见 tpDepartBucket：Transfer 有 leaveAt 可以钉住出发时刻，默认「现在出发」，
 * 也可由用户选固定时段（早高峰 08:00 等）；缓存/几何仍必须按时段隔离，
 * 否则早高峰算出的圈下午会被直接复用。 */
var TRANSIT_PRECISE_VER = 'tp6';
var TP_DETOUR = 1.3;                             // 步行绕行系数（直线 → 实际路径）
var TP_PLATFORM = 60;                            // 换乘进出站/站台步行（秒）
var TP_XFER_RADIUS = 600;                        // 站间步行换乘的最大直线距离（米）
/* 站点线路表区域检索：一次 PlaceSearch 最多回 pageSize 条 POI，而空关键字 + 150500 的
 * 结果里八成是「X号口」「出入口」。实测 JS API 的 children=1 并不会把出入口聚合掉，
 * 但 keyword 设为「地铁站」只返回父站（人民广场(地铁站) 等），每条结果都带完整线路表。
 * 半径按起点密度自适应：密集区 2000m，稀疏区 3000m；覆盖仍按实际最远距离计算。 */
var TP_AREA_RADIUS = 2000;                       // 站点线路表区域检索半径（密集区，米）
var TP_AREA_RADIUS_SPARSE = 3000;                // 起点附近地铁站稀疏时的检索半径（米）
var TP_AREA_SPARSE_STATIONS = 5;                 // 起点步行范围内唯一地铁站少于此数视为稀疏
var TP_METRO_KEYWORD = '地铁站';                  // 只召回父站，避开出入口 POI
var TP_AREA_DRY_STOP = 4;                        // 地铁圈连续多少次区域检索没带出新线路就停止补查（综合圈不提前停止）
var TP_AREA_PAGE = 50;                           // PlaceSearch 单页条数（JSAPI 2.0 支持 50）
var TP_AREA_COVER_MIN = 500;                     // 覆盖半径下限：返回 1~2 条时别几百米就重查一遍
var TP_AREA_COVER_PAD = 200;                     // 覆盖半径在实际最远站之外留的缓冲（米）
/* 非编号轨道线无法按编号枚举，站点地址也不一定覆盖（浦江线只在 8 号线终点沈杜公路
 * 换乘，区域检索未必撒到那里）。按城市列出已知专名线路，每圈补查一次；命中 30 天
 * 线路缓存后不耗额度。线路表有三层来源，后者覆盖前者的同名条目：
 *   1. 页面内置兜底（浦江线/市域机场线），special-lines.json 缺失时也能用；
 *   2. special-lines.json —— tools/fetch_metroman_lines.py 从 metroman.cn 抓取全国
 *      48 个城市页生成的专名线路（亦庄线/昌平线/S1线/有轨电车/APM/云巴/S 线…）；
 *   3. 用户在「补充线路」输入框里加的本机条目（localStorage），同名可覆盖查询名。
 * 名字与 LineSearch 请求串不一致的条目带 query（成都 S3资阳线 → 资阳线、
 * 温州/台州/贵阳 S1线 → S1、上海市域机场线 → 机场线）；缓存键与线路键仍用规范名。
 * 未开通的嘉闵线等不要提前收录——查不到会每圈白花一次请求。
 * 市域机场线（上海轨道交通市域线机场联络线）在站点地址与导航里写作「市域机场线」，
 * 但 LineSearch 只认短名「机场线」（用全名查返回 no_data），别名只替换实际请求串，
 * 站点 address 与导航里的「市域机场线」才能落到同一条线上。 */
var TP_NAMED_LINES = { '上海': ['浦江线', '市域机场线'] };
var TP_LINE_QUERY_ALIAS = { '市域机场线': '机场线', '机场联络线': '机场线' };

/* 名称归一的公共前缀：假值→空串、去所有空白。保留 0 被当作空串的旧口径。 */
function tpNoSpace(v) { return String(v || '').replace(/\s+/g, ''); }

/* 城市名归一：站点 POI 的 cityname 会带「市/特别行政区/自治州」，线路表按简称建键 */
function tpCityNorm(city) {
    return tpNoSpace(city)
        .replace(/(特别行政区|自治州|地区|市|盟|自治县|县)$/, '');
}
/* 专名线路名归一：只用于「站点地址 / 线路表 / 输入框」互认，不参与速度键，所以
 * 可以比 tpLineNorm 更宽松——去掉任意位置的「地铁/轨道交通」（佛山地铁2号线 ↔
 * 佛山2号线）、方向后缀（(莘庄--富锦路)）与分期段（(二期)），其余括号只当写法差异：
 * S3(资阳)线 ↔ S3资阳线、有轨电车蓉2号线(支线) ↔ …支线。
 * 环线运营名带「内圈/外圈」（松江有轨电车2号线内圈），并回主线避免重复加载。 */
function tpNameLoose(name) {
    return tpNoSpace(name)
        .replace(/地铁|轨道交通/g, '')
        .replace(/[（(][^（）()]*(?:--|—|～|~|至)[^（）()]*[）)]/g, '')
        .replace(/[（(](?:一期|二期|三期|四期|五期|[^（）()]*段)[）)]/g, '')
        .replace(/[（）()]/g, '')
        .replace(/(内圈|外圈)$/, '');
}
/* 去掉结尾的括号组（支持嵌套）：「18号线(莘庄--富锦路)」
 * 「地铁3号线(成都医学院(新都校区)--双流西站)」都要剥掉；
 * 「S3(资阳)线」这种括号在名字中间的写法必须保留。 */
function tpStripTailParens(name) {
    var t = String(name || '');
    for (;;) {
        var last = t.charAt(t.length - 1);
        if (last !== ')' && last !== '）') break;
        var depth = 0, open = -1;
        for (var i = t.length - 1; i >= 0; i--) {
            var ch = t.charAt(i);
            if (ch === ')' || ch === '）') depth++;
            else if (ch === '(' || ch === '（') {
                depth--;
                if (depth === 0) { open = i; break; }
            }
        }
        if (open < 0) break;
        t = t.slice(0, open);
    }
    return t;
}
/* 线路判定统一用「剥掉方向后缀的名字 + 高德类型」做关键词匹配：
 * tpRailName 与 tpSpeedClass 原先各拼一次，漏剥会让方向后缀里的站名参与判定。 */
function tpLineLabel(name, type) {
    return tpStripTailParens(name) + String(type || '');
}
var TP_SPECIAL_CITY = {};                       // 城市 → [{n: 规范名, q: 查询名, a: 别名, ks: 归一键}]
var TP_EXTRA_LINES_KEY = 'house_tool_extra_lines';
var TP_EXTRA_LINES = loadJson(TP_EXTRA_LINES_KEY, []);
if (!Array.isArray(TP_EXTRA_LINES)) TP_EXTRA_LINES = [];
// localStorage 可能被手改/旧版本写坏：只保留形状完整的条目
TP_EXTRA_LINES = TP_EXTRA_LINES.filter(function (e) { return e && e.c && e.n; });
var TP_SPECIAL_BUNDLE = null;

function tpSpecialAdd(city, name, query, alias) {
    var c = tpCityNorm(city);
    var n = tpNoSpace(name);
    if (!c || !n) return;
    var list = TP_SPECIAL_CITY[c] || (TP_SPECIAL_CITY[c] = []);
    var e = null;
    for (var i = 0; i < list.length; i++) { if (list[i].n === n) { e = list[i]; break; } }
    if (!e) { e = { n: n, q: '', a: '' }; list.push(e); }
    if (query) e.q = tpNoSpace(query);
    if (alias) e.a = tpNoSpace(alias);
    e.ks = [];
    [e.n, e.a, e.q].forEach(function (x) {
        var k = tpNameLoose(x);
        if (k && e.ks.indexOf(k) < 0) e.ks.push(k);
    });
}
/* 三层合并成最终表；TP_NAMED_LINES 仍是「城市 → 规范名数组」，建圈逻辑只认它 */
function tpRebuildSpecialLines() {
    TP_SPECIAL_CITY = {};
    tpSpecialAdd('上海', '浦江线');
    tpSpecialAdd('上海', '市域机场线', TP_LINE_QUERY_ALIAS['市域机场线'], '机场联络线');
    if (TP_SPECIAL_BUNDLE && TP_SPECIAL_BUNDLE.cities) {
        Object.keys(TP_SPECIAL_BUNDLE.cities).forEach(function (c) {
            (TP_SPECIAL_BUNDLE.cities[c] || []).forEach(function (e) {
                if (e && e.name) tpSpecialAdd(c, e.name, e.query, e.alias);
            });
        });
    }
    TP_EXTRA_LINES.forEach(function (e) {
        if (e && e.c && e.n) tpSpecialAdd(e.c, e.n, e.q, e.a);
    });
    TP_NAMED_LINES = {};
    Object.keys(TP_SPECIAL_CITY).forEach(function (c) {
        TP_NAMED_LINES[c] = TP_SPECIAL_CITY[c].map(function (e) { return e.n; });
    });
    _tpAlgoSig = null;      // 专名表变了，几何签名必须失效（新圈才会带新线路重算）
    tpRefreshExtraChips();
}
function tpSpecialEntry(city, name) {
    var list = TP_SPECIAL_CITY[tpCityNorm(city)];
    if (!list) return null;
    var k = tpNameLoose(name);
    if (!k) return null;
    for (var i = 0; i < list.length; i++) {
        if (list[i].ks && list[i].ks.indexOf(k) >= 0) return list[i];
    }
    return null;
}
function tpSpecialQuery(city, name) {
    var e = tpSpecialEntry(city, name);
    return e && e.q ? e.q : '';
}
/* LineSearch 实际请求串：专名表条目的 query 优先，其次是无歧义的全局别名 */
function tpQueryAlias(city, name) {
    var q = tpSpecialQuery(city, name);
    return q || TP_LINE_QUERY_ALIAS[name] || '';
}
/* 专名表指纹进 tpAlgoSig：改了表/加了线路，旧几何自动失效 */
function tpSpecialSig() {
    var parts = [];
    Object.keys(TP_SPECIAL_CITY).sort().forEach(function (c) {
        TP_SPECIAL_CITY[c].forEach(function (e) { parts.push(c + ':' + e.n + '>' + e.q); });
    });
    return parts.join(';');
}

/* ============ 补充线路输入框 ============
 * 一行「城市:线路名」，城市省略时用当前起点城市；「=查询名」显式指定请求串。
 * 条目写 localStorage 并进入 tpAlgoSig，只影响新建/刷新的圈（旧圈按保存签名命中）。 */
function tpCurrentCity() {
    // 优先取当前选中的起点（跨城时 cityName 可能还是上一次 IP 定位的城市）
    var sel = document.getElementById('circleCompany');
    var id = sel && sel.value;
    if (id && companies[id] && companies[id].city) return companies[id].city;
    var keys = Object.keys(companies);
    for (var i = 0; i < keys.length; i++) {
        if (companies[keys[i]] && companies[keys[i]].city) return companies[keys[i]].city;
    }
    return cityName || '';
}
function tpParseExtraLine(raw) {
    var s = String(raw || '').trim();
    if (!s) return null;
    var explicit = false, query = '';
    var eq = s.indexOf('=');
    if (eq > 0) {
        query = tpNoSpace(s.slice(eq + 1));
        s = s.slice(0, eq).trim();
        explicit = !!query;
    }
    var city = '', name = s;
    var m = /^([^:：,，]+)[:：,，]\s*(.+)$/.exec(s);
    if (m) { city = m[1].trim(); name = m[2].trim(); }
    if (!city) city = tpCurrentCity();
    if (!city || !name || /[:：]/.test(name)) return null;
    var e = tpSpecialEntry(city, name);
    return {
        c: tpCityNorm(city),
        n: e ? e.n : tpNoSpace(name),
        q: explicit ? query : (e ? e.q : ''),
        a: e ? e.a : tpNoSpace(name),
        explicit: explicit
    };
}
function tpAddExtraLine() {
    var inp = document.getElementById('extraLineInput');
    if (!inp) return;
    var e = tpParseExtraLine(inp.value);
    if (!e) { toast('格式：城市:线路名，如 成都:S3资阳线'); return; }
    var cur = tpSpecialEntry(e.c, e.n);
    if (cur && !e.explicit) {
        toast('「' + e.c + '·' + cur.n + '」已内置，直接建圈即可');
        inp.value = '';
        return;
    }
    TP_EXTRA_LINES = TP_EXTRA_LINES.filter(function (x) {
        return !(x && tpCityNorm(x.c) === e.c && tpNoSpace(x.n) === e.n);
    });
    TP_EXTRA_LINES.push({ c: e.c, n: e.n, q: e.q, a: e.a });
    saveJson(TP_EXTRA_LINES_KEY, TP_EXTRA_LINES);
    tpRebuildSpecialLines();
    inp.value = '';
    toast('已加入「' + e.c + '·' + e.n + '」' + (e.q ? '（查询名 ' + e.q + '）' : '') + '，新建/刷新圈生效');
}
function tpRemoveExtraLine(idx) {
    if (idx < 0 || idx >= TP_EXTRA_LINES.length) return;
    var e = TP_EXTRA_LINES[idx];
    TP_EXTRA_LINES.splice(idx, 1);
    saveJson(TP_EXTRA_LINES_KEY, TP_EXTRA_LINES);
    tpRebuildSpecialLines();
    toast('已移除「' + tpCityNorm(e.c) + '·' + e.n + '」');
}
function tpRefreshExtraChips() {
    var box = document.getElementById('extraLineList');
    if (!box) return;
    box.innerHTML = '';
    if (!TP_EXTRA_LINES.length) { box.style.display = 'none'; return; }
    box.style.display = '';
    TP_EXTRA_LINES.forEach(function (e, i) {
        var sp = document.createElement('span');
        sp.className = 'chip';
        sp.style.cssText = 'display:inline-flex;align-items:center;gap:4px;padding:2px 6px;' +
            'margin:3px 4px 0 0;font-size:11px;border-radius:4px;background:#eef2ff;color:#3730a3';
        sp.textContent = tpCityNorm(e.c) + '·' + e.n;
        var x = document.createElement('button');
        x.textContent = '×';
        x.title = '移除这条补充线路';
        x.style.cssText = 'background:none;border:none;padding:0;margin:0;height:auto;' +
            'line-height:1;font-size:13px;color:#6366f1;cursor:pointer';
        x.onclick = function () { tpRemoveExtraLine(i); };
        sp.appendChild(x);
        box.appendChild(sp);
    });
}
(function initExtraLineInput() {
    var inp = document.getElementById('extraLineInput');
    var btn = document.getElementById('extraLineBtn');
    if (!inp || !btn) return;
    btn.onclick = tpAddExtraLine;
    inp.onkeydown = function (e) {
        if (e.key === 'Enter') { e.preventDefault(); tpAddExtraLine(); }
    };
})();
tpRebuildSpecialLines();
/* 手抓的线路表随页面部署；file:// 或未部署时静默降级为内置两条 */
fetch('special-lines.json')
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (data) {
        if (!data || !data.cities) return;
        TP_SPECIAL_BUNDLE = data;
        tpRebuildSpecialLines();
    })
    .catch(function () { /* 静默：保持内置表 */ });
/* 逐线速度学习：Transfer 单线 segment 的 `sg.time` **含等这一班车的候车**——
 * 实测同一段陆家浜路→杨高中路（9号线 7.42km）在 08:00/08:06/18:00 分别是
 * 1020/900/870 秒；差的那 150 秒就是候车。候车是**加性固定开销**（t = d/v + W），
 * 不随距离增长，所以短区间摊得狠：18号线 6.1km 样本 raw 26.9km/h、22.5km 样本
 * raw 39.2km/h，扣同一个 150 秒会把长区间系统性高估、短区间仍偏低。
 * 另一项加性开销是**每站停站与加减速**（t = W + d/v_run + hop×h）：同样 60km/h
 * 运行速度，1km 站间距的有效旅速约 33km/h，3km 站间距约 47km/h。只学一个含停站
 * 均速时，样本站距小的线路会学慢、站距大的会学快；把该均速套到整条线，市区段偏快、
 * 郊区段偏慢，圈因此从市区出发偏小、从郊区出发偏大。故 v5 起：
 *   - 样本存 [米, 原始秒, 时段桶, 区间数]，区间数取 Transfer 的 via_num+1；
 *   - 拟合前先扣掉 hop×区间数，Theil-Sen 的斜率是**运行速度**，截距才是候车；
 *   - 建图时每过一个站间区间加一次制式罚时，不再用均速一把套到底。
 * 运行速度用 Theil-Sen 稳健斜率，并且：
 *   - **直接用稳健斜率折算 v**，不再用全部样本做距离加权，避免单个长区间离群值翻盘；
 *   - 距离跨度不足时退回按样本中位数估速，至少不让单个离群样本主导；
 *   - 候车优先按当前出发时段桶估，样本不足才用全线中位数，最后夹到该制式上限；
 *   - 建图使用逐线候车，而不是所有线路都固定 150 秒。
 * 口径带版本号，改口径时旧样本整体作废，否则新旧混算永远调不回来。 */
var TP_SPEED_VER = 5;                                     // 1=含候车, 2=固定扣候车, 3=回归, 4=稳健斜率+时段候车+制式, 5=运行速度+每站罚时
/* 速度制式与学习参数。普通地铁、市域铁路、磁浮、轻轨的旅行速度相差一个数量级，
 * 不能共用 SUBWAY=[25,120] 一套范围：磁浮约 200km/h 运行速度会被普通地铁上限拒绝后退回 50；
 * 市域机场线初期 59km/40min（约 89km/h）会被 50 的 prior 严重低估；轻轨 20~25km/h
 * 会被下限拒绝后反而退回更快的 50，三种都直接扭曲等时圈。
 * prior/range 是**运行速度**（不含停站与候车）；hop 是每个站间区间的停站+加减速
 * 罚时（秒），dwell 是其中**终点站停站**的部分。拟合时扣 hop×区间数，截距会少掉
 * 一个 dwell（终点站停站不计入乘客乘车时间），故候车要加回 dwell、建图时每趟车
 * 减一次 dwell；否则发车间隔短的线路会把真实候车估低 30 秒，甚至跌破 waitMin 被
 * 误判成「样本不含候车」。地铁 45s ≈ 停站 30s + 加减速 15s；公交站距短、停站快，
 * 取 30s（停站 20s + 加减速 10s）。逐线只学运行速度，罚时按制式取常数——
 * 3 参数逐线回归在 4~8 个样本上不可辨识，硬拟合会把单站异常放大成整条线的偏差。 */
var TP_SPEED_SPEC = {
    SUBWAY:    { range: [25, 120], raw: [12.5, 180], prior: 50,  wait: 150, waitMin: 60,  waitMax: 420, learnMin: 3000, hop: 45, dwell: 30 },
    REGIONAL:  { range: [35, 180], raw: [20, 220],   prior: 120, wait: 420, waitMin: 120, waitMax: 900, learnMin: 3000, hop: 50, dwell: 35 },
    // 长沙磁浮约 57km/h、北京 S1 约 30km/h：下限卡在 80 会把慢速磁浮的样本全部拒掉，
    // 整条线退回 220 的上海磁浮先验，圈会大得离谱。
    MAGLEV:    { range: [25, 300], raw: [15, 450],   prior: 220, wait: 420, waitMin: 120, waitMax: 900, learnMin: 3000, hop: 40, dwell: 25 },
    LIGHTRAIL: { range: [15, 45],  raw: [7.5, 60],   prior: 30,  wait: 180, waitMin: 60,  waitMax: 480, learnMin: 2000, hop: 30, dwell: 20 },
    // 普通公交：运行速度上限 45。机场大巴/高速/城际/BRT 另走 EXPRESSBUS，
    // 不能把普通公交的上限一起放宽——一条误标的高速样本会把整条市区线拉到 60km/h。
    BUS:       { range: [4, 45],   raw: [2, 50],     prior: 18,  wait: 240, waitMin: 60,  waitMax: 480, learnMin: 3000, hop: 30, dwell: 20 },
    // 机场大巴/高速专线实测约 60km/h，普通公交先验 18 会把它们算慢一截
    EXPRESSBUS:{ range: [15, 80],  raw: [8, 100],    prior: 35,  wait: 300, waitMin: 60,  waitMax: 900, learnMin: 3000, hop: 30, dwell: 20 },
    // 轮渡班次稀疏（候车约 15 分钟）、航速约 10km/h；按公交 240s 候车会把班次间隙
    // 平摊掉，短途航线被显著算快。hop/dwell 为 0：没有站间停站与加减速。
    FERRY:     { range: [3, 40],   raw: [1.5, 50],   prior: 10,  wait: 900, waitMin: 300, waitMax: 1800, learnMin: 500, hop: 0, dwell: 0 }
};
/* 公交类制式：都要按时段分桶学速度，薄样本都只扣最小候车。 */
function tpBusLike(cls) {
    return cls === 'BUS' || cls === 'EXPRESSBUS';
}
/* 专名表线路的制式覆盖：名字里没有「轻轨/有轨/磁浮」字样的轨道线会被默认成普通
 * 地铁，金山铁路（约 80km/h）被低估、香港轻铁（约 30km/h）被高估都会直接扭曲圈。
 * 键为「城市|规范名」，城市用 tpCityNorm 归一。 */
var TP_SPECIAL_CLASS = {
    '上海|金山铁路': 'REGIONAL',
    '香港|机场快线': 'REGIONAL',
    '香港|轻铁线': 'LIGHTRAIL',
    '大连|201路': 'LIGHTRAIL',
    '大连|202路': 'LIGHTRAIL',
    '长春|G54路': 'LIGHTRAIL',
    '长春|G55路': 'LIGHTRAIL',
    '北京|西郊线': 'LIGHTRAIL'
};
/* 磁浮没有逐线样本时的名称先验：长沙磁浮约 60km/h、北京 S1 约 30km/h。
 * 其它磁浮（上海）继续用 220。 */
function tpSpeedPriorFor(cityKey, cls, name) {
    var spec = TP_SPEED_SPEC[cls] || TP_SPEED_SPEC.SUBWAY;
    if (cls === 'MAGLEV') {
        var nm = tpStripTailParens(name);
        if (/长沙磁浮/.test(nm)) return 60;
        if (/^S1线?$/.test(nm) && /北京/.test(tpCityNorm(cityKey || ''))) return 35;
    }
    return spec.prior;
}
var TP_SPEED_FIT_STABILITY = 1.35;                        // 留一斜率相对中位数的最大偏离；超过视为回归不稳
var TP_SPEED_SAMPLES_MAX = 16;                            // 每条线路保留的原始样本数上限
// 导航复核：所有可能进圈的站都参与，估值大的先查（最容易被高估的就是最远那批）
var TP_NAV_CAP_MAX = 100;
// 偏差系数：已复核站的「导航/模型」比值取 60% 分位修正未复核站；导航全失败时用固定安全余量。
// 上限与逐线因子对齐：实测 p60 约 1.52、p75 约 1.59，1.5 会截断 40% 以上的样本
var TP_NAV_BIAS_MIN = 0.9;
var TP_NAV_BIAS_MAX = 1.6;
var TP_NAV_BIAS_DEFAULT = 1.12;
/* 远端桶（校准后估值已超目标）的保留余量：1.15 倍以内仍查。逐线因子是乘车段加权平均，
 * 掩盖个体差异——18 号线整体 1.003、模型对御桥多估 8 分钟（实际正好 60），按平均系数
 * 剪掉就整站漏掉。超 15% 的站才认为没有翻进圈的可能。 */
var TP_NAV_FAR_MARGIN = 1.15;
// 第二轮：偏差系数只能给统计意义上的修正，对单个临界站可能偏严；再查一批「乘完系数刚好
// 卡在目标附近」的站，避免把本来可达的站误伤掉
var TP_NAV_REFINE_CAP = 120;
// 校准样本：路径速度已校准、且按偏差上限仍深在圈内的站不改变边界，只留少量做偏差估计。
// 上限别压得太小：冷启动时每条未校准线路都要一个样本，12 个名额会被高估值线路占满，
// 45 分钟左右的「深在圈内」站（如银南大厦→友谊路）轮不到，第二遍乘系数后才暴露成临界站。
var TP_NAV_CAL_MAX = 20;
// 近失补查按「最后乘坐的线路」聚合，每条线最多查 1 个代表站：线路误差沿整条线
// 高度相关，同线第二个站的边际信息量很低，其余站用同线锚点的接驳比值外推。
// 但换乘路径的误差主要来自站内步行（TP_PLATFORM 对龙阳路这类枢纽严重低估），
// 与线路速度无关，故多线路径单独分组，另给一层总额上限，避免枢纽站被单线名额挤掉。
var TP_NAV_REFINE_PER_LINE = 1;
var TP_NAV_REFINE_HUB_MAX = 8;
// 方案内锚点已证明该站至少 navMid 分钟、但模型 best 仍在圈内：模型可能虚构了更快
// 的换乘路径，这类站必须补查，否则会原样漏进圈
var TP_NAV_MID_REFINE_MAX = 6;
// 「三不管」站：模型圈内、路径含未校准线路、没有导航也没有方案内锚点。
// 它们既进不了近失池（est ≤ 目标），也进不了 navMid 疑点池，主波采样又可能抽不到，
// 按未校准线路每组补一个最接近边界的，避免整条线系统性低估漏进圈
var TP_NAV_UNCAL_REFINE_MAX = 6;
/* 圈边内侧校准：近失池只收圈外站、三不管池只收未校准线路，都覆盖不到「线路已校准、
 * 模型说在圈内」的边缘站。模型在这一段哪怕只偏快 10%（高峰公交速度、步行配速），
 * 它们就会原样留在圈里——实测古北新城 08:30 纯地铁到芳甸路 71.8 分钟，模型只估到
 * 60 附近；混乘方案（87路→9号线）反而只要 65.5，拿混乘时间校验地铁圈会误判。
 * 每条线取「模型仍在内、离边界最近」的一个站补查，避免同线重复；只在目标时长的
 * 85% 以内补，深在圈内的站不浪费请求（60 分钟圈约 51 分钟起）。斜穿城区时第一段
 * 步行常被 1.3 绕行系数低估 5~10 分钟，92% 的窗口会漏掉模型 54 分钟这类站——高德
 * 08:30 纯地铁实测向城路 74.6、世纪大道 66.8，向城路反而更晚，模型却可能把后者
 * 核出圈、前者留下。
 */
var TP_NAV_EDGE_AUDIT_MAX = 10;
var TP_NAV_EDGE_AUDIT_NEAR = 0.85;
/* 圈边导航缓存不回放、留给线端补查重问的上限：缓存只记了「到该站」的时间，
 * 没有途经站；重问一次能同时拿到整段站序（见 navPlanStops），补上中间站锚点。
 * 60 分钟圈只涉及 51~63 分钟的一小撮站，不增加成批请求。 */
var TP_NAV_CACHE_RECHECK_MAX = 1.05;
/* 几何落定前的「线端」补查：每条线在圈内到得最晚的站就是这条走廊的边界，它的步行盘
 * 半径直接由「目标 − 到站时刻」决定。剩余时间只有几分钟时，模型差 3 分钟就是 2~4 倍
 * 的面积差——实测 60 分钟圈里同一个站真实 54 分钟，拿到方案内锚点时半径 362m，只有
 * 模型估值（57 分钟）时 169m，两个起点因此画出明显不同的汇臻路片区。近失/圈边内侧
 * 候选按估值挑，预算一紧或估值一抖就整条线漏掉；这里每线独立名额，只补离目标不足
 * 15% 的线端（更早的线端步行盘已顶到 stationRadius 上限，查了也改不了边界），
 * 地铁线端优先。上限只防异常圈，正常 60 分钟圈的地铁线端远少于这个数。 */
var TP_NAV_BOUNDARY_AUDIT_MAX = 24;
// 导航方案里出现、但线网没加载的线路：补 LineSearch 的上限。
// 真实换乘路径已经证明「这条线能接上」，把它的站点写回线网比几何启发式可靠得多。
var TP_MAX_NAV_LINES = 8;
/* 几何落定后的「大洞」补查：圈里若被普通接驳线缺口掏出一个大洞（实测银南大厦 60 分钟
 * 圈漏掉 763 路），首遍的站点/线端探测都发现不了它——换乘点是单线地铁站，公交区域检索
 * 又只查起点附近。这里直接对着洞心问几次导航，用真实方案把缺失线路带出来；导航额度相对
 * 充裕，且不增加任何「搜索周边」请求。只探测足够大的洞，避免把水面/小缝隙都算成线索。 */
var TP_HOLE_MIN_AREA_M2 = 5500;                   // 0.0055 km² 以下不查
/* 每个洞只发 1 次 Transfer（导航额度，不碰搜索周边）；真发现新线后再走 LineSearch。
 * 探测洞数与补线数分别限死在 30，彼此独立：多探洞不会额外多花线路检索。 */
var TP_MAX_HOLE_PROBES = 30;                      // 每个圈所有轮次合计最多问 30 次
var TP_HOLE_MAX_LINES = 30;                       // 孔洞补查最多补 30 条新线
/* 复查后洞变小/裂成多个小洞的追加探测：拿「当前洞面积」与「洞内已探测过的最大面积」
 * 比较，缩小超过比例就把改变后的洞再问一次；大洞裂开时，不含旧探测点的新洞按新洞再查。
 * 轮次与总探测数双重封顶，避免模型抖动时无限复查。 */
var TP_HOLE_RESHRINK_RATIO = 0.02;                // 比探测时小 2% 以上即视为「变小」（滤掉浮点噪声）
var TP_HOLE_MAX_ROUNDS = 4;                       // 首轮 + 最多 3 轮变小/裂洞复查
// 逐线修正因子的钳制区间（作用在乘车时间上，接驳/候车仍用全局偏差）
var TP_LINE_BIAS_MIN = 0.7;
var TP_LINE_BIAS_MAX = 1.6;
var TP_HORIZON_RATIO = 1.18;                     // 软地平线：模型多记录 18%，边界站才有估值可比
// 同名站点合并阈值：地铁同名 POI/线路站点跨度大（多出口、换乘通道），公交同名站多在同一条路两侧
var TP_NODE_MERGE = { metro: 350, bus: 200 };
var TP_BUS_QUEUE_BONUS = 240;                    // 公交站排队靠后，优先扩地铁
// 预算：地铁站才补「站点线路表」检索；公交只扩起点附近与地铁站周边的站点，
// 避免「每坐一条公交线就多出几十个待查站」的指数膨胀。上限随目标时长缩放，
// 短圈少打请求，长圈才放宽（60 分钟约 90 次调用）。已查到站序的线路会直接写回
// 沿途站点，所以这笔预算只需要用来发现「新线路」，不必为已知线路的换乘再付一次。
var TP_MAX_AREA = 28;                            // 站点线路表检索次数上限（首遍与远端补查各半）
/* 地铁圈再压一档：编号线路已由缺口补查全量拿到，区域检索只为「磁浮/浦江线」这类
 * 非编号线服务，不必按综合圈的量撒网。省下的是最紧的「搜索服务」配额。 */
var TP_MAX_AREA_METRO = 16;
var TP_MAX_LINE_METRO = 26;                      // 地铁线路检索次数上限
var TP_MAX_LINE_BUS = 22;                        // 公交线路检索次数上限
/* 地铁线路名可按编号枚举：区域检索再怎么撒也可能整条线一次都不出现（实测 60 分钟圈
 * 漏掉 15 号线，双柏路因此根本不在节点表里，圈再怎么调都覆盖不到）。缺哪号就补查哪号，
 * 一次 LineSearch 拿到整条线站序，比盲查区域便宜得多；沿途换乘站直接写回已知线路，
 * 第二遍松弛就能传播过去。 */
var TP_MAX_METRO_GAPS = 20;                      // 编号缺口补线上限（每条 1 次 LineSearch，缓存命中不耗）
// 公交站线路表补查：公交线路在中途交叉，只从起点附近取线路永远发现不了横向换乘线
// （实测三湘海尚→宝华城市花园要 151 路换 108 路，108 路只在远端才接得上）。
// 首遍收敛后按「单线路 + 可达且留有余量 + 离起点远」挑少量公交站补查，独立预算；
// 预算内新发现的线路允许在第二遍超过 busCap 再加载，否则冷启动时额度早已用光。
var TP_MAX_BUS_AREA = 8;                         // 公交站线路表补查次数上限
var TP_BUS_AREA_RATIO = 0.8;                     // 只补模型估值 ≤ 目标 80% 的站（留出换乘乘车时间）
var TP_BUS_AREA_MIN_M = 1800;                    // 起点附近的公交线路已由首轮检索覆盖
// 公交补查一次覆盖一个街区：420m 只够查中心站自己的线路表，横向线路在几百米外交叉时
// 就漏了（实测三湘海尚南侧 108 路离候选站约 1km）。公交站密度高、POI 自带线路名，
// 放大到 1000m 用一次请求就能把整片站点的线路表一起吸收，比逐站补查更省。
var TP_BUS_AREA_RADIUS = 1000;
/* 地铁站名探测：公交站 POI 的 address 是高德侧唯一的线路入口，但同一站按方向拆成
 * 多个 POI 时，区域检索吸收到的那个可能只列单向线路（实测浦星公路芦恒路图里 2 条、
 * 实际 6 条，闵行12路因此整条线进不了网）。StationSearch 按站名一次返回同名站的
 * 全部 buslines；再按坐标搜周边公交站，补上「名字不含地铁站名、但 address 里有接驳线」
 * 的站（实测宝安公路站 241m 处的红林路蕰川公路挂着宝山32路）。两条通道都走探测缓存，
 * 不占 PlaceSearch 区域检索额度，也不受 areaTried 影响。
 * 单线地铁站没有远端换乘补查（ln≥2）覆盖。远端仍按原规则取「离起点 ≥8km、模型 ≤ 目标」
 * 里最早到的 10 个——试过把 3–8km 混进同一张名单，都会挤掉芦恒路（闵行12路的接入点）、
 * 让沁兰园退回圈外。故内圈另设两档独立名额，与远端带接续成 3–6 / 6–8 / ≥8km 三段：
 * 3–6km 短程带 4 个、已消耗 45% 以上目标时长（宝安公路这类 5.5km 的接驳线接入点）；
 * 6–8km 中环带 3 个、不限时间——实测凌兆新村 7.75km/21 分钟是 8 号线换 873 路过江的
 * 接入点，旧口径两档都不收，873 路整条线进不了网、华泾四村漏出圈。两档都按
 * 「距离 × 剩余时间」降序取，互不挤占；中环带不能并回短程带，8km 会先挑同济大学/
 * 赤峰路/富锦路/大柏树这些 6.8–7.5km 站，宝安公路会被挤到第 7。
 * 探测半径与该站剩余时间、下车后步行上限联动：min(stationWalkMax, 剩余时间×配速/绕行)，
 * 不另设上限，只留一个下限避免剩余时间极少时只搜到脚下。 */
var TP_MAX_METRO_PROBE = 9;                      // 远端站名探测次数上限（不占区域检索预算）
var TP_METRO_PROBE_MIN_M = 8000;                 // 远端带下限
var TP_METRO_PROBE_NEAR_MIN_M = 3000;            // 短程带下限（3km 内由起点附近/区域检索覆盖）
var TP_METRO_PROBE_NEAR_MAX_M = 6000;            // 短程带上限，与中环带下限接续
var TP_METRO_PROBE_NEAR_CAP = 4;                 // 短程带独立名额，不能挤掉远端站
var TP_METRO_PROBE_NEAR_MIN_RATIO = 0.45;        // 短程带只探已经走过 45% 目标时长的站
var TP_METRO_PROBE_MID_MIN_M = 6000;             // 中环带下限（与短程带上限接续）
var TP_METRO_PROBE_MID_MAX_M = 8000;             // 中环带上限（与远端带下限接续）
var TP_METRO_PROBE_MID_CAP = 3;                  // 中环带独立名额
var TP_METRO_PROBE_MIN_RADIUS = 300;             // 探测半径下限
/* 每条探测最多加载 2 条新线：一个接驳站常挂 6~10 条线，全量加载会把后面的站挤出名额。
 * 但「加载哪 2 条」不能只看探测盘里的站数：绕枢纽的接驳环线在 900m 内有六七个站，
 * 跨区长线往往只有两三个站，按站数排永远排后面（芦恒路实测：1122路/浦东37路各 6 站、
 * 跨江的闵行12路 5 站，闵行12路被挤掉，沁兰园漏出圈）。故先按站数取前 TP_PROBE_SCREEN
 * 条查站序，再按「站序里离探测中心最远站」挑 2 条。预查只花线路检索（LineSearch），
 * 不增加「搜索周边」（PlaceSearch.searchNearBy）的调用。 */
var TP_MAX_PROBE_LINES = 2;
var TP_PROBE_SCREEN = 6;                         // 每站最多预查站序的候选线路数（只花 LineSearch）
/* 探测站 POI 的线路名保留上限：枢纽站的 buslines 可达二三十条，原来只留前 12 条，
 * 第 13 条之后的长线永远进不了候选。只放宽保留数，不增加 PlaceSearch 页数/调用次数，
 * 也不增加每站的预查名额（仍然只查 TP_PROBE_SCREEN 条站序）。 */
var TP_PROBE_STOP_LINES = 30;
/* 线端带：已加载轨道线的首末站单列 3 个探测名额。度假区/新城的地铁终点站 POI 地址
 * 常只写轨道线（上海 11 号线迪士尼写「(在建)21号线;11号线」），既过不了「挂线数 ≤1」
 * 的筛子，也挤不进「最早到的 9 个」；按「离起点距离 × 剩余步行半径」降序取最远且
 * 还有时间走路的线端，才能探到国际旅游度假区1路/浦东51路（比斯特购物村酒店实测
 * 60.1 分钟）。
 * 第 3 个名额用于发现终点站旁的 BRT/中运量：这类线路（实测上海奉浦快线）只停地铁
 * 终点站，按站数排序永远进不了预查名单，一旦线端名额把它挤掉就整条线缺席。探测站点
 * POI 类型会写「快速公交站」，命中后在候选排序里置顶（见 probeLineFast）。
 * 名额来自远端带 10→9 的腾挪，总探测站数不变，不增加「搜索周边」调用。 */
var TP_METRO_PROBE_TERMINAL_CAP = 3;
// 下车后步行盘半径上限：默认 900m，可由 config.yaml 的 station_walk_max_m 调整，
// 但不得超过硬上限（几何栅格/圈面积会随半径平方增长，过大既失真又拖慢 marching squares）
var TP_STATION_RADIUS_HARD_MAX = 2000;
var TP_STATION_RADIUS_MAX = 900;
var TP_STATION_RADIUS_MIN = 120;
/* 站点步行盘的两个实测修正：
 * ① 终点站判定留 30 秒余量——高德真实方案 60.1 分钟、工具按分钟展示为 60，
 *    严格 >3600s 会把「显示 60 分钟」的站挡在圈外（实测比斯特购物村酒店到
 *    申迪东路购物村 149m，方案 60.1 分钟）。
 * ② 步行盘加 40m 出站缓冲：半径从站台中心量起，但人实际从出入口上地面，
 *    边界站（剩余 1~2 分钟）的 120m 下限会差这几十米，酒店/小区常在圈外。 */
var TP_TARGET_GRACE_SEC = 30;
var TP_STATION_RADIUS_PAD = 40;
/* 子圈：复用一次实时圈计算的到站表，按更短目标时长重新截断站点、收窄步行盘。
 * 纯 CPU、零高德请求；最多 60 条，够覆盖 10/20/…/50 这类常见组合，
 * 避免用户把步长设成 1 分钟时画出几十条几何。 */
var TP_SUB_RING_MAX = 60;
var TP_GRID_CELL = 100;
var TP_GRID_MAX_CELLS = 300000;
/* 米↔度的近似换算（经纬度以度为单位）：纬向每度约 110540m，经向还要乘 cos(纬度)。 */
var TP_M_PER_LAT_DEG = 110540;
function tpMetersPerLngDeg(lat) { return 111320 * Math.cos(lat * Math.PI / 180); }

function tpDist(a, b) {
    var lat = (a[1] + b[1]) * Math.PI / 360;
    var dx = (a[0] - b[0]) * 111320 * Math.cos(lat);
    var dy = (a[1] - b[1]) * TP_M_PER_LAT_DEG;
    return Math.sqrt(dx * dx + dy * dy);
}

function tpWalkSec(distMeters, walkMs) {
    return distMeters * TP_DETOUR / walkMs;
}

/* 按到达时刻排序的小顶堆（Dijkstra 松弛用；p 为排序键，sec 为真实到达时刻） */
function tpMakeHeap() {
    var a = [];
    function swap(i, j) { var t = a[i]; a[i] = a[j]; a[j] = t; }
    return {
        push: function (item) {
            a.push(item);
            var i = a.length - 1;
            while (i > 0) {
                var p = (i - 1) >> 1;
                if (a[p].p <= a[i].p) break;
                swap(p, i); i = p;
            }
        },
        pop: function () {
            if (!a.length) return null;
            var top = a[0], last = a.pop();
            if (a.length) {
                a[0] = last;
                var i = 0;
                for (;;) {
                    var l = i * 2 + 1, r = l + 1, m = i;
                    if (l < a.length && a[l].p < a[m].p) m = l;
                    if (r < a.length && a[r].p < a[m].p) m = r;
                    if (m === i) break;
                    swap(m, i); i = m;
                }
            }
            return top;
        },
        size: function () { return a.length; }
    };
}

/* 带配额兜底的 lz-string 缓存（与等时圈几何缓存同一套写法） */
function tpMakeLzCache(storageKey, maxEntries, ttl, label, initialStore, localOnly) {
    var store = initialStore ? JSON.parse(JSON.stringify(initialStore)) : {};
    var loaded = !!initialStore, warned = false;
    function persist() {
        if (localOnly || typeof LZString === 'undefined') return;
        try {
            localStorage.setItem(storageKey, JSON.stringify(store));
        } catch (e) {
            var keys = Object.keys(store).sort(function (a, b) { return store[a].t - store[b].t; });
            keys.slice(0, Math.ceil(keys.length / 2)).forEach(function (k) { delete store[k]; });
            try {
                localStorage.setItem(storageKey, JSON.stringify(store));
            } catch (e2) {
                if (!warned) {
                    warned = true;
                    toast(label + '缓存已满，本次仅存内存（不影响使用）', 4000);
                }
            }
        }
    }
    function load() {
        if (loaded) return;
        loaded = true;
        if (typeof LZString === 'undefined') return;
        try {
            var o = JSON.parse(localStorage.getItem(storageKey) || '{}') || {};
            var now = Date.now(), changed = false;
            Object.keys(o).forEach(function (k) {
                var e = o[k];
                if (!e || !e.g || !e.t || now - e.t > ttl) { changed = true; return; }
                store[k] = e;
            });
            var keys = Object.keys(store).sort(function (a, b) { return store[a].t - store[b].t; });
            while (keys.length > maxEntries) { delete store[keys.shift()]; changed = true; }
            if (changed) persist();
        } catch (e) { store = {}; }
    }
    return {
        get: function (key) {
            load();
            var e = store[key];
            if (!e || !e.g) return null;
            if (Date.now() - e.t > ttl) { delete store[key]; persist(); return null; }
            try {
                var s = LZString.decompressFromUTF16(e.g);
                return s ? JSON.parse(s) : null;
            } catch (err) {
                delete store[key];
                persist();
                return null;
            }
        },
        set: function (key, val) {
            load();
            if (typeof LZString === 'undefined') return;
            try {
                store[key] = { t: Date.now(), g: LZString.compressToUTF16(JSON.stringify(val)) };
                var keys = Object.keys(store).sort(function (a, b) { return store[a].t - store[b].t; });
                while (keys.length > maxEntries) { delete store[keys.shift()]; }
                persist();
            } catch (e) { /* 压缩失败只影响缓存 */ }
        },
        snapshot: function () {
            if (!loaded) load();
            return JSON.parse(JSON.stringify(store));
        },
        fork: function () {
            if (!loaded) load();
            return tpMakeLzCache(storageKey, maxEntries, ttl, label, store, true);
        }
    };
}
var tpLineCache = tpMakeLzCache('house_tool_transit_line_cache', 160, 30 * 24 * 3600 * 1000, '线路站序');

/* ---------- 城市级地铁线号上限 ----------
 * 编号缺口补查靠「已加载线路的最大编号」推缺口，但最坏情况是「最大那条线本身没加载」：
 * 首遍只到 14 号线时就永远补不到 15/18。没有缓存时向外多探 6 个编号，探到哪写下来，
 * 30 天内不再盲试不存在的线（19/20 这类），也保证每圈都能补齐已知最大编号内的空号。 */
var TP_METRO_MAX_KEY = 'house_tool_metro_max';
var TP_METRO_MAX_TTL = 30 * 24 * 3600 * 1000;
var TP_METRO_NONE_TTL = 7 * 24 * 3600 * 1000;   // 「该编号确实没有线路」的负面缓存，7 天后重试
var tpMetroMax = loadJson(TP_METRO_MAX_KEY, {});
if (!tpMetroMax || typeof tpMetroMax !== 'object') tpMetroMax = {};

/* ---------- 逐线速度表（只读基线 + 每圈临时副本） ----------
 * 键 = 城市|速度制式|线路，值 = {v: 口径, s: [[米, 原始秒, 出发时段桶, 区间数], ...], ts}。
 * 存原始样本而非累计值，才能用回归把「候车（加性）」「停站罚时（按站数）」「运行速度
 * （乘性）」分开。区间数由导航段的 via_num+1 得到；样本超过上限时丢最旧的一半。
 * tpSpeedCache 是持久化基线，建圈期间只读；每个圈在 tpSpeedActive 上拿一份深拷贝，
 * 本圈导航学到的样本只进这份临时表，结束即丢弃——一个圈估出的速度永不改变另一个圈。 */
var TP_SPEED_CACHE_KEY = 'house_tool_transit_line_speed';
var TP_SPEED_CACHE_MAX = 400;
var TP_SPEED_CACHE_TTL = 60 * 24 * 3600 * 1000;
var tpSpeedCache = loadJson(TP_SPEED_CACHE_KEY, {});
if (!tpSpeedCache || typeof tpSpeedCache !== 'object') tpSpeedCache = {};
// 旧口径或已过期的整条记录直接丢弃，避免“过期样本占着 LRU、又永远查不到”。
// 删过就把 dirty 置上，下次 persist 顺手把清理结果落盘。
var tpSpeedDropped = 0;
Object.keys(tpSpeedCache).forEach(function (k) {
    var e = tpSpeedCache[k];
    if (!e || e.v !== TP_SPEED_VER || !Array.isArray(e.s) || !e.s.length
        || Date.now() - (e.ts || 0) > TP_SPEED_CACHE_TTL) {
        delete tpSpeedCache[k];
        tpSpeedDropped++;
    }
});
var tpSpeedDirty = tpSpeedDropped > 0;

/* 建圈期间的可变上下文：逐线速度与发现类缓存都从只读基线复制一份，
 * 圈内读写临时副本，结束即丢弃。用计数而不是布尔，避免异常路径多调一次 end
 * 就把别人的上下文提前释放。 */
var tpSpeedActive = tpSpeedCache;
var tpSpeedLocalDepth = 0;
function tpSpeedClone(src) {
    var out = {};
    Object.keys(src || {}).forEach(function (k) {
        var e = src[k];
        if (!e) return;
        out[k] = {
            v: e.v, ts: e.ts,
            s: Array.isArray(e.s) ? e.s.map(function (x) { return x.slice ? x.slice() : x; }) : []
        };
    });
    return out;
}
function tpSpeedBeginCircle() {
    if (tpSpeedLocalDepth++ > 0) return;
    tpSpeedActive = tpSpeedClone(tpSpeedCache);
    // 发现类缓存同样分叉：一个圈查到的线路/站点/线号上限只在本圈有效，
    // 否则先刷的圈会让后刷的圈跳过区域检索、命中不同的线路表。
    tpLineCache = tpLineCacheBase.fork();
    tpMetroMax = tpClonePlain(tpMetroMaxBase);
    tpNavCache = tpClonePlain(tpNavCacheBase);
    tpStopCache = tpClonePlain(tpStopCacheBase);
    tpProbeCache = tpClonePlain(tpProbeCacheBase);
    // 城市先验是从速度表算出来的，必须跟着本圈临时表重算；否则第一个圈会
    // 把按它自己样本算出的先验 memo 下来，后面所有圈都跟着用。
    tpCityWaitCache = {};
    tpCityPriorCache = {};
}
/* 设计约定（勿改成「结束后合并回基线」）：每个圈的逐线速度、线路/站点发现、
 * 导航与探测结果都是独立副本，结束即整体丢弃，不回写 localStorage。
 * 导航缓存一旦跨圈复用，A 圈的锚点/偏差会直接改变 B 圈几何，无法复现。 */
function tpSpeedEndCircle() {
    if (!tpSpeedLocalDepth) return;
    if (--tpSpeedLocalDepth > 0) return;
    tpSpeedActive = tpSpeedCache;
    tpLineCache = tpLineCacheBase;
    tpMetroMax = tpMetroMaxBase;
    tpNavCache = tpNavCacheBase;
    tpStopCache = tpStopCacheBase;
    tpProbeCache = tpProbeCacheBase;
    tpCityWaitCache = {};
    tpCityPriorCache = {};
    tpSpeedDirty = false;   // 本圈学到的样本只在本次建图内有效，不落盘
}

/* 线路名归一：去掉「地铁/轨道交通」前缀、括号尾巴与空白，换乘规划与 LineSearch
 * 的写法不同（「地铁18号线」vs「18号线」），不归一就永远学不到同一行。
 * 「磁浮线」保留「磁浮」，否则会被归一成只剩一个「线」字；「磁悬浮线」统一成
 * 「磁浮线」，保证 Transfer 与 LineSearch 的写法能落到同一键。 */
function tpLineNorm(name, cityKey) {
    var raw = String(name || '');
    /* 有城市时先查专名表：S3(资阳)线 / 资阳线 / S3资阳线 必须落到同一个速度键，
     * 否则同一条线会按多种写法各存一份样本。没有城市不能查表——S1线 在各城含义不同。 */
    if (cityKey) {
        var se = tpSpecialEntry(cityKey, raw);
        if (se) return se.n;
    }
    var nm = tpNoSpace(raw)
        .replace(/^(地铁|轨道交通)/, '')
        .replace(/^磁悬浮(?=线)/, '磁浮')
        /* 支线是独立运营的线路，不能和主线共用一份速度：括号里是「支线」时保留后缀。
         * 专名表命中时上面已经返回规范名（有轨电车蓉2号线支线），这里兜底非表内写法。 */
        .replace(/[（(](支线[一二三四五六七八九十\d]*)[）)]\s*$/, '#$1')
        .replace(/[（(].*$/, '');
    /* 市域机场线 = 机场联络线，高德 LineSearch 与 Transfer 可能各用一种写法；
     * 不统一会让导航学到的速度落不到建图用的键上。 */
    return /市域机场线|机场联络线/.test(nm) ? '市域机场线' : nm;
}
/* 市域铁路（上海机场联络线/市域机场线、未来的市域嘉闵线等）名字里没有「地铁/轨道」，
 * 高德还可能把它标成 RAILWAY/BUS。只认「市域」前缀与「机场联络线」这类无歧义写法，
 * 不匹配泛化的「铁路」——京沪高铁等国家铁路混进地铁圈会凭空造出快速通道。
 * 「市域公交」「市域1路」是公交线路名，不能算轨道；上海现在还有一条叫「嘉闵线」
 * 的公交线路，裸名同样不能匹配，未来市域铁路开通后高德会写成「市域嘉闵线」。 */
function tpRegionalName(name, type) {
    return /市域(?!公交|巴士|\d)|机场联络线/.test(String(name || '') + String(type || ''));
}
/* 高德把公交也塞进 LineSearch，type 写「普通公交/公交线路」。类型已经明说是公交，
 * 名字再像轨道也不能按轨道建图。 */
function tpBusType(type) {
    return /公交|巴士|轮渡|摆渡|BRT/i.test(String(type || ''));
}
/* 「接驳线/短驳」是接驳公交的名字，轨道线不会这么叫。 */
function tpBusName(name) {
    return /接驳线|接驳专线|短驳/i.test(tpStripTailParens(name));
}
/* 轨道关键词是“是否按轨道建图”的判据；注意高德官方 transit_mode 还有 METRO_RAIL，
 * 不能只认 SUBWAY。RAILWAY 通常是火车，单看 transit_mode 不能当轨道（市域铁路的
 * RAILWAY 由 navSegModeKey 按线路名另行识别）。
 * 浦江线是胶轮 APM，名字里没有「地铁/轨道」，高德还可能把它标成 BUS；不在这里
 * 显式识别，整条线会被当成公交，在地铁圈里直接丢掉。
 * 方向后缀里会混进站名（实测「857路(中山公园地铁站--金汇南路吴中路)」「陆家嘴金融城
 * 4路(陆家嘴地铁站--东绣路锦和路)」），不剥掉就会把普通公交当成 45km/h 的地铁建进
 * 线网——地铁圈凭空多出跨城快速通道，比漏一条线更糟。 */
function tpRailName(name, type) {
    if (tpBusType(type) || tpBusName(name)) return false;
    var nm = tpStripTailParens(name);
    return /地铁|轨道|轻轨|单轨|有轨电车|导轨式|磁浮|磁悬浮|浦江线|胶轮|APM|云巴|空轨/i
        .test(tpLineLabel(name, type)) || tpRegionalName(nm, type);
}
/* 速度制式比建图方式更细：磁浮、市域铁路与轻轨都按轨道建图，但旅速范围完全不同。
 * 线路名与 type 一起看：高德实际会返回「磁浮线 / 磁悬浮列车线路」，
 * 也有城市把磁浮命名为「机场线」，只看名字会漏掉。 */
function tpSpeedClass(mode, name, type) {
    // 类型/名字已判定是公交时，即使名字里带「地铁X号线」也按公交速度
    var label = tpLineLabel(name, type);
    /* 轮渡按公交站建图（高德类型也写轮渡/摆渡），但班次与航速与公交完全不同：
     * 必须在 tpBusType 的「轮渡/摆渡 → BUS」之前识别出来。 */
    if (/轮渡|渡船|水上巴士|客轮/.test(label)) return 'FERRY';
    // 机场大巴/高速专线/城际/BRT 运行速度可达 50~70km/h；普通公交仍按 BUS 的
    // 45 上限，避免一条误标的高快样本把整条市区线拉快。只认强信号，不把普通
    // 「XX快线」都当高速线（部分城市用它命名站站停线路）。
    if ((mode === 'BUS' || tpBusType(type) || tpBusName(name)) &&
        /机场大巴|机场巴士|机场专线|机场快线|空港快线|高速|城际|BRT|快速公交/i.test(label)) {
        return 'EXPRESSBUS';
    }
    if (tpBusType(type) || tpBusName(name)) return 'BUS';
    if (/磁浮|磁悬浮/.test(label)) return 'MAGLEV';
    // 浦江线/APM 胶轮捷运、云巴/空轨旅速约 25~30km/h，与轻轨同档，不能套普通地铁 25~120
    if (/浦江线|胶轮|APM|有轨电车|轻轨|单轨|导轨式|云巴|空轨/i.test(label)) return 'LIGHTRAIL';
    // 市域机场线初期约 89km/h，普通地铁运行速度先验 50 会把圈画小
    if (tpRegionalName(name, type)) return 'REGIONAL';
    return mode === 'BUS' ? 'BUS' : 'SUBWAY';
}
/* 制式判定的统一入口：先查「城市|规范名」覆盖表（专名线路），再走名称/类型规则。
 * 建图、逐线学习、站点地址判轨都必须走这里，否则同一线路会在学习侧算普通地铁、
 * 建图侧算专名制式，速度存了也查不到。 */
function tpSpeedClassFor(cityKey, mode, name, type) {
    if (!(tpBusType(type) || tpBusName(name))) {
        var city = tpCityNorm(cityKey || '');
        var nm = tpStripTailParens(name);
        var cls = TP_SPECIAL_CLASS[city + '|' + nm] ||
            TP_SPECIAL_CLASS[city + '|' + tpLineNorm(name, cityKey)];
        if (cls) return cls;
    }
    return tpSpeedClass(mode, name, type);
}
/* 高德 LineSearch 对 BRT/快速公交的 type 可能为空（实测上海奉浦快线 type=''、time=''），
 * 名字里也不写「快速公交」，只写「XX快线」。不能仅凭「快线」判定（部分城市用它命名
 * 站站停线路），再用平均站距兜底：奉浦快线 21.2km/13 区间≈1.6km，普通市区线通常
 * 0.5~0.9km。命中后只影响建图先验，速度键仍按 BUS，导航学到的样本照样能回填。 */
function tpBusExpressLikely(name, stops) {
    if (!/快线|快速|BRT/i.test(tpStripTailParens(name))) return false;
    if (!stops || stops.length < 3) return false;
    var total = 0;
    for (var i = 1; i < stops.length; i++) {
        total += tpDist([stops[i - 1][1], stops[i - 1][2]], [stops[i][1], stops[i][2]]);
    }
    return total / (stops.length - 1) >= 1200;
}
function tpSpeedKeyInfo(cityKey, mode, name, type) {
    var nm = tpLineNorm(name, cityKey);
    if (!cityKey || !nm) return null;
    var cls = tpSpeedClassFor(cityKey, mode, name, type);
    return { key: cityKey + '|' + cls + '|' + nm, cls: cls };
}
function tpMedian(list) {
    if (!list || !list.length) return NaN;
    var a = list.slice().sort(function (x, y) { return x - y; });
    var m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
/* 加权中位数：薄样本反推运行速度时按「有效乘车秒」加权，长区间比短区间可信。 */
function tpWeightedMedian(vals, weights) {
    var pairs = [], total = 0;
    for (var i = 0; i < vals.length; i++) {
        if (!isFinite(vals[i]) || !(weights[i] > 0)) continue;
        pairs.push([vals[i], weights[i]]);
        total += weights[i];
    }
    if (!pairs.length) return NaN;
    pairs.sort(function (a, b) { return a[0] - b[0]; });
    var acc = 0;
    for (var j = 0; j < pairs.length; j++) {
        acc += pairs[j][1];
        if (acc >= total / 2) return pairs[j][0];
    }
    return pairs[pairs.length - 1][0];
}
/* 制式字段统一取值：缺失制式退回普通地铁，非数值退回 0。
 * hop 是每站罚时（停站+加减速，逐线 3 参数回归在薄样本上不可辨识，按制式取常数）；
 * dwell 是其中属于停站的部分，拟合截距要加回它才是候车。 */
function tpSpeedSpecField(cls, field) {
    var spec = TP_SPEED_SPEC[cls] || TP_SPEED_SPEC.SUBWAY;
    return Number(spec[field]) || 0;
}
function tpSpeedHopSec(cls) { return tpSpeedSpecField(cls, 'hop'); }
function tpSpeedDwellSec(cls) { return tpSpeedSpecField(cls, 'dwell'); }
/* 把导航样本的原始乘车秒换算成「纯运行秒」：t' = t − 每站罚时 × 区间数。
 * 之后 Theil-Sen 的斜率就是运行速度的倒数，截距才是候车。 */
function tpSpeedAdjSamples(samples, hopSec) {
    var out = [];
    for (var i = 0; i < samples.length; i++) {
        var s = samples[i];
        out.push([s[0], s[1] - hopSec * (Number(s[3]) || 0), s[2]]);
    }
    return out;
}
function tpPairSlopeMedian(samples, skip) {
    var slopes = [];
    for (var a = 0; a < samples.length; a++) {
        if (a === skip) continue;
        for (var b = a + 1; b < samples.length; b++) {
            if (b === skip) continue;
            var dx = samples[b][0] - samples[a][0];
            if (Math.abs(dx) < 500) continue;  // 太近的点对放大量化噪声
            slopes.push((samples[b][1] - samples[a][1]) / dx);
        }
    }
    return slopes.length >= 3 ? tpMedian(slopes) : NaN;
}
/* Theil-Sen 回归：斜率取所有样本对的中位数，抗离群点。
 * 传入的样本应已由 tpSpeedAdjSamples 扣掉每站罚时，斜率 = 1/运行速度。
 * 返回 {slope: 秒/米, wait: 截距秒}；样本太少、距离跨度不足或留一检验不稳返回 null。
 * 留一检验专门防小样本：4 个点里一个离群值能占一半样本对，仅靠中位数并不可靠。 */
function tpSpeedFit(samples) {
    var n = samples.length;
    if (n < 4) return null;
    var minD = Infinity, maxD = -Infinity;
    for (var i = 0; i < n; i++) {
        if (samples[i][0] < minD) minD = samples[i][0];
        if (samples[i][0] > maxD) maxD = samples[i][0];
    }
    if (maxD - minD < 3000) return null;  // 距离挤在一起，斜率不可辨
    var slope = tpPairSlopeMedian(samples, -1);
    if (!(slope > 0) || !isFinite(slope)) return null;
    // 小样本做留一稳定性检验：去掉任一点后的斜率不应差出 35%，否则宁可退回中位估速
    if (n <= 6) {
        var lo = Infinity, hi = -Infinity;
        for (var s = 0; s < n; s++) {
            var m = tpPairSlopeMedian(samples, s);
            if (!(m > 0) || !isFinite(m)) continue;
            if (m < lo) lo = m;
            if (m > hi) hi = m;
        }
        if (isFinite(lo) && hi > lo * TP_SPEED_FIT_STABILITY) return null;
    }
    var waits = [];
    for (var j = 0; j < n; j++) waits.push(samples[j][1] - slope * samples[j][0]);
    return { slope: slope, wait: tpMedian(waits) };
}
/* 候车：优先使用当前出发时段桶的截距；同桶样本不足 3 个时退回全线中位数。
 * 传入的样本是已扣停站罚时的运行秒，截距不再混入「平均每站停多久」。
 * 上限按制式设置（磁浮/低班次市域线可比普通地铁大得多），超限夹到上限而不是
 * 突然退回 150 秒——后者会让低班次线路在临界处少算好几分钟。
 * learned 只在「候车确实由回归截距得出」时为真：负截距或低于该制式最小发车间隔
 * 说明这段样本解释不了候车，退回制式先验后必须让偏差系数继续保守化，不能冒充已校准；
 * 超上限只截断，仍算已校准。 */
function tpSpeedWaitFor(samples, fit, bucket, spec) {
    if (!fit) return { wait: spec.wait, learned: false };
    var local = [];
    for (var i = 0; i < samples.length; i++) {
        if (bucket && samples[i][2] !== bucket) continue;
        local.push(samples[i][1] - fit.slope * samples[i][0]);
    }
    // 截距是 W−dwell：终点站停站不计入乘客乘车时间，候车要把这一站加回来
    var wait = (local.length >= 3 ? tpMedian(local) : fit.wait) + (Number(spec.dwell) || 0);
    /* 候车小到不合常理（低于该制式最小发车间隔）通常说明样本时间不含候车，
     * 此时不能用 0~20 秒冒充已校准，退回制式先验并让偏差系数保守化。 */
    if (!(wait >= (spec.waitMin || 0))) return { wait: spec.wait, learned: false };
    // 超上限只截到上限、仍算已校准：再乘一遍偏差系数会把低班次线路罚成 12 分钟候车
    if (wait > spec.waitMax) return { wait: spec.waitMax, learned: true };
    return { wait: wait, learned: true };
}
/* 从一条速度表记录算出可用信息。速度表与城市级先验共用，避免两套拟合逻辑漂移。
 * 样本先扣掉每站罚时再回归，所以 speed 是运行速度；截距是 W−dwell，
 * tpSpeedWaitFor 会加回 dwell，返回的 wait 是纯候车。 */
/* 公交只认当前出发时段的样本：按桶同步过滤原始样本与扣罚时后的样本，保持下标对齐。
 * 非公交或没指定桶时原样返回；过滤后为空由调用方按各自口径回退（null / 0）。 */
function tpBucketSamples(samples, adj, cls, bucket) {
    if (!tpBusLike(cls) || !bucket) return { samples: samples, adj: adj, empty: false };
    var s = [], a = [];
    for (var i = 0; i < samples.length; i++) {
        if (samples[i][2] === bucket) { s.push(samples[i]); a.push(adj[i]); }
    }
    return { samples: s, adj: a, empty: !s.length };
}
function tpSpeedInfoFromEntry(e, cls, bucket, waitPrior) {
    if (!e || e.v !== TP_SPEED_VER || !Array.isArray(e.s) || !e.s.length) return null;
    if (Date.now() - (e.ts || 0) > TP_SPEED_CACHE_TTL) return null;
    var samples = e.s;
    var spec = TP_SPEED_SPEC[cls] || TP_SPEED_SPEC.SUBWAY;
    var hopSec = tpSpeedHopSec(cls);
    var adj = tpSpeedAdjSamples(samples, hopSec);
    /* 公交按时段分桶：当前时段有样本时**只用同桶样本**估速度，哪怕只有 1~3 条。
     * 旧逻辑同桶不足 4 条就退回全线回归，早高峰会套用平峰/夜间的 24km/h——实测
     * 真实 15km/h 的早峰公交被估成 24（快 60%），而且标记 learned 后不再乘偏差系数，
     * 整圈公交范围被画大。同桶薄样本走下面的保守估速（只扣 waitMin），宁可偏慢。
     * 当前时段一条样本都没有时直接返回 null：改用同桶城市先验/制式先验，
     * 不再拿另一时段的实测速度冒充本时段（早高峰套平峰速度正是最典型的偏快来源）。 */
    var useBucket = tpBucketSamples(samples, adj, cls, bucket);
    if (useBucket.empty) return null;
    var estSamples = useBucket.samples, estAdj = useBucket.adj;
    var fit = tpSpeedFit(estAdj);
    /* 薄样本只有 1~3 条时无法同时估 v 与 W，只能扣一个先验候车。用同城同制式
     * 已拟合线路的候车中位数（零请求）比全局常数更贴近本地发车间隔。 */
    var baseWait = (isFinite(waitPrior) && waitPrior > 0) ? waitPrior : spec.wait;
    var speed, wait = baseWait, waitLearned = false, source = 'median';
    if (fit) {
        speed = 3.6 / fit.slope;
        var wi = tpSpeedWaitFor(estAdj, fit, bucket, spec);
        wait = wi.wait;
        waitLearned = wi.learned;
        source = 'fit';
    } else {
        var implied = [], weights = [];
        /* 公交的薄样本（回归不稳）不能假设时间一定含候车：只扣最小候车，宁可把速度
         * 估慢，也别让 1~3 个样本把公交估快。地铁/磁浮旅速稳定，仍按先验候车扣。
         * 停站罚时按样本自己的区间数扣，终点站停站（dwell）再加回来；长区间权重更高。 */
        var deduct = tpBusLike(cls) ? (spec.waitMin || 0) : baseWait;
        var dwellSec = tpSpeedDwellSec(cls);
        for (var i = 0; i < estSamples.length; i++) {
            var eff = estSamples[i][1] - deduct - hopSec * (Number(estSamples[i][3]) || 0) + dwellSec;
            if (eff > 60) {
                implied.push(estSamples[i][0] / eff * 3.6);
                weights.push(eff);
            }
        }
        speed = tpWeightedMedian(implied, weights);
    }
    var bucketN = 0;
    for (var j = 0; j < samples.length; j++) if (samples[j][2] === bucket) bucketN++;
    if (!isFinite(speed) || speed < spec.range[0] || speed > spec.range[1]) return null;
    return {
        speed: speed, wait: wait, cls: cls, n: samples.length, bucketN: bucketN,
        source: source, waitLearned: waitLearned, hop: hopSec
    };
}
/* 只算「回归已经能定出候车」的线路，供城市候车先验用；不依赖 waitPrior，避免递归。 */
function tpEntryFitWait(e, cls, bucket) {
    if (!e || e.v !== TP_SPEED_VER || !Array.isArray(e.s) || !e.s.length) return 0;
    var spec = TP_SPEED_SPEC[cls] || TP_SPEED_SPEC.SUBWAY;
    var adj = tpSpeedAdjSamples(e.s, tpSpeedHopSec(cls));
    // 与速度估计同一口径：公交只看同桶样本；当前时段没有样本时不贡献城市候车先验
    var useBucket = tpBucketSamples(e.s, adj, cls, bucket);
    if (useBucket.empty) return 0;
    var useAdj = useBucket.adj;
    var fit = tpSpeedFit(useAdj);
    if (!fit) return 0;
    var wi = tpSpeedWaitFor(useAdj, fit, bucket, spec);
    return wi.learned ? wi.wait : 0;
}
/* 同城同制式先验的公共骨架：扫描速度表中该城市该制式的条目，收集 >0 的采样值，
 * ≥3 条取中位数，否则 0。两个城市先验函数只差采样函数和缓存对象。 */
function tpSpeedCacheMedian(cityKey, cls, sample) {
    var pre = cityKey + '|' + cls + '|';
    var vals = [];
    Object.keys(tpSpeedActive).forEach(function (k) {
        if (k.indexOf(pre) !== 0) return;
        var v = sample(tpSpeedActive[k]);
        if (v > 0) vals.push(v);
    });
    return vals.length >= 3 ? tpMedian(vals) : 0;
}
/* 城市级候车先验：同城同制式已有 ≥3 条线拟合出候车时取中位数；否则 0，退回制式常数。
 * 薄样本估运行速度时要扣掉候车，差 60 秒在 8km 样本上就是约 10% 的速度误差。 */
var tpCityWaitCache = {};
function tpCityWaitPrior(cityKey, cls, bucket) {
    if (!cityKey) return 0;
    var ck = cityKey + '|' + cls + '|' + (bucket || '');
    if (tpCityWaitCache.hasOwnProperty(ck)) return tpCityWaitCache[ck];
    tpCityWaitCache[ck] = tpSpeedCacheMedian(cityKey, cls, function (e) {
        return tpEntryFitWait(e, cls, bucket);
    });
    return tpCityWaitCache[ck];
}
function tpLineSpeedInfo(cityKey, mode, name, bucket, type) {
    var ki = tpSpeedKeyInfo(cityKey, mode, name, type);
    if (!ki) return null;
    return tpSpeedInfoFromEntry(tpSpeedActive[ki.key], ki.cls, bucket,
        tpCityWaitPrior(cityKey, ki.cls, bucket));
}

/* 城市级速度先验：冷启动时该城市一条线都还没学到，全体套制式先验（地铁 50、公交 18
 * 运行速度）会让快线偏慢、慢线偏快。速度表里同城同制式其它线路的样本是零请求的先验：
 * 逐线估速度后取中位数（至少 3 条线才可信），没有样本才退回 spec.prior。
 * 只读当前速度上下文（圈外基线 / 圈内临时表），不产生任何高德请求。 */
var tpCityPriorCache = {};
function tpCitySpeedPrior(cityKey, cls, bucket) {
    if (!cityKey) return 0;
    /* 时段桶必须由调用方传入「圈自己的桶」：下午新建「工作日早高峰 08:00」圈时，
     * 用挂钟时段会取到平峰/夜间更快的中位速度，未学习公交线整体被算快。 */
    var b = bucket || tpDepartBucket();
    var ck = cityKey + '|' + cls + '|' + b;
    if (tpCityPriorCache.hasOwnProperty(ck)) return tpCityPriorCache[ck];
    var wp = tpCityWaitPrior(cityKey, cls, b);
    tpCityPriorCache[ck] = tpSpeedCacheMedian(cityKey, cls, function (e) {
        var info = tpSpeedInfoFromEntry(e, cls, b, wp);
        return info ? info.speed : 0;
    });
    return tpCityPriorCache[ck];
}

function tpLearnLineSpeed(cityKey, mode, name, distM, sec, bucket, type, hops) {
    if (!cityKey || !distM || !sec) return false;
    // 没有区间数就无法把停站罚时从运行速度里分出来；宁可少一条样本，也不混入旧口径
    var hp = Number(hops);
    if (!(hp >= 1) || hp > 300) return false;
    var ki = tpSpeedKeyInfo(cityKey, mode, name, type);
    if (!ki) return false;
    var spec = TP_SPEED_SPEC[ki.cls] || TP_SPEED_SPEC.SUBWAY;
    if (distM < spec.learnMin) return false;
    // 样本总用时连「每站罚时的一半」都不到，说明区间数取错（并行线路/缓存估算），
    // 扣完会得到负运行时间；宁可丢这条样本。
    if (sec <= (spec.hop || 0) * hp * 0.5) return false;
    // 只存原始样本，脏数据靠「距离门槛 + 速度范围」过滤，不预先扣候车
    var v = distM / sec * 3.6;
    if (!(v >= spec.raw[0] && v <= spec.raw[1])) return false;
    var now = Date.now();
    var e = tpSpeedActive[ki.key];
    // 整条过期时先清空样本再收新观测，避免“新样本一到，整批老样本又复活”
    if (!e || e.v !== TP_SPEED_VER || !Array.isArray(e.s)
        || now - (e.ts || 0) > TP_SPEED_CACHE_TTL) {
        e = tpSpeedActive[ki.key] = { s: [], v: TP_SPEED_VER };
    }
    var b = String(bucket || '');
    // 同一圈里一条乘车段可能被重复回放，按 (距离,秒,时段,区间数) 去重。
    // 过期记录已在上面清空，因此这里不会阻止新观测刷新 TTL。
    for (var i = 0; i < e.s.length; i++) {
        if (e.s[i][0] === distM && e.s[i][1] === sec && String(e.s[i][2] || '') === b
            && (Number(e.s[i][3]) || 0) === hp) return true;
    }
    if (e.s.length >= TP_SPEED_SAMPLES_MAX) e.s.splice(0, Math.floor(TP_SPEED_SAMPLES_MAX / 2));
    e.s.push([distM, sec, b, hp]);
    e.ts = now;
    tpSpeedDirty = true;
    // 新样本可能改变同城同制式的中位先验；让下一次 buildRoutes/诊断重新计算
    tpCityPriorCache = {};
    tpCityWaitCache = {};
    return true;
}

/* 按条目时间戳淘汰最旧的一批，超额时保留 max - headroom 条再回写。
 * 速度表/导航/站点三个缓存口径相同，仅上限和预留空间不同。 */
function tpTrimByTime(cache, max, timeField, headroom) {
    var keys = Object.keys(cache);
    if (keys.length <= max) return;
    keys.sort(function (a, b) { return (cache[a][timeField] || 0) - (cache[b][timeField] || 0); });
    keys.slice(0, keys.length - max + headroom).forEach(function (k) { delete cache[k]; });
}

function tpPersistSpeeds() {
    // 建圈期间的样本只属于本圈临时表，绝不写回基线；否则先刷的圈会把速度
    // 传给后刷的圈，连续刷新多个圈的结果就和单独刷新不一样。
    if (tpSpeedLocalDepth || !tpSpeedDirty) return;
    tpSpeedDirty = false;
    tpTrimByTime(tpSpeedCache, TP_SPEED_CACHE_MAX, 'ts', 50);
    saveJson(TP_SPEED_CACHE_KEY, tpSpeedCache);
}

/* 几何缓存指纹：只读持久化基线。建圈期间学到的逐圈样本不进签名，
 * 因为同一份基线 + 同一份圈参数必然得到同一份几何；只统计该城市的线路。 */
function tpSpeedSig(city) {
    var pre = String(city || '').replace(/市$/, '').trim();
    var h = 0, n = 0, now = Date.now();
    Object.keys(tpSpeedCache).forEach(function (k) {
        if (pre && k.indexOf(pre + '|') !== 0) return;
        var e = tpSpeedCache[k];
        if (!e || !Array.isArray(e.s) || !e.s.length) return;
        if (now - (e.ts || 0) > TP_SPEED_CACHE_TTL) return;
        n++;
        // 线路键本身也进哈希：只哈希键长度会让两条同长度线路互换样本时签名不变。
        h = (h ^ k.length) >>> 0;
        for (var c = 0; c < k.length; c++) h = Math.imul(h ^ k.charCodeAt(c), 16777619) >>> 0;
        // 逐样本哈希（d,t,时段,区间数），任一增/删/改都让签名变化。
        var pairs = e.s.slice().sort(function (a, b) {
            return a[0] - b[0] || a[1] - b[1] || String(a[2] || '').localeCompare(String(b[2] || ''))
                || (Number(a[3]) || 0) - (Number(b[3]) || 0);
        });
        for (var i = 0; i < pairs.length; i++) {
            h = (Math.imul(h ^ Math.round(pairs[i][0]), 16777619) ^ Math.round(pairs[i][1])) >>> 0;
            h = Math.imul(h ^ (Number(pairs[i][3]) || 0), 16777619) >>> 0;
            var bs = String(pairs[i][2] || '');
            for (var j = 0; j < bs.length; j++) h = Math.imul(h ^ bs.charCodeAt(j), 16777619) >>> 0;
        }
    });
    // 带口径版本：换了学习口径（如回归估候车）时签名随之变化，旧几何自动失效
    return 'v' + TP_SPEED_VER + '|' + n + '|' + h.toString(36);
}

/* ---------- 导航复核结果缓存 ----------
 * 键 = 城市|出发时段桶|起点网格(约 150m)|站点，TTL 3 天：同一片区反复建圈只查一次。
 * 出发时段由圈快照（见 tpDepartBucket / departPin），不同时段的班次差异很大，
 * 故按工作日/周末、高峰/平峰分桶存，避免拿周末平峰的公交时间当作早高峰结论。
 * 键里刻意不含圈类型：地铁圈与综合圈共用同一套 Transfer 策略（只有公交圈用 NO_SUBWAY），
 * 同一份响应本就同时含「全程轨道/混合/纯公交」多套方案，按方案构成把时间分开存即可跨圈
 * 复用——否则同一个站建地铁圈与综合圈各花一次请求，白扔一半配额。 */
var TP_NAV_CACHE_KEY = 'house_tool_transit_nav_cache';
var TP_NAV_CACHE_MAX = 600;
var TP_NAV_CACHE_TTL = 3 * 24 * 3600 * 1000;
/* 「该构成没有方案」也存一条，有效期短得多：没有方案通常是线网结构决定的，半天内重查
 * 纯属浪费；但施工停运这类临时因素会变，不能沿用 3 天。 */
var TP_NAV_NOSOL_TTL = 12 * 3600 * 1000;
var tpNavCache = loadJson(TP_NAV_CACHE_KEY, {});
if (!tpNavCache || typeof tpNavCache !== 'object') tpNavCache = {};

/* 出发时段：高德 Transfer 有 leaveAt(time, date)（JSAPI 2.0 实测有效——SDK 把它作为 v3 公交换乘
 * 的 date/time 参数发出，格式 YYYY-MM-DD / HH:mm，非法值被静默忽略）。所以「现在出发」不是
 * 唯一口径：选定时刻后，导航复核与批量通勤都钉在该时刻，任何时间都能算早高峰的圈。
 * 时刻可精确到分钟：预设几个常用时段，也可手填 HH:mm（分工作日/周末两种日类型）。
 * 缓存键与几何签名按「时段桶@时刻」隔离——08:17 与 08:00 是两次不同的查询，共用一个键
 * 会把分钟级差异直接抹平；选「现在出发」时不带 @ 后缀，与旧缓存兼容。 */
var TP_DEPART_PICK_KEY = 'house_tool_depart_mode';
var TP_DEPART_TIME_KEY = 'house_tool_depart_time';
/* custom-wd / custom-we 没有 hm：时刻由用户手填（tpDepartTime），wk 决定取哪一天 */
var TP_DEPART_PRESET = {
    'wd-am': { hm: '08:00', wk: [1, 2, 3, 4, 5], label: '工作日早高峰' },
    'wd-day': { hm: '13:00', wk: [1, 2, 3, 4, 5], label: '工作日平峰' },
    'wd-pm': { hm: '18:00', wk: [1, 2, 3, 4, 5], label: '工作日晚高峰' },
    'wd-night': { hm: '22:30', wk: [1, 2, 3, 4, 5], label: '工作日夜间' },
    'we': { hm: '10:00', wk: [0, 6], label: '周末' },
    'custom-wd': { wk: [1, 2, 3, 4, 5], label: '工作日' },
    'custom-we': { wk: [0, 6], label: '周末' }
};
// 下拉项由预设表生成，避免「加了预设忘了同步文案」这类不同步
var TP_DEPART_OPTIONS = [['now', '现在出发']].concat(Object.keys(TP_DEPART_PRESET).map(function (k) {
    var p = TP_DEPART_PRESET[k];
    return [k, p.hm ? (p.label + ' ' + p.hm) : ('自定义时刻 · ' + p.label)];
}));
var tpDepartPick = 'now';       // 'now' 或 TP_DEPART_PRESET 的键
var tpDepartTime = '08:00';     // 手填时刻（HH:mm），仅 custom-* 使用
/* HH:mm 规范化：容忍 8:5 / 8：05 / 前后空格，非法返回 '' */
function tpNormalizeHm(v) {
    var m = String(v == null ? '' : v).trim().replace(/：/g, ':').match(/^(\d{1,2}):(\d{1,2})$/);
    if (!m) return '';
    var h = parseInt(m[1], 10), mi = parseInt(m[2], 10);
    if (!isFinite(h) || !isFinite(mi) || h > 23 || mi > 59) return '';
    return ('0' + h).slice(-2) + ':' + ('0' + mi).slice(-2);
}
try {
    var _tpDp = localStorage.getItem(TP_DEPART_PICK_KEY);
    if (_tpDp === 'now' || TP_DEPART_PRESET[_tpDp]) tpDepartPick = _tpDp;
    var _tpDt = tpNormalizeHm(localStorage.getItem(TP_DEPART_TIME_KEY));
    if (_tpDt) tpDepartTime = _tpDt;
} catch (e) { /* ignore */ }

/* 挂钟时段桶：选「现在出发」时按调用时刻归类（早高峰/平峰/夜间/周末）。桶取得粗，
 * 避免「11:05 建的圈 11:35 就失效」式的高频重算。 */
function tpDepartBucket(d) {
    d = d || new Date();
    var day = d.getDay();
    if (day === 0 || day === 6) return 'we';
    var m = d.getHours() * 60 + d.getMinutes();
    if (m >= 420 && m < 570) return 'wd-am';       // 07:00-09:29 早高峰
    if (m >= 570 && m < 1020) return 'wd-day';     // 09:30-16:59 平峰
    if (m >= 1020 && m < 1170) return 'wd-pm';     // 17:00-19:29 晚高峰
    return 'wd-night';                             // 19:30 之后与凌晨
}
function tpDepartLabel(b) {
    var p = TP_DEPART_PRESET[b];
    return p ? p.label : '';
}
function tpIsCustomPick(v) { return v === 'custom-wd' || v === 'custom-we'; }
/* 时段桶 → 实际查询用的时刻（HH:mm）。圈的 departPin 存的就是它，'' 表示「现在出发」；
 * 恢复存档的旧圈没有 departPin，按「现在出发」处理——它当初确实是这样算的。 */
function tpDepartHm(bucket) {
    var p = TP_DEPART_PRESET[bucket];
    if (!p) return '';
    return p.hm || tpDepartTime;
}
/* 当前选择对应的钉住时刻：选「现在出发」时为空串，查询保持原行为 */
function tpDepartPickHm() {
    return tpDepartPick === 'now' ? '' : tpDepartHm(tpDepartPick);
}
/* 当前选择对应的时段桶：选「现在出发」按挂钟归类，否则就是选择的桶（custom-* 原样保留）。
 * 圈快照必须用它——用 tpDepartBucket() 会让「下午建早高峰圈」记成平峰桶，
 * 标签和导航缓存键都会跟着错。 */
function tpDepartPickBucket() {
    return tpDepartPick === 'now' ? tpDepartBucket() : tpDepartPick;
}
/* 时段桶 + 钉住时刻 → 缓存键/几何签名里的时段片段。钉住时才带 @HH:mm：
 * 不同分钟各自成键，精度不被别时刻的样本抹平。
 * 夜间「现在出发」按小时隔离（wd-night@h23 / we@h23）：末班/首班/夜班车间隔差异极大，
 * 整夜共用一个桶会让 23:30 的结果被 06:00 的圈复用。白天班次密度稳定，
 * 保持裸桶以兼容旧缓存。这里只改缓存键，不改建图算法。 */
function tpDepartTag(bucket, pin) {
    var b = bucket || tpDepartBucket();
    if (pin) return b + '@' + pin;
    if (b === 'wd-night' || b === 'we') return b + '@h' + ('0' + new Date().getHours()).slice(-2);
    return b;
}
/* 钉住时段的出发日期：最近一个「星期几符合且时刻还没过」的日子。
 * 高德只接受有限的未来日期，逐日最多找 8 天；最坏（周五夜间→周一）也只要 3 天。 */
function tpDepartDate(hm, wk, now) {
    now = now || new Date();
    var parts = String(hm || '').split(':');
    var hh = parseInt(parts[0], 10) || 0, mm = parseInt(parts[1], 10) || 0;
    for (var i = 0; i < 8; i++) {
        var d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, hh, mm, 0, 0);
        if ((wk || []).indexOf(d.getDay()) < 0) continue;
        if (d.getTime() <= now.getTime() + 60000) continue;   // 已过（留 1 分钟余量）
        return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
    }
    return '';
}
/* 给一次换乘查询钉上出发时间。pin 为空 = 现在出发，什么也不做。
 * bucket 决定取哪一天（工作日/周末）——不能按时刻反查预设，否则「自定义工作日 10:00」
 * 会命中「周末 10:00」的 wk，日期被算成周六。
 * 必须在 search() 之前调用：SDK 只在下一次请求里读这两个字段；老版本没有该方法时静默跳过。 */
function tpApplyLeaveAt(inst, pin, bucket) {
    if (!inst || !pin || typeof inst.leaveAt !== 'function') return;
    var p = TP_DEPART_PRESET[bucket];
    if (!p) return;
    var ds = tpDepartDate(pin, p.wk);
    if (!ds) return;
    try { inst.leaveAt(pin, ds); } catch (e) { /* 忽略：退回按调用时刻规划 */ }
}
/* tag 由调用方传入（见 tpDepartTag）：圈把时段快照在 departBucket/departPin 上，
 * 导航缓存键必须用它，否则「选中早高峰、下午建圈」会按下午的桶写缓存，上午的样本复用不上。 */
function tpNavKey(cityKey, origin, node, tag) {
    /* 同名公交站可能相距两三百米（人民广场一带有多个），只按站名会在这两个站之间
     * 复用同一份导航结果。坐标量化到 3 位小数（约 100m 网格）参与键；v2 前缀让
     * 不含坐标的旧缓存自然失效，避免继续复用错误的同名站结果。 */
    return 'v2|' + String(cityKey || '') + '|' + (tag || tpDepartBucket()) + '|' +
        origin[0].toFixed(3) + ',' + origin[1].toFixed(3) + '|' +
        node.kind + '|' + Number(node.lng).toFixed(3) + ',' + Number(node.lat).toFixed(3) + '|' +
        node.name;
}
/* 出发时段选择器：③（实时圈的数据源行）与 ④（批量算通勤）两处入口共用同一状态，
 * 任一处改动都同步另一处。只影响新建/刷新的圈与之后发起的批量通勤，
 * 已在图上的圈保持自己的时段快照（改选择器不会偷偷重算旧圈）。 */
function departEls(ids) {
    var out = [];
    ids.forEach(function (id) {
        var el = document.getElementById(id);
        if (el) out.push(el);
    });
    return out;
}
function departSelects() { return departEls(['departMode', 'commuteDepartMode']); }
function departTimeInputs() { return departEls(['departTime', 'commuteDepartTime']); }
function renderDepartSelects() {
    var custom = tpIsCustomPick(tpDepartPick);
    departSelects().forEach(function (sel) {
        if (sel.options.length !== TP_DEPART_OPTIONS.length) {
            sel.innerHTML = '';
            TP_DEPART_OPTIONS.forEach(function (o) {
                var op = document.createElement('option');
                op.value = o[0];
                op.textContent = o[1];
                sel.appendChild(op);
            });
        }
        sel.value = tpDepartPick;
    });
    // 只有自定义模式才露出时刻输入框（原生 time 控件本身就是 1 分钟粒度）
    departTimeInputs().forEach(function (inp) {
        if (inp.value !== tpDepartTime) inp.value = tpDepartTime;
        inp.style.display = custom ? '' : 'none';
    });
}
function setDepartPick(v) {
    if (v !== 'now' && !TP_DEPART_PRESET[v]) v = 'now';
    if (v === tpDepartPick) { renderDepartSelects(); return; }
    tpDepartPick = v;
    try { localStorage.setItem(TP_DEPART_PICK_KEY, v); } catch (e) { /* ignore */ }
    renderDepartSelects();
    toast(v === 'now'
        ? '出发时段：现在出发（新建/刷新圈、批量通勤按调用时刻）'
        : '出发时段：' + tpDepartLabel(v) + ' ' + tpDepartHm(v) + '（新建/刷新圈、批量通勤按该时刻）');
}
/* 手填时刻：改动即视为自定义——已经是自定义就沿用其日类型，否则默认按工作日。
 * 时刻只影响之后新建/刷新的圈与批量通勤，图上已有的圈仍按自己的快照。 */
function setDepartTime(v) {
    var hm = tpNormalizeHm(v);
    if (!hm) { renderDepartSelects(); toast('请输入有效的出发时刻，格式 HH:mm（如 08:17）'); return; }
    tpDepartTime = hm;
    try { localStorage.setItem(TP_DEPART_TIME_KEY, hm); } catch (e) { /* ignore */ }
    if (!tpIsCustomPick(tpDepartPick)) {
        tpDepartPick = 'custom-wd';
        try { localStorage.setItem(TP_DEPART_PICK_KEY, tpDepartPick); } catch (e) { /* ignore */ }
    }
    renderDepartSelects();
    toast('出发时段：' + tpDepartLabel(tpDepartPick) + ' ' + hm + '（新建/刷新圈、批量通勤按该时刻）');
}
(function bindDepartSelects() {
    departSelects().forEach(function (sel) { sel.onchange = function () { setDepartPick(sel.value); }; });
    departTimeInputs().forEach(function (inp) {
        inp.onchange = function () { setDepartTime(inp.value); };
        // 回车即提交（避免填完还得点别处失焦才生效）
        inp.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } };
    });
    renderDepartSelects();
})();

function tpNavGet(key) {
    var e = tpNavCache[key];
    if (!e) return null;
    var age = Date.now() - (e.t || 0);
    if (age > TP_NAV_CACHE_TTL) return null;
    var hasSec = isFinite(e.s) && e.s > 0;
    var hasAlt = Array.isArray(e.b) && e.b.some(function (v) { return isFinite(v) && v > 0; });
    // 只剩负缓存（无方案）时按短 TTL；条目里还留着别的构成的真实时间就仍按 3 天算
    if (!hasSec && !hasAlt && age > TP_NAV_NOSOL_TTL) return null;
    return e;
}
/* 该构成是否「查过且确认无方案」。负缓存单独计时（12 小时）：条目的 b 可能还带着
 * 别的构成的 3 天真实时间，不能让一条旧的无解标记跟着一起活 3 天。 */
function navNoSolLive(e, want) {
    if (!e || !e.nq || !e.nq[want]) return false;
    return Date.now() - (e.nq[want] || 0) < TP_NAV_NOSOL_TTL;
}
/* 条目能否回答本圈类型：地铁圈要 b[1]（全程轨道），公交圈要 b[2]（全程公交）；
 * 综合圈要「最快怎么走」，只有 LEAST_TIME 策略的条目覆盖了全部构成——公交圈的
 * NO_SUBWAY 响应根本不含轨道方案，拿它当最快会凭空把圈压小。
 * 一次扫描同时给出时间与方案构成（1 全程轨道 / 2 全程公交 / 0 混合），
 * 供 navTrusted 判定；两者必须来自同一条 b 的最快方案。 */
function navHit(e, want) {
    if (!e || navNoSolLive(e, want)) return { sec: NaN, kind: 0 };
    if (e.q === want && isFinite(e.s) && e.s > 0) return { sec: e.s, kind: e.mo | 0 };
    var b = Array.isArray(e.b) ? e.b : null;
    if (!b) return { sec: NaN, kind: 0 };
    if (want === 'SUBWAY') return { sec: (isFinite(b[1]) && b[1] > 0) ? b[1] : NaN, kind: 1 };
    if (want === 'BUS') return { sec: (isFinite(b[2]) && b[2] > 0) ? b[2] : NaN, kind: 2 };
    if (e.pl !== 'LT') return { sec: NaN, kind: 0 };
    var best = Infinity, kind = 0;
    b.forEach(function (v, i) { if (isFinite(v) && v > 0 && v < best) { best = v; kind = i; } });
    return { sec: isFinite(best) ? best : NaN, kind: kind };
}
/* mo 存本次采信方案的构成（1 全程轨道 / 2 全程公交 / 0 混合）；b = 各构成的最快门到门秒
 * （索引 0/1/2，缺失为 null），跨圈复用它；q = 写入时的圈类型，pl 为策略（LT/NS）。
 * m = 目标站的方案内到达时刻，w = 最后一段步行。速度样本不再写进导航缓存：
 * 那份样本属于写缓存的圈，回放给别的圈就等于跨圈传染速度，故只在本次建图内有效。
 * m 属于「当时采信的那套方案」，跨圈命中时不回放（构成不同，下车时刻不可比）；w 与构成无关。
 * 合并写：同一站可能先被综合圈查过（b 有轨道/混合）、再被公交圈查过（只有纯公交），
 * 后一次不能把前一次已经证实的时间冲掉。 */
function tpNavPut(key, sec, kind, extra) {
    extra = extra || {};
    var old = tpNavCache[key] || null;
    var ok = isFinite(sec) && sec > 0;
    var qNow = String(extra.q || '');
    /* mo/q 是「采信方案」的属性，w/m 必须与那套方案成对。无解或失败的写入不能动它们，
     * 否则跨圈复用会拿另一套方案的最后步行去扣，把到站时刻算早；负缓存另走 nq。 */
    var e = {
        s: ok ? sec : 0, t: Date.now(),
        mo: ok ? (kind | 0) : (old ? (old.mo | 0) : 0),
        q: ok ? qNow : ((old && old.q) || qNow)
    };
    var b = Array.isArray(extra.b) ? extra.b.slice(0, 3) : null;
    if (old && Array.isArray(old.b)) {
        if (!b) b = [null, null, null];
        for (var i = 0; i < 3; i++) {
            if (!(isFinite(b[i]) && b[i] > 0) && isFinite(old.b[i]) && old.b[i] > 0) b[i] = old.b[i];
        }
    }
    if (b) e.b = b;
    // 任一来源是 LEAST_TIME，b 里就含「最快怎么走」，综合圈因此可以复用
    if (extra.p === 'LT' || (old && old.pl === 'LT')) e.pl = 'LT';
    else if (extra.p) e.pl = extra.p;
    // 不再继承/写入 v（逐线速度样本）：那属于原圈，跨圈回放会传染速度
    // m 只跟「同一圈类型」的旧值继承：q 一变说明采信的是另一套方案，旧 m 不再可比。
    // 无解写入没有新方案，保留旧 m 才与保留下来的 mo/q 成对。
    var sameQ = !!(old && old.q && old.q === qNow);
    // 成功写入时构成也变了（mo 不同），旧 m/w 属于另一套方案：navTailUsable 只看
    // mo 与命中构成是否一致，继承下来会拿旧方案的尾段/下车时刻扣新方案。
    var sameKind = !!(old && (old.mo | 0) === (kind | 0));
    if (isFinite(extra.m) && extra.m > 0) e.m = Math.round(extra.m);
    else if (old && (!ok || (sameQ && sameKind)) && isFinite(old.m)) e.m = old.m;
    // w 是「下车后走到目标」的时长，与方案构成无关，跨圈也继承；成功写入构成变了时不留
    if (isFinite(extra.w) && extra.w > 0) e.w = Math.round(extra.w);
    else if (old && (!ok || sameKind) && isFinite(old.w)) e.w = old.w;
    // 负缓存按圈类型分别记时间戳：本次查到了就清掉该类型旧的无解标记，
    // 否则线网调整后成功的结果会被一条过期的「无解」永久遮蔽
    var nq = {};
    if (old && old.nq) Object.keys(old.nq).forEach(function (k) { nq[k] = old.nq[k]; });
    if (extra.noSol && qNow) nq[qNow] = Date.now();
    else if (qNow && ok) delete nq[qNow];
    if (Object.keys(nq).length) e.nq = nq;
    tpNavCache[key] = e;
    tpTrimByTime(tpNavCache, TP_NAV_CACHE_MAX, 't', 100);
    if (!tpSpeedLocalDepth) saveJson(TP_NAV_CACHE_KEY, tpNavCache);
}
/* 旧键带圈类型（6 段），新键已去掉：升级时按去 mode 合并，并把旧 s 落进对应构成，
 * 免得同一片区把已经查过的站全部重花一遍配额。 */
(function migrateNavCache() {
    var changed = false;
    Object.keys(tpNavCache).forEach(function (k) {
        var parts = k.split('|');
        if (parts.length !== 6) return;
        var old = tpNavCache[k];
        delete tpNavCache[k];
        changed = true;
        var nk = parts.slice(0, 3).concat(parts.slice(4)).join('|');
        if (!old || tpNavCache[nk]) return;
        var mo = old.mo | 0;
        var b = [null, null, null];
        if (mo >= 0 && mo <= 2 && isFinite(old.s) && old.s > 0) b[mo] = old.s;
        tpNavCache[nk] = {
            s: old.s, t: old.t, mo: mo, q: parts[3],
            pl: parts[3] === 'BUS' ? 'NS' : 'LT', b: b,
            m: old.m, w: old.w
        };
    });
    if (changed) saveJson(TP_NAV_CACHE_KEY, tpNavCache);
})();

/* 站点 → 线路表缓存：区域检索一次可覆盖周边多个站点，跨会话复用省配额 */
var TP_STOP_CACHE_KEY = 'house_tool_transit_stop_cache';
var TP_STOP_CACHE_MAX = 900;
var TP_STOP_CACHE_TTL = 30 * 24 * 3600 * 1000;
var tpStopCache = loadJson(TP_STOP_CACHE_KEY, {});
if (!tpStopCache || typeof tpStopCache !== 'object') tpStopCache = {};

function tpStopCacheKey(cityKey, kind, name) {
    return String(cityKey || '') + '|' + kind + '|' + tpNoSpace(name);
}
function tpStopCacheGet(cityKey, kind, name, lng, lat) {
    var e = tpStopCache[tpStopCacheKey(cityKey, kind, name)];
    if (!e || !e.lines || Date.now() - (e.t || 0) > TP_STOP_CACHE_TTL) return null;
    if (isFinite(e.lng) && isFinite(e.lat) && tpDist([e.lng, e.lat], [lng, lat]) > 300) return null;
    return e.lines;
}
function tpStopCachePut(cityKey, kind, name, lng, lat, lines) {
    if (!lines || !lines.length) return;
    tpStopCache[tpStopCacheKey(cityKey, kind, name)] = {
        t: Date.now(), lng: lng, lat: lat, lines: lines.slice(0, 40)
    };
    tpTrimByTime(tpStopCache, TP_STOP_CACHE_MAX, 't', 100);
    if (!tpSpeedLocalDepth) saveJson(TP_STOP_CACHE_KEY, tpStopCache);
}

/* 地铁站名探测缓存：{城市|站名: {t, lng, lat, rad, stops:[[站名,lng,lat,[线路],来源],…]}}。
 * 命中时只把站点并回线网，不再发请求；坐标校验避免外区同名站串用，半径校验避免
 * 旧的小半径结果冒充新半径（探测半径随剩余时间/步行上限变化）。来源 's'=站名召回、
 * 'n'=周边补搜，线路排序要用它（见 loadProbeLines 的 probeLineScore）。v3 前缀让不带
 * 来源的 v2 缓存自然失效，否则旧条目会按「全部站都一样重」重新排一遍、又让环线抢先。 */
var TP_PROBE_CACHE_KEY = 'house_tool_transit_probe_cache';
var TP_PROBE_CACHE_MAX = 400;
var TP_PROBE_CACHE_TTL = 30 * 24 * 3600 * 1000;
var tpProbeCache = loadJson(TP_PROBE_CACHE_KEY, {});
if (!tpProbeCache || typeof tpProbeCache !== 'object') tpProbeCache = {};

/* 发现类缓存的只读基线：线路站序、线号上限、导航、站点线路表、地铁站探测。
 * 与逐线速度同理，建圈时都拿一份临时副本，圈内新发现不写回基线，
 * 保证连续刷新多个圈与单独刷新看到同一份起点。 */
var tpLineCacheBase = tpLineCache;
var tpMetroMaxBase = tpMetroMax;
var tpNavCacheBase = tpNavCache;
var tpStopCacheBase = tpStopCache;
var tpProbeCacheBase = tpProbeCache;
function tpClonePlain(o) { return JSON.parse(JSON.stringify(o || {})); }

function tpProbeCacheKey(cityKey, name) {
    return 'v3|' + String(cityKey || '') + '|' + tpNoSpace(name);
}
function tpProbeCacheGet(cityKey, name, lng, lat, radius) {
    var e = tpProbeCache[tpProbeCacheKey(cityKey, name)];
    if (!e || !e.stops || Date.now() - (e.t || 0) > TP_PROBE_CACHE_TTL) return null;
    if (!(e.rad >= radius)) return null;
    if (isFinite(e.lng) && isFinite(e.lat) && tpDist([e.lng, e.lat], [lng, lat]) > 1000) return null;
    return e.stops;
}
function tpProbeCachePut(cityKey, name, lng, lat, radius, stops) {
    if (!cityKey || !stops || !stops.length) return;
    tpProbeCache[tpProbeCacheKey(cityKey, name)] = {
        t: Date.now(), lng: lng, lat: lat, rad: radius, stops: stops.slice(0, 100)
    };
    tpTrimByTime(tpProbeCache, TP_PROBE_CACHE_MAX, 't', 50);
    if (!tpSpeedLocalDepth) saveJson(TP_PROBE_CACHE_KEY, tpProbeCache);
}

/* 站点剩余步行盘半径：主圈与子圈共用，同一站、同一剩余时间必须给出同一半径 */
function tpStationDiskRadius(remain, walkMs, stationRadius) {
    return Math.min(stationRadius,
        Math.max(TP_STATION_RADIUS_MIN, remain * walkMs / TP_DETOUR) + TP_STATION_RADIUS_PAD);
}

/* 子圈级别：step 分钟一条，必须严格小于主圈，最多 TP_SUB_RING_MAX 条 */
function tpSubLevels(minutes, step) {
    var out = [];
    var s = Math.floor(Number(step));
    if (!isFinite(s) || s < 1) return out;
    for (var t = s; t < minutes && out.length < TP_SUB_RING_MAX; t += s) out.push(t);
    return out;
}

/* 到站表 → 某目标时长的站点步行盘。arrivals 元素为 [lng, lat, 到达秒]。
 * 与 finish() 的站点口径一致：超过目标 + 30s 的站不参与，剩余时间折成步行半径。
 * 到站秒已含导航锚点、逐线速度与偏差系数，这里只截断，不再重新估算。 */
function tpArrivalDisks(arrivals, targetSec, walkMs, stationRadius) {
    var out = [];
    if (!arrivals || !arrivals.length) return out;
    for (var i = 0; i < arrivals.length; i++) {
        var a = arrivals[i];
        if (!a || a.length < 3) continue;
        // 只认数值：JSON 里的 null 会被 Number(null) 变成 0，当成「起点零秒到站」画出一个假盘
        if (typeof a[0] !== 'number' || typeof a[1] !== 'number' || typeof a[2] !== 'number') continue;
        var lng = a[0], lat = a[1], arr = a[2];
        if (!isFinite(lng) || !isFinite(lat) || !isFinite(arr)) continue;
        if (arr > targetSec + TP_TARGET_GRACE_SEC) continue;
        out.push({
            lng: lng, lat: lat, arrival: arr,
            radius: tpStationDiskRadius(Math.max(0, targetSec - arr), walkMs, stationRadius)
        });
    }
    return out;
}

/* 子圈几何（纯 CPU，零高德调用）：复用主圈的到站表，对每个更短的目标时长
 * 重新截断站点、按剩余时间收窄步行盘，再走与主圈相同的栅格化。
 * 所有级别共用同一批 arrival，几何随目标时长单调收窄（栅格化/平滑后边界有几十米级抖动）。 */
function tpSubRings(origin, arrivals, levels, walkMs, stationRadius) {
    var out = [];
    if (!origin || !levels || !levels.length) return out;
    levels.forEach(function (min) {
        var targetSec = min * 60;
        var st = tpArrivalDisks(arrivals, targetSec, walkMs, stationRadius);
        // 没有站点时仍要画起点步行盘：短圈可能只靠走路，不能因为 st 为空就整级丢掉
        var polys = tpIsochronePolygons(origin, targetSec * walkMs / TP_DETOUR, st);
        if (polys && polys.length) out.push({ min: min, polygons: polys });
    });
    return out;
}

/* ---------- 几何：可达站步行盘栅格化后 marching squares 合并 ----------
 * 只填起点步行盘与各可达站的剩余步行盘，绝不填充线路折线：乘客只能在车站下车，
 * 区间里的任意一点并不具备「下车后继续步行」的能力，把它算进来等于凭空放大圈。 */
function tpIsochronePolygons(origin, originR, stations) {
    var minLng = origin[0], maxLng = origin[0], minLat = origin[1], maxLat = origin[1];
    function expand(lng, lat, r) {
        var dLat = r / TP_M_PER_LAT_DEG;
        var dLng = r / tpMetersPerLngDeg(lat);
        if (lng - dLng < minLng) minLng = lng - dLng;
        if (lng + dLng > maxLng) maxLng = lng + dLng;
        if (lat - dLat < minLat) minLat = lat - dLat;
        if (lat + dLat > maxLat) maxLat = lat + dLat;
    }
    expand(origin[0], origin[1], originR);
    stations.forEach(function (st) { expand(st.lng, st.lat, st.radius); });
    var latMid = (minLat + maxLat) / 2;
    var dLat = TP_GRID_CELL / TP_M_PER_LAT_DEG;
    var dLng = TP_GRID_CELL / tpMetersPerLngDeg(latMid);
    var pad = 2;
    minLng -= pad * dLng; maxLng += pad * dLng;
    minLat -= pad * dLat; maxLat += pad * dLat;
    var nx = Math.ceil((maxLng - minLng) / dLng) + 1;
    var ny = Math.ceil((maxLat - minLat) / dLat) + 1;
    if (nx * ny > TP_GRID_MAX_CELLS) {
        var scale = Math.sqrt(nx * ny / TP_GRID_MAX_CELLS);
        dLng *= scale; dLat *= scale;
        nx = Math.ceil((maxLng - minLng) / dLng) + 1;
        ny = Math.ceil((maxLat - minLat) / dLat) + 1;
    }
    var grid = new Uint8Array(nx * ny);
    function fillDisk(lng, lat, r) {
        var cx = Math.round((lng - minLng) / dLng);
        var cy = Math.round((lat - minLat) / dLat);
        var mx = r / tpMetersPerLngDeg(lat) / dLng;
        var my = r / TP_M_PER_LAT_DEG / dLat;
        var x0 = Math.max(0, Math.floor(cx - mx)), x1 = Math.min(nx - 1, Math.ceil(cx + mx));
        var y0 = Math.max(0, Math.floor(cy - my)), y1 = Math.min(ny - 1, Math.ceil(cy + my));
        var ky = tpMetersPerLngDeg(lat);
        for (var y = y0; y <= y1; y++) {
            for (var x = x0; x <= x1; x++) {
                var ddx = (x - cx) * dLng * ky;
                var ddy = (y - cy) * dLat * TP_M_PER_LAT_DEG;
                if (ddx * ddx + ddy * ddy <= r * r) grid[y * nx + x] = 1;
            }
        }
    }
    fillDisk(origin[0], origin[1], originR);
    stations.forEach(function (st) { fillDisk(st.lng, st.lat, st.radius); });
    return tpMarchingSquares(grid, nx, ny, minLng, minLat, dLng, dLat);
}

function tpMarchingSquares(grid, W, H, minLng, minLat, dLng, dLat) {
    var segs = [];
    function v(x, y) { return grid[y * W + x] || 0; }
    function pt(x, y) { return [minLng + x * dLng, minLat + y * dLat]; }
    for (var y = 0; y < H - 1; y++) {
        for (var x = 0; x < W - 1; x++) {
            var a = v(x, y), b = v(x + 1, y), c = v(x + 1, y + 1), d = v(x, y + 1);
            var idx = a | (b << 1) | (c << 2) | (d << 3);
            if (idx === 0 || idx === 15) continue;
            var bottom = pt(x + 0.5, y), right = pt(x + 1, y + 0.5);
            var top = pt(x + 0.5, y + 1), left = pt(x, y + 0.5);
            switch (idx) {
                case 1: segs.push([left, bottom]); break;
                case 2: segs.push([bottom, right]); break;
                case 3: segs.push([left, right]); break;
                case 4: segs.push([right, top]); break;
                case 5: segs.push([left, top]); segs.push([right, bottom]); break;
                case 6: segs.push([bottom, top]); break;
                case 7: segs.push([left, top]); break;
                case 8: segs.push([top, left]); break;
                case 9: segs.push([top, bottom]); break;
                case 10: segs.push([top, right]); segs.push([bottom, left]); break;
                case 11: segs.push([top, right]); break;
                case 12: segs.push([right, left]); break;
                case 13: segs.push([right, bottom]); break;
                case 14: segs.push([bottom, left]); break;
            }
        }
    }
    var rings = tpChainSegments(segs);
    var tol = 30 / TP_M_PER_LAT_DEG;
    var simplified = [];
    rings.forEach(function (r) {
        var s = tpSimplifyRing(r, tol);
        if (s.length >= 3) {
            // 两轮三点滑动平均，弱化栅格阶梯与直角
            s = smoothClosed(s);
            s = smoothClosed(s);
            simplified.push(s);
        }
    });
    return tpRingsToPolygons(simplified);
}

function tpChainSegments(segs) {
    var map = {};
    function key(p) { return p[0].toFixed(7) + ',' + p[1].toFixed(7); }
    segs.forEach(function (s) {
        var k = key(s[0]);
        (map[k] || (map[k] = [])).push({ from: s[0], to: s[1], used: false });
    });
    var rings = [];
    Object.keys(map).forEach(function (k0) {
        var list = map[k0];
        for (var i = 0; i < list.length; i++) {
            var e = list[i];
            if (e.used) continue;
            e.used = true;
            var ring = [e.from];
            var cur = e, guard = 0;
            while (guard++ < 200000) {
                ring.push(cur.to);
                if (key(cur.to) === key(ring[0])) break;
                var cands = map[key(cur.to)];
                var next = null;
                if (cands) {
                    for (var j = 0; j < cands.length; j++) {
                        if (!cands[j].used) { next = cands[j]; break; }
                    }
                }
                if (!next) break;
                next.used = true;
                cur = next;
            }
            if (ring.length > 1 && key(ring[0]) === key(ring[ring.length - 1])) ring.pop();
            if (ring.length >= 3) rings.push(ring);
        }
    });
    return rings;
}

function tpSimplifyRing(pts, tol) {
    if (pts.length <= 4) return pts;
    var closed = pts.concat([pts[0]]);
    var keep = new Uint8Array(closed.length);
    keep[0] = keep[closed.length - 1] = 1;
    var stack = [[0, closed.length - 1]];
    var tol2 = tol * tol;
    while (stack.length) {
        var seg = stack.pop();
        var a = seg[0], b = seg[1];
        if (b - a < 2) continue;
        var ax = closed[a][0], ay = closed[a][1];
        var bx = closed[b][0], by = closed[b][1];
        var dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
        var maxD = -1, maxI = -1;
        for (var i = a + 1; i < b; i++) {
            var px = closed[i][0], py = closed[i][1], d;
            if (len2 === 0) {
                d = Math.pow(px - ax, 2) + Math.pow(py - ay, 2);
            } else {
                var t = ((px - ax) * dx + (py - ay) * dy) / len2;
                t = Math.max(0, Math.min(1, t));
                d = Math.pow(px - (ax + t * dx), 2) + Math.pow(py - (ay + t * dy), 2);
            }
            if (d > maxD) { maxD = d; maxI = i; }
        }
        if (maxD > tol2) {
            keep[maxI] = 1;
            stack.push([a, maxI]);
            stack.push([maxI, b]);
        }
    }
    var out = [];
    for (var k = 0; k < closed.length - 1; k++) if (keep[k]) out.push(closed[k]);
    return out.length >= 3 ? out : pts;
}

function tpRingArea2(ring) {
    var s = 0;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        s += (ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1]);
    }
    return s / 2;
}

function tpPointInRing(pt, ring) {
    var x = Number(pt[0]), y = Number(pt[1]), inside = false;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        var xi = Number(ring[i][0]), yi = Number(ring[i][1]);
        var xj = Number(ring[j][0]), yj = Number(ring[j][1]);
        if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
}

function tpRingCentroid(ring) {
    var a = 0, cx = 0, cy = 0;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        var f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
        a += f;
        cx += (ring[j][0] + ring[i][0]) * f;
        cy += (ring[j][1] + ring[i][1]) * f;
    }
    a *= 0.5;
    if (Math.abs(a) < 1e-12) return null;
    return { lng: cx / (6 * a), lat: cy / (6 * a), areaDeg: Math.abs(a) };
}

function tpInteriorPoint(ring, c, grids) {
    if (tpPointInRing([c.lng, c.lat], ring)) return [c.lng, c.lat];
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    ring.forEach(function (p) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
    });
    for (var g = 0; g < grids.length; g++) {
        var best = null, bd = Infinity, n = grids[g];
        for (var ix = 1; ix < n; ix++) {
            for (var iy = 1; iy < n; iy++) {
                var pt = [minX + (maxX - minX) * ix / n, minY + (maxY - minY) * iy / n];
                if (!tpPointInRing(pt, ring)) continue;
                var d = tpDist(pt, [c.lng, c.lat]);
                if (d < bd) { bd = d; best = pt; }
            }
        }
        if (best) return best;
    }
    return null;
}

// 大环作外环，落在其内部且不在已有洞里的环作洞；洞中环再作独立外环
function tpRingsToPolygons(rings) {
    var items = rings.map(function (r) {
        return { ring: r, area: Math.abs(tpRingArea2(r)) };
    }).sort(function (a, b) { return b.area - a.area; });
    var polys = [];
    items.forEach(function (it) {
        var host = null;
        for (var i = polys.length - 1; i >= 0; i--) {
            var p = polys[i];
            if (!tpPointInRing(it.ring[0], p.outer)) continue;
            var inHole = false;
            for (var h = 0; h < p.holes.length; h++) {
                if (tpPointInRing(it.ring[0], p.holes[h])) { inHole = true; break; }
            }
            if (!inHole) { host = p; break; }
        }
        if (host) host.holes.push(it.ring);
        else polys.push({ outer: it.ring, holes: [] });
    });
    return polys.map(function (p) { return [p.outer].concat(p.holes); });
}
