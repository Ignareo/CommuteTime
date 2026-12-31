/* ============ 配置与密钥管理 ============ */
function parseYAML(text) {
    var out = {};
    text.split(/\r?\n/).forEach(function (line) {
        var idx = line.indexOf(':');
        if (idx < 0 || line.trim().startsWith('#')) return;
        var key = line.slice(0, idx).trim();
        // 行尾注释只在引号外才切开：带引号的值里可以合法出现 #（如 token）
        var raw = line.slice(idx + 1), val = '', quote = '';
        for (var i = 0; i < raw.length; i++) {
            var ch = raw.charAt(i);
            if (quote) {
                val += ch;
                if (ch === quote) quote = '';
            } else if (ch === '"' || ch === "'") {
                quote = ch; val += ch;
            } else if (ch === '#') {
                break;
            } else {
                val += ch;
            }
        }
        val = val.trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        out[key] = val;
    });
    return out;
}

var AMAP_KEY = '';
var AMAP_CODE = '';
var MAPBOX_TOKEN = '';
var MAPBOX_CONFIG_TOKEN = '';   // config.yaml 的兜底值；网页设置只覆盖本机，不回写配置文件
var PLACEHOLDER_KEY = 'YOUR_KEY_HERE';
/* 默认视野是全国而不是某个城市：部署者在 config.yaml 写 map_center 就按配置来，
 * 没写时由 IP 定位落到用户所在城市（见 initApp 里的 map.getCity），全国通用。 */
var MAP_CENTER = [108.5, 34.0];         // 全国视野中心（GCJ-02），config.yaml 的 map_center 可覆盖
var MAP_ZOOM = 5;
var mapViewConfigured = false;          // config.yaml 是否显式指定了 map_center/map_zoom
var WALK_SPEED = 4.5;   // 近似步行圈配速 km/h，config.yaml walk_speed 可覆盖
var RIDE_SPEED = 9;     // 近似骑行圈配速 km/h，config.yaml ride_speed 可覆盖

function parseMapView(centerStr, zoomStr) {
    if (centerStr) {
        var parts = centerStr.split(',').map(function (s) { return parseFloat(s.trim()); });
        if (parts.length === 2 && isFinite(parts[0]) && Math.abs(parts[0]) <= 180 &&
            isFinite(parts[1]) && Math.abs(parts[1]) <= 90) {
            MAP_CENTER = parts;
            mapViewConfigured = true;
        }
    }
    if (zoomStr) {
        var z = parseInt(zoomStr, 10);
        if (isFinite(z) && z >= 2 && z <= 20) { MAP_ZOOM = z; mapViewConfigured = true; }
    }
}

function hasUsableKeys() {
    return !!(AMAP_KEY && AMAP_CODE && AMAP_KEY !== PLACEHOLDER_KEY);
}

/* 隐私模式/禁用存储时读取抛异常不能中断启动链，视为「没有本机保存值」 */
function safeLocalGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
}

function initKeys(cfgKey, cfgCode, cfgMapbox) {
    var storedKey = safeLocalGet('amap_key') || '';
    var storedCode = safeLocalGet('amap_code') || '';
    AMAP_KEY = storedKey || cfgKey || '';
    AMAP_CODE = storedCode || cfgCode || '';
    MAPBOX_CONFIG_TOKEN = cfgMapbox || '';
    MAPBOX_TOKEN = safeLocalGet('mapbox_token') || MAPBOX_CONFIG_TOKEN;

    if (!hasUsableKeys()) {
        showKeyModal(true);
    } else {
        loadAMap();
    }
}

function clearKeyInputs() {
    ['modalKey', 'modalCode', 'modalMapbox'].forEach(function (id) {
        var el = document.getElementById(id);
        if (el) el.value = '';
    });
}

/* 「清除本机设置」只删 localStorage，让页面回落到 config.yaml；按钮在无本机值时禁用 */
function updateClearButtons() {
    var saved = { amap: false, mapbox: false };
    try {
        saved.amap = !!(localStorage.getItem('amap_key') || localStorage.getItem('amap_code'));
        saved.mapbox = !!localStorage.getItem('mapbox_token');
    } catch (e) { /* ignore */ }
    var a = document.getElementById('clearAmapBtn');
    var m = document.getElementById('clearMapboxBtn');
    if (a) {
        a.disabled = !saved.amap;
        a.title = saved.amap ? '清除本机高德 Key/安全密钥，回落到 config.yaml' : '本机未保存高德密钥';
    }
    if (m) {
        m.disabled = !saved.mapbox;
        m.title = saved.mapbox ? '清除本机 Mapbox Token，回落到 config.yaml' : '本机未保存 Mapbox Token';
    }
}

function clearStoredAmap() {
    try {
        localStorage.removeItem('amap_key');
        localStorage.removeItem('amap_code');
    } catch (e) {
        toast('清除失败：浏览器存储不可用', 5000);
        return;
    }
    clearKeyInputs();
    location.reload();   // JSAPI 在启动时加载，必须重载才会换用 config.yaml 的值
}

