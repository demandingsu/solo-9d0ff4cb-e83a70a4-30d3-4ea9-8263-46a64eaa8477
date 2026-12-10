# 标本库盒签集中补打 · 排队排查台（含纸卷褪色召回排查）

标本库集中补打盒签时，单张迟迟不出，值班员无法判断它是**还在排队**，还是**占着工位没做完**。
本项目是一个可运行的排查页 + 进程内调度仿真，并在同一页面内置**纸卷褪色召回排查台**：

- **按张归属纸卷**：每张已出签都带 `工位 / 补打单号 / 盒号` 台账记录；值班员登记纸卷号时用这三元组指明「本卷第一张签」，
  归属区间自动为「从首张起，到本工位下一卷首张之前」——一张批单中途换纸也能把好坏签精确分开，不必整单召回；
- **漏记可事后补登**：补登的卷锚定更早的首张签后，工位纸卷链与全部区间完整重排；
- **两卷同查**：可同时输入两个纸卷号查询召回明细，逐张展示工位、补打单号、盒号，并给出合并时间线；
- **相邻分界原子更正**：两个工位照常出签时即可更正相邻两卷的分界；更正为单临界区提交 + 整份台账原子落盘，
  并发查询与强停重启后，一次查询只会看到**完整旧归属或完整新归属**，绝不会出现半套归属；
- **重启不丢、续记当前卷**：签台账 / 纸卷登记 / 更正记录 / 调度快照均落盘（`DATA_DIR`，Docker 中为命名卷 `/app/data`）；
  SIGKILL 强停再启动后，停机前已出签记录与已确认更正继续可查、继续生效；工位没换纸时，新出的签接着记在停机前的纸卷上；
- 原有排队排查能力保持不变：按盒号提交**单张**或**整批**（支持逗号/空格/换行分隔、`A-101~A-108` 区间、自动去重）；
- 一键载入**本地样例**：一笔 8 盒批单 `SB-B1` 正在工位 1 制签，另有批单 `SB-B2` 占工位 2，
  更早到达的批单 `SB-B3` 与单张 `SB-S1/SB-S2` 排队；纸卷样例另预置两工位各两卷与可更正分界；
- 每张订单展示**实际等待时长**（到达 → 首次派单）与**制签用时**（有效出签累计，暂停不计），
  以及工位占用、当前盒签进度、逐盒签时间线和实时事件流；
- 在线切换「**单张优先**」：运行时配置生效，**服务进程不重启**，工位始终只有 **2 个**；
- 样例批单暂停后释放工位，排队单张可**越过先到的批单**出签；连续送单时排队批单也能开工
  （单张优先 + 批单老化公平通道 + 两个工位并行）；
- 切换策略/暂停/恢复都不影响在制订单：**已开工的单按原盒号出齐，每个盒号在同一单内只出一次**；
- 切回「顺序派单」后，等候与新接订单一律按**到达顺序**派单。

技术栈：Node.js 内置模块（`http`/`fs`/`path`）+ 原生 HTML/CSS/JS，**零运行时依赖、无需 npm install**。

## 启动

### 方式一：Docker Compose（推荐）

```bash
docker compose up --build -d
# 查看日志
docker compose logs -f
# 停止
docker compose down
```

启动后访问：<http://localhost:8080>

- 端口可用环境变量覆盖：`PORT=8081 docker compose up --build`（容器内仍监听 8080，compose 会映射 `${PORT:-8080}:8080`）。
- 容器内置健康检查 `GET /api/health`。

### 方式二：本机直接运行

```bash
npm start            # 等价于 node server/index.js，默认端口 8080
PORT=8090 node server/index.js
DATA_DIR=/var/lib/box-label node server/index.js   # 自定义台账持久化目录（默认 ./data）
```

## 页面操作指引（对应排查话术）

1. 顶部右侧切换 **顺序派单 / 单张优先**，切换立即生效，顶栏 PID 与运行时长不变。
2. 左上「① 按盒号提交补打」：
   - 「单张补打」输入一个盒号（如 `D-401`）提交；
   - 「整批补打」粘贴多个盒号或区间（如 `A-101~A-108`），提交前显示解析/去重后的数量。
