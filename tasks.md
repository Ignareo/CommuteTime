# 任务清单 — 实时等时圈特殊交通审查与修复

> 规格见 `spec.md`。每个阶段独立验证并提交；未获批准前不执行。

## 阶段 1：混合圈方案过滤（P0-1）

- [x] 新增 `navPlanUsable(plan, want)`：混合圈需 ≥1 段 SUBWAY/BUS、禁 TAXI、RAILWAY 仅市域/城市轨道、拒纯 WALK
- [x] `navSearch` 选方案改用 `navPlanUsable`；`want='metro'/'bus'` 行为保持不变
- [x] `navTrusted` 改用 `navPlanUsable`，混合圈不再无条件 true
- [x] `__tpDebug.nav.rejectedKind` 记录被拒方案构成
- [x] 合成单测：地铁+打车、地铁+金山铁路、纯步行、正常混乘
- [x] `node --check` + `git diff --check`
- [x] 提交：`fix: 混合圈不再采信打车/城际铁路/纯步行导航方案`

## 阶段 2：速度制式修正（P0-2/P0-3/P0-5）

- [x] 新增 `TP_SPECIAL_CLASS` + `tpSpeedClassFor(cityKey, name, type)`
- [x] 首批条目：金山铁路 REGIONAL；香港机场快线 REGIONAL；香港轻铁、大连 201/202、长春 G54/G55、北京西郊线 LIGHTRAIL
- [x] `buildRoutes`、逐线学习、`tpRailName` 调用点统一改用 `tpSpeedClassFor`
- [x] `MAGLEV.range` 改 `[25,300]`；新增长沙磁浮 60、北京 S1 35 的名称先验
- [x] `BUS.range` 上限改 70
- [x] 新增 `FERRY` 制式（range 3–40、prior 10、wait 900、hop/dwell 0）并接入名称判定
- [x] 合成单测：8 条专名线路制式、磁浮 57/30 不被拒、机场大巴 60、轮渡薄样本
- [x] 提交：`fix: 修正特殊线路速度制式与磁浮/公交/轮渡速度范围`

## 阶段 3：支线里程（P0-4）

- [x] `nearestOnPath` 返回 `{idx, along, off}`
- [x] `routeRunMeters` 改为 `|along_j − along_i| + off_i + off_j`
- [x] 复跑 `/tmp/test_path2.js`：A→D、D→C 均约 4437m
- [x] 提交：`fix: 支线站区间里程按沿线投影累计，避免低估`

## 阶段 4：缓存与请求健壮性（P1-1～P1-5）

- [x] `tpLineNorm` 先查专名表规范名；「支线」保留独立后缀
- [x] 专名表 name/query/alias 归一一致性批量断言
- [x] `looksLikeLineName` 先去方向后缀再判长度，上限 40
- [x] `tpNavKey` 增加 100m 坐标网格 + `v2|` 前缀
- [x] `applyNavCache` 仅 `!isFinite(n.best)` 跳过，其余回放缓存锚点
- [x] `amapRequest` 超时自动重试 1 次，`queryState='failed'` 只在最终失败置位
- [x] 合成单测：lineNorm、长线名、同名站 key、缓存锚点、超时重试
- [x] 提交：`fix: 修正线路名归一、导航缓存键与超时失败处理`

## 阶段 5：夜间与换乘（P1-6～P1-9）

- [x] 验证 `buildTransitPreciseRing`/`finish()` 是否使用全局步行半径；确认后改为 `circle.stationWalkMax`
- [x] `buildRoutes` 保存 `stime/etime`；`relaxRoutes` 按圈出发时刻跳过已过末班的线路
- [x] `want='metro'` 响应只有混乘时只记 `rejectedKind`，不写 12h 负缓存
- [x] `TP_XFER_RADIUS` 400→600，`__tpDebug` 记录换乘边数量
- [x] 合成单测：夜间末班、纯混乘响应、长通道换乘
- [x] 提交：`fix: 夜间按首末班限制线路，补齐长通道换乘`

## 阶段 6：P2 验证与报告

- [x] 验证嵌套括号 `tpNameLoose`、`stationGroupKey` 截断、`tpCitySpeedPrior` 时段、专名表加载竞态
- [x] 仅对确认成立且影响边界的问题单列修复项（不在本阶段直接改）
- [x] 汇总实机验证结果（银南大厦 8:30、成都西站、磁浮城市、夜间圈）

> P2 结论：四项均确认成立，但影响限于专名匹配/站名分组/冷启动先验/加载竞态，本轮不修。
> 实机结论：本环境完成语法检查与合成单测；真实高德调用需按下文清单复测，未在本轮消耗配额。

## 收尾

- [x] `git status` 确认 `config.yaml`、`.env`、`.trae-html-share-packages/` 未入库
- [x] 各阶段验证记录与未端到端验证的边界写入提交说明

## 追加：普通公交速度模型修正（用户复查「公交是否估快」）

- [x] 公交速度/候车只取与圈同时段桶的样本；同桶一条都没有时返回 null，改用同桶城市先验/制式先验
- [x] 同桶 1~3 条薄样本走保守估速（只扣 waitMin），不再退回全线回归
- [x] `tpCitySpeedPrior(cityKey, cls, bucket)` 由调用方传入圈的 `departBucket`，不再读挂钟时段
- [x] 拆分 `BUS`（上限 45）与 `EXPRESSBUS`（机场大巴/高速/城际/BRT，上限 80），避免普通公交被高速样本拉快
- [x] 合成测试：3 早峰+8 平峰从 24 降到 12.99km/h（真实 15）；只有平峰样本时早峰返回先验；60km/h 普通公交样本被拒
- [x] `__tpDebug` 增加 `lineSpeeds[].bn`（同桶样本数）与 `cityPrior.EXPRESSBUS`
