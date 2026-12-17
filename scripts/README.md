# scripts/ —— 命令行工具箱

> 用途：说明每个脚本管哪一段、命令怎么写、成功输出长什么样、失败会是什么样。

这些脚本都不启动 HTTP 服务（`export_openapi.py` 只导入应用取 schema），
从仓库根目录以 `python scripts/<名>.py` 运行；它们复用 `harness/` 的类，
所以**会读写评测资产**——哪几个会写文件，见下面每条的「写入」列。

## 文件清单

| 文件 | 干什么 | 写入 | 关键行为 |
| --- | --- | --- | --- |
| `seed_cases.py` | 沉淀 13 条种子 replaycase 并生成 `evalset_v1` 清单（内容硬编码在脚本里，含 `created_at` 固定值） | `cases/<标签>/rc-*.json`、`evalsets/evalset_v1.json` | 幂等：按 `case_id` 覆盖同名文件；清单里的 `case_ids` 会被整体重写为脚本内顺序 |
| `seed_scenario_cases.py` | 沉淀雨天场景 3 条用例（`rsc-001..003`）并生成 `evalset_scenario_rain` | `cases/雨天场景/`、`evalsets/evalset_scenario_rain.json` | 期望值按 v2 公式人工核算（脚本头注释给了算式） |
| `run_eval.py` | 单版本评测 CLI：重放 → 判分 → 打印逐用例结果 → 归档 JSON | `reports/report_<v>_<时间>.json`（`--md` 再加 `.md`） | `--version` 只能取已登记版本；耗时与得分来自 `EvalResult` |
| `verify.py` | 端到端不变量校验（CI 的第三步） | 不写（只读 `reports/` 判断归档是否齐） | 断言种子行为冻结、通过集单调不减、v2 关键数值与降级、归档存在；新沉淀用例只给 WARN（但见「注意」） |
| `backup.py` | 评测资产一键打包 zip | `backups/harness_backup_<时间>.zip`（`backups/` 已 gitignore） | 收 `cases/`、`evalsets/`、`reports/`、`pipeline/data/`，跳过 `__pycache__` |
| `export_openapi.py` | 离线导出 FastAPI 的 OpenAPI 3.1 规范(含三种安全方案声明) | `docs/openapi.json`(默认,可用 `--out` 改写别处) | 无需任何环境变量:安全方案在 `webapp/app.py` 的 `_openapi_schema` 里显式声明 |
| `generate_pwa_icons.py` | 从 `webapp/static/assets/icon.svg` 栅格化 PWA 图标四件套，并内联组合 `logo-lockup.svg`、`banner.svg` | `webapp/static/assets/` 下 4 个 PNG + 2 个 SVG（都入库） | 需要 `resvg-py`（不在 `pyproject.toml` 依赖里，属可选工具链）；缺它直接退出并给安装提示 |
| `check_release.py` | 发布一致性断言(CI 第四步):版本号五处同步(含 `docker-compose.yml` 的 `image:` 标签) + `docs/openapi.json` 无漂移 | 不写(只读) | 任一断言失败退出码 1;`__init__.py` 的版本直接读源码文件,不经 import(环境里可能装着旧包) |
| `probe_live.py` | 线上只读探针:`GET $LIVE_HEALTH_URL`,断言在线且 `default_credentials=false` | 不写(只读,不携带凭据) | 服务地址从环境变量读,不入库;失败退出码 1,给 GitHub Actions 的 Live Probe 用 |
| `import_dataset.py` | 数据集摄取 CLI:读 CSV/JSON → 校验 → 原子写数据集(「新数据源」扩展点的落地面,见 ARCHITECTURE.md §10) | `pipeline/data/<name>.json`(幂等覆盖) | `--source` 必填,写 `source` 与 `captured_at` 溯源字段;schema 按现有合法资产(segments 可空、scenario 可选、volume 可 null、有路段时 8 字段必填,数值非负且有限,其中 lane_count 为不小于 1 的整数、capacity_per_lane 与 free_flow_speed 大于 0,segment_id 唯一);captured_at 只认 YYYY-MM-DD HH:MM;非 UTF-8 输入退出码 2;校验失败退出码 2 并逐条报具体字段;复用 `storage._safe_name`/`_write_json` |
| `browser_smoke.mjs` | 真实浏览器回归冒烟:只用 Node 内置模块,经 DevTools Protocol 驱动无头 Chrome/Edge,把登录(亮暗 × 1440/1024/390 六张登录页截图)、看板、五个视图切换、侧栏/主题/AI 面板/弹窗/toast、一次评测、沉淀一条 case(含判定展示与撤销)、三档宽度 × 亮暗主题、结论条与主操作、四站闭环状态机与几何、视觉/动效/键盘/触控断言、Settings 正常态侧桩与真实 403 还原、可逆操作撤销链路、reduced-motion 各走一遍 | 仓库内不写;只写 `--out <目录>` 下的截图 `<视图>-<light\|dark>-<宽度>.png` 与 `summary.json` | 本目录唯一会起服务的脚本,运行 `node scripts/browser_smoke.mjs --out <目录>`(要 Node 22+,浏览器路径可用 `CHROME_PATH` 指定);照 `packaging/exe_entry.py` 的数据家目录做法在系统临时目录建 `HARNESS_HOME`(`cases/`、`evalsets/`、`pipeline/data/`、`webapp/static/` 复制副本进去,`reports/` 留空),服务子进程只拿测试凭据、不带 LLM 变量(走离线 Mock),不读写仓库里的评测资产;stdout 末行固定 `SMOKE_JSON {...}`,失败项为 0 才退出码 0,基线上就有的产品缺陷登记在脚本内 `KNOWN_FAILURES`;无论成败,退出前都关掉服务与浏览器、删除临时目录 |

