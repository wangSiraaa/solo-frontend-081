# 本机手术室排班调台 · 器械配台核销系统

外科手术中心跨科室、几十间手术室的网格化排班调台与器械核销端。
**纯原生 ESM、零第三方运行时依赖、零构建步骤**——仓内不含任何打包配置、锁文件或构建产物，
所有源码以浏览器可直接执行的 ESM 形态交付，Node 侧核心模块同构直跑。

## 运行

```bash
node server/server.mjs            # 默认 http://localhost:8123，静态根为 src/
# 测试页需要以仓库根为静态根时：
STATIC_ROOT=$PWD PORT=8124 node server/server.mjs
```

浏览器打开 `http://localhost:8123/`：

- **首屏冷启**：只呈现各科室当日手术表（后台 Web Worker 现生科室/手术间/术式目录与库存）；
- **排班墙**：点击导航才动态 `import()` 懒加载调台状态机与撤销包；
- **器械核销端**：同样懒加载，消费最新排班代次。

## 架构与关键权衡

题目给出的两条路线中，本系统选择第二条：

| 维度 | 原生 HTML5 拖拽 + 全量快照（未采用） | **应用层状态机 + 增量逆日志（本系统）** |
| --- | --- | --- |
| 浮层清理 | 取消/失焦不触发 drop，清理易漏 → 幽灵 | 四路收口（commit/reject/cancel/abort）统一销毁，结构性杜绝 |
| 内存 | 深拷贝随台次线性增长 | 只存有界增量日志（上限 50 步），与台次总量解耦 |
| 撤销 | 快照直白 | 逆操作 + 焦点快照，冲突标记由全量重算确定性复原 |
| 代价 | — | 状态机与逆向校验复杂度更高，已用同构纯逻辑模块 + 测试对冲 |

### 模块划分

```
src/
  core/
    prng.mjs            确定性伪随机（现生可复现）
    catalog.mjs         科室/手术间/术式目录、当日手术表、供应室库存现生器
    schedule-model.mjs  格位 O(1) 索引、越界/重叠/洁净间缓冲校验、整卡交换、单调代次
    drag-session.mjs    统一指针/键盘状态机（纯逻辑，无 DOM）
    history.mjs         有界增量撤销/重做（含焦点复原）
    supply.mjs          灭菌放行锁、余量、只追加且深冻结的核销台账
  workers/data-worker.js  后台进程现生目录
  ui/wall-view.mjs      状态机的薄 DOM 绑定：三件套浮层单例 + 统一 teardown
  ui/verify-view.mjs    核销端视图（过期视图断链提示、不可变台账）
  app.mjs               首屏 + 懒加载路由
server/server.mjs       零依赖静态服务器（支持 STATIC_ROOT 覆盖）
tests/
  node/core.test.mjs    14 项同构核心逻辑测试
  browser/runner.html   36 项浏览器综合查验台
  browser/legacy-ghost-demo.html  旧版幽灵浮层缺陷复演（对照）
  browser/run-headless.mjs        零依赖 CDP 驱动（自带最小 WS 客户端）
```

### 幽灵浮层的结构性防法

`DragSession` 的每次 `start` 必然且只配对一次结束（`commit` / `reject` / `cancel` / `abort`）。
DOM 绑定层只在 `onStart` 创建三个单例浮层（拖影 `.drag-ghost`、占位虚框 `.placeholder`、
目标高亮 `.target-highlight`），并在 `onEnd` 无条件 `_teardownTransients()` 同步移除。
`window.blur` 与 `visibilitychange` 统一走 `abort()`，原台位不写栈、不动数据。

### 排班代次与核销不可变

- 模型 `gen` 单调递增，**撤销/重做也产生新代次**，旧代次永不复用；
- 核销端进入时固化 `view.gen`，排班一旦升版，旧视图立即 `STALE_VIEW` 断链拒签，刷新后可另签新单；
- 灭菌锁未放行 → `STER_LOCK`、包余量清零 → `OUT_OF_STOCK`，立时拦回；合格富余的邻近台次不受影响；
- 已签核销单 `deepFreeze`，`amend()` 恒返回 `IMMUTABLE`，首单物理上不可改。

## 查验

```bash
# 一线：核心逻辑（Node 同构，14 项）
node --test tests/node/

# 二线：浏览器实机（36 项，需指定任意 Chromium 系二进制）
CHROME_BIN=/path/to/chrome node tests/browser/run-headless.mjs
# 人工对照：打开 tests/browser/legacy-ghost-demo.html 复演旧版幽灵
```

验收门实测（headless Chromium 160 / arm64）：

- 键鼠双通道四路收口后 DOM 浮层节点恒为 0，取消/失焦台位零变化；
- 6 步跨台调整后连续撤销至初始归属、重做回最终态，房间/槽位/焦点精确复原；
- 核销四线（灭菌锁、清零、过期断链、首单不可变）全部按规则拦回/放行；
- 初载代码 **16.7KB ≤ 126KB**（懒加载包未计入）；
- 进出排班墙 8 轮：弱引用哨兵全部回收，堆涨 **0.04MB ≤ 12MB**；
- 调台+撤销（含 DOM 重绘）**P90 ≈ 6ms ≤ 20ms**，n=200。
