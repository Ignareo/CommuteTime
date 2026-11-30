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

- [ ] `nearestOnPath` 返回 `{idx, along, off}`
- [ ] `routeRunMeters` 改为 `|along_j − along_i| + off_i + off_j`
- [ ] 复跑 `/tmp/test_path2.js`：A→D、D→C 均约 4437m
- [ ] 提交：`fix: 支线站区间里程按沿线投影累计，避免低估`

## 阶段 4：缓存与请求健壮性（P1-1～P1-5）

- [ ] `tpLineNorm` 先查专名表规范名；「支线」保留独立后缀
- [ ] 专名表 name/query/alias 归一一致性批量断言
- [ ] `looksLikeLineName` 先去方向后缀再判长度，上限 40
- [ ] `tpNavKey` 增加 100m 坐标网格 + `v2|` 前缀
- [ ] `applyNavCache` 仅 `!isFinite(n.best)` 跳过，其余回放缓存锚点
- [ ] `amapRequest` 超时自动重试 1 次，`queryState='failed'` 只在最终失败置位
- [ ] 合成单测：lineNorm、长线名、同名站 key、缓存锚点、超时重试
- [ ] 提交：`fix: 修正线路名归一、导航缓存键与超时失败处理`

## 阶段 5：夜间与换乘（P1-6～P1-9）

- [ ] 验证 `buildTransitPreciseRing`/`finish()` 是否使用全局步行半径；确认后改为 `circle.stationWalkMax`
- [ ] `buildRoutes` 保存 `stime/etime`；`relaxRoutes` 按圈出发时刻跳过已过末班的线路
- [ ] `want='metro'` 响应只有混乘时只记 `rejectedKind`，不写 12h 负缓存
- [ ] `TP_XFER_RADIUS` 400→600，`__tpDebug` 记录换乘边数量
- [ ] 合成单测：夜间末班、纯混乘响应、长通道换乘
- [ ] 提交：`fix: 夜间按首末班限制线路，补齐长通道换乘`

## 阶段 6：P2 验证与报告

- [ ] 验证嵌套括号 `tpNameLoose`、`stationGroupKey` 截断、`tpCitySpeedPrior` 时段、专名表加载竞态
- [ ] 仅对确认成立且影响边界的问题单列修复项（不在本阶段直接改）
- [ ] 汇总实机验证结果（银南大厦 8:30、成都西站、磁浮城市、夜间圈）

## 收尾

- [ ] `git status` 确认 `config.yaml`、`.env`、`.trae-html-share-packages/` 未入库
- [ ] 各阶段验证记录与未端到端验证的边界写入提交说明