## 和谁打交道

- **上游**:`harness/`(`storage`、`ReplayRunner`)与 `pipeline/versions.py` 的 `PIPELINES`——多数脚本先把仓库根插进
  `sys.path` 再 import 项目包;`export_openapi.py` 只 import `webapp.app` 取 schema,不起服务;
  `check_release.py` 同样只 import `webapp.app` 取版本与 schema,版本断言其余来源直接读文件(含 `sdk/harness_client/__init__.py`,不经 import,不依赖安装版本)。
  核对(在仓库根执行):`grep -c "sys.path.insert" scripts/*.py` → `generate_pwa_icons.py` 与 `probe_live.py` 是 `0`,其余 8 个都是 `1`。
- **下游**（被这些脚本写到）：`cases/<标签>/` 与 `evalsets/*.json`（两个 seed 脚本）、`pipeline/data/<name>.json`（`import_dataset.py`，幂等覆盖）、`reports/report_<v>_<时间>.json`
  与 `.md`（`run_eval.py`）、`docs/openapi.json`（`export_openapi.py`）、`webapp/static/assets/` 的 4 PNG + 2 SVG
  （`generate_pwa_icons.py`）、仓库根 `backups/`（`backup.py`，已 gitignore）。`verify.py` 只读，一个文件都不写。
- **改这里之后要跑**:CI 跑 `python scripts/verify.py` 与 `python scripts/check_release.py` 两步
  (复核,在仓库根执行:`grep -n "scripts/" .github/workflows/ci.yml`),先在仓库根跑它们,
  看到 `VERIFY PASS` 与 `RELEASE CHECK PASS` 且退出码 0 才算过。
  按脚本再补一条:改 `export_openapi.py` → `python scripts/export_openapi.py` 后跑 `python scripts/check_release.py` 核对无漂移;
  改 `generate_pwa_icons.py` → `python -m pytest tests/test_pwa.py -q`;
  改 `import_dataset.py` → `python -m pytest tests/test_import_dataset.py -q`(其夹具把 `storage.DATA_DIR` monkeypatch 到临时目录,不会写真实 `pipeline/data/`)。
  测试会加载本目录的四个脚本(不经 `import scripts` 包):`import_dataset.py`、`run_eval.py`、`check_release.py`
  分别由 `tests/test_import_dataset.py`、`tests/test_runner.py`、`tests/test_check_release.py` 以文件路径加载后调用;
  `backup.py` 由 `tests/test_llm.py` 把 `scripts/` 插进 `sys.path` 后 `from backup import create_backup` 调用 `create_backup()`。
  `tests/test_layout_css.py`、`tests/test_pwa.py` 与 `tests/test_release_frontend.py` 会读取 `scripts/browser_smoke.mjs` 正文并对其内容做断言
  (改该脚本需同步跑这三个测试,并先跑 `node --check scripts/browser_smoke.mjs`)。