3. 左中「② 本地样例与排查演练」：
   - **载入本地样例**：重置为预置场景（含历史时间线与已出签记录）；
   - **▶ 一键演练完整排查流程**：自动按下列剧本操作并给出逐项核验报告：
     载入样例 → 在线开单张优先（校验 PID 不变、工位仍为 2）→ 暂停 `SB-B1`
     → 观察 `SB-S1` 越过 `SB-B3` 先派到工位 1 → 连发 `E-501..503`
     → 等待批单 `SB-B3` 开工 → 切回 FIFO 并验证「先到批单先于后到单张派单」
     → 恢复 `SB-B1` 并校验 8 个原盒号顺序出齐、无重复。
4. 「③ 仿真与工位」可调节每盒签基准时长（80–1600ms，只影响之后开始的签），便于快速观察。
5. 中部「工位占用实时视图」显示两个工位当前订单、正在出的盒号与本张进度；
   「订单排查表」每行展示状态、工位、到达时间、等待/制签时长；点击行或「盒签」展开逐盒时间线。
6. 右侧「不变量校验」与「实时事件流」持续给出并发上限、盒号完整性、FIFO 顺序等证据。

## 纸卷褪色召回排查（排查页下半部「纸卷褪色召回排查」）

### 业务规则（与页面/接口一一对应）

1. **出签即入账**：引擎每完成一张盒签，就向纸卷台账追加一条不可变记录
   `{seq, stationId, orderId(补打单号), boxNo(盒号), completedAt}`；载入本地样例时，预置的历史签
   （`SB-B1` 的 A-101..A-104、`SB-B2` 的 B-201..B-202）也会同步入账，可直接作为锚点。
2. **登记纸卷 = 指定第一张签**：值班员填写纸卷号，并用 **工位 + 补打单号 + 盒号** 三元组选中本卷印出的第一张签。
   三元组必须对应一条已出签记录，否则返回 404 并附该工位最近签提示；同一签不能同时作为两卷首张（409）；纸卷号重复登记返回 409。
3. **区间归属（锚点链）**：同一工位的纸卷按首张签在出签流中的先后成链。卷 R 覆盖
   `[R 的首张签, 下一卷首张签)`；链上最后一卷开放结尾，覆盖之后所有新签。
   因此一张批单在中途换纸时，只有换纸点两侧的签分别归入不同卷——按整单召回不会把好签算进褪色卷。
4. **事后补登**：漏记的卷随时可以补登；新锚点插入链中更早位置后，归属映射单次同步重算，相关区间整段移动。
5. **两卷同查**：查询接口接受 1~2 个（最多 8 个兼容）纸卷号，响应中每卷带 `labels`
   （逐张 `stationId/orderId/boxNo/completedAt`）与 `merged` 合并时间线，并带 `version` 归属视图版本与 `coherent` 一致性标记。
6. **相邻分界更正**：对同一工位链上相邻的两卷，更正操作把**后一卷的首张锚点**改指到另一张真实签
   （等价于移动两卷分界）。新锚点必须严格位于前卷锚点之后、后相邻卷锚点之前；可选 `expectedOldAnchor` 做乐观锁（不匹配 409）。
   每次更正追加一条 `corrections` 记录（旧锚点 → 新锚点、原因、时间、版本）。
7. **原子性与崩溃安全**：登记/更正都在单个同步临界区内完成「改内存状态 → `version++` → 整份 JSON 临时文件 + `rename` 原子落盘」。
   Node 单线程下查询不会插入提交中间态；SIGKILL 发生在写盘途中时，正式台账仍是上一个完整版本。
   并发查询压测中每个响应都与自身锚点切口自洽（见 `test/roll-recall-check.mjs` 的 84 次 hammer 断言）。
8. **重启恢复与续记**：台账文件 `roll-state.json` 与调度快照 `scheduler-state.json` 位于 `DATA_DIR`
   （默认 `<项目根>/data`；Docker 镜像内为 `/app/data`，compose 挂载命名卷 `boxlabel-data`）。
   启动时自动恢复：已出签记录、纸卷链、更正历史、调度队列与工位游标。重启后工位当前卷不变，
   新出的签经同一锚点链自动续记在停机前的纸卷上，直到登记下一卷首张（即换纸）。

