# 跨会话搜索真实规模基线（P0）

本目录只包含基准脚本、确定性数据生成器、机器可读基线 `baseline.json` 和本说明。没有修改业务代码，也没有开 PR。

## 目标与范围

在 `/tmp` 临时目录生成约 362 MiB、300 个会话的真实规模 jsonl 数据集，测量：

1. Agent `session_search`：冷首搜（无 FTS 索引）、热查询、符号词回退内存扫描、零命中回退、4 路并发热查询、会话 B 追加后重搜，以及 Main 主线程阻塞。
2. UI `mod+k` workspace 搜索：50 / 150 / 300 会话下 `SessionManager.listAll` + `buildColdSearchDocs` + `searchWorkspace`，以及瞬时内存粗测。
3. `transcript_read`：50 MiB 会话读最后 8 轮、`includeTools: true`。
4. FTS `index.db` 体积（索引前后）和冷索引构建耗时。

## 复现

在仓库根目录运行：

```bash
NODE_OPTIONS="--expose-gc --max-old-space-size=8192" \
BENCH_OUT=bench/session-search/baseline.json \
node node_modules/vitest/vitest.mjs run --config bench/session-search/vitest.config.ts
```

全量默认 5 次取 P50/P95，单机约 17.5 分钟，运行期间 `/tmp` 峰值约 2.5 GiB（数据约 0.35 GiB，`index.db` + WAL 约 2.02 GiB）。脚本启动前检查 `/tmp` 可用空间至少 4 GiB，结束时在 `finally` 中删除 `enso-bench-session-search-*` 临时目录。

快速冒烟（约 6 秒，不满足 300 会话/300 MiB 规模，仅用于改脚本时自检）：

```bash
BENCH_QUICK=1 BENCH_RUNS=2 BENCH_OUT=/tmp/bench-quick.json \
node node_modules/vitest/vitest.mjs run --config bench/session-search/vitest.config.ts
```

可用 `BENCH_RUNS` 覆盖重复次数，`BENCH_JSON=1` 将完整 JSON 打到 stdout。默认只打印摘要；完整逐次样本、观测值和环境信息都在 `baseline.json`。

## 数据集与机器环境

基线运行：2026-12-28 UTC。

- 机器：Linux x64，Intel Xeon E5-1650 v2 @ 3.50GHz，12 vCPU，32,055.6 MiB RAM。
- 运行时 Node v26.13.1；`/tmp` 为 tmpfs（16G，测试前可用 13,221 MiB，测试运行期间约 10,748 MiB 可用，结束后已清理）。
- 共享宿主负载：运行开始 loadavg `[4.31, 4.69, 4.89]`，12 核机器上存在背景负载，绝对耗时可能受轻微噪声影响。
- 数据生成耗时 5,613 ms，确定性 PRNG seed `0x5eed1234`。
- 300 个会话，合计 380,054,900 字节 = 362.4 MiB（380.1 MB 十进制）：
  - 3 个大文件：`bench-session-000` 50.0 MiB、`bench-session-001` 25.0 MiB、`bench-session-002` 15.0 MiB，共 90.0 MiB。
  - 99 个小文件（0.1–0.5 MiB 区间，共 31,259,069 字节）。
  - 99 个中等文件（0.5–1.2 MiB 区间，共 86,502,757 字节）。
  - 99 个较大文件（1.2–2.0 MiB 区间，共 167,920,215 字节）。
- 消息中英文混合，含中文短语、英文标识符、路径/符号词和 `toolCall`/`toolResult` 行；FTS 索引后共 630,913 个 user/assistant turn。
- 查询词：英文 `permission gate`、中文 `公证 密码过期`、符号词 `sync_session_fts_index`（下划线词在 `sessionSearch.ts` 中归类为 `other`，直接跳过 FTS 走内存扫描）、零命中 `zebraquuxunmatched`、追加标记 `zephyrquux`；4 路并发为 `permission gate`、`公证 密码过期`、`notarization`、`syncSessionFtsIndex`。
- UI 的 50 / 150 子集取前 N 个会话并包含 3 个大文件，300 使用完整目录；因此 50 / 150 不是按文件体积等比例缩放的子集，50 会话子集已包含 90 MiB 大文件。
- 大文件 mtime 设置得比中小文件旧，让零命中/符号词回退内存扫描优先遍历较新的中小会话。

## 测量口径