## 命令与真实输出

```bash
python scripts/seed_cases.py
```

```
沉淀 rc-0001 [阈值错误] -> cases\阈值错误\rc-0001.json
...
沉淀 rc-0013 [回归保护] -> cases\回归保护\rc-0013.json
生成评测集清单 -> evalsets\evalset_v1.json(共 13 条)
```

`python scripts/seed_scenario_cases.py` 同构，末行 `生成评测集清单 -> evalsets\evalset_scenario_rain.json(共 3 条)`。
（Windows 下路径分隔符是反斜杠，Linux/macOS 是正斜杠。）

```bash
python scripts/run_eval.py --version v2
python scripts/run_eval.py --version v1 --md
python scripts/run_eval.py --version v0 --evalset evalset_scenario_rain
```

预期分别是 `13/15 通过(86.7%)`、额外一份 Markdown 归档、`0/3 通过(0.0%)`。
逐用例表格的「说明」列就是判分明细原文，例如 v0 那行
`期望「拥堵」,实际「严重拥堵」; 期望 0.91±0.01,实际 2`。

```bash
python scripts/verify.py
python scripts/verify.py --evalset evalset_scenario_rain
```

```
[1] 得分轨迹(evalset=evalset_v1,共 15 条 case)
  PASS  v0 得分 1/15
  PASS  v1 得分 11/15
  PASS  v2 得分 13/15
  PASS  v3 得分 15/15
...
VERIFY PASS:最小闭环与两轮自进化结果全部符合预期。
```

退出码 0 才算过；不通过时末行是 `校验未通过:[<检查名>, ...]` 且退出码 1。
跑指定评测集时第 [3] 组会打印 `种子不变量(非 evalset_v1,跳过)`。

```bash
python scripts/backup.py
python scripts/backup.py --out D:/备份目录
```

```
备份完成:C:\<项目所在路径>\backups\harness_backup_20260927_033533.zip(53.3 KB)
```

（默认输出目录是仓库根的 `backups/`，脚本按绝对路径打印；`--out` 给相对路径时按其原样打印，
例如 `tmpbak\harness_backup_20260927_033533.zip`。）体积随 `reports/` 增长；
服务器上按 cron 每日跑（写法见 [DEPLOY.md](../docs/DEPLOY.md) 的备份一节）。

```bash
python scripts/export_openapi.py
```

```
OpenAPI 3.1.0 -> docs\openapi.json
路径数:31;分组:analysis, auth, cases, eval, llm, metadata, pages, reports, settings
导入指引:Postman/Apifox -> Import -> 该 JSON 文件
```

改了任何端点、请求体字段或响应模型都要重跑它，并同步 `docs/API.md` 与
`webapp/static/help.html`（约定写在 [AGENTS.md](../AGENTS.md)）。

```bash
python scripts/generate_pwa_icons.py
```

```
webapp\static\assets\icon-192.png  (24168 bytes)
webapp\static\assets\icon-512.png  (89855 bytes)
webapp\static\assets\icon-maskable-512.png  (67499 bytes)
webapp\static\assets\apple-touch-icon-180.png  (21994 bytes)
完成:4 个图标 + 横版 Logo + 品牌横幅已生成
```

字节数取决于图标内容，只用于确认「四个都生成了」。改完必跑
`python -m pytest tests/test_pwa.py -q`（断言尺寸与 maskable 不透明）。

```bash
python scripts/import_dataset.py 早高峰样例.csv --name morning_peak --source "外业采集" --captured-at "2026-10-01 08:00"
python scripts/import_dataset.py 样例.json --source "合成快照"   # --name 缺省取文件主干;JSON 自带 captured_at 时可不传
```

```
已写入 D:\<项目所在路径>\pipeline\data\morning_peak.json(segments: 10,source: 外业采集,captured_at: 2026-10-01 08:00)
```

