# 实时等时圈特殊交通审查与修复规格

> 状态：待用户批准。**当前未修改任何代码**；批准后按 `tasks.md` 分阶段执行。
> 前置：重算模型栈溢出与查询重试已修复并提交 `c83b994`，本规格只覆盖其余疑似缺陷。

## 背景与目标

审查 `index.html` 中「查询高德导航、逐站推算公交/地铁等时圈」的建模逻辑，重点覆盖全国特殊交通（打车混乘、城际铁路、磁浮、有轨电车/轻铁、支线公交、机场大巴、轮渡、夜间末班）。目标：

1. 修正会把圈明显画大/画小的建模错误；
2. 修正导致导航复核失效、缓存污染或永久失败的处理缺陷；
3. 低置信项先补验证再决定是否修，不顺手重构。

非目标：不改 `metro.html`、不引入依赖、不改 `config.yaml`、不重做步行几何（跨江圆盘仍作为已知近似记录）。

## 已确认问题（有 /tmp 合成测试证据）

### P0-1 混合圈采信打车 / 城际铁路 / 纯步行方案

- 现状：`navPlanKind`（约 L3377）对含 `TAXI`/`RAILWAY` 或纯 `WALK` 的方案返回 `0`（混合）；`navSearch`（约 L3630）对混合圈使用 `ok = kind===1||kind===2 ? ... : true` 放行 `kind=0`；`navTrusted`（约 L3958）对混合圈直接用 `true`。
- 影响：`SUBWAY,BUS` 综合圈的导航锚点可能来自「地铁+打车」「地铁+金山铁路」「纯步行」，把打车/城际铁路/步行时间当作公交地铁时间，圈虚大；还会污染 `computeNavBias` 与逐线因子。
- 改法：新增 `navPlanUsable(plan, want)`，`navSearch` 选方案与 `navTrusted` 共用：
  - `want='mix'`：至少 1 段 `SUBWAY`/`BUS`；不得含 `TAXI`；`RAILWAY` 仅当线路名通过 `tpRailName` 判为市域/城市轨道（与逐线学习同判据）；纯 `WALK` 拒绝。
  - `want='metro'`：仅 `kind===1`（现状保持）。
  - `want='bus'`：`NO_SUBWAY` 且 `kind===2`（现状保持）。
- 诊断：`__tpDebug.nav.rejectedKind` 记录被拒方案数与构成。
- 验证：合成 4 类方案单测；银南大厦 8:30 60 分钟圈对比锚点与圈面积。

### P0-2 专名线路速度制式错配

- 现状：`buildRoutes`（约 L3073）命中专名表后强制 `mode='SUBWAY'`，而 `tpSpeedClass`（约 L1657）只按名称/类型；以下线路按普通地铁 50km/h 建模：上海金山铁路（约 80）、香港机场快线（约 100+）、香港轻铁（约 30）、大连 201/202 路、长春 G54/G55 路、北京西郊线（约 25）。
- 影响：上海金山铁路被低估 → 圈虚大；香港轻铁、有轨电车被高估 → 圈虚小。
- 改法：新增 `TP_SPECIAL_CLASS`（键 `城市|规范名`）与 `tpSpeedClassFor(cityKey, name, type)`：先查该表，再走现有规则；`buildRoutes`、逐线学习、`tpRailName` 调用点统一用它。首批条目：
  - `上海|金山铁路` → `REGIONAL`
  - `香港|机场快线` → `REGIONAL`
  - `香港|轻铁线` → `LIGHTRAIL`
  - `大连|201路`、`大连|202路`、`长春|G54路`、`长春|G55路`、`北京|西郊线` → `LIGHTRAIL`
- 验证：批量断言上述线路 `speedClass`；上海金山铁路导航样本拟合速度落在 `[35,180]`。

### P0-3 磁浮档位过窄，慢速磁浮退回 220km/h 先验

- 现状：`TP_SPEED_SPEC.MAGLEV.range=[80,300]`、`prior=220`。长沙磁浮快线实测约 57km/h、北京 S1 约 30km/h，样本被范围拒绝后整条线退回 220，圈虚大。
- 改法：`MAGLEV.range` 改 `[25,300]`；新增 `TP_MAGLEV_PRIOR` 名称先验（`长沙磁浮`→60、`北京S1`→35、`S1线` 且城市北京→35），无样本时按名称取先验，查不到才用 220。
- 验证：`/tmp/test_speed.js` 复跑，57/30 的样本不再被拒。

