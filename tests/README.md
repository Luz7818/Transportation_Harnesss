# tests/ —— 测试与隔离夹具

> 用途：说明 538 个用例分布在哪、夹具如何隔离副作用、加测试该照哪个样子写。

评测系统自己先要可信，所以这里覆盖到三层：
数据结构与存储的单元断言、判分与管线的算法断言、走真实鉴权流程的接口断言，
外加真起 uvicorn 的 SDK 集成、离线 Mock 下的 LLM 全链路、PWA 资产校验。

跑法（`python -m pytest` 与裸 `pytest` 都可用，靠 `pyproject.toml` 的 `pythonpath = [".", "sdk"]`）：

```bash
python -m pytest -q                            # 全部,预期 538 passed
python -m pytest tests/test_webapp.py -q       # 只跑某个文件
python -m pytest tests/test_judge.py -q -k metric   # 只跑匹配的用例
python -m pytest --collect-only -q             # 只看分布
```

## 用例分布（复核：`python -m pytest --collect-only -q`）

| 文件 | 例数 | 覆盖什么 |
| --- | --- | --- |
| `test_settings_api.py` | 37 | `/api/settings` 准入（默认拒绝、本机直连 vs 会话、机器令牌不算）、密钥掩码、原子写与「重启才生效」边界、`SETTING_SPECS` 单测 |
| `test_webapp.py` | 62 | 三种凭据各自的通行路径、401/429、评测集选择、用例生命周期、评测与自进化端点（含空评测集 400 且不落盘）、路径穿越被拒、`/` 与 `/help` 可服务、checks 级差分、报告详情带 `report_id`、`TestProbes` 拨测三件套（`/healthz` 存活 / `/readyz` 就绪 200 与 503） |
| `test_llm.py` | 55 | Runtime 配置/缓存/审计/JSON 容错、HTTP 畸形输出与异常重试/502 治理、提示词预算与截断、字段归一与未送评审尾项防幻觉、LLMJudge 打分与故障降级、草稿/诊断工作流、API 全链路（全程离线 Mock） |
| `test_auth.py` | 22 | PBKDF2 哈希、旧哈希透明升级、改密下限与用户名白名单、登录限流与锁定剩余秒数、HMAC 令牌签发/校验/过期 |
| `test_judge.py` | 18 | 每种 `checks.type` 的判分语义与 `CompositeJudge` 路由（含无 judge 支持时的失败）、`metric` 容差边界的 1e-9 浮点余量 |
| `test_versions.py` | 25 | v0 已知缺陷的负断言、v1/v2/v3 的分级与数值行为（含 v3 排队回溢升级带与建议文案 `TestAdvice` 断言）、空数据与缺数据降级 |
| `test_storage.py` | 14 | 名称白名单与路径安全、沉淀/删除与评测集清单一致性、原子写 |
| `test_pwa.py` | 17 | `/sw.js` 从根路径提供、页面注册 SW、manifest 可安装字段、图标尺寸与 maskable 不透明（用 `Pillow`）、页面与 SW 预缓存一致性（`TestShellConsistency`，含 `hero-bg` 取消预缓存）、showApp 页签衔接回归（`TestShowAppTabResume`） |
| `test_import_dataset.py` | 35 | 数据集摄取 CLI：CSV/JSON 校验（非数组 segments、CSV 多列、lane_count/capacity/speed 边界、编码、captured_at 格式与旗标优先级）、原子写、溯源字段、失败退出码 2（夹具把 `DATA_DIR` 指到临时目录） |
| `test_sdk.py` | 16 | 线程内真起 uvicorn（随机空闲端口）走 SDK → TCP → 中间件 → 端点 → 判分的完整链路，含 CLI 退出码 |
| `test_evolve.py` | 7 | 自进化闭环：逐轮提升、无回归、归档齐全（在临时目录跑真数据） |
| `test_report.py` | 5 | 差分容错（评测集扩充后不 KeyError）、payload、Markdown 渲染 |
| `test_activity.py` | 4 | 活动流聚合、时间归一排序、limit 钳制、草稿注入 |
| `test_runner.py` | 7 | 崩溃捕获、分标签统计、耗时、判分器异常只判该检查、数据集非 OSError 异常不穿出且隐藏绝对路径、评测 CLI 空集退出码 1 且不归档 |
| `test_models.py` | 4 | `to_dict`/`from_dict` 往返一致 |
| `test_packaging_paths.py` | 2 | `HARNESS_HOME` 路径契约：exe 封装模式重定向后各数据目录仍落可写家目录，源码模式仓库根不变 |
| `test_make_server.py` | 2 | exe GUI 启动器共用的 `make_server()` 工厂：部署参数门禁先于返回、句柄绑定 HOST/PORT |
| `test_tokens.py` | 134 | 设计令牌对比度矩阵（亮暗 MATRIX 全格含 `--on-primary × --primary-h`/`--sig-*`/`--baseline-*`/`--toast-*`，文字 AA 4.5:1 / 非文字 3:1）、解析口径、侧栏与焦点/状态/静态语义接线、新组件令牌亮暗成对、`--topbar-bg` 不透明与中性阴影、help 色板与 theme-color/manifest 对齐、去 `--hv-*`/毛玻璃/渐变文本守卫、缓存穿透一致性、主操作收敛机检 |
| `test_layout_css.py` | 19 | 响应式布局静态断言（KPI 四列与 2×2、AI 导轨隐藏、窄工作区 ≤720px 闭环纵向降级、1024 任务区收窄、960 触控热区、390 导航与外壳压缩）、AI 面板默认态、手机任务区展开滚动回归（`TestMobileTaskExpand`） |
| `test_check_release.py` | 6 | 版本五处一致正向断言、版本不一致/ compose 标签滞后 / OpenAPI 漂移三条反例、compose CRLF 读取 |
| `test_scripts_readme.py` | 2 | `scripts/README.md` 测试引用清单与 `browser_smoke.mjs` 描述真实性（与测试实际引用一致） |
| `test_release_frontend.py` | 39 | 发布前验收前端静态回归：结论先行与唯一主操作、四站闭环与单灯四态、去装饰/动效清理、令牌消费（含六处非交互装饰不得用 `--primary`）、状态语言/对比页/基线、toast 可访问性与撤销、Case 两行标题与 390 外壳、冒烟覆盖静态断言 |
| `test_board_frontend.py` | 6 | 经 `fixtures/board_logic_harness.mjs` 在 Node vm 跑真实 `app-board.js`：最新即基线不自比与回退标「较上一份报告」、快捷对比按评测集过滤/无候选 toast 不写 sessionStorage preset、总览竞态 `reportSeq` 不覆盖结论（成功/失败） |