function clearStoredMapbox() {
    try { localStorage.removeItem('mapbox_token'); }
    catch (e) { toast('清除失败：浏览器存储不可用', 5000); return; }
    MAPBOX_TOKEN = MAPBOX_CONFIG_TOKEN;
    var input = document.getElementById('modalMapbox');
    if (input) input.value = '';
    updateClearButtons();
    toast(MAPBOX_TOKEN ? '已清除本机 Mapbox Token，当前使用 config.yaml' : '已清除本机 Mapbox Token，当前未配置', 5000);
}

/* 一个弹窗配置任意组合：只填高德、只填 Mapbox、都填，或都不填（不修改已有配置）。
 * 高德改动需要 reload 才会重新加载 JSAPI；只改 Mapbox 则直接更新内存值。 */
function saveCredentials(k, c, m) {
    k = String(k || '').trim(); c = String(c || '').trim(); m = String(m || '').trim();
    var wantAmap = !!(k || c), wantMapbox = !!m;
    if (wantAmap && (!k || !c)) { toast('高德 Key 和安全密钥要一起填写'); return false; }
    if (!wantAmap && !wantMapbox) {
        clearKeyInputs();
        updateClearButtons();
        // 首次无密钥时不能借「空保存」绕过强制弹窗，否则页面没有 loadAMap 入口
        if (!hasUsableKeys()) {
            toast('未填写配置；地图功能仍需高德密钥，请在上方填写', 5000);
        } else {
            keyModalForced = false;
            hideKeyModal();
        }
        return true;
    }
    try {
        if (wantAmap) {
            localStorage.setItem('amap_key', k);
            localStorage.setItem('amap_code', c);
        }
        if (wantMapbox) localStorage.setItem('mapbox_token', m);
    } catch (e) {
        toast('保存失败：浏览器存储不可用，请检查隐私模式或存储空间', 5000);
        return false;
    }
    clearKeyInputs();
    if (wantAmap) { location.reload(); return true; }
    MAPBOX_TOKEN = m;
    updateClearButtons();
    // 弹窗文案允许只填 Mapbox，但 index.html 的地图仍依赖高德；缺高德时必须保持强制弹窗
    if (!keyModalForced || hasUsableKeys()) {
        keyModalForced = false;
        hideKeyModal();
    }
    toast('Mapbox Token 已保存' + (hasUsableKeys()
        ? '，可新建/刷新 Mapbox 圈'
        : '；高德密钥仍需配置，请在上方继续填写'), 5000);
    return true;
}

/* 换密钥入口：顶部按钮为主，页脚为兜底；错误提示条只提示并指向顶部按钮，弹窗不回显密钥 */
function bindRekey(id) {
    var el = document.getElementById(id);
    if (el) el.onclick = function (e) { if (e) e.preventDefault(); showKeyModal(false); };
}
bindRekey('headerRekeyBtn');
bindRekey('rekeyLink');
document.getElementById('clearAmapBtn').onclick = clearStoredAmap;
document.getElementById('clearMapboxBtn').onclick = clearStoredMapbox;
document.getElementById('keyIssueDismissBtn').onclick = clearKeyIssue;
updateClearButtons();

/* 密钥格式正确但服务不可用（域名/Key/安全密钥/服务类型）：只提示，不弹窗打断当前操作 */
var keyIssueShown = {};
function onKeyProblem(code, detail) {
    if (keyIssueShown[code]) return;
    keyIssueShown[code] = true;
    var text;
    if (code === 'INVALID_USER_DOMAIN') {
        text = '密钥格式正确但域名校验失败：' + (detail || location.host) + ' 不在该 Key 的白名单中。';
    } else if (code === 'API_BAD_KEY') {
        text = '密钥无效或服务未开通：请确认 Key 类型为「Web端(JS API)」且安全密钥匹配。';
    } else {
        text = '密钥不可用（' + code + '）：请检查 Key、安全密钥与服务类型。';
    }
    var banner = document.getElementById('keyIssueBanner');
    if (banner) {
        banner.querySelector('.txt').textContent = text;
        banner.classList.add('show');
    }
    var dismiss = document.getElementById('keyIssueDismissBtn');
    if (dismiss) dismiss.hidden = false;
    toast(text + ' 可在页面顶部「更换密钥」重新配置。', 6000);
}
function clearKeyIssue() {
    var banner = document.getElementById('keyIssueBanner');
    if (banner) banner.classList.remove('show');
    var dismiss = document.getElementById('keyIssueDismissBtn');
    if (dismiss) dismiss.hidden = true;
    // 允许同一错误在用户关闭提示后再次发生时重新提示
    keyIssueShown = {};
}