### P0-4 支线里程低估

- 现状：`nearestOnPath` 对不在折线上的支线站返回主线最近顶点，`routeRunMeters` 用 `idx > prevIdx` 的顶点差累计。合成测试：A→D 得 2226m、D→C 得 2226m，真实均约 4437m。
- 影响：有支线的公交/有轨电车乘车时间被算快，圈偏大。
- 改法：`nearestOnPath` 返回 `{idx, along, off}`；`routeRunMeters` 区间里程 = `|along_j − along_i| + off_i + off_j`；相邻站不在同一折线时按上述公式，不再用顶点索引差。
- 验证：`/tmp/test_path2.js` 期望 A→D、D→C 均约 4437m（±5%）。

### P0-5 公交速度上限 40 拒绝机场大巴；轮渡未建模

- 现状：`TP_SPEED_SPEC.BUS.range` 上限 40。机场大巴实测约 60km/h，样本被拒后退回先验 18，圈虚小。轮渡按 BUS 建模，薄样本反推出 4.1km/h + 240s 候车（真实约 10km/h、候车约 900s）。
- 改法：
  - `BUS.range` 上限改 `70`（先验仍 18）。
  - 新增 `FERRY` 制式：`range=[3,40]`、`prior=10`、`wait=900`、`waitMin=300`、`waitMax=1800`、`hop=0`、`dwell=0`；`tpSpeedClass` 对名称含「轮渡/渡船/航线/码头」返回 `FERRY`；`tpRailName` 明确不把轮渡判轨道。
- 验证：机场大巴 60 的样本可被接收；轮渡合成样本拟合接近 10km/h、候车接近 900s。

> 追加修订（用户复查「普通公交是否估快」）：普通 `BUS` 上限回落到 45，机场大巴/高速/城际/BRT 拆为 `EXPRESSBUS`（上限 80）；公交速度与候车只取与圈同时段桶的样本，同桶无样本时退回同桶城市先验，不再跨时段套用实测速度。合成复测：真实 15km/h 的早峰公交在 3 条早峰 + 8 条平峰样本下由 24 修正为 12.99。

## P1 问题（已确认，按序修）

### P1-1 `tpLineNorm` 支线/别名归一不一致

- 证据：`tpLineNorm('S3(资阳)线')` → `S3`，`tpLineNorm('S3资阳线')` → `S3资阳线`；`有轨电车蓉2号线(支线)` 归一成主线；专名表 20 处 `query`/`alias` 与 `name` 归一后不一致。
- 改法：`tpLineNorm` 先查 `tpSpecialEntry` 规范名；括号内容为「支线」时保留 `#支线` 后缀；批量单测断言专名表所有 `name/query/alias` 对同一规范名归一一致且支线独立。

### P1-2 `looksLikeLineName` 20 字上限丢弃长公交线名

- 证据：`857路(中山公园地铁站--金汇南路吴中路)`、`陆家嘴金融城4路(陆家嘴地铁站--东绣路锦和路)` 返回 `false`，`splitStationLines` 返回空。
- 改法：先 `tpStripTailParens` 去掉方向后缀再判长度；长度上限放宽到 40。

### P1-3 `tpNavKey` 同名站冲突

- 证据：两个相距 219m 的「人民广场」公交站生成相同 key，会复用错误导航结果。
- 改法：key 增加坐标量化（3 位小数，约 100m 网格），并加版本前缀 `v2|`；旧条目自然失效，不做兼容回退。

### P1-4 `applyNavCache` 跳过模型超目标的缓存锚点

- 证据：`applyNavCache`（L3852–3858）条件 `!isFinite(n.best) || n.best > horizonSec` 直接 `return`；缓存导航已证明可达（或模型偏悲观）的站点无法成为锚点。
- 改法：仅 `!isFinite(n.best)` 时跳过；其余照常 `takeNavHit`（零请求），可加 `n.best <= horizonSec * 1.5` 防无谓回放。