## 文件清单

| 文件 | 干什么 | 备注 |
| --- | --- | --- |
| `conftest.py` | 全部共享夹具与测试凭据 | 见下节 |
| `fixtures/cases/<标签>/<case_id>.json` | 冻结的种子资产快照（17 个文件；生产 `cases/` 现为 18 条，快照不含 `结论缺失/rc-0015`） | 测试的唯一用例来源，改动会影响 538 例的断言基线 |
| `fixtures/evalsets/*.json` | 与快照配套的清单（`evalset_v1` 13 条、`evalset_scenario_rain` 3 条） | 快照多出的 `rc-0014` **不在**清单里，用于断言「沉淀后编号递增且自动入集」 |
| `fixtures/showapp_vt_harness.mjs` | 最小 DOM / View Transition 桩：加载真实 `app-core.js` 复现 `showApp` 页签衔接（过渡被跳过时不抢切页签、正常收场恢复、900ms 兜底不迟到） | 供 `tests/test_pwa.py::TestShowAppTabResume` 使用 |
| `fixtures/taskpanel_expand_harness.mjs` | 窄屏任务区展开桩：复现 ≤960px 收起转展开时 `scrollIntoView`、桌面展开/窄屏收起不滚动 | 供 `tests/test_layout_css.py::TestMobileTaskExpand` 使用 |
| `fixtures/board_logic_harness.mjs` | 看板逻辑驱动器：在 Node vm 加载真实 `app-board.js`，覆盖基线对比/快捷对比评测集过滤/总览竞态场景 | 供 `tests/test_board_frontend.py` 使用 |
| `test_*.py` | 上表 23 个测试文件 | 命名固定 `test_<模块>.py`，`testpaths = ["tests"]` |

## 子目录

| 子目录 | 负责 |
| --- | --- |
| `fixtures/` | 冻结的种子资产快照与前端回归桩，共 22 个文件：`cases/` 下 8 个标签目录 / 17 个用例 JSON，`evalsets/` 下 2 个清单（`evalset_v1` 13 条、`evalset_scenario_rain` 3 条），另 3 个 `.mjs` 桩（`showapp_vt_harness.mjs` / `taskpanel_expand_harness.mjs` / `board_logic_harness.mjs`）。`cases/` 与 `evalsets/` 由 `conftest.py` 的 `seed_asset_dirs()` 拷进 `tmp_path` 后 monkeypatch 给 `storage`，是测试唯一的用例来源 |