- 每项 5 次运行，报告 P50/P95；P50/P95 为 nearest-rank，完整 5 次样本在 `baseline.json` 的 `wallMs.samples`。
- `wall p50/p95`：调用到 Promise 完成的墙钟时间。
- `maxLag p50/p95`：操作期间 Main 线程最长单次事件循环阻塞（`monitorEventLoopDelay({ resolution: 1 })` 与 5 ms interval 间隔取较大值）。操作结束后先让 timers 阶段跑 10 ms 再关闭统计，避免同步长任务结束时被 microtask 抢先关闭而漏记。
- `blocked p50`：5 ms interval 检测到的累计阻塞时长（只累加 gap > 7 ms 的部分，是下界；短于 7 ms 的同步块不计入）。
- 内存：UI 搜索用 5 ms sampler + 各阶段检查点记录 `process.memoryUsage()` 的 RSS/heapUsed 峰值相对本次运行前基线的增量；每次运行前在 `--expose-gc` 下调用 `gc()`。这是粗测，受 GC 时机影响明显，`baseline.json` 保留 5 次样本范围。
- `/tmp` 为 tmpfs，文件数据在内存中，没有真实磁盘冷读；结果主要反映 JS 解析、tokenize、SQLite/FTS 和内存分配成本，不包含磁盘 I/O、Electron IPC 或 renderer 渲染开销。

## 基线数据

### 1. Agent `session_search`

| 指标 | 场景 / 查询 | wall p50 (ms) | wall p95 (ms) | maxLag p50 (ms) | maxLag p95 (ms) | blocked p50 (ms) | 结果 / 备注 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `cold_first_search` | 300 会话，空 `index.db`，`permission gate` | 162,391.18 | 162,593.63 | 135,559.91 | 135,694.12 | 146,264.91 | hits=8，truncated=false；包含全量 FTS 同步 + 查询 |
| `hot_query_english` | 热 FTS，`permission gate` | 9.09 | 11.97 | 5.21 | 75.17 | 5.21 | hits=8；maxLag p95 为单次离群（样本最大 75.17 ms），p50 约 5.2 ms |
| `hot_query_chinese` | 热 FTS，`公证 密码过期` | 7.92 | 11.26 | 3.27 | 6.37 | 3.27 | hits=8 |
| `symbol_query_memory_scan` | `sync_session_fts_index`，跳过 FTS 回退内存扫描 | 3,004.83 | 3,058.62 | 69.14 | 78.05 | 1,066.54 | hits=7–8，truncated=true；每次打满 3 秒预算 |
| `zero_hit_query` | `zebraquuxunmatched`，FTS 零命中后回退内存扫描 | 3,004.55 | 3,006.86 | 65.40 | 72.74 | 1,217.17 | hits=0，truncated=true；每次打满 3 秒预算 |
| `concurrent_warm_4way` | 4 路 `Promise.all` 热 FTS 查询 | 25.73 | 41.98 | 22.39 | 38.12 | 22.39 | 4 个查询各 hits=8，总 hits=32；单线程串行占用 Main |
| `append_session_b_research` | 向 25.0 MiB 会话 B 追加 185 字节后查 `zephyrquux` | 7,075.10 | 8,634.88 | 5,326.77 | 6,866.08 | 5,887.66 | hits 随运行 1→5；整文件重新解析 + FTS delete/insert |

冷首搜的 162.4 秒里，最长单次主线程阻塞 135.6 秒，累计阻塞 146.3 秒，约占墙钟 90%。阻塞主体是 `syncSessionFtsIndex` 末尾同步 SQLite 事务（以及同步解析/插入）。

### 2. UI workspace 搜索（`SessionManager.listAll` + `buildColdSearchDocs` + `searchWorkspace`）

查询 `permission gate`，scope `all`，每次均为应用层冷查询（不保留上次文档缓存）。