var keyModalForced = false;
function showKeyModal(forced) {
    keyModalForced = !!forced;
    clearKeyIssue();
    updateClearButtons();
    document.getElementById('keyModal').classList.add('show');
    setTimeout(function () { document.getElementById('modalKey').focus(); }, 0);
}
function hideKeyModal() {
    /* 首次无密钥时 ✕/遮罩/Esc 都不能绕过；已有密钥时仍能正常关掉弹窗 */
    if (keyModalForced && !hasUsableKeys()) {
        toast('请先配置高德密钥后再使用');
        return;
    }
    keyModalForced = false;
    document.getElementById('keyModal').classList.remove('show');
}

/* 弹窗键盘交互：Tab 焦点在弹窗内循环；Esc 可在弹窗上或文档级处理 */
function bindModalKeys(modal, selector, onEsc, documentEsc) {
    function esc(e) {
        if (e.key !== 'Escape' && e.key !== 'Esc') return false;
        onEsc(); e.preventDefault(); return true;
    }
    modal.addEventListener('keydown', function (e) {
        if (!documentEsc && esc(e)) return;
        if (e.key !== 'Tab' || (documentEsc && !modal.classList.contains('show'))) return;
        var xs = modal.querySelectorAll(selector);
        if (!xs.length) return;
        var first = xs[0], last = xs[xs.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    if (documentEsc) document.addEventListener('keydown', function (e) {
        if (modal.classList.contains('show')) esc(e);
    });
}
bindModalKeys(document.getElementById('keyModal'), '.modal-box input, .modal-box button, .modal-box a[href]', hideKeyModal, false);

document.getElementById('modalSaveBtn').onclick = function () {
    var k = document.getElementById('modalKey').value;
    var c = document.getElementById('modalCode').value;
    var m = document.getElementById('modalMapbox').value;
    saveCredentials(k, c, m);   // 高德改动会 reload；只改 Mapbox 则原地关闭
};

/* 关闭按钮 + 点击外部空白区域关闭 */
document.getElementById('keyModalClose').onclick = hideKeyModal;
document.getElementById('keyModal').addEventListener('mousedown', function (e) {
    if (e.target === this) hideKeyModal();
});

/* 精确路网圈说明图标：悬停显示；移动端点击切换，点别处收起 */
(function () {
    var icon = document.getElementById('preciseInfo');
    if (!icon) return;
    icon.addEventListener('click', function (e) {
        e.stopPropagation();
        icon.classList.toggle('open');
    });
    icon.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            icon.classList.toggle('open');
        }
    });
    document.addEventListener('click', function (e) {
        if (!icon.contains(e.target)) icon.classList.remove('open');
    });
})();

/* 配速来自 config.yaml（开发者配置，页面无入口）；缺省/越界保持默认值 */
function applySpeedConfig(walkVal, rideVal) {
    var w = parseFloat(walkVal), r = parseFloat(rideVal);
    if (isFinite(w) && w > 0 && w <= 20) WALK_SPEED = w;
    if (isFinite(r) && r > 0 && r <= 40) RIDE_SPEED = r;
}

/* 下车后步行半径上限：config.yaml 给默认值，用户可在网页改并存 localStorage（用户值优先）。
 * 限制在 [下限, 硬上限]，越界卡到边界；硬上限防止设得过大拖慢几何生成。 */
var STATION_WALK_MAX_KEY = 'house_tool_station_walk_max';
function clampStationRadius(v) {
    var n = parseFloat(v);
    if (!isFinite(n)) return null;
    return Math.max(TP_STATION_RADIUS_MIN, Math.min(TP_STATION_RADIUS_HARD_MAX, n));
}
function applyStationRadiusConfig(val) {
    var v = clampStationRadius(val);
    if (v !== null) TP_STATION_RADIUS_MAX = v;
}
function syncStationWalkInput() {
    var inp = document.getElementById('stationWalkMax');
    if (inp) inp.value = TP_STATION_RADIUS_MAX;
}
/* 网页输入：clamp → 写全局 → 存 localStorage → 回写输入框（显示卡住后的值） */
function onStationWalkMaxChange() {
    var inp = document.getElementById('stationWalkMax');
    if (!inp) return;
    var v = clampStationRadius(inp.value);
    if (v === null) { syncStationWalkInput(); toast('请输入有效的米数'); return; }
    TP_STATION_RADIUS_MAX = v;
    try { localStorage.setItem(STATION_WALK_MAX_KEY, String(v)); } catch (e) { /* ignore */ }
    syncStationWalkInput();
    toast('下车后步行上限已设为 ' + v + ' 米（新建/刷新圈生效，已有圈不变）');
}

/* 先读配置再加载地图：这里只发起请求并保存结果，解析与初始化放到 boot.js，
 * 等所有模块定义就绪后再消费，避免拆分文件后配置回调早于 loadAMap/initApp 定义执行。 */
var configTextPromise = fetch('config.yaml')
    .then(function (r) { return r.text(); })
    .catch(function () { return null; });