规模核对（在仓库根执行：
`python -X utf8 -c "import glob;print(len(glob.glob('tests/fixtures/cases/*/*.json')),len(glob.glob('tests/fixtures/cases/*/')),len(glob.glob('tests/fixtures/evalsets/*.json')))"`
→ `17 8 2`；另 `python -X utf8 -c "import glob;print(len(glob.glob('tests/fixtures/*.mjs')))"` → `3`）。快照与 `cases/` **故意不等**：多的那一条见「别动」第 1 条。
`__pycache__/` 是本地产物、已被 `.gitignore` 挡住，不属快照。

## 和谁打交道

- **上游**：被测的五块——`harness/`、`pipeline/versions.py` + `pipeline/data/`、`llm/`、`webapp/`、
  `sdk/harness_client`。评测资产只从 `fixtures/` 来，不从生产目录来（见「加测试时的三条惯例」第 1 条）。
- **下游**：CI 矩阵里 Python 3.11 / 3.12 各跑一次 `pytest`（在 `ruff check .` 之后、`python scripts/verify.py` 之前，
  复核：`cat .github/workflows/ci.yml`）、[AGENTS.md](../AGENTS.md) 的「当前状态」表（测试数与分布以那里为单一口径），
  以及改动者本人的回归判据。
- **改这里之后要跑**（都在仓库根执行）：`python -m pytest` 末行 `538 passed`。总数复核用
  `python -m pytest -o addopts="" --collect-only -q` → 末行 `538 tests collected`；`-o addopts=""` 不能省，
  否则 `pyproject.toml` 里那条 `-q` 会叠成 `-qq`，只剩每文件计数与一行圆点、看不到统计行。

  ```bash
  python -m pytest tests/test_webapp.py -q                          # 只动一个文件
  python -m pytest tests/test_settings_api.py tests/test_sdk.py -q  # 验 SDK(本机退出码 0)
  python -m ruff check .                                            # 静态检查同样覆盖本目录
  ```

  单独 `python -m pytest tests/test_sdk.py -q` 可独立运行：`server_url` 夹具把 `AUTH_FILE` 与
  `_AUTH_STORE` 隔离到临时文件，不读本机 `webapp/auth.json`；别拆该夹具，见「已知限制」。

## 别动

- **`fixtures/cases/结论缺失/rc-0015.json` 不在快照里，这是快照与生产库的关键差异**（核对，在仓库根执行：
  `python -X utf8 -c "import glob,os;f={os.path.basename(p) for p in glob.glob('tests/fixtures/cases/*/*.json')};c={os.path.basename(p) for p in glob.glob('cases/*/*.json')};print(sorted(c-f),len(f),len(c))"` → `['rc-0015.json'] 17 18`）。
  快照里最大序号是 `rc-0014`（两个 fixture 清单都不引用它，`grep -c rc-0014 tests/fixtures/evalsets/*.json` → 都是 `0`），
  而沉淀取「当前最大 `rc-` 序号 +1」（`webapp/app.py:639-641`）：有这条边界，测试里沉淀出的是 `rc-0015`；
  若把生产库的 `rc-0015` 拷进快照，测试沉淀会变成 `rc-0016`、断言失败。别为「对齐」拷进 `fixtures/`，也别当冗余删。
- **不要把 `fixtures/` 当 `cases/` 的镜像去同步**。加一条 fixture 用例会同时改变 `verify.py` 的 `SEED_CASE_IDS`
  口径与两个清单的条数，那是跨目录契约（见 [scripts/README.md](../scripts/README.md) 的「别动」）。
- **`pyproject.toml:69` 的 `pythonpath = [".", "sdk"]` 不在本目录，但删了它本目录全灭**：裸 `pytest` 不进当前目录，
  收集期一律 `ModuleNotFoundError: No module named 'harness'`、退出码 2（核对：`grep -n pythonpath pyproject.toml`）。
  别改用 `conftest.py` 里 `sys.path.insert` 单点兜底——`conftest.py` 自己也要先被导入。