### 页面操作

- 「① 登记纸卷」：填纸卷号 + 工位下拉 + 补打单号/盒号（输入框带已登记卷、在途单号、已出盒号 datalist）；
  下方「最近出签记录」点击任意一行即可回填三元组。
- 「② 两个纸卷号 · 召回明细同查」：填 A/B 两个纸卷号（datalist 可选），查询后左右两张逐张明细表 + 合并时间线；
  登记表单或分界更正成功后，若当前已有查询会自动刷新。
- 「③ 相邻两卷 · 分界更正」：两个工位的纸卷链按顺序展示每卷首张锚点与区间张数；
  相邻卷之间点「更正分界」，在候选签下拉中选择新的后卷首张、可填原因，确认后原子提交并刷新召回。
- 「载入纸卷排查样例」：一键载入调度样例并登记 `R-FADE-2026`(工位1, A-101) / `R-GOOD-2026`(工位1, A-103) /
  `R-S2-A`(工位2, B-201) / `R-S2-B`(工位2, B-202)，并自动查询前两卷、把更正候选默认定位到 A-103→A-104。
- 顶栏纸卷台账徽标与卡片底部显示版本、签/卷/更正计数、最近保存时间与数据文件路径；
  主页面订单展开的盒签 chips 与工位卡片也会标注每张签 / 每个工位当前归属的纸卷号。

## HTTP API

所有接口返回 JSON；错误形如 `{"ok":false,"error":"...","status":400}`。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 存活、PID、启动时间、uptime、工位/策略概览 |
| `GET /api/state` | 完整快照：`service`、`config`、`stations`、`orders`（含实时 waitMs/printMs/labels）、`events`（最新在前）、`overtakes`（越序记录）、`summary` |
| `POST /api/orders` | 提交订单。Body：`{"kind":"single","boxNo":"D-401"}` 或 `{"kind":"batch","boxes":"A-101~A-106, B-201"}`；也支持 `boxNos: [...]` / `text` / `boxInput`。`kind` 省略时按盒号数量推断 |
| `POST /api/orders/:id/pause` | 暂停制签中的单（409 表示状态不对） |
| `POST /api/orders/:id/resume` | 恢复已暂停单（重新排队、断点续制） |
| `POST /api/orders/:id/cancel` | 取消排队/制签/暂停中的单 |
| `POST /api/config` | `{"mode":"fifo"|"single","labelMs":380,"fairnessWaitMs":7000}`（字段可选） |
| `POST /api/sample/load` | 载入本地样例（重置当前状态，返回场景 ID 与关键订单 ID；历史签同步入纸卷台账） |
| `POST /api/reset` | 清空订单、事件**与纸卷台账**，策略恢复 fifo（进程不重启） |
| `GET /api/rolls` | 纸卷台账完整快照：`version`、`rolls`、按工位的 `chains`（含每卷锚点/区间张数/当前卷）、`corrections`、全量 `ledger`（每张签及 `rollNo`）、落盘状态与文件路径 |
| `POST /api/rolls` | 登记纸卷。Body：`{"rollNo":"R-FADE","stationId":1,"orderId":"SB-B1","boxNo":"A-101","note?"}`；兼容 `roll_no/station_id/order_no/box_no` snake_case 与 `roll/paperRollNo/station/stationNo/reprintOrderNo/box` 等别名，锚点也可放在 `anchor/to/newAnchor` 嵌套对象里 |
| `GET /api/rolls/:rollNo` | 单个纸卷的召回明细（等价于单卷 `/api/recall`） |
| `POST /api/rolls/boundary/correct` | 原子更正相邻两卷分界。Body：`{"stationId":1,"laterRollNo":"R-GOOD","newAnchor":{"stationId":1,"orderId":"SB-B1","boxNo":"A-104"},"earlierRollNo?":"R-FADE","expectedOldAnchor?":{...},"reason?"}`；`laterRollNo` 别名 `rollB/roll2/rollNo`，`newAnchor` 别名 `to/boundary/anchor`；另支持 `/api/rolls/correct-boundary`、`/api/rolls/boundary`、`/api/recall/correct-boundary`、`/api/paper-rolls/boundary` 等路径 |
| `POST /api/rolls/reset` | 仅清空纸卷台账（签记录/登记/更正）并原子落盘，不影响调度订单 |
| `POST /api/rolls/scenario` | 载入纸卷排查样例（调度样例 + 两工位各两卷），返回 `paper.dualQuery` 建议查询对 |
| `GET /api/recall` | 双卷召回明细。参数：`?rollNos=R1,R2`（逗号/重复参数均可）或 `?rollA=R1&rollB=R2`；返回 `{version, coherent, rolls:[{rollNo,stationId,anchor,labelCount,labels:[{seq,stationId,orderId,boxNo,completedAt,rollNo}]}], merged:[...]}` |
| `POST /api/recall/query` | 同上；Body 支持 `{"rollNos":["R1","R2"]}` 或 `{"rollA":"R1","rollB":"R2"}`；别名路径 `/api/recall`、`/api/paper/recall/query`、`/api/paper-recall/query` |
| `GET /api` | 接口清单 |