function toast(msg, ms) {
    var t = document.getElementById('toast');
    t.textContent = msg;
    t.style.display = 'block';
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { t.style.display = 'none'; }, ms || 2500);
}

/* ============ 进度浮条：精确路网圈与批量通勤共用（两者各自有禁用态，不会并发） ============ */
function progressBar() { return document.getElementById('progBar'); }
/* 重试按钮只在「确实有未结束的高德请求」时出现：本地重算/生成几何阶段没有请求可重发，
 * 显示一个点了只会报错的按钮没有意义。 */
function refreshProgRetry() {
    var bar = progressBar();
    var btn = document.getElementById('progRetry');
    if (!btn) return;
    btn.style.display = (bar.style.display !== 'none' && bar._onRetry && API_LIVE_RETRY) ? '' : 'none';
}
function progressShow(text, onCancel, onRetry) {
    var bar = progressBar();
    bar._onCancel = onCancel || null;
    bar._onRetry = onRetry || null;
    bar._retrying = false;
    bar.querySelector('.fill').style.width = '0%';
    bar.querySelector('.txt').textContent = text;
    document.getElementById('progCancel').style.display = onCancel ? '' : 'none';
    bar.style.display = 'flex';
    refreshProgRetry();
}
function progressUpdate(done, total, text) {
    var bar = progressBar();
    var pct = total ? Math.round(done / total * 100) : 0;
    bar.querySelector('.fill').style.width = pct + '%';
    bar.querySelector('.txt').textContent = (text ? text + ' ' : '') + done + '/' + total + '（' + pct + '%）';
    refreshProgRetry();
}
function progressHide() {
    var bar = progressBar();
    bar.style.display = 'none';
    bar._onCancel = null;
    bar._onRetry = null;
    bar._retrying = false;
    refreshProgRetry();
}
document.getElementById('progCancel').onclick = function () {
    var bar = progressBar();
    var fn = bar._onCancel;
    if (!fn) return;
    bar._onCancel = null;
    fn();
};
/* 重试：由具体任务决定语义（实时圈是「只重发当前在途的高德请求」，不重启流程）。
 * 1.2 秒内只响应一次，避免连点重复重发。 */
document.getElementById('progRetry').onclick = function () {
    var bar = progressBar();
    if (!bar._onRetry || bar._retrying) return;
    bar._retrying = true;
    setTimeout(function () { bar._retrying = false; }, 1200);
    bar._onRetry();
};

/* 首屏引导条（关闭后写入 localStorage，不再显示） */
(function initGuideBar() {
    if (safeLocalGet('house_tool_guide_closed') === '1') return;
    var bar = document.getElementById('guideBar');
    bar.style.display = 'flex';
    document.getElementById('guideClose').onclick = function () {
        bar.style.display = 'none';
        try { localStorage.setItem('house_tool_guide_closed', '1'); } catch (e) { /* ignore */ }
    };
})();

/* 移动端面板抽屉：点击循环 46% → 85% → 收起；支持 touch 拖拽实时调高、松手吸附最近档位（桌面端按钮隐藏） */
(function initPanelDrawer() {
    var grab = document.getElementById('panelGrab');
    var panel = document.getElementById('panel');
    var states = ['', 'h-full', 'h-min'];
    var labels = ['▲ 展开面板', '▼ 收起面板', '▲ 恢复面板'];
    var cur = 0;
    grab.addEventListener('click', function () {
        if (grab._dragged) { grab._dragged = false; return; }   // 拖拽结束的抬手 click 不再切档
        if (states[cur]) panel.classList.remove(states[cur]);
        cur = (cur + 1) % states.length;
        if (states[cur]) panel.classList.add(states[cur]);
        grab.textContent = labels[cur];
        if (typeof map !== 'undefined' && map) map.resize();
    });
    var startY = 0, startH = 0, dragging = false;
    grab.addEventListener('touchstart', function (e) {
        if (window.innerWidth > 768) return;
        startY = e.touches[0].clientY;
        startH = panel.offsetHeight;
        dragging = true;
        grab._dragged = false;
        panel.style.transition = 'none';   // 拖拽跟手期间禁掉高度过渡
    }, { passive: true });
    grab.addEventListener('touchmove', function (e) {
        if (!dragging) return;
        var dy = startY - e.touches[0].clientY;   // 手指上推 = 面板变高
        if (!grab._dragged && Math.abs(dy) < 8) return;   // 位移 <8px 视为点击
        grab._dragged = true;
        var vh = window.innerHeight;
        var h = Math.min(vh * 0.85, Math.max(92, startH + dy));
        panel.classList.remove('h-full');
        panel.classList.remove('h-min');
        panel.style.height = h + 'px';
        e.preventDefault();
    }, { passive: false });
    grab.addEventListener('touchend', function () {
        if (!dragging) return;
        dragging = false;
        panel.style.transition = '';
        if (!grab._dragged) return;   // 视为点击，交给 click 循环切档
        var vh = window.innerHeight;
        var h = panel.offsetHeight;
        var snaps = [92, vh * 0.46, vh * 0.85];   // 对应档位 h-min / 默认 46% / h-full
        var stateIdx = [2, 0, 1];
        var best = 0;
        for (var i = 1; i < snaps.length; i++) {
            if (Math.abs(h - snaps[i]) < Math.abs(h - snaps[best])) best = i;
        }
        if (states[cur]) panel.classList.remove(states[cur]);
        cur = stateIdx[best];
        if (states[cur]) panel.classList.add(states[cur]);
        grab.textContent = labels[cur];
        panel.style.height = h + 'px';   // 从拖拽高度过渡到吸附档位
        void panel.offsetHeight;
        panel.style.height = '';
        if (typeof map !== 'undefined' && map) map.resize();
    });
})();