| 会话数 | wall p50 / p95 (ms) | listAll p50 / p95 (ms) | buildColdSearchDocs p50 / p95 (ms) | searchWorkspace p50 / p95 (ms) | maxLag p50 / p95 (ms) | blocked p50 (ms) | peak heap Δ p50 / p95 (MiB) | peak RSS Δ p50 / p95 (MiB) | allMessagesText UTF-16 (MiB) | hits |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 50 | 5,070.30 / 5,118.89 | 1,553.46 / 1,577.93 | 0.54 / 0.95 | 3,509.34 / 3,564.70 | 3,542.09 / 3,592.42 | 3,661.21 | 789.1 / 821.2 | 556.7 / 586.2 | 152.7 | 10 |
| 150 | 7,845.99 / 7,891.14 | 2,680.54 / 2,702.78 | 1.05 / 1.63 | 5,163.94 / 5,258.02 | 5,196.74 / 5,289.02 | 5,557.26 | 933.3 / 969.1 | 701.5 / 736.4 | 260.0 | 24 |
| 300 | 11,919.30 / 11,993.02 | 4,252.24 / 4,298.44 | 2.07 / 2.74 | 7,671.97 / 7,691.86 | 7,700.74 / 7,721.71 | 8,317.45 | 1,204.9 / 1,339.0 | 934.0 / 1,053.5 | 414.4 | 45 |

300 会话下 `searchWorkspace` 占墙钟约 64%，`listAll` 约 36%，`buildColdSearchDocs` 仅约 2 ms；`searchWorkspace` 是同步长任务，直接造成 7.70 秒 Main 阻塞。峰值 heap 增量 p50 约 1.2 GiB（5 次样本 560.8–1,339.0 MiB），说明全量 `allMessagesText` + 搜索中间分配占用很高。

### 3. `transcript_read`（50.0 MiB 会话最后 8 轮）

| 指标 | 场景 | wall p50 (ms) | wall p95 (ms) | maxLag p50 (ms) | maxLag p95 (ms) | blocked p50 (ms) | 返回 / 备注 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `transcript_read_default` | `limit=8` | 3,485.78 | 3,566.29 | 8.94 | 10.01 | 1,065.96 | 文件共 86,100 turn；返回 8 轮 / 3,001 字符，truncated=false |
| `transcript_read_includeTools` | `limit=8, includeTools=true` | 3,868.59 | 3,952.85 | 9.70 | 9.98 | 1,247.02 | 文件共 93,275 条（含 7,175 条 toolResult）；返回 8 轮 / 3,027 字符，含 1 toolCall + 1 toolResult |

两者每次调用都重新流式解析整个 50 MiB 文件（超过 512 KiB 单文件 LRU 缓存上限，不缓存）。流式 readline 让单次最大阻塞只有约 9–10 ms，但累计仍阻塞约 1.1–1.25 秒，CPU 时间约 3.6–4.0 秒。

### 4. FTS `index.db` 体积与冷构建

| 状态 | `index.db` | `index.db-wal` | `index.db-shm` | 合计 |
| --- | ---: | ---: | ---: | ---: |
| 索引前（仅 schema） | 0.1 MiB (135,168 B) | 0 | 0 | 0.1 MiB |
| 冷索引后（raw，含 WAL） | 1,028.1 MiB | 1,034.2 MiB | 2.0 MiB | 2,064.3 MiB (2.16 GB) |
| 冷索引后 `wal_checkpoint(TRUNCATE)` | 1,028.1 MiB | 0 | 2.0 MiB | 1,030.1 MiB (1.08 GB) |
| 全部指标结束（含 5 次追加） | 1,073.6 MiB | 1,034.2 MiB | 2.0 MiB | 2,109.8 MiB (2.21 GB) |

- 索引行数：300 个文件、630,913 个 turn。
- 冷索引构建总耗时：162.39 秒 p50 / 162.59 秒 p95（与 `cold_first_search` 同一次调用，包含同步与查询）。
- 索引体积约为输入 jsonl 的 2.84 倍（checkpoint 后）或 5.70 倍（含未 checkpoint WAL 的 raw 状态）。

## 瓶颈结论与 MVP 优先级建议

仓库内没有上一轮方案表原文。下面按本基准能对应的方向解读 `A/D/E/F`：A=索引/缓存层改动（FTS 增量同步、启动预热、UI 搜索缓存/索引），D=UI workspace 搜索路径重构，E=把同步索引/扫描移出 Main 主线程（worker/异步分片）+ single-flight，F=`transcript_read` 尾部/窗口直读。如果上一轮代号定义不同，按各条瓶颈的实测占比对应即可。