### 快速验证示例

```bash
# 健康检查
curl -s http://localhost:8080/api/health

# 载入样例
curl -s -X POST http://localhost:8080/api/sample/load | jq .scenario

# 在线开启单张优先
curl -s -X POST http://localhost:8080/api/config \
  -H 'Content-Type: application/json' -d '{"mode":"single"}'

# 暂停样例批单
curl -s -X POST http://localhost:8080/api/orders/SB-B1/pause

# 提交一张单张
curl -s -X POST http://localhost:8080/api/orders \
  -H 'Content-Type: application/json' -d '{"kind":"single","boxNo":"D-999"}'

# 查看完整排查快照（等待/制签时长、越序记录、事件流）
curl -s http://localhost:8080/api/state | jq '.state.orders[] | {id,status,waitMs,printMs,stationId}'

# —— 纸卷褪色召回流程（先载入纸卷样例，或先提交批单等出签）——
curl -s -X POST http://localhost:8080/api/rolls/scenario | jq .paper

# 登记褪色卷：用工位 / 补打单号 / 盒号指明本卷第一张签
curl -s -X POST http://localhost:8080/api/rolls \
  -H 'Content-Type: application/json' \
  -d '{"rollNo":"R-FADE-2026","stationId":1,"orderId":"SB-B1","boxNo":"A-101"}'

# 同时查询两个纸卷号的召回明细（逐张：工位/补打单号/盒号）
curl -s 'http://localhost:8080/api/recall?rollA=R-FADE-2026&rollB=R-GOOD-2026' | jq '.rolls[].labels'

# 更正相邻两卷分界：把 R-GOOD 的首张从 A-103 改到 A-104（原子提交并落盘）
curl -s -X POST http://localhost:8080/api/rolls/boundary/correct \
  -H 'Content-Type: application/json' \
  -d '{"stationId":1,"laterRollNo":"R-GOOD-2026","newAnchor":{"orderId":"SB-B1","boxNo":"A-104"},"reason":"现场核对"}'
```

仓库内附带两套零依赖端到端核验脚本（各自自行拉起服务；排队核验用 18080，纸卷核验用 18081 + 临时 `DATA_DIR`，
纸卷脚本还会 SIGKILL 强停并重启两次验证持久化与续记）：

```bash
npm run e2e        # test/e2e-check.mjs      排队调度 53 项不变量
npm run e2e:roll   # test/roll-recall-check.mjs 纸卷归属/双查/更正/强停恢复 57 项
npm run e2e:all    # 依次跑两套
npm run check      # 全部 JS 语法检查
```

## 调度语义与不变量

- **工位**：固定 2 个，`STATION_COUNT=2`；任何策略、任何配置下并发制签工位不超过 2。
- **订单粒度**：一个订单派给一个工位后，按 `boxNos` 顺序逐张完成；当前签完成后同单续制下一张，
  直到全部出齐才释放工位（暂停除外）。