/* 时长快捷 chips 的通用渲染：点击把分钟数写入目标输入框，仍可手输 */
function fillMinuteChips(box, values, targetId) {
    box.innerHTML = '';
    values.forEach(function (m) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'ghost min-chip';
        b.textContent = m + ' 分钟';
        b.onclick = function () { document.getElementById(targetId).value = m; };
        box.appendChild(b);
    });
}
/* 时长快捷 chips：实时线网圈到 120 分钟，步行/骑行到 90，旧到达圈/Mapbox 到 60 */
function renderMinChips() {
    var box = document.getElementById('minChips');
    var mode = document.getElementById('mode').value;
    var isTransit = mode === 'SUBWAY,BUS' || mode === 'SUBWAY' || mode === 'BUS';
    var precise = isTransit && (document.getElementById('transitDataMode') || {}).value === 'precise';
    var opts = precise ? [15, 30, 45, 60, 90, 120]
        : (mode === 'walk' || mode === 'ride') ? [15, 30, 45, 60, 90]
        : [15, 30, 45, 60];
    fillMinuteChips(box, opts, 'minutes');
}
document.getElementById('mode').onchange = renderMinChips;
var dmChips = document.getElementById('transitDataMode');
if (dmChips) dmChips.addEventListener('change', renderMinChips);
renderMinChips();

/* 转义后拼入 innerHTML / 高德 label，避免 POI 名或分享链接 ?name= 注入 HTML */
function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
}

/* ============ 高德 API 调用治理：令牌桶限流 + 错误识别 + 指数退避重试 ============ */
/* 实测同一 key 并发 30 次检索只有 5 次成功（其余 CUQPS_HAS_EXCEEDED_THE_LIMIT），
   故统一限到 3 次/秒，且不再允许突发（容量 1），避免瞬间打满 QPS */
var API_BUCKET = { capacity: 1, tokens: 1, refillPerMs: 3 / 1000, last: Date.now() };
function apiThrottleWait() {
    var now = Date.now();
    API_BUCKET.tokens = Math.min(API_BUCKET.capacity, API_BUCKET.tokens + (now - API_BUCKET.last) * API_BUCKET.refillPerMs);
    API_BUCKET.last = now;
    // 先预占令牌再算等待：同一 tick 的 N 个请求依次得到 0/333/667ms，
    // 否则它们看到同一个余量、算同一个延迟，随后同时发出（又触发 CUQPS 重试）
    API_BUCKET.tokens -= 1;
    if (API_BUCKET.tokens >= 0) return 0;
    return Math.ceil(-API_BUCKET.tokens / API_BUCKET.refillPerMs);
}
var API_RETRY_MAX = 4;
var API_RETRYABLE = /CUQPS|QPS|TOO_FREQUENT|OVER_FLOW/i;
var API_QUOTA_OUT = /DAILY_QUERY_OVER_LIMIT|QUOTA_PLAN_RUN_OUT/i;
var API_BAD_KEY = /INVALID_USER_KEY|INVALID_USER_SCODE|USER_KEY_PLAT_NOMATCH|SERVICE_NOT_AVAILABLE/i;
var apiWarnToastAt = 0;

/* 「重试」按钮用：记录当前仍未结束的逻辑请求（含限流/退避等待），可立即重发。
 * 只重发、不推进调用方状态机——旧请求的回调（含 15s 超时）整批作废，
 * 否则重试后旧回调以 error/empty 返回，会把线路查询标成 failed、把导航写进负缓存。 */
var API_LIVE_RETRY = null;
function apiRetryInFlight() {
    var h = API_LIVE_RETRY;
    if (!h) return false;
    API_LIVE_RETRY = null;
    return (typeof h.retry === 'function' ? h.retry() : h()) !== false;
}