1. **最大瓶颈是 FTS 冷同步，且主要成本是 Main 阻塞。** 冷首搜墙钟 162.4 秒，其中单次主线程阻塞 135.6 秒、累计阻塞 146.3 秒（约 90% 墙钟）；索引本身约 1,030 MiB（1.08 GB，checkpoint 后；含 WAL raw 约 2,064 MiB / 2.16 GB）。只加 single-flight 不会缩短单次 162 秒构建，也不能消除 135 秒冻结；**E（移出主线程/异步化）与 A（增量/append-only 同步、后台构建）组合收益最高，应作为 P0 第一位**。如果 A 只是“启动预热”，必须配合 E/增量索引，否则只是把 162 秒阻塞搬到启动阶段，仍然冻结 Main。
2. **追加后重搜验证了“整文件重建”代价。** 25 MiB 会话 B 追加 185 字节后重搜 7.08 秒，单次阻塞 5.33 秒；增量同步只处理新追加行时预计可直接消掉大部分重解析与 delete/insert 成本，收益仅次于冷索引。
3. **UI workspace 搜索是第二大用户可见瓶颈。** 300 会话 11.92 秒、Main 阻塞 7.70 秒、峰值 heap 增量约 1.2 GiB；其中 `listAll` 4.25 秒、`searchWorkspace` 7.67 秒。**D（避免每次全量读所有 jsonl 并重建 `allMessagesText`，缓存/增量索引，并去掉对全部 body 的重复 lowercase/tokenize/quote 处理）收益很高**；即使只缓存 `listAll` 结果也能砍掉约 4.25 秒，优化 `searchWorkspace` 还能再砍掉约 7.67 秒。若 UI 仍需同步执行，E 的取消/worker 化可先消除 7.7 秒界面冻结。
4. **符号词/零命中回退是独立的 3 秒级问题，建议调整优先级。** `sync_session_fts_index` 因含下划线被 `classifyTerm` 判为 `other`，直接跳过 FTS；零命中查询在 FTS 零行后无条件回退内存扫描。两者每次都打满 3 秒预算并返回 `truncated: true`（符号词命中 7–8 条但可能漏掉更旧会话，零命中为 0 条）。这既是延迟问题也是召回/截断正确性问题，建议至少与 F（transcript_read）同级，优先修复下划线标识符的 FTS 路由和零命中回退策略，而不是只优化热查询几毫秒。
5. **`transcript_read` 适合 F，但优先级低于冷索引和 UI。** 50 MiB 会话读最后 8 轮 3.49 秒，`includeTools: true` 3.87 秒；没有单次超大阻塞（流式解析让 maxLag 约 9–10 ms），但每次重读整文件，累计阻塞 1.1–1.25 秒、CPU 3.6–4.0 秒。尾部偏移/窗口索引或只读尾部能显著降低大文件读取成本，建议 P1。
6. **热查询与并发热查询本身可接受，single-flight 是防雪崩但不是首要收益。** 热英文 9.09 ms p50、热中文 7.92 ms p50；4 路热并发 25.73 ms p50（Main 串行，maxLag 22.39 ms）。并发不会并行化单线程工作，但热路径延迟可接受；single-flight 应随 E 一起做，防止冷并发重复全量构建（本次未测冷并发），优先级低于增量同步和移出主线程。
7. **索引体积与 WAL 需要纳入 MVP 约束。** 362 MiB 输入生成约 1,030 MiB checkpoint 索引（1.08 GB），冷构建 raw 状态约 2,064 MiB（2.16 GB）；增量同步如果仍按整文件 delete/insert 会产生大 WAL 和长时间事务。建议 MVP 同时约束单次事务大小、避免长事务，并考虑索引体积/裁剪策略。

## 未测 / 测不准的地方