### P1-5 一次 15s 超时永久 `queryState[q]='failed'`

- 证据：`amapRequest` 超时后调用方把整条线路标记 failed，本轮不再重试；重试按钮只覆盖未结束的请求。
- 改法：`amapRequest` 超时后对同一逻辑请求自动重试 1 次（`TP_API_TIMEOUT_RETRY=1`），仍失败才 reject；`queryState` 只在最终失败时置 `failed`。

### P1-6 建圈/签名可能使用全局步行半径（先验证）

- 疑点：`buildTransitPreciseRing`（约 L2559）与 `finish()`（约 L4601、L4624）使用全局 `TP_STATION_RADIUS_MAX`，而用户值 `circle.stationWalkMax` 存于圈上；建圈期间改输入框可能标签快照与几何不一致。
- 验证：建圈时修改 `#stationWalkMax`，比对标签、几何外缘与 `circleSig`。
- 若确认：`buildTransitPreciseRing` 接收 `stationWalkMax` 参数，`finish()` 用 `circle.stationWalkMax`。

### P1-7 夜间首末班未参与模型

- 现状：`stime/etime` 只用于在建线路弱证据过滤，服务窗口未参与可达性；22:30 圈仍按全天运营计算。
- 改法：`buildRoutes` 保存首末班；`relaxRoutes` 用圈的出发时刻判断服务窗口（末班 − 候车 < 0 则跳过该线），无首末班时不限制。
- 验证：合成 07:00–23:00 线路 + 22:30 圈，末班后不应可达。

### P1-8 纯地铁圈返回全混乘时写 12h 负缓存

- 现状：`want='metro'` 时若高德只返回混乘方案，`navSearch` 视为无解并写 `nq` 12 小时负缓存，站点整轮不做复核。
- 改法：`want='metro'` 且响应中存在方案但没有 `kind=1` 时，只记 `rejectedKind`，不写 `nq`。

### P1-9 长通道换乘覆盖不足

- 现状：`TP_XFER_RADIUS=400`、`TP_PLATFORM=60s`；中环—香港站、尖沙咀—尖东等长通道换乘可能漏边。
- 改法：`TP_XFER_RADIUS` 400→600；`TP_PLATFORM` 不变；`__tpDebug` 记录换乘边数量，便于核对误连。

## P2 待验证项（先测再决定，不默认修）

1. `tpNameLoose` 对嵌套括号（`地铁3号线(成都医学院(新都校区)--双流西站)`）归一失败。
2. `stationGroupKey` 从「地铁站」起截断，可能合并不同泛化站。
3. `tpCitySpeedPrior` 用挂钟时段桶而非圈的 `departBucket`，下午建「工作日早高峰 08:00」圈时先验可能偏低。
4. `special-lines.json` 异步 fetch 与建圈竞态：加载完成前建圈会用旧表签名。

## 已排除

- `refreshLearnedSpeeds`（L3136–3157）实际已比较 `speed/wait/hop/waitLearned` 数值，并非只比较布尔；此前「速度变化不重建」的疑点不成立，无需修改。

## 验证方式

1. 语法：抽取内联脚本 `new Function` 检查；`git diff --check`。
2. 合成单测（/tmp）：方案过滤、速度拟合、支线里程、lineNorm、navKey、超时重试。
3. 实机：`python3 -m http.server 8931 --bind 127.0.0.1`，验证银南大厦 8:30 60 分钟圈、成都西站 30 分钟（专名/支线）、长沙/北京磁浮、夜间 22:30 圈；观察 `__tpDebug.nav`、`lineSpeeds`、`rejectedKind`。
4. 每阶段独立提交，中文提交信息带 `fix:`/`feat:` 前缀。

## 风险与影响

- 新增 `FERRY` 制式、调整 `MAGLEV/BUS` 范围会改变速度缓存键与 `tpAlgoSig()`：仅影响新建/刷新圈，已有存档按保存签名继续命中旧几何（预期行为）。
- `tpNavKey` 升 `v2` 会使旧导航缓存全部失效，短期多耗配额；发布说明需提示。
- 混合圈收紧后锚点数量可能下降，保留 1.12 安全余量兜底。