// 统一封装一次高德异步调用：
//   opts.run(cb)          发起调用，结果通过 cb(status, result) 回传
//   opts.isSuccess(s, r)  判定业务成功（如 complete 且确有数据）
//   opts.onDone(state, r) state ∈ success | empty（调用完成但无数据） | error（失败或重试耗尽）
// QPS/并发限流自动指数退避重试；配额耗尽、密钥无效给出明确提示；其余失败直接返回由调用方处理。
function amapRequest(label, opts) {
    var statusRetries = 0;   // 业务限流错误的重试次数
    var throwRetries = 0;    // run() 同步抛异常的重试次数
    var timeoutRetries = 0;  // 15s 无回调的自动重试次数（只重试 1 次）
    var reqDone = false;     // 最终结果已经交给调用方
    var queueTimer = null;   // 限流/退避等待：这段时间没有在途回调，但逻辑请求仍未结束
    var live = null;         // 当前真正在途的一次 attempt
    function finishReq(state, result) {
        if (reqDone) return;
        reqDone = true;
        if (API_LIVE_RETRY === reqHandle) API_LIVE_RETRY = null;
        refreshProgRetry();
        opts.onDone(state, result);
    }
    /* 重试按钮：作废在途 attempt 或退避计时器，立刻重发同一次逻辑请求。
     * 调用方状态机不推进——旧回调（含 15s 超时）整批作废，进度与已查样本都保留。 */
    function retryNow() {
        if (reqDone) return false;
        if (live) { live.cancel(); live = null; }
        if (queueTimer) { clearTimeout(queueTimer); queueTimer = null; }
        if (API_LIVE_RETRY !== reqHandle) API_LIVE_RETRY = reqHandle;
        refreshProgRetry();
        issue(0);
        return true;
    }
    var reqHandle = { retry: retryNow };
    function issue(delay) {
        queueTimer = setTimeout(function () {
            queueTimer = null;
            if (reqDone) return;
            var settled = false, timer = null, attempt = null;
            function once(status, result) {
                if (settled || reqDone) return;
                settled = true;
                if (timer) clearTimeout(timer);
                if (live === attempt) live = null;
                done(status, result);
            }
            /* JSAPI 在每日配额耗尽或网络中断时可能永远不回调：没有兜底会把整个建圈
             * 卡在「检索站点线路 39/1100」，用户只能取消。15s 视为失败，但先自动
             * 重发一次同一个逻辑请求——单次抖动就让整条线路整轮 failed 太浪费；
             * 第二次仍无回调才交给调用方处理。 */
            timer = setTimeout(function () {
                if (timeoutRetries < 1 && attempt.cancel()) {
                    timeoutRetries++;
                    issue(0);
                    return;
                }
                once('error', { info: 'TIMEOUT' });
            }, 15000);
            attempt = {
                cancel: function () {
                    if (settled) return false;
                    settled = true;
                    if (timer) clearTimeout(timer);
                    timer = null;
                    if (live === attempt) live = null;
                    return true;
                }
            };
            live = attempt;
            try {
                opts.run(once);
            } catch (e) {
                // 重试前先把本次作废并清掉超时器，否则旧计时器会在重试期间误判 TIMEOUT
                if (settled) return;
                if (throwRetries < 2) {
                    throwRetries++;
                    attempt.cancel();
                    queueTimer = setTimeout(function () {
                        queueTimer = null;
                        if (!reqDone) issue(0);
                    }, 600);
                    return;
                }
                once('error', { info: String(e && e.message || e) });
            }
        }, typeof delay === 'number' ? delay : apiThrottleWait());
    }
    function warn(msg) {
        if (Date.now() - apiWarnToastAt < 8000) return;
        apiWarnToastAt = Date.now();
        toast(label + '：' + msg, 6000);
    }
    function done(status, result) {
        if (opts.isSuccess(status, result)) { finishReq('success', result); return; }
        // 失败时高德有时直接返回错误码字符串（如 CUQPS_HAS_EXCEEDED_THE_LIMIT），而非 info 字段
        var info = typeof result === 'string' ? result : String((result && (result.info || result.errorInfo)) || '');
        if (API_RETRYABLE.test(info) && statusRetries < API_RETRY_MAX) {
            statusRetries++;
            // 退避期间保留 API_LIVE_RETRY：重试按钮能立刻打断退避、重发同一次请求
            issue(Math.min(400 * Math.pow(2, statusRetries), 8000));
            return;
        }
        if (API_QUOTA_OUT.test(info)) warn('今日配额已用尽，请稍后重试');
        else if (API_BAD_KEY.test(info)) onKeyProblem('API_BAD_KEY');
        finishReq((status === 'complete' || status === 'no_data') ? 'empty' : 'error', result);
    }
    API_LIVE_RETRY = reqHandle;
    refreshProgRetry();
    issue();
}