- **数据在 tmpfs**：`/tmp` 为内存文件系统，OS page cache 始终命中，未测真实磁盘冷读、SSD 延迟、杀毒/文件监控或 WAL fsync 抖动；生产 `userData` 在磁盘上可能更慢，也可能受 OS cache 影响不同。
- **合成数据**：消息由固定模板与 PRNG 生成，不是真实用户会话；词频、消息长度、toolCall 比例和中文/英文分布是近似值，不能代表极端真实分布。
- **只测 Main 侧函数**：未测 Electron IPC、renderer `WorkspaceSearchDialog` 交互、每次按键取消/防抖、用户实际等待时间；UI 搜索是应用层冷查询，不是磁盘冷查询。
- **内存为粗测**：5 ms sampler + 阶段检查点，受 GC 时机影响大；300 会话 peak heap 样本 560.8–1,339.0 MiB、peak RSS 428.3–1,053.5 MiB，只能看量级；没有 renderer 进程内存、V8 heap snapshot 或 native SQLite 缓存细拆。
- **未测冷并发**：只测了 4 路热并发热查询；未测 4 路冷并发（无 single-flight 时可能重复 4 次全量构建，内存和时间风险大），因此不能给出冷并发放大倍数，只能从代码路径和单次冷构建推断风险。
- **未覆盖完整参数矩阵**：没有测 `after/before` 时间过滤、`limit` 变化、多空间/权限过滤、`session_cursors` 注册与 `MemoryV2Service.invokeTool` 包装开销、`transcript_list`、`toolCallId` 精确恢复、`entryId` 窗口、`fromSeq` 分页、小文件 LRU 命中路径。
- **事件循环阻塞统计是近似**：resolution 1 ms + 5 ms interval；`maxLag` 是最大单次阻塞的近似值（±几 ms）；`blocked` 只累加 >7 ms 的间隔，是累计阻塞下界。`hot_query_english` 的 maxLag p95 75.17 ms 是单次离群（样本 8–12 ms wall 中仅一次 maxLag 偏高，可能是 GC/宿主噪声），p50 为 5.21 ms。
- **宿主噪声**：12 核共享宿主运行期间 loadavg 约 4.3–4.9，未独占 CPU；样本间存在小幅漂移（尤其 append 的 6.84–8.63 秒、transcript 的 3.43–3.57 秒），但关键量级和冷索引阻塞结论稳定。
- **WAL 状态**：`index.db` 体积在 raw（含 WAL）与 checkpoint 后差异很大（2,064 MiB vs 1,030 MiB），生产环境 checkpoint 时机取决于运行状态；报告两者并标注。

## 前后对比（P0 基线 vs 优化后）

优化后数据由同一套 300 会话 / 362.4 MiB 数据集、同一查询词和 5 次运行产出，写入 `bench/session-search/after.json`。运行命令：

```bash
NODE_OPTIONS="--expose-gc --max-old-space-size=8192" \
BENCH_OUT=bench/session-search/after.json \
node node_modules/vitest/vitest.mjs run --config bench/session-search/vitest.config.ts
```

运行环境仍为 Linux x64、12 vCPU、Node v26.13.1；优化后一次运行的宿主 loadavg 为 `[6.95, 6.19, 6.5]`，高于基线时的 `[4.31, 4.69, 4.89]`，但关键量级变化稳定。基准脚本本身按新架构做了以下适配：

- Agent 冷首搜改为 1500ms 有界等待后台 worker，首搜返回 `stale/truncated` 部分结果，随后额外等待 `cold_index_background` 完成全量索引再统计最终命中与索引体积；
- UI 搜索改测 Main 的 `queryWorkspaceSearchIndex`（冷查询每次清缓存，热查询复用路径+mtime+size 缓存），不再直接调用 `SessionManager.listAll + buildColdSearchDocs + searchWorkspace`；
- `transcript_read` 的大文件元数据缓存跨运行保留，因此 5 次样本中第一次为冷样本，其余 4 次为热样本；表中同时给出 P50/P95 和首样本冷耗时。

### 1. Agent `session_search`

| 指标 | 基线 P50 / P95 (ms) | 优化后 P50 / P95 (ms) | 优化后 Main maxLag P50 (ms) | 优化后 blocked P50 (ms) | 说明 |
| --- | ---: | ---: | ---: | ---: | --- |
| `cold_first_search` | 162,391.18 / 162,593.63 | 1,506.57 / 1,513.54 | 2.46 | 0 | 首搜 1 hit，`truncated=true, stale=true`；后台完成后复查 8 hits |
| `cold_index_background` | 162.4s（基线冷建总耗时） | 81,007.73 / 81,234.37 | 2.01 | 0 | 后台 worker 全量建完 300 会话 / 630,913 turns |
| `hot_query_english` | 9.09 / 11.97 | 8.16 / 8.41 | 3.31 | 3.31 | hits=8 |
| `hot_query_chinese` | 7.92 / 11.26 | 7.45 / 10.65 | 3.66 | 3.66 | hits=8 |
| `symbol_query_memory_scan` | 3,004.83 / 3,058.62 | 61.59 / 67.22 | 57.11 | 57.11 | 下划线标识符改走 FTS phrase，hits=8，`truncated=false` |
| `zero_hit_query` | 3,004.55 / 3,006.86 | 124.99 / 127.04 | 32.71 | 45.58 | 零命中回退收紧到 4 MiB / 120ms，hits=0，`truncated=true` |
| `concurrent_warm_4way` | 25.73 / 41.98 | 26.13 / 28.96 | 21.31 | 21.31 | 4 路各 hits=8 |
| `append_session_b_research` | 7,075.10 / 8,634.88 | 5.61 / 7.23 | 1.08 | 0 | 25 MiB 会话追加 185B 后只解析尾部新增行 |