- **三个 autouse 夹具不能删**（`tests/conftest.py:42` 的 `_reset_login_guard`、`:53` 的 `_reset_storage_corrupt_state`、`:68` 的 `_hermetic_dotenv`，
  核对：`grep -n "autouse=True" tests/conftest.py` → 3 行）。`_reset_login_guard` 删了会让用例之间互相锁定登录
  （5 次失败锁 10 分钟），表现是随机出现的 429；`_reset_storage_corrupt_state` 删了损坏资产记录会在用例间串扰；
  `_hermetic_dotenv` 删了 `/api/settings` 的测试会写到你本机真实 `.env`。
- **`conftest.py` 里 `AUTH_MODE` / `AUTH_TOKEN` / `ADMIN_USER` / `ADMIN_PASSWORD` 用的是硬赋值**（原因见上面「夹具」一节末）：
  改成 `setdefault` 不报错，但本机 shell 残留的同名变量就能顶掉测试账号，真起 uvicorn 的那组用例会读到错凭据。
- **`Pillow` 与已安装的 `harness_client` 是两条隐形前置**：`test_pwa.py` 靠 `pyproject.toml` `[dev]` 组的 `Pillow>=10`，
  `test_sdk.py` 靠 CI 里那一步 `pip install ./sdk`。胖环境（本机两个都装了）看不出来缺，别把它们当可选依赖。

## 夹具怎么保证不污染真实环境

| 夹具 | 隔离了什么 |
| --- | --- |
| `_hermetic_dotenv`（autouse） | 把 `settings_mod.ENV_FILE`/`BACKUP_DIR` 指到 `tmp_path`，并在用例后还原被改过的环境变量 —— 否则 `/api/settings` 的测试会写到你本机真实 `.env` |
| `_reset_login_guard`（autouse） | 逐用例清空进程内登录限流状态，避免用例间互相锁定 |
| `hermetic_storage` | `cases`/`evalsets`/`reports` 三个目录重定向到 `tmp_path`（从 `fixtures/` 拷快照）；`pipeline/data` 保持真实只读 |
| `make_client(client_host=...)` | 造 `TestClient` 并决定 TCP 对端地址；同时清掉 `LLM_*` 环境变量 + `reset_runtime()`，保证 API 级测试**始终走离线确定性 Mock**；`auth.json` 换成 `tmp_path` 下的临时账号库 |
| `client` / `loopback_client` / `authed_client` / `bearer_client` | 分别对应「非回环地址访问」「本机直连访问」「已登录 Cookie」「只带 Bearer 不带 Cookie（小程序形态）」 |
| `admin_credentials` / `api_token` | 夹具账号口令与机器令牌，仅存在于 pytest 进程内（默认值 `test-only-*`，可用 `TEST_ADMIN_USER` / `TEST_ADMIN_PASSWORD` / `TEST_API_TOKEN` 覆盖） |

`conftest.py` 用**硬赋值**而不是 `setdefault` 设置 `AUTH_MODE`/`AUTH_TOKEN`/`ADMIN_USER`/`ADMIN_PASSWORD`，
因为 `webapp.app` 在 import 期就读环境变量：本机残留的同名变量不该能改掉测试账号。

## 加测试时的三条惯例

1. 需要评测资产就用 `hermetic_storage`，**不要**读仓库里的 `cases/`、`evalsets/`、`.env`、`webapp/auth.json`。
2. 需要接口就用 `client` / `authed_client` / `bearer_client`，不要自己 `import webapp.app` 造客户端
   （那会绕过 LLM 变量清理与 `auth.json` 隔离）。
3. 断言要写成**不变量**而不是硬编码得分（照 `scripts/verify.py` 的路子）：
   评测集扩充后测试还得能用，别把 `accuracy == 1.0` 写死在用例上。

## 已知限制

- `tests/test_sdk.py` 的 `server_url` 夹具会把 `AUTH_FILE` 与模块级 `_AUTH_STORE` 换到临时文件
  （1.6.0 起）；拆掉它单独跑就会读到本机 `webapp/auth.json` 而 401，所以它不能拆（见 [AGENTS.md](../AGENTS.md) 的「已知坑」）。
- `tests/test_pwa.py` 需要 `Pillow`（在 `pyproject.toml` 的 `[dev]` 组），`tests/test_sdk.py` 需要
  已 `pip install ./sdk`：两者都是「干净环境必须显式装、胖环境看不出缺」的依赖，CI 里已各占一步。
- 全量耗时随机器负载浮动很大（历史实测 `in 15.58s`、`in 62.9s`、`in 97.63s`、`in 201.57s`，复核：`python -m pytest` 末行；
  别把它当断言），大头是 SDK 那个真起 uvicorn 的模块级夹具。