function pagedPlaceSearch(label, type, extensions, maxPages, run, isSuccess, ctrl, page, acc, done) {
    var ps = new AMap.PlaceSearch({ type: type, pageSize: TP_AREA_PAGE, pageIndex: page, extensions: extensions });
    amapRequest(label, {
        run: function (cb) { run(ps, cb); },
        isSuccess: isSuccess,
        onDone: function (status, result) {
            if (ctrl && ctrl.aborted) return;
            if (status === 'success') {
                var pois = (result.poiList && result.poiList.pois) || [];
                acc = acc.concat(pois);
                if (pois.length >= TP_AREA_PAGE && page < maxPages) {
                    setTimeout(function () { pagedPlaceSearch(label, type, extensions, maxPages, run, isSuccess, ctrl, page + 1, acc, done); }, 200);
                    return;
                }
            }
            done(acc);
        }
    });
}

function fillSelect(sel, items, toValue, toLabel, empty, skipSameCount) {
    if (skipSameCount && sel.options.length === items.length) return;
    var prev = sel.value;
    sel.innerHTML = '';
    items.forEach(function (x) {
        var o = document.createElement('option');
        o.value = toValue(x); o.textContent = toLabel(x); sel.appendChild(o);
    });
    if (!items.length && empty) {
        var o = document.createElement('option');
        o.value = ''; o.textContent = empty; sel.appendChild(o);
    } else if (prev && items.some(function (x) { return String(toValue(x)) === String(prev); })) sel.value = prev;
}

/* ============ 通勤结果缓存（同起点坐标 + 同候选点跨会话复用，省配额） ============ */
// loadJson 的 fallback 处理 null/解析失败；再补一次 || {} 以保持旧版对 0/false/'' 的回退口径
var commuteCache = loadJson('house_tool_commute_cache', {}) || {};

function persistCommuteCache() {
    commuteCache = trimByInsertion(commuteCache, 900, 500);
    saveJson('house_tool_commute_cache', commuteCache);
}

// 批量计算时每个 item 都会调用，防抖合并写盘，避免几百次整包序列化卡顿
var persistTimer = null;
function schedulePersistCache() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persistCommuteCache, 800);
}

/* ============ 候选地点解析缓存：成功即保存，失败不覆盖，下次导入优先复用 ============ */
var GEO_CACHE_KEY = 'house_tool_geocode_cache';
var IMPORTED_KEY = 'house_tool_imported_pois';

function loadJson(key, fallback) {
    try {
        var raw = localStorage.getItem(key);
        if (!raw) return fallback;
        var v = JSON.parse(LZString.decompressFromUTF16(raw));
        return v == null ? fallback : v;
    } catch (e) { return fallback; }
}
function saveJson(key, value) {
    try {
        localStorage.setItem(key, LZString.compressToUTF16(JSON.stringify(value)));
        return true;
    } catch (e) { return false; }
}
/* 按插入顺序保留最近 keep 条：超过 max 才裁剪。返回新对象，调用方需接住返回值。
 * 注意与按时间排序的裁剪区分——对象对已有 key 重新赋值不会移动插入位置。 */
function trimByInsertion(cache, max, keep) {
    if (Object.keys(cache).length <= max) return cache;
    var out = {};
    if (keep > 0) Object.keys(cache).slice(-keep).forEach(function (k) { out[k] = cache[k]; });
    return out;
}
/* lz-string 压缩缓存的通用读取：TTL 过期或解压/解析失败即删条目并回写；
 * 解压为空串属于旧数据，只返回 null、不删（与既有圈几何/线路缓存口径一致）。
 * validate 可选，用于额外拒绝空几何。 */
function readCompressedEntry(cache, key, ttl, persist, validate) {
    var e = cache[key];
    if (!e || !e.g) return null;
    if (Date.now() - e.t > ttl) { delete cache[key]; persist(); return null; }
    try {
        var s = LZString.decompressFromUTF16(e.g);
        if (!s) return null;
        var v = JSON.parse(s);
        return validate && !validate(v) ? null : v;
    } catch (err) {
        delete cache[key];
        persist();
        return null;
    }
}

var geocodeCache = loadJson(GEO_CACHE_KEY, {});
var importedPois = loadJson(IMPORTED_KEY, []);
if (!Array.isArray(importedPois)) importedPois = [];