### 2. UI workspace 搜索（`queryWorkspaceSearchIndex`）

| 会话数 | 基线冷查询 P50 / P95 (ms) | 优化后冷查询 P50 / P95 (ms) | 优化后热缓存 P50 / P95 (ms) | 基线 maxLag P50 (ms) | 优化后冷/热 maxLag P50 (ms) | 基线 heap Δ P50 (MiB) | 优化后冷/热 heap Δ P50 (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 50 | 5,070.30 / 5,118.89 | 1,677.19 / 1,695.04 | 18.88 / 19.01 | 3,542.09 | 197.26 / 15.61 | 789.1 | 180.5 / 0.7 |
| 150 | 7,845.99 / 7,891.14 | 2,905.85 / 2,932.86 | 57.23 / 58.87 | 5,196.74 | 199.23 / 47.15 | 933.3 | 187.6 / 1.8 |
| 300 | 11,919.30 / 11,993.02 | 4,669.05 / 4,728.41 | 111.44 / 113.38 | 7,700.74 | 195.95 / 91.95 | 1,204.9 | 106.3 / 3.2 |

冷查询每次清空 Main 解析缓存；热查询复用按 `路径+mtime+size` 缓存的解析结果与 lowercase 字段，scope 预过滤和热文档会话排除后未变化文件不再读盘。

### 3. `transcript_read`（50.0 MiB 会话最后 8 轮）

| 指标 | 基线 P50 / P95 (ms) | 优化后 P50 / P95 (ms) | 优化后首样本冷耗时 (ms) | 优化后 Main blocked P50 (ms) |
| --- | ---: | ---: | ---: | ---: |
| `transcript_read_default` | 3,485.78 / 3,566.29 | 0.87 / 551.35 | 551.35 | 0 |
| `transcript_read_includeTools` | 3,868.59 / 3,952.85 | 0.89 / 608.92 | 608.92 | 0 |

大文件尾部读取只解析末尾窗口；`totalTurns` 由不脱敏的轻量计数扫描得到并缓存，首次冷扫描约 0.55–0.61s，之后重复读取约 1ms。

### 4. FTS `index.db` 体积

| 状态 | 基线 | 优化后 | 变化 |
| --- | ---: | ---: | ---: |
| 冷索引后 checkpoint 合计 | 1,080,172,544 B (1,030.1 MiB) | 523,640,832 B (499.4 MiB) | -51.5% |
| 冷索引后 raw（含 WAL）合计 | 2,164,560,696 B (2,064.3 MiB) | 590,749,696 B (563.4 MiB) | -72.7% |
| 全部指标结束合计 | 2,212,266,808 B (2,109.8 MiB) | 590,749,696 B (563.4 MiB) | -73.3% |

索引体积下降来自会话 FTS 改为 contentless FTS5（不再同时存储 `text` 与 `search_tokens` 两份内容）+ 独立 `session_turns` 表；WAL 通过分批事务、`journal_size_limit=64 MiB` 与定期 `wal_checkpoint(PASSIVE)` 限制在 64 MiB 以内。

## 文件

- `dataset.ts`：确定性数据生成、临时目录内硬链接子集、清理由基准测试负责。
- `sessionSearchScale.bench.ts`：主基准测试，包含所有指标、事件循环阻塞/内存采样、JSON 输出。
- `vitest.config.ts`：复用仓库 vitest 别名与 `test/setup.ts`，只匹配 `bench/session-search/**/*.bench.ts`。
- `baseline.json`：本次基线运行的机器可读结果（环境、数据规模、逐次样本、观测值、索引体积）。
- `after.json`：优化后同规模复测的机器可读结果（含 UI 冷/热查询与后台索引完成耗时）。
- `README.md`：本说明。