校验失败(缺字段/负值/segment_id 重复/名称非法等)逐条打印到 stderr 并以退出码 2 结束,
例如 `  - segments[1]: 缺字段: free_flow_speed`,此时不落盘。导入成功即是 `/api/datasets`
可见的资产;CSV 表头须恰含 8 个路段字段,volume 留空表示缺测(同 `missing_volume.json`)。

## 与另外两个入口的分工

| 想做的事 | 用什么 |
| --- | --- |
| 跑完整自进化并看逐轮轨迹 | `python -m harness.evolve`（不在本目录，属评测框架的 CLI） |
| 只在脚本里调一次评测/对比 | SDK：`harness-client eval --version v2` 或 `client.run_eval(...)`（[sdk/README.md](../sdk/README.md)） |
| 起服务给浏览器/小程序用 | `python webapp/app.py`（[webapp/README.md](../webapp/README.md)） |

## 别动

- `verify.py` 的头注释说「新沉淀、尚未被 v2 覆盖的 case 不判失败，输出 WARN」——
  这只对第 [4] 组成立。第 [2] 组的单调性是对**全量通过集**做的：如果新用例恰好被 v0 判对、
  被 v1/v2 判错，就会 `FAIL v1 通过集 ⊇ v0 通过集(丢失 ['rc-00NN'])` 并返回退出码 1。
  这不是回归（回归指老用例被改坏），处理见
  [docs/GET-START.md](../docs/GET-START.md) 的常见故障表。
- `seed_cases.py` / `seed_scenario_cases.py` 会**整体重写**清单文件：如果你在 `evalsets/*.json` 里
  手工排过 `case_ids` 顺序（重放顺序就是它），跑种子脚本会打回去。
- 种子脚本写的用例与 `tests/fixtures/cases/` 不是同一份：夹具快照多一条 `rc-0014`，
  测试只认夹具，不认 `cases/`。
- `export_openapi.py` 会覆盖 `docs/openapi.json`：先确认端点改动是有意的再跑，
  否则用 `--out` 导到别处做对比。
- 不要给这些脚本加交互式提问：CI 与 cron 都直跑，任何等待输入都会挂住流水线。
- `verify.py` 顶部那四个常量是 CI 第三步的判据本体：`SEED_CASE_IDS`（`rc-0001..0013`）、
  `SEED_V0_PASSED = {"rc-0013"}`、`SEED_V1_FAILED = {"rc-0009", "rc-0010"}`、`EXPECT_V2_GLOBAL_INDEX = 0.7944`（`TOL = 0.005`）。
  为了让某次改动变绿去动它们等于拆门禁；要动得同时复核 `cases/` 与 `pipeline/data/`（见 [docs/TESTING.md](../docs/TESTING.md) 的「改动后的验证」与 [AGENTS.md](../AGENTS.md) 的「已知坑」）。
  核对（在仓库根执行）：`grep -n "^SEED_\|^EXPECT_V2\|^TOL" scripts/verify.py` → 5 行。
- 8 个脚本开头那行 `sys.path.insert(0, 仓库根)` 不能删：`python scripts/x.py` 只把 `scripts/` 放进 `sys.path[0]`，
  删掉它连在仓库根跑都直接 `ModuleNotFoundError: No module named 'harness'`；`pyproject.toml` 给 `scripts/*.py`
  开的 `E402` 豁免正是为这行「先插路径再 import 项目包」准备的。
- `generate_pwa_icons.py` 覆盖的是 6 个**已入库**文件（`webapp/static/assets/` 下 4 个 PNG 加 `logo-lockup.svg`、`banner.svg`）：
  没换 `icon.svg` 就别重跑，那只会产出字节不同、内容等价的假 diff（核对：`grep -n "write_bytes\|write_text" scripts/generate_pwa_icons.py`）。
- 安全方案(`securitySchemes`)不在导出脚本里,在 `webapp/app.py` 的 `_openapi_schema`(1.6.0 起显式声明,
  核对:`grep -n "securitySchemes" webapp/app.py docs/openapi.json` 各有命中);导出脚本自身不含任何鉴权相关环境变量。
- `backup.py` 写的 `backups/` 已被 `.gitignore` 的 `/backups/` 挡住（核对，在仓库根执行：`grep -n "/backups/" .gitignore`）：
  每跑一次多一个 zip，它不是交付物，别为「产物少了」而提交它，也别把它当评测资产读。