function geoKey(kw, city) {
    // 城市去掉「市」后缀，避免 map.getCity 与配置里“上海市/上海”两种写法各存一份
    return String(city || '').replace(/市$/, '').trim() + '|' + String(kw || '').replace(/\s+/g, ' ').trim();
}
function poiFromEntry(e) {
    return { id: e.id || '', name: e.name || '', address: e.address || '', location: new AMap.LngLat(e.lng, e.lat) };
}
function poiEntry(poi) {
    return { id: poi.id || '', name: poi.name || '', address: poi.address || '', lng: poi.location.lng, lat: poi.location.lat };
}
function entryKey(e) {
    return e.id || (e.name + '@' + e.lng + ',' + e.lat);
}
/* 记录一次成功定位：有关键词时写入检索缓存；同时写入导入点列表供下次启动恢复 */
function rememberPoi(poi, kw, city) {
    if (!poi || !poi.location) return;
    var e = poiEntry(poi);
    if (kw) {
        geocodeCache[geoKey(kw, city)] = e;
        geocodeCache = trimByInsertion(geocodeCache, 500, 400);
        saveJson(GEO_CACHE_KEY, geocodeCache);
    }
    importedPois = importedPois.filter(function (x) { return entryKey(x) !== entryKey(e); });
    importedPois = importedPois.concat([e]).slice(-300);
    saveJson(IMPORTED_KEY, importedPois);
}
/* 启动时恢复上次导入成功的候选点，坐标来自缓存，不再消耗检索配额 */
function restoreImportedPois() {
    importedPois.forEach(function (e) {
        if (!e || !Number.isFinite(e.lng) || !Number.isFinite(e.lat)) return;
        var poi = poiFromEntry(e);
        if (!communities[poiKey(poi)]) addCommunity(poi, 'import');
    });
    refreshMembership();
    renderPoiList();
}

function coordKey(l) { return l.lng.toFixed(5) + ',' + l.lat.toFixed(5); }
function currentWalkSpeed() {
    return (isFinite(WALK_SPEED) && WALK_SPEED > 0 && WALK_SPEED <= 20) ? WALK_SPEED : 4.5;
}
function currentRideSpeed() {
    return (isFinite(RIDE_SPEED) && RIDE_SPEED > 0 && RIDE_SPEED <= 40) ? RIDE_SPEED : 9;
}

/* 闭合折线三点滑动平均，弱化二分边界的锯齿 */
function smoothClosed(pts) {
    if (!pts || pts.length < 5) return pts;
    var out = [];
    for (var i = 0; i < pts.length; i++) {
        var a = pts[(i - 1 + pts.length) % pts.length], b = pts[i], c = pts[(i + 1) % pts.length];
        out.push([(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3]);
    }
    return out;
}

/* 精确步行/骑行等时圈：RAYS 个方向各用真实路径规划二分「minutes 分钟内可达」的边界
   ctrl（可选）= {aborted:false} 取消信号：置 aborted 后在飞请求结果全部丢弃，onDone 不再触发 */
function buildPreciseRing(center, mode, minutes, onProgress, onDone, ctrl) {
    var RAYS = 24, STEPS = 8, CONC = 4;
    var speedKmH = (mode === 'walk') ? currentWalkSpeed() : currentRideSpeed();
    var targetSec = minutes * 60;
    var maxR = speedKmH / 3.6 * targetSec * 1.8;   // 扫描上限按 1.8 倍绕行系数估计
    var kx = 111320 * Math.cos(center[1] * Math.PI / 180), ky = 110540;
    var results = new Array(RAYS);
    var started = 0, finished = 0;

    function ptAt(i, r) {
        var a = 2 * Math.PI * i / RAYS;
        return [center[0] + r * Math.cos(a) / kx, center[1] + r * Math.sin(a) / ky];
    }
    function routeSec(target, cb) {
        var searcher = (mode === 'walk') ? new AMap.Walking() : new AMap.Riding();
        amapRequest(MODE_LABEL[mode] + '圈', {
            run: function (cb2) { searcher.search(center, target, cb2); },
            isSuccess: function (s, r) { return s === 'complete' && !!(r && r.routes && r.routes.length); },
            onDone: function (status, result) {
                cb(status === 'success' ? result.routes[0].time : null);
            }
        });
    }
    function ray(i) {
        var lo = 0, hi = maxR, step = 0;
        routeSec(ptAt(i, hi), function (t) {
            if (ctrl && ctrl.aborted) return;   // 取消后不再发剩余射线/二分请求
            // 上限可达：边界超出扫描范围，钳制到 maxR
            if (t != null && t <= targetSec) { results[i] = { r: maxR }; finishOne(); return; }
            (function bisect() {
                if (ctrl && ctrl.aborted) return;
                if (step >= STEPS) { results[i] = { r: (lo + hi) / 2 }; finishOne(); return; }
                step++;
                var mid = (lo + hi) / 2;
                routeSec(ptAt(i, mid), function (t2) {
                    if (ctrl && ctrl.aborted) return;
                    if (t2 != null && t2 <= targetSec) lo = mid; else hi = mid;
                    bisect();
                });
            })();
        });
    }
    function finishOne() {
        if (ctrl && ctrl.aborted) return;   // 已取消：丢弃在飞请求的结果，不再推进
        finished++;
        if (onProgress) onProgress(finished, RAYS);
        pump();
    }
    function pump() {
        while (started < RAYS && started - finished < CONC) ray(started++);
        if (finished === RAYS) {
            var pts = [];
            for (var i = 0; i < RAYS; i++) {
                if (results[i]) pts.push(ptAt(i, results[i].r));
            }
            onDone(pts.length >= 6 ? smoothClosed(pts) : pts);
        }
    }
    pump();
}