- **去重与出齐**：提交解析时对盒号精确去重（每单最多 500 盒）；引擎只遍历原始列表一次；
  `summary.boxIntegrityOk` 与页面校验卡持续核对「已出盒号集合 = 提交盒号集合且无重复」。
- **等待时长** `waitMs = dispatchedAt - createdAt`（首次派单；排队中为实时值）。
- **制签用时** `printMs`：引擎 50ms 节拍累计的有效工时，暂停期间不累计；完成后定稿。
  每张签时长 = `labelMs × 确定性波动(0.65~1.35)`（由订单号+序号+盒号哈希决定），调节速度只影响新开始的签。
- **暂停**：仅允许 `printing` 订单；暂停后状态 `paused`、保存断点（下标/已累计工时/本签时长）、
  释放工位并立即触发派单；`resume` 回到排队集合按当前策略排序，从断点继续。
- **单张优先排序**：`single` 模式下候选排序键为 `(优先级类, createdAt, seq)`，
  单张类优先于批单类；等待 ≥ `fairnessWaitMs`（默认 7s）的批单进入与单张同级的公平通道，
  防止连续单张导致批单饿死（事件流会标注「批单等待老化，公平通道优先」）。
- **切回 FIFO**：排序键退化为 `(createdAt, seq)`，等候单与新接单统一按到达顺序派单。
- **进程连续性**：配置/策略/样例之外的所有操作都在同一进程内；`/api/health` 的 `pid` 与
  `uptimeMs` 可用于证明切换策略时服务未重启。

## 目录结构

```
.
├── Dockerfile              # node:22-alpine，零依赖，含 healthcheck，DATA_DIR=/app/data
├── docker-compose.yml      # 一键启动，端口 8080，命名卷 boxlabel-data 持久化台账
├── package.json
├── server/
│   ├── index.js             # HTTP 路由 / 静态资源 / 纸卷与召回 API / 优雅关闭
│   ├── scheduler.js         # 调度引擎、策略、暂停恢复、指标、样例、快照、调度状态落盘恢复
│   ├── rolls.js             # 纸卷台账：锚点链归属、登记、双卷召回、原子分界更正、崩溃安全落盘
│   ├── store.js             # DATA_DIR 解析与「临时文件 + rename」原子 JSON 写入
│   └── util.js              # 盒号解析/区间展开、格式化、HttpError
├── public/
│   ├── index.html           # 排查页结构（含纸卷褪色召回排查区）
│   ├── styles.css           # 运维控制台风格样式（含纸卷面板样式）
│   ├── app.js               # 轮询渲染、表单、策略切换、一键演练编排
│   └── rolls.js             # 纸卷排查台前端：登记表单、双卷召回表、链与分界更正、台账状态
└── test/
    ├── e2e-check.mjs        # 排队调度端到端不变量核验（18080）
    └── roll-recall-check.mjs # 纸卷归属/双查/更正并发/两次 SIGKILL 重启核验（18081）
```

## 持久化与重启语义

- 运行期数据目录由环境变量 `DATA_DIR`（兼容 `ROLL_DATA_DIR`）指定；未设置时为本项目根下的 `data/`（已加入 `.gitignore`，不会进镜像构建上下文）。
- 目录内两个文件：`roll-state.json`（纸卷签台账、纸卷登记、更正历史、归属版本）与 `scheduler-state.json`（订单/工位/配置/事件快照）。
- 所有状态写入都是同目录临时文件 + `rename` 原子替换；对台账而言，每次出签入账、每次登记/更正都会同步落盘后才继续。
- Docker Compose 把命名卷 `boxlabel-data` 挂到 `/app/data`：`docker compose restart`、`up --build` 重建容器后台账仍在；
  若执行 `docker compose down -v` 删除卷则会清空（这是显式销毁数据的操作）。
- 本机直接 `npm start` 时数据落在 `./data`；端到端脚本使用 `os.tmpdir()` 下的独立临时目录，互不污染。
