# HISTORY —— 版本更新记录

> 用途：记录 Transportation Harness 的版本演进。只追加，禁止删除或改写既有条目；写错了就追加
> 一条更正。本文件从 v2.0.0 起向前记录（更早版本不追溯补写，历史见 git 提交记录）。
> 格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循语义化版本：
> 破坏契约 = 主版本，加能力 = 次版本，修缺陷 = 补丁。
> 原 `CHANGELOG.md` 的条目于 2026-10-05 逐条无损转入本文件，内容未改写。

## 2026-09-29 · v1.6.0 安全收口

### Security(安全收口)

- **账密改为部署者自备**:启动环境提供 `ADMIN_PASSWORD` 即视为已设置
  (`default_credentials=false`);未提供时随机生成只打印一次,并进入门禁状态
- **初始口令门禁**:`default_credentials=true` 期间,除 `/api/health` 与 `/api/auth/*` 外,
  全部业务接口对三种凭据(X-API-Token / Bearer / Cookie)一律 403,
  「部署后忘了改口令」不再可能静默存活;看板登录后自动弹出改密引导
- **存量部署轮换通道**:已存在 `auth.json` 且默认口令未改时,重启提供
  `ADMIN_PASSWORD` 即自动轮换并翻转标记;界面改过口令的部署不受环境变量影响
- 机器令牌 `AUTH_TOKEN` 短于 16 字符时拒绝启动;启动横幅提示未设令牌/口令未改状态
- 未处理异常不再把类型与消息回显给客户端(只进服务端日志)

### Fixed(缺陷修复)

- `python -m harness.evolve --baseline v2`(基线传最末登记版本)由 `IndexError` 改为
  明确报错;API 侧同参数返回 400 并说明原因,补用例钉住
- `tests/test_sdk.py` 单独运行失败:`server_url` 夹具现在把 `AUTH_FILE` 与模块级
  `_AUTH_STORE` 隔离到临时文件,与 `make_client` 同源(测试隔离缺陷,非产品缺陷)
- `harness/report.py` 报告渲染对「只有基线、无迭代版本」的输入不再越界

### Added(新增)

- `scripts/check_release.py` + CI 步骤:版本号四处同步断言与 OpenAPI 无漂移断言进 CI
- `scripts/probe_live.py` + `Live Probe` workflow:每天只读探针守护线上
  「服务在线 + 初始口令已改」(服务地址存仓库 secret `LIVE_HEALTH_URL`,不入库)
- OpenAPI 声明三种安全方案(`X-API-Token` / Bearer / Cookie),Swagger UI 出现锁标;
  导出脚本移除失效的环境变量占位 hack
- README 重排为项目主页样式;新增本更新日志

### Changed(变更)

- 版本号 1.5.0 → 1.6.0,SDK 构建产物同步重建(`sdk/dist/`)
- 文档:DEPLOY.md 重写「凭据与首次启动」、写明单实例部署边界;
  miniprogram/README.md 落记四类点击区实测尺寸

## 2026-09-29 · v2.0.0 前向迭代留痕与真实模型判分

### Added(新增)

- **管线 v3「排队回溢升级带」**:V/C ∈ [0.70,0.8) 且速度比 < 0.50 时升级为「拥堵」
  (v2 仅覆盖 [0.75,0.8) × <0.35,是 v3 的子集,对既有场景只扩不缩);
  由 rc-0014/rc-0015(晚高峰排队回溢外业复核)驱动的前向迭代:
  同一评测集 v2 13/15 → v3 15/15,零回归
- **新沉淀用例**:rc-0014(边界处理,经看板 API 沉淀)、rc-0015(结论缺失,首次引入
  `conclusion_quality` 检查),evalset_v1 扩至 15 条
- **真实模型判分(2.3)**:qwen3.8-27b 对 rc-0015 判 0.70(恰在阈值,理由:建议模板化、
  可执行性偏弱),Mock 判 1.0 —— 差异与解读归档在 `docs/LLM.md` 与两份 v3 报告
- **LLM Runtime 韧性**:`LLM_EXTRA_BODY` 支持 `{"response_format": null}` 关闭 JSON
  引导解码(SEU vLLM 端点会与模型输出叠加产生畸形 JSON);`_parse_json_content`
  剥 `<think>` 思考块、容忍围栏,并从带噪声文本提取首个平衡 JSON 对象

### Changed(变更)

- `scripts/verify.py` 判据链扩展到全部已登记版本:得分/通过集单调性随版本前进,
  种子不变量改查最新版本,[5] 增补「v3 与 v2 在 base 判定一致 + evening_peak 升级行为」
- 版本号 1.6.0 → 2.0.0,SDK 构建产物同步重建(`sdk/dist/`)
- 文档:README 战绩表/Roadmap/已知局限随 v3 更新;手册 4.2 增前向迭代真实输出

## 2026-10-05 · 文档规范体系落位（原 [Unreleased] 视觉重造收纳）

- **视觉体系去「AI 模板感」重造:靛蓝/紫/青 → 石墨中性底 + 信号绿单一强调**。
  绿 = 通行/通过/前进,与本产品「评测通过、管线放行」的核心语义一致;红灯/黄灯语义
  (bad/ok/warn 等级徽章)保持不变。落在:
  - 设计令牌整体换装(明暗两套,`index.html`/`help.html` 同步):海军蓝暗底 → 石墨绿暗底,
    蓝灰纸面 → 绿灰纸面;主按钮/链接/激活态 = 信号绿,暗色下主按钮自动切深色文字保对比
  - 资产重绘:`icon.svg` 母版换装后由 `scripts/generate_pwa_icons.py` 重新生成全套
    PNG/lockup/banner(生成器内 banner 配色同步);`hero-bg` 明暗两版重绘
    (石墨绿夜色,一条放行主流线,去紫环光晕);`texture` 明暗重着色
  - 去渐变扫描:KPI 大数字、进化回放分数、进度条、时间线、头像、欢迎页 CTA 的
    渐变全部改纯色;hero 标题强调词由渐变字改为「车道标线」式绿色虚线下划线
  - 布局去模板化:看板 KPI 四张同款圆角卡 → 发丝线分栏的仪表条;欢迎页三张特性玻璃卡 →
    编辑式分栏;卡片标题的彩色图标底座统一中性化(激活态仍用强调色)
  - 文案与形状:hero 徽章改「信号灯三色点 + 评测驱动的迭代闭环」;中圆点装饰串清零;
    圆角收敛为 容器14/控件8/胶囊 一套规则
  - **侧栏 / 任务区可收起**(桌面):任务区收起后由顶栏左缘固定「面板切换钮」恢复,
    状态记忆于 localStorage
  - **动效体系统一**(参照 Emil Kowalski 动效规范):新增 `--ease-out` / `--ease-drawer`
    两条权威曲线令牌;toast 的 `transition: all`(禁令)改为指名属性;侧栏宽度变化加过渡;
    悬停位移统一加触屏门控;图标钮/筛选 chip 按压回弹
  - **侧栏宽度自适应(容器查询)**:内容按列的实际宽度分级降级(≤240px 纵排、≤180px 图标轨),
    拖拽下限同步放到 64px
  - **主题合一**:欢迎页/登录页不再各存一份主题,统一跟随工作台的 `data-theme`
  - **弹层退场动效**:五个弹层统一「与入场对称」的退场(共享 `animateHide` 助手),
    `prefers-reduced-motion` 下退化为直接隐藏;任务区收起/展开由瞬变改为宽度推拉滑动
  - **细节质感层**(纯 CSS/微标注,零依赖,尊重 prefers-reduced-motion):纸面颗粒噪点、
    hero 徽章三色点轮换、滚动进度细线、进化时间线脉冲环等;资产版本参数递增至 `?v=6`
- **Fixed**：页面壳路由与 `/static/*` 补 `Cache-Control: no-cache`（浏览器启发式缓存让换装
  停留旧视觉数小时）；资产引用统一加 `?v=4` 起步的版本参数；hero 背景去掉
  `background-attachment: fixed`（合成 bug）与左下残留绿色光斑；欢迎页布局收缩与对比表
  跨主题泄漏两处修复
- **Changed**：字体栈优先新字体（零外部资源）；图标按钮悬停语义中性化（红色只留删除类）；
  全屏区块追加 `100dvh`；SW 壳缓存 v2 → v3 → v4 → v6
- **文档迁移**：五件套 → 九件体系——新增 `docs/CODE-STYLE.md`、`docs/TESTING.md`、
  `docs/GIT.md`、`HISTORY.md`、`TODO.md`；`docs/getting-started.md` 更名
  `docs/GET-START.md`；原 `docs/ARCHITECTURE.md`（设计决策）与 AGENTS 内的架构数据流/
  鉴权事实/常见任务表合并重写为九件口径的 ARCHITECTURE；`AGENTS.md` 重写为规范入口；
  `CHANGELOG.md` 并入本文件后删除；清理 `transportation_harness.egg-info/` 本机残留。
- 变更缘由：落位《项目整体规范.md》九件必建。

## 2026-10-06 · 文档核查修复（requirements 断链收口 + 数字对齐实测）

- **requirements 断链收口**：README 快速开始改 `pip install -e .`；GET-START 安装/故障表、
  DEPLOY.md Render 构建命令、AGENTS 技术栈复核命令、webapp/app.py 缺依赖报错文案共 7 处
  从 `requirements*.txt` 改为 pyproject 单源口径（文件已于 f834605 删除，文档与报错没跟上）。
- **数字对齐实测**：tests/README 190→210（15 个文件，补 test_packaging_paths 行，
  webapp 39/llm 30/auth 17/versions 19/evolve 7），fixtures 差异口径改为
  「快照不含 rc-0015」（生产库 18 条已反超快照 17 条）；cases/README 16→18、
  目录 10→8、结论缺失/边界处理补 rc-0015/rc-0014；webapp/README 与 ARCHITECTURE 的
  index.html 行数三处统一为 3354（help 940、sw.js 112）；AGENTS 测试 208→210/15 文件。
- **杂项**：scripts/README 的 sys.path.insert 计数改「7 个脚本、2 个为 0」；
  目录说明去掉 requirements 行、dist/ 描述改为「清理后会再生成」；sdk/ 子目录补 `dist/`；
  tests/README 引用 AGENTS 章节名「当前真实状态」→「当前状态」；
  `CHANGELOG.md` 兑现删除（内容已逐条在档，抽查「石墨绿暗底」「口令门禁」等条目命中）。

## 2026-10-06 · 线上服务下线处置（TODO 任务 1 走①）

- **决策**：线上 TCP 8765 自 10-02 起连续失联 6 天（每日 Live Probe 连败,最后一次
  success 停在 09-30),本机 Secrets 无主机 SSH/面板凭据,「修复重启」不可执行;
  按 TODO 任务 1 预案①执行下线。
- **动作**：删除 `.github/workflows/probe.yml`(连带 README 徽章,防 404);
  README 安全模型/Roadmap、AGENTS「当前状态/已知坑」、GIT.md「CI 与线上探针」、
  DEPLOY.md 探针节全部改注下线状态与复活路径。
- **复活路径**：主机恢复后按 DEPLOY.md 重新部署(记得先改初始口令、确认 2.0.0 版本),
  从 `git log --oneline -- "**/probe.yml"` 取恢复点还原探针工作流,重配
  `LIVE_HEALTH_URL` secret;`scripts/probe_live.py` 保留可本地探测。

## 2026-10-07 · exe 封装改独立桌面窗口(GUI 默认 + `--server` 无头)

- **Added**：双击 exe 默认弹 **pywebview/WebView2 独立应用窗口**(无浏览器地址栏,任务栏应用
  图标,新增 `packaging/harness.ico`);服务跑守护线程,关窗即优雅停机(健康就绪后才开窗,
  `should_exit` 最多等 3 秒);**单实例探测**——已在运行时再次双击弹原生提示后退出。
  部署场景用 `TransportationHarness.exe --server` 切无头:与源码 `python webapp/app.py`
  行为一致,从终端启动接管父控制台,双击启动输出落 `exe.log`。
- **Changed**：`webapp/app.py` 的 `main()` 拆出 `_validate_deploy_params()`/`_print_banner()`,
  新增 `make_server()` 工厂(GUI 拿可停机句柄,与无头共用同一道部署参数门禁,补
  `tests/test_make_server.py` 钉住);错误报告按模式分路:GUI 走原生 MessageBox、无头走
  `_error_console` 黑窗;自动开浏览器的旧行为随 GUI 窗口移除。
- **打包**:`harness.spec` 增 pywebview 平台 hiddenimports(winforms/edgechromium)与图标;
  `build_exe.bat` 构建依赖增 `pywebview>=5`;`pyproject.toml` 的 `[exe]` 组同步。

## 2026-10-07 · v2.1.0 双轨交付:桌面 exe 收口 + 私有化部署包

### Added(新增)

- **私有化部署交付包**:`packaging/build_deploy.py` 一键组装
  `dist/TransportationHarness-deploy-<版本>.zip`(源码树 + Dockerfile/compose +
  .env.example + docs/DEPLOY.md + probe/backup 零依赖脚本 + 《部署说明》);打包机装有
  Docker 时含 `docker save` 镜像 tar(目标机 `docker load` 免网络),否则自动降级为
  在线构建包(`docker compose up -d --build`);装包前扫描并清除混入的 `.env`/`auth.json`/日志
- `packaging/部署说明.md` 随包分发:部署三步、验收命令、数据卷/备份/升级路径
- docker-compose.yml 定名镜像 `transportation-harness:2.1.0`:compose build 的产物名
  与离线 `docker load` 对号入座(随版本发布同步升位)

### Fixed(缺陷修复)

- **exe 单实例竞态**:两次快速双击时,后启动者在对方健康就绪前探测不到,端口绑定失败
  弹裸 traceback;现在 `_wait_healthy` 失败路径再探测一次,命中即转「程序已在运行」
  友好提示并退出(桌面窗口冒烟已过)
- 「程序已在运行」提示误用错误图标 → `_messagebox` 增 icon 参数,单实例提示改信息图标
- `.dockerignore` 反排除 `!README.md`:原 `*.md` 把 pip 安装元数据挡在 build context 外,
  当前配置下 `COPY README.md` 必失败(静态核验;本机无 Docker,镜像构建未实测)
- `build_exe.bat` 首建提示文案补 pywebview(实际已装,仅文案)

### Changed(变更)

- 版本四处同步 2.0.0 → 2.1.0(桌面 exe GUI 壳与部署交付包为加能力,按语义化版本升次版本);
  OpenAPI 重导(`info.version` 随动),SDK wheel 重建入 `sdk/dist/`(2.1.0)
- 文档:DEPLOY.md 增「路线 B+ 交付包部署」;packaging/README 改双轨口径并补部署轨文件;
  TODO 任务 2 更新(tag 已打、wheel 已备,Release 页上传待确认);README Roadmap 增 2.5

## 2026-10-07 · 更正:v2.1.0 镜像构建与离线交付已在真机验证

- 上一条 v2.1.0 里「本机无 Docker,镜像构建未实测」的表述已过时:Docker Desktop 4.94
  (引擎 29.8.2)就位后全链路实测通过——`docker build` → 隔离目录 `docker compose up -d`
  → `/api/health` 返回 `app_version 2.1.0` + `default_credentials=false`(容器 healthcheck
  自绿)→ `scripts/probe_live.py` PROBE PASS;
- 离线整包已产出:`dist/TransportationHarness-deploy-2.1.0.zip`(54.3 MB,内含
  `docker save` 的镜像 tar),`docker rmi` → `docker load -i <tar>` 回灌后镜像 ID 一致
  (4f839618cae9),免网络部署路径成立;
- 打包机若遇 Docker Hub 直连超时:先 `docker pull docker.m.daocloud.io/library/python:3.12-slim`
  再 `docker tag` 为 `python:3.12-slim`(或给引擎配 registry-mirrors),构建流程无需改动。

## 2026-10-07 · 部署说明书文件名 ASCII 化

- `packaging/部署说明.md` 更名 `packaging/deploy-guide.md`:《项目整体规范.md》§1.5 规定
  除仓根 `目录说明.md` 外文件名一律英文小写加连字符(中文文件名在 GitHub 变百分号编码链接,
  命令行要转义);交付包内文件与 `build_deploy.py` 复制路径同步更名,说明书内容(中文)不变;
- 引用同步:packaging/README 文件清单与「构建与使用」、docs/DEPLOY「路线 B+」、TODO 完成记录;
  上方 v2.1.0 条目按「HISTORY 只追加、禁改写」保留旧名,以本条为准。

## 2026-10-21 · 更正:LLM judge 懒加载降级可见化

- `harness/judge.py` 的默认 judge 装配里,`except Exception: pass` 会把 llm 层的**一切**
  初始化异常静默吞掉——llm 未安装属预期降级,但 llm 模块自身的真故障(导入路径改动、
  运行时初始化崩溃)也会无声消失,LLM 判分悄悄退化为纯规则分且无任何痕迹。本仓 webapp
  `_autoload_real_llm` 的同类路径是「降级 + 打印原因」,此处对齐(核查轮后端专项检查发现)。
- 修法:捕获后打印 `[harness] LLM judge 懒加载失败,只用规则/启发式 judge:<type>: <msg>`
  (一行),行为不变(仍降级),故障从此可见。
- 验证:ruff 0、`python -m pytest` 212 全过(进度点 212 + 退出码 0,测试数与基线一致)、
  `python scripts/verify.py` PASS。

## 2026-10-31 · v2.2.0 看板质感/动效/流程收口(纯前端,无端点改动)

### Added(新增)

- **任务区文本搜索**:评测看板与 Case 管理的左栏列表各加搜索框(按 ID/标题/标签/版本过滤);
  键入只重绘条目区,输入框不重建,焦点与输入法组合态不丢
- **资产导出**:报告详情(工作区/抽屉共用)加「导出 JSON」;Case 详情加「复制 JSON」
  (剪贴板 API + 非安全上下文 execCommand 回退);命令面板加「导出全部 case JSON」
- **确认弹窗**:三处原生 `confirm()`(删 case/批量删/删草稿)替换为样式化 alertdialog
  (Promise 化 `askConfirm`,Esc/遮罩点击/防悬挂结算),与全局弹层动效一致
- **自进化闭环衔接**:运行完成后给出「回放本次进化 / 与上一版本对比」入口;
  版本卡片加「对比」按钮与迷你得分趋势线(该版本近 8 次评测 sparkline)
- **命令面板新命令**:回放最近一次自进化 / 导出全部 case / 展开收起任务区 / 展开收起侧栏;
  进化回放弹窗支持 Esc 关闭
- **健康心跳**:工作台可见期间每 30s 静默刷新连接状态(quiet 调用不点亮加载条,
  连续两次失败才判「服务离线」,瞬时抖动不容错误报)
- **全局 API 加载条**:顶缘 2.5px 往复滑块,请求在途可见;Toast 加生命周期进度条

### Changed(变更)

- **按钮质感**:主/次/危险键加顶部内高光与按压内阴影(键帽式物理反馈,全走可过渡的
  box-shadow,主题切换不跳变);输入控件 focus 边框由孤立的绿色统一为主色系
- **动效**:趋势图打开时描线入场(stroke-dashoffset)+ 数据点级差浮入;时间线/版本卡片/
  弹层内容级差浮现;闭环步骤与导航图标悬停微交互;顶栏离开顶部后落影
- **流程竞态修复**:快捷对比的 `setTimeout(500)` 与命令面板「运行自进化」的固定延时,
  改为渲染完成后自消费 preset / `whenReady` 轮询就绪(渲染含多次取数,固定延时必竞态)
- **表单校验**:沉淀 replaycase 空标题/空路段时内联报错 + 输入框标红摇晃,不再撞服务端 400
- **修复**:AI 面板展开时「回到顶部」悬浮钮压在面板上,现随面板展开隐藏

### 校验

- ruff 0、`python -m pytest` 退出码 0(前端改动不触测试面)、`verify.py` PASS、
  `check_release.py` PASS(2.2.0 四处同步);浏览器实测:亮/暗主题、搜索、确认弹窗、
  校验摇晃、命令面板、趋势描线均正常,加载与交互全程零 JS 错误

## 2026-10-31 · v2.2.0 补充:文档中心与分析页质感(同版本追加)

- **文档中心 help.html 与看板质感对齐**:顶栏/返回工作台/交互式 API 按钮加内高光与按压
  反馈;接口条目展开描边带主色、概念卡悬停浮起、暗色卡片顶部 hairline;章节滚动浮现
  (IntersectionObserver + 无 JS/减弱动态双兜底,内容永不隐藏);回到顶部改离顶 480px 浮现,
  顶栏离顶落影;主题切换挂 theme-anim 全要素颜色过渡(与看板同一套语言)
- **分析提交结果表加饱和度内联微条**:0~1.2 归一宽度,≥0.8 红、≥0.6 橙、其余主色,
  从 0 滑向目标值;实测与 API 逐值吻合(0.42→35%…1.02→85%),v0 坏基线的饱和度失真
  也被如实可视化
- 校验:两页 JS node --check 通过、CSS 配平;浏览器实测 help(浮现/落影/回到顶部/滚动高亮)
  与分析页(v0/v2 两版数据)零 JS 错误

## 2026-10-31 · v2.2.0 补充:回放控制与差分总览(同版本追加)

- **进化回放可暂停/继续**:新增 ⏸/▶ 控制(暂停清未播定时器并给旁白,继续从下一步以
  1100ms 紧凑节奏续播;减弱动态下整段直出并藏起暂停钮;关闭/重播正确复位)
- **版本对比一键展开全部差分**:结果条右侧新增「展开/收起全部 N 行差分」,免逐行点开
- **Service Worker shell 缓存 v7→v8**:UI 大改后按 sw.js 自身约定 bump,预缓存强制过网
  重建,前端提示「新版本已就绪,刷新生效」
- 校验:JS node --check 通过;浏览器实测暂停冻结/继续续播、差分 4/4 行一键展开,零 JS 错误;
  ruff/pytest/verify/check_release 全过(test_sdk 版本钉子已于上一批同步 2.2.0)

## 2026-10-31 · v2.2.0 补充:效率细节与后台渲染加固(同版本追加)

- **沉淀 case 提效**:路段参考提示内嵌「沿用该判定」按钮,一键把 v2 参考的期望等级与
  饱和度填进表单(实测 S-02 → 拥堵 · 0.91)
- **版本对比 A/B 得分对比条**:结果表上方双横条按版本配色从 0 滑入,直观读出基线与对比通过率
- **后台渲染加固**(浏览器实测发现):后台页签 rAF 不走针,进度条会停在 0 宽、KPI 停在 0——
  animateBars 改为后台直接落地 + 450ms 幂等兜底;runCountUps 同口径直接落终值;
  顺带修复预存无障碍缺陷:减弱动态偏好下 KPI 此前恒显 0,现直接呈现最终数值
- **help 新增「看板效率功能」FAQ**:命令面板/搜索/导出/回放暂停/差分总览/沿用判定一处可查
- 校验:两页 node --check 通过;浏览器实测沿用判定、对比条(含后台页签)零 JS 错误;
  ruff/pytest/verify/check_release 全过

## 2026-10-31 · v2.2.0 补充:底图纵深与首访 delight(同版本追加)

- **工作台环境光**:body::before 三段径向渐变(顶部品牌色晕染 + 底部冷灰收边),亮/暗各配,
  纯静态零动效,位于纹理之上内容之下 —— 平面底图获得纵深
- **欢迎/登录页极光**:两团品牌色光斑 26s/34s 缓慢漂移(首访页 delight 预算,只动 transform,
  hero-light 减淡;径向渐变天然软边,不过滤镜 blur —— 实测大面积 blur 会拖垮光栅致截图超时);
  减弱动态由全局 reduce 规则停用
- **细节微交互**:hero 主按钮 hover 高光扫过(hover 能力查询门控);折叠摘要 hover 染色 +
  箭头微移(开/闭两态各自衔接);空态图标 4.2s 轻浮;轨迹芯片 hover 边框加深一档;
  theme-btn/侧栏/面板钮 :active scale(.9) 按压反馈
- **动效门禁留档**(按 find-animation-opportunities 四问过滤):命令面板/导航等键盘高频面
  不加动画;时间线节点、KPI 等读数区不加装饰动效 —— 全部拒绝并记录
- 校验:CSS 配平 + node --check 通过;亮/暗两主题浏览器实测(工作台环境光、欢迎页极光、
  hover/active 反馈)正常,零 JS 错误

## 2026-10-31 · v2.2.0 补充:状态栏色联动与表格 hover 一致性(同版本追加)

- **meta theme-color 随主题联动**:看板与文档中心切换明暗时同步更新(移动端 PWA 状态栏/
  标题栏颜色跟随,不再恒为暗色);启动时按恢复的主题就位
- **文档中心表格 hover 补齐**:亮色主题此前只有暗色规则有 tbody hover,补齐一致性
- 校验:两页 node --check + CSS 配平通过;ruff/pytest/check_release 全过;
  浏览器实测暗色 meta=#0e111c

## 2026-10-31 · v2.2.0 补充:微打磨收束(同版本追加)

- 欢迎页统计卡 hover 浮起(hover 能力门控);文档中心 TOC 链接过渡、接口条目收起态
  caret hover 微移、回到顶部悬停浮起 —— 均为低成本一致性细节

## 2026-10-31 · v2.2.0 补充:高级感材质升级(同版本追加)

- **带色阴影令牌**:全局阴影从纯灰改为品牌色调(rgba(64,70,140,…) 系),md 档加大扩散
  形成悬浮感;焦点环升级双环(外柔内实)
- **按钮光泽层**:.btn 叠加永久玻璃光泽渐变(::before),基色保持可过渡主题切换不跳变;
  按压时光泽塌陷、内阴影接管(果冻式物理反馈)
- **玻璃化**:顶栏/文档中心顶栏 blur 12→20 加饱和度提升;KPI 从无边框平铺升级为毛玻璃
  浮条;Toast 玻璃底 + 内高光;全部弹层遮罩 blur 提至 8-9px;暗色侧栏顶部品牌色辉光、
  品牌标识描边光环、导航激活态渐变药丸 + 光晕;亮色卡片顶部 1px 受光 hairline
- **欢迎页材质**:统计卡/hero 徽章玻璃强化、CTA 内高光、对比卡半透明底
- **性能实测教训**:920px 宽对比卡的 backdrop-filter 压在持续动画的极光上,每帧重滤波
  会拖垮光栅(截图超时暴露)—— 大面板一律不用 backdrop-filter,半透明底同样透出极光色彩;
  小面积(徽章/统计卡)保留
- 滚动条 hover 染品牌色
- 校验:CSS 配平 + node --check 通过;亮/暗双主题浏览器实测(工作台 KPI 浮条/侧栏辉光/
  欢迎页极光玻璃)正常;ruff/pytest/verify/check_release 全过

## 2026-10-31 · v2.2.0 补充:主数字渐变与弹层受光面(同版本追加)

- KPI 英雄数字(当前最佳版本)单色系渐变文字(indigo→同族浅紫,background-clip,不跨色相)
- 空态图标渐变底 + 内高光;亮色弹层(modal/cmdk/sheet/replay/drawer)统一顶部受光 hairline

## 2026-11-01 · v2.2.0 补充:点击空白涟漪(同版本追加)

- **空白处落点生涟**:pointerdown 委托,两层动效(内柔光扩散 + 外环扩散,.55s/.62s,
  只动 transform+opacity),品牌色低透明度,亮暗各自调参
- **克制边界**(动效门禁):命中按钮/链接/输入件/导航/任务列表/表格/图表/弹层等一切
  交互件与读数区一律静默 —— 那些区域有自己的反馈或不应动摇;同屏上限 6 个防连点刷屏;
  减弱动态不注入
- **生命周期三重保障**:animationend 自毁 + 800ms 超时兜底 + 新点击按时间戳清扫残影
  (后台页签定时器节流时 animationend/超时都可能迟到,实测发现并加固)
- 校验:node --check 通过;浏览器实测生成/定位/前台自毁/清扫全链路,零 JS 错误;
  ruff/pytest/check_release 全过

## 2026-11-01 · v2.2.0 补充:点击效果换皮为轨道环节点(同版本追加)

- 涟漪的「水」隐喻与交通分析场景不贴,换为 **轨道环节点**:中心品牌色节点弹现 +
  两道椭圆轨道环(-16°/12° 倾角,错峰 70ms)扩散淡出,650ms —— 呼应欢迎页的
  轨道视觉母题(交通 = 路网节点,点击即点亮)
- 实现要点:CSS 变量 `--rot` 让同一条 keyframes 驱动两个倾角;排除边界/同屏 6 个上限/
  三重生命周期保障(animationend + 超时兜底 + 时间戳清扫 780ms)全部沿用
- 实现流程步骤说明已归档至用户桌面《点击效果实现流程.md》
- 校验:node --check + CSS 配平 + ripple 残留清零断言;浏览器实测生命周期
  (created=1 → rings=2 → alive=0)与冻结抓拍形态正常;ruff/pytest/check_release 全过

## 2026-11-01 · v2.2.0 Release 收尾:SDK wheel 重出 + GitHub Release 发布(任务 2 闭环)

- **wheel 重出**:`sdk/dist/` 入库的产物还停在 2.1.0 构建(10-07),与 2.2.0 脱节——直接
  附到 Release 会把旧产物挂在 2.2.0 上。`cd sdk && python -m build` 重出
  `transportation_harness_sdk-2.2.0` wheel + sdist 并替换入库;
  `scripts/check_release.py` PASS(版本四处一致 + OpenAPI 29 路径无漂移)
- **GitHub Release 发布**:本机无 gh CLI,经 GitHub API(本机 git 凭据)打 tag `v2.2.0`
  并创建 Release,上传 wheel/sdist 双附件;发布说明自 HISTORY v2.2.0 各条归纳
- TODO 任务 2 关闭,下一个转任务 3/4;目录名三 s 笔误(TH-03)仍单独立项不改

## 2026-11-02 · v2.3.0 前批:auth 行为缺陷修复(周报 TH-05/TH-07)

### Fixed(缺陷修复)

- **改密下限与部署口令统一为 8 位**(TH-05):经界面改密原本可用 6 位口令绕开
  ADMIN_PASSWORD 的 8 位强度要求。三处同步:`webapp/auth.py` `change_password`
  6~64 → 8~64、`webapp/settings.py` 的 ADMIN_PASSWORD 校验 6~64 → 8~64
  (钉住值测试同步)、看板改密弹窗标签「新密码(6~64 位)」→「(8~64 位)」
- **用户名字符白名单**(TH-07,防御性):用户名进入会话令牌载荷(「用户名.过期时间」
  以「.」分隔),创建期以 `^[A-Za-z0-9_-]{1,32}$` 白名单校验 ADMIN_USER,含点号等
  字符在 auth.json 落盘前即 SystemExit 拒绝,载荷格式从源头无歧义

### Tests(测试)

- +2 例:`test_change_password_minimum_is_eight`(7 拒 8 过边界)、
  `test_username_with_dot_rejected_at_creation`(点号拒绝且不落盘 + 合名照常创建),
  212 → 214;ruff/pytest/verify.py/check_release 四门禁全过

## 2026-11-02 · v2.3.0 前批:三栏外壳挤压韧性(周报 TH-04 前端评估衍生缺陷修复)

### Fixed(缺陷修复,浏览器实测驱动)

- **顶栏标题竖排折行**:任务区 + AI 面板同开时(1440px 视口中栏仅 ~445px),页面标题
  「评测看板」「Case 管理」被挤成一字一行。视口媒体查询看不见三栏外壳里顶栏的真实宽度,
  改用容器查询(侧栏同款思路):`.topbar` 声明 `container-type: inline-size`,
  ≤700px 先藏信息胶囊(同信息侧栏脚部仍在)、≤460px 再藏副标题与快捷键徽章;
  标题/副标题加 nowrap + ellipsis 兜底,永不逐字折行
- **侧栏品牌截断**:默认宽度下「Transportation Harness」显示为「Transportation Ha…」。
  内边距 18→14、logo 38→34、间距 11→9、字号 13.5→12.5px,实测 scrollWidth 144px =
  clientWidth 144px 完整显示(省略号兜底保留)
- **AI 面板挤压工作区**:1024~1200px 视口开 AI 面板时,工作区可被挤到 ~54px(实测)。
  AI 面板覆盖式抽屉的触发阈值从 960px 上提至 1200px(规则自 960 块迁出),该区间
  工作区保住可读宽度(实测 1024px 主栏 491px),右缘导轨唤回行为不变

### Changed(变更)

- SW shell 缓存 v8 → v9(按约定触发预缓存重建与刷新提示)
- 校验:1440/1024 双视口 × 明暗主题 × AI 开关 × 任务区开合全组合浏览器实测
  (标题完整、胶囊双向恢复、抽屉覆盖化、品牌不截断、DOM 度量零截断);
  node --check / ruff / pytest(test_pwa+test_webapp)全过

## 2026-11-02 · v2.3.0 前批:数字区 tabular-nums 清尾(周报研究一点名项收口)

- 研究一指出的「数字区补 tabular-nums」经全量清查,主体已在既往批次落地(KPI 大数字、
  表格数字列、报告列表分数/时间戳、轨迹芯片、差分值、对比条、欢迎页统计、AI 面板耗时
  等 12+ 处);本批补齐最后三处漏网:`.tl-head b`(进化时间线时间戳)、
  `.vcard .ver .vn span`(版本卡「13/15 条通过」)、`.kpi .k-foot`(KPI 脚注计数)
- 校验:浏览器 getComputedStyle 三处断言均为 tabular-nums;ruff/pytest 全过

## 2026-11-02 · v2.2.1 发布:看板韧性收口(版本同步)

### Changed(变更)

- 版本号 2.2.0 → 2.2.1(四处同步:根 pyproject / sdk pyproject / sdk `__init__` /
  FastAPI version 参数),`docs/openapi.json` 重导(info.version 随动,29 路径无漂移),
  test_sdk 版本钉子同步;SDK wheel/sdist 重出入库(`sdk/dist/`)
- 本版本为**补丁级**(修缺陷,无新增能力、无契约变化),内容见当日三条前批条目:
  auth 行为缺陷修复(周报 TH-05/TH-07)→ 三栏外壳挤压韧性(顶栏竖排折行/品牌截断/
  AI 面板挤压)→ 数字区 tabular-nums 清尾(周报研究一点名项)
- 体检卡遗留:TH-05(P2)/TH-07(P3)/TH-10(P3,build/dist 过期产物清理)随本版闭环;
  TH-03(仓库改名)维持单独立项;TH-04(单文件拆分)登记为任务 3 前置(见 TODO)

## 2026-11-02 · TH-04 无构建拆分 · 第一批:CSS 层拆分(设计令牌 / 组件样式)

- index.html(3915 行)的 `<style>` 块(1429 行)拆出:`tokens.css`(56 行,:root +
  dark 两张令牌表,设计事实源)与 `app.css`(1375 行,组件/弹层/动效/响应式);
  index.html 内联样式改为两个 `<link>`,零构建零依赖不变,暗色覆盖天然独立成表
- 拆分边界按既有分节注释逐行断言;两文件括号配平自检;SW shell v9 → v10,
  预缓存清单新增两个样式表(?v=1 起步)
- 校验:拆分前后计算样式逐项一致(body 色板/暗色 --bg/--ease-out/主按钮/侧栏渐变/
  顶栏 backdrop-filter);node --check / test_pwa / ruff 全过

## 2026-11-02 · TH-04 无构建拆分 · 第二批:JS 层拆分(三经典脚本,加载顺序显式化)

- 主脚本(2221 行,205 函数,单作用域)按既有 20 个分节注释切为三份经典脚本,零构建不变:
  `app-core.js`(760 行,基础设施:图标/工具/主题/视图分流与登录/健康检查/命令面板/
  点击轨道环/导航/面板拖拽/PWA)、`app-board.js`(782 行,评测主线:看板/版本对比/
  分析提交/进化回放/报告详情与快捷对比/全局快捷键)、`app-manage.js`(676 行,资产与
  辅助:Case 管理/设置/AI 助手右栏);index.html 3915 → 270 行纯 HTML
- 两处接线随拆分显式化:`TASK_RENDERERS`(看板/Case 任务页)与 `renderers`(对比/分析/
  设置)都依赖渲染函数,**必须最后加载**——原单文件里它们排在文件尾部,拆分首版把
  renderers 留在 core 导致加载期 TDZ(浏览器回归抓到:boot 半途而废、轨道环/导航
  监听静默未注册),已移入 app-manage.js;`REDUCED` 从进化回放分节上移至工具区
- SW shell v10 → v11,预缓存新增三个脚本;经典脚本(非 ES 模块)是有意选择:全站
  onclick 内联处理器依赖全局函数,模块化需要全量挂 window,风险大于收益
- 校验:node --check 三文件;浏览器回归 = 五页签渲染/cmdk/AI 面板/报告工作区
  (22 行明细)/主题切换/轨道环节点/导航委托/健康心跳逐项过,加载期注册行为
  全存活;ruff/pytest 全过

## 2026-11-02 · TH-04 无构建拆分 · 第三批:文档同步 + test_pwa 适配

- **test_pwa SW 注册断言随拆分调整**(拆分首版浏览器回归抓到 renderers TDZ 时连带发现):
  `/help` 仍内联注册;`/` 改为断言「index.html 加载 app-core.js 且该文件含
  `serviceWorker.register("/sw.js")`」——意图不变,两页最终都注册同一 SW
- **文档同步**:webapp/README.md(文件清单新增 5 个静态资源与加载顺序、`api()`/PWA 注册/
  渲染入口的文件归属改指新文件、规模核对 `5 11`→`10 11`、sw 缓存版本行改「vN 当前 v11」);
  ARCHITECTURE.md(仓库地图 webapp 行 / §7 前端策略 / 常见任务表);GET-START.md(看板词条)
- **拆分终态**:静态前端 1 文件 3915 行 → 9 文件(index 壳 270 + tokens.css 56 +
  app.css 1375 + app-core 759 + app-board 782 + app-manage 677 + help 1025 + sw 117 +
  manifest 35),零构建零依赖不变;近 12 提交 9 个在动的单文件问题(TH-04)关闭

## 2026-11-04 · 任务 4(文案侧):建议文案数据据点化,真实复验待端点配额

### Changed(变更)

- **建议文案从两行通用模板改为按严重程度与升级带差异化**(`pipeline/versions.py`
  `_advice(row, valid_rows)`):严重拥堵给超饱和幅度与分流规模(≈N veh/h)、升级带拥堵
  点明排队回溢证据(V/C 未及 0.8 + 速度比)、常规拥堵给信控/分流组合动作;三者均引用
  实测 V/C,并给出以数据为据的分流落点(同数据集当前最畅 ok 路段,按「饱和度 + 路段号」
  确定性取最,单路段数据集退回「平行道路」泛指)——直击真实模型判分指出的
  「建议模板化、『视情况绕行』缺乏具体路口与分流路径」(docs/LLM.md 2.3 节)
- 分流比例常量 `DIVERT_SHARE = 15`(工程预案量级,写入模板作为决策默认值,输出确定);
  v1/v2/v3 共用同一文案函数,行为一致

### Tests(测试)

- +5 例(`tests/test_versions.py::TestAdvice`):严重拥堵引用超饱和幅度/分流规模/落点、
  升级带引用排队证据与分级动作、常规拥堵不冒用升级带证据、全文案禁「视情况」含糊
  (保留「建议」句式以兼容离线 Mock 判分依据)、单路段回退泛指;214 → 219

### 真实复验受阻(如实归档,不冒领验收)

- 按新文案对 evalset_v1 × v3 重跑真实判分:网关 chat/completions 返回 403「token 使用
  完毕」(`/models` 200 且模型在列 —— 密钥有效,配额耗尽)。降级路径按设计工作:
  rc-0015 显式 FAIL(0.667)且原因写入报告明细;两份失败报告按 2.0.0 先例删除
- **任务 4 状态 = 待确认**:复验判据(conclusion_quality > 0.70)与命令已留档
  `docs/LLM.md`,配额恢复后一次运行即可收口;本轮不以离线证据代替真实判分结论
- 校验:verify.py 15/15(含新文案的 Mock 判分)/ruff/pytest 219/check_release 全过

## 2026-11-05 · 研究二轮 taste 批:--dur 阶梯入库 + 散值归仓 + KPI 主数字去紫

### Added(新增)

- `tokens.css` :root 补动效令牌(照 zhishuxing 2.9.0 体系,研究二轮口径):
  `--ease-in-out: cubic-bezier(.77, 0, .175, 1)` 与四档时长阶梯
  `--dur-1 .12s / --dur-2 .18s / --dur-3 .24s / --dur-4 .3s`;
  `help.html`(自包含页,不引 tokens.css)内联 :root 同步补同一阶梯

### Changed(变更)

- **散值时长归仓(57 处)**:app.css 44 处 + help.html 13 处,梯内值逐一映射——
  `.12s→var(--dur-1)`、`.18s/.22s→var(--dur-2)`、`.24s→var(--dur-3)`、
  `.28s/.3s/.34s→var(--dur-4)`(.22→.18、.28→.3、.34→.3 为贴梯取整,
  幅度 ≤40ms,节奏目检不回退);档间值(.15s×52/.2s×14/.25s/.26s 等)与
  动画延迟错峰(30ms 系)按参照仓 zhishuxing 同口径保留原值
- 侧栏 width 过渡(app.css 侧栏折叠)补 Emil 黑名单豁免注释
  (布局折叠需重排,transform 不适用)
- **KPI 主数字去紫**:`.k-value.grad` 渐变末端
  `color-mix(… 52%, #a855f7)` → `color-mix(… 78%, white)`;
  原 #a855f7 为 Tailwind violet-500,注释「不跨色相」名不副实(研究二轮点名),
  现两端均从 --primary 派生,同族明度提亮
- SW shell 缓存 `harness-shell-v11` → `v12`(css 变更穿透)

### 验证

- 门禁:pytest 219 passed;`python scripts/verify.py` VERIFY PASS(15/15);
  ruff 全过;括号配平(app.css 844/844、help.html 245/245);
  `grep a855f7 webapp/` 仅剩 HISTORY 注释中的历史记录,样式 0 命中

## 2026-11-09 · v2.3.0 收口批:数据集溯源贯通 + 摄取 CLI + 对比守卫 + CLI compare + 看板体验批

### Added(新增)

- **数据集溯源字段贯通**:`pipeline/data/*.json` 六个数据集补 `source: "合成快照"`
  (如实标注;真实源接入仍是任务 3,`captured_at` 原本就有);`storage.list_datasets()`
  增回 `source`/`captured_at` 两键经 `/api/datasets` 透出(端点无 response_model,加键向后
  兼容,openapi 无漂移);docs/API.md 与 help.html 的 datasets 段落同步
- **数据集摄取 CLI `scripts/import_dataset.py`**:读 CSV/JSON → 校验(有路段时 8 字段必填、
  数值非负且有限、segment_id 唯一;segments 可为空数组、顶层 scenario 可选、volume 可为
  null 表缺测——取舍全按现有合法资产)→ 复用 `storage._safe_name`/`_write_json` 原子写
  `pipeline/data/<name>.json`;`--source` 必填,写 `captured_at`;校验失败退出码 2 并逐条
  报具体字段。落地 docs/ARCHITECTURE.md §10「新数据源」扩展点,不动任何端点;
  `tests/test_import_dataset.py` 夹具把 `storage.DATA_DIR` monkeypatch 到临时目录,收尾
  断言真实 `pipeline/data/` 逐文件字节不变(全程序零写入真实评测资产)
- **`/api/compare` 跨评测集守卫**:两报告 `evalset_id` 缺失或不一致回 400——按 case_id 并集
  配对会把单侧 case 混入差分,令 newly_passed/regressed 失真(归档报告均带该字段,18 份
  存量实测);看板对比下拉按 A 侧评测集过滤 B 的选项(`app-board.js` `filterCompareB`,A 变更/
  交换按钮/preset 流程联动),跨集组合源头不可选、400 仅作 API 兜底;`test_webapp.py` 增
  同集 200 / 跨集 400 两例;docs/API.md 与 help.html 的 compare 段落补 400 语义
- **SDK CLI `compare` 子命令**:`harness-client compare --a <基线报告> --b <新报告>` 打印双方
  accuracy 与 newly_passed/regressed,回归非空退出码 1——README「CI 里守回归」的宣称自此有
  命令承载;`pyproject.toml` pytest `pythonpath` 增 `sdk`,测试固定解析仓库内 SDK 源(不再被
  环境里过期的 site-packages 旧拷贝遮蔽,与 CI `pip install ./sdk` 同效)
- **看板体验批(webapp/static 五文件)**:`tokens.css` 新增第四动效曲线 `--ease-spring`(收敛
  弹簧,默认回落 `--ease-out`,`@supports linear()` 65 点采样 ζ=.52/ωn=9.7,过冲 ~15% 一次
  收敛);`.btn` 与可点击 chip 换弹簧曲线,按压相 `:active` 压制回 `--ease-out` 防 scale 按过
  头;主题切换统一入口 `toggleTheme()`——点击链带坐标走 View Transitions 圆形揭示(app.css
  `data-vt="theme"` clip-path circle 自点击点展开,揭示期压制颜色过渡防快照定格中间色),
  命令面板/键盘/reduced-motion/无 VT 回退 340ms 颜色过渡;`data-vt` 清理只摘自己的取值
  (theme/in/out 三值共用一属性);`index.html` 静态资源版本参数 v=1→v=2、SW shell 缓存
  `v12`→`v13`(变更穿透)

### Tests(测试)

- 219 → 231(+12,17 文件):test_import_dataset 7 例、test_webapp compare 守卫 2 例、
  test_sdk CLI compare 3 例;test_storage 溯源字段断言并入既有 list 用例(按 name 定位,
  只验结构存在性不钉内容值)

### 验证

- 门禁:ruff 全过;pytest 231 passed;`python scripts/verify.py` VERIFY PASS;
  `python scripts/check_release.py` RELEASE CHECK PASS(OpenAPI 无漂移 29 路径,
  `/api/*` 31 操作/27 路径口径不变);SDK 公开方法数 AST 复核仍 30

## 2026-11-09 · v2.3.0 发布:版本同步(2.2.1 → 2.3.0)

- 版本号 2.2.1 → 2.3.0(四处同步:根 `pyproject.toml` / `sdk/pyproject.toml` /
  `sdk/harness_client/__init__.py` / `FastAPI(version=)`);加能力升次版本
  (溯源字段贯通、摄取 CLI、对比守卫、CLI compare、看板体验批)
- `sdk/dist` wheel/sdist 重建入库并替换 2.2.1 旧构建(2.2.1 wheel 不含本批新增的
  `compare` 子命令;wheel 复核:METADATA Version 2.3.0、`cli.py` 含 compare、
  `__version__ = "2.3.0"`);`sdk/README.md` 文件表随动(版本表述 2.0.0 → 2.3.0
  四处、cli 子命令数 5 → 6、行数 515 → 533)
- 门禁(发布定稿本机复跑):ruff 全过;pytest 231 passed;`python scripts/verify.py`
  VERIFY PASS(默认与雨天评测集均 PASS);`python scripts/check_release.py`
  RELEASE CHECK PASS(2.3.0 四处一致 + OpenAPI 无漂移 29 路径)

## 2026-11-12 · 令牌归仓批2:动效时长收权 + 静态全 token 单源 + 死令牌清理

### Changed(变更)

- **时长散值贴梯归仓(app.css 79 处值 + help.html 12 处值)**:
  `.15s×46/.16s/.19s×2/.2s×13→var(--dur-2)`、`.1s×2/.13s×2→var(--dur-1)`、
  `.25s×4/.26s×5→var(--dur-3)`、`.32s×4→var(--dur-4)`;help.html 同步
  `.15s×8/.2s/.25s×2→var(--dur-2/--dur-3)`、`.1s→var(--dur-1)`。
  拍板走方案 (b)(深评-TH:74 THX-2 二选一):四档数值不动(.12/.18/.24/.3s,
  与 zhishuxing style.css:33 同值、help.html 内联阶梯同源),现实向令牌收敛,
  消解 tokens.css「悬停=--dur-2」自注与全站悬停实值 .15s 的矛盾
  (深评-TH:35「搬家只完成 26%」收权欠账;代价 = 悬停/遮罩档 +30ms、.2s 系 −20ms,贴梯取整)
- **豁免行内注释 66 行**:错峰延迟 34 行(30ms 系与 1.5s/3s/.07s)、reduced-motion 清零 5 行、
  营销档/循环/width 数据条/VT 时长 27 行,逐行以「豁免:」标记(阶梯注释既定口径:
  错峰(30ms 系)与营销档(>300ms)不入阶梯);app-board.js:345 图表 area 渐显(.8s+.2s 延迟,
  营销档)在 JS 模板串内,留原值登记为豁免
- **tokens.css 扩静态全 token 单源(82→99 行)**:字号阶九档 `--fs-1..9`(11/12/13/14/15/16/20/24/32px)
  + `--fs-hero: 44px` 展示特例(R1)、间距九档 `--sp-1..9`(4/6/8/10/12/16/20/24/32px,4px 基数)(R3)、
  `--tnum: tabular-nums`(R9);各档注释给出全站现值→档贴梯映射(如字号 12.5→12、间距 28~36→32),
  消费批照表搬家;**tnum 随批消费**:app.css 14 处字面 `tabular-nums` → `var(--tnum)`
- **删死令牌**:app.css 两处 `--hv-fico-bg`(135deg 渐变,全仓零消费,深评-TH:76)删除;
  `--hv-grad-a` 有 app.css:932 在用,保留
- **缓存穿透**:`tokens.css`/`app.css` 版本参数 v=2→v=3(index.html 两处 + sw.js 预缓存表两处同步),
  SW shell 缓存 `harness-shell-v13`→`v14`;webapp/README.md 文件表规模数字对账
  (本批 tokens 99/app.css 1479,顺带修正既有漂移 core 759→812/board 782→809/manage 677→683/help 1025→1028)

### 验证

- 收权率(深评-TH:94 同口径行计数):`grep -c "var(--dur-"` app.css 39→89 行
  (值出现 50→129 次)、help.html 8→13 行(8→25 次),行占比 26%→59%;
  散值 `grep -nE "(transition|animation).*[0-9.]+m?s"` 排除 var 引用后 app.css 余 62 行/
  help.html 4 行,逐行审计全部为「豁免:」注释行(非豁免散值行 = 0);
  `grep -n "\.15s" webapp/static/app.css` → 0 命中
- 括号配平:app.css 877/877、help.html 245/245、tokens.css 4/4
- 门禁:ruff 全过(All checks passed!,退出码 0);pytest 231 passed/0 failed/0 error
  (JUnit XML 计数,62.9s);`python scripts/verify.py` 默认与 `--evalset evalset_scenario_rain`
  均 VERIFY PASS;`python scripts/check_release.py` RELEASE CHECK PASS(2.3.0 四处一致 +
  OpenAPI 无漂移 29 路径);前端回归:index.html 270 行不变、SW 预缓存表与本批变更 URL
  (tokens.css?v=3/app.css?v=3)逐条一致(既有已知缺口 apple-touch-icon-180.png 不在预缓存、
  logo-lockup.svg 零代码引用,属深评 THX-2 范围,本批未动)

## 2026-11-12 · 文档清零批3:TH4-3 文档侧——离线部署「compose 已对号」承诺与现实对齐

### Changed(变更)

- **问题(体检 2026-11-11 TH4-3 的文档侧)**:`docker-compose.yml:6` 镜像标签钉在
  `2.1.0`(2026-10-07 v2.1.0 定名后,2.2.0/2.2.1/2.3.0 三次发版未随动),而
  `packaging/build_deploy.py:44` 按 pyproject 版本给镜像打 tag(现 `2.3.0`)并
  `docker save` 进交付 tar、把 `docker-compose.yml` 原样拷进包——目标机 load 进
  2.3.0 标签、compose 找 2.1.0,转去 registry 拉取不存在的镜像,离线部署必败;
  部署文档当时却承诺「load 后 `up -d`(免网络)」「compose 已对号(随版本发布同步升位)」,
  与实现相反
- **packaging/deploy-guide.md**:部署第 3 步改为 load 后先对号镜像标签
  (`docker tag transportation-harness:<版本> transportation-harness:2.1.0`,
  2.1.0 以 `grep image: docker-compose.yml` 实测为准,升位修复后此步可省)再
  `up -d`;升级条目 `up -d --build` 改为对号后 `up -d`(交付镜像直接用,免在目标机
  重新构建——--build 会把源码重建产物错标为 compose 里的旧标签),删除
  「compose 已对号」的不实承诺
- **docs/DEPLOY.md**:交付包「三步走」同步「对号镜像标签」一步并注明属 TH4-3
- **目录说明.md**:docker-compose.yml 行「四个数据卷」漂移清零——实际 6 个卷挂载
  (评测资产 4 + LLM 层 drafts/llm_cache 2)
- compose 标签升位(2.1.0→2.3.0)与 check_release 四处扩五处属配置/代码侧,另批处理,
  本批不动;README:130/HISTORY v2.1.0 条目里的 2.1.0 为历史批次记述,不属活性承诺,不改

### 验证

- 门禁:`python ../文档标准/check_docs.py Transportation_Harnesss` 无阻断
- 文档核对节其余各项复测一致(全部本机实测):版本 2.3.0 五处(根 pyproject.toml:7/
  sdk pyproject.toml:7/sdk `__init__.py`:20/FastAPI version( webapp/app.py:107)/
  sdk/README 三处 + wheel METADATA,check_release 机器断言 4 处一致);AGENTS 全表
  (`--collect-only` 17 文件合计 231 例、top3 41/37/30;API 面 /api 31 操作 27 路径 +
  `/`、`/help` 在 schema、`/sw.js` 不在 = 3 页面路由;SDK 30 公开方法;评测资产
  18 replaycase/2 评测集/6 数据集;CI 徽章 True);README 160 行;端点语义随动
  (API.md:475-478 与 help.html:733 跨评测集 400);taste 余量 `.22/.28/.34s`
  app.css/help.html 均 0 处


## 2026-11-12 · readyz 就绪探针与健康检查分离(核查报告批4·部署件)

### Added(拨测三件套成形)

- **`GET /healthz` 存活探针(liveness)**:`webapp/app.py` 新增——零依赖检查,进程在即 200,
  刻意不碰存储/资产(重启判定永不误杀);响应带 `status: "alive"` / `app_version` / `uptime_s`
  (进程级单调时钟,可识别反复崩溃重启)
- **`GET /readyz` 就绪探针(readiness)**:检查四类存储目录(cases/evalsets/reports/datasets)
  存在且可列,全过 200、任一失败 503(`checks` 逐项布尔 + `detail` 指名未就绪目录);
  刻意不做资产全量扫描——就绪判定便宜且稳定,不与单个损坏文件的容错策略耦合
  (坏文件让业务端点报错,不让探针震荡)
- **拨测三件套分工**:`/healthz`(存活,重启判定)/ `/readyz`(就绪,摘挂流量)/
  `/api/health`(全量诊断,带资产计数与口令门禁状态,SDK `health()` 与小程序/看板继续用它);
  `/api/health` 响应体新增一句职责注记,文档明示拨测频率别配太高
- **healthcheck 改指 readyz**:Dockerfile 与 docker-compose.yml 的 HEALTHCHECK 从
  `/api/health` 改指 `/readyz`——存储卷未挂载/不可读即 unhealthy 可见,这正是单容器部署
  该看的信号;两处各加一行注释写明三件套分工
- 鉴权语义:两探针不带 `/api/` 前缀,初始口令门禁(403)与凭据裁决天然不影响;
  OpenAPI `public_paths` 豁免同步(`/healthz` `/readyz` 标 `security: []`,Swagger 如实可见);
  app.py 模块/中间件 docstring 随动写明「编排器在任何状态下都必须能探测容器」

### 文档与统计随动(端点改动维护矩阵)

- OpenAPI 重导:29 → 31 路径(check_release 机器断言无漂移,RELEASE CHECK PASS)
- `docs/API.md`:鉴权方式两处补「探针不带 /api/ 前缀不受门禁影响」;元数据节新增
  `/healthz` `/readyz` 两节(含 200/503 响应示例与分工说明)
- `webapp/static/help.html`:API 参考新增两探针条目,`/api/health` 条目补职责注记
- `docs/DEPLOY.md`:门禁语义、健康检查与监控节改为三件套分工指引(拨测服务打
  `/api/health`,编排器/反代打 `/readyz`,重启判定用 `/healthz`)
- `AGENTS.md`:发布一致性 29→31 路径;API 面补「2 条拨测路由(不在 /api/* 口径内)」;
  SDK 面注明 `/healthz` `/readyz` 刻意不接(面向编排器/拨测器,`health()` 继续对应
  `/api/health`,对齐 `/api/settings` 的「刻意不接」先例);已知坑补探针三件套分工

### 测试

- `tests/test_webapp.py` 新增 `TestProbes` 6 例(231 → 237):liveness 零依赖
  (存储目录全不可用仍 200)、readyz 就绪 200(hermetic 夹具)、目录缺失 503 + detail 指名、
  目录被同名文件顶替 503、初始口令门禁期间探针仍可达(门禁先实证在挡 403)、
  OpenAPI 免鉴权标记

### 验证(全部本机实测)

- `python -m pytest` → **237 passed, 1 warning in 15.58s**
- `python -m ruff check .` → **All checks passed!**
- `python scripts/verify.py` → **VERIFY PASS**(最小闭环与两轮自进化全部符合预期)
- `python scripts/check_release.py` → **RELEASE CHECK PASS**(版本 2.3.0 四处一致,
  OpenAPI 无漂移 31 路径)
- TestClient 实测:缺 cases 目录时 `/readyz` 503 `{"status":"not_ready","checks":{"cases":false,...},
  "detail":"存储目录未就绪:cases"}`,恢复后回 200

## 2026-12-16 · v2.4.0 收口批与发布:判分/LLM/摄取/前端健壮性 + 文档与发布件对齐

> 版本判定:2.3.0 → 2.4.0(路线图既定下一发布版本)。核对对外契约:OpenAPI 路径与操作数不变
> (31 路径 / 35 操作,`/api/*` 27 路径 / 31 操作),SDK 公开方法仍 30 个且无接口改动,评测资产格式兼容;
> 空评测集 400、数据集摄取更严校验与 LLM 输出校验均属非法/畸形输入边界,合法契约不变,故不升主版本。

### Added(新增)

- **判分与重放健壮性(H1,路线图外)**:
  - `harness/judge.py` `metric` 容差比较加 1e-9 浮点余量,恰好落在边界上的值(0.78/0.01/0.79)不再因
    二进制误差被误判失败,0.791 仍失败;
  - `harness/runner.py` 每条 `judge_one` 调用包进 `try/except Exception`:判分器自身异常转成该检查的
    失败结果(明细以「判分器异常」开头并附规则摘要:类型/路段/字段/期望/容差)并落一行服务端日志,
    整轮评测照常走完;数据集加载的 `OSError` 整族统一记为「数据集不存在或不可读: 名称」(不带绝对路径),
    非 `OSError` 异常(ValueError/JSONDecodeError/UnicodeDecodeError/KeyError/TypeError)保持
    「类型: 消息」且只判该 case 失败、不穿出 `run_case`;管线自身异常仍按「崩溃即被测行为」记录;
  - 空评测集挡在边界:`webapp/app.py` 的 `_load_evalset_or_404` 对空集抛 400「评测集 X 为空」,
    同时覆盖 `/api/eval/run` 与 `/api/evolve/run` 且不落任何报告;`scripts/run_eval.py` 空集即
    `sys.exit`(退出码 1、不写报告);`harness.runner.run_evalset` 契约与既有用例未动;
  - `tests/test_runner.py` 3→7、`tests/test_judge.py` 14→18、`tests/test_webapp.py` 47→49;
    `docs/API.md`、`webapp/static/help.html`、`harness/README.md`、`docs/ARCHITECTURE.md` 同批补说明。
- **设计令牌地基、对比度实测修复与 U2 收口(F8/F6)**:
  - `tests/test_tokens.py`(98 例):亮暗 33 组前景×底色对比度矩阵(文字 4.5:1 / 非文字 3:1)、解析口径、
    侧栏与焦点/状态/静态语义接线、缓存穿透一致性、主操作收敛机检;
  - `webapp/static/tokens.css`:亮 `--t3 #566180` / `--t4 #636e89` / `--ok #057a46`、暗 `--t4 #8a96b8`
    压到 AA;新增 9 个语义令牌 `--focus`、`--focus-side`、`--side-text`、`--side-label`、`--side-ico`、
    `--side-active-bg`、`--on-bad`、`--bad-h`、`--on-primary`(均带用途注释);`app.css` 侧栏四个消费点
    改接令牌,激活项渐变换实色 `--side-active-bg`;
  - 焦点环改 2px 实色 `outline`(侧栏 `--focus-side`、cmdk 内偏移、输入框 `:focus` 清理)并删除
    `--ring`/`--hv-focus-ring`;占位符接 `--t4`;拥堵等级状态胶囊 15×2 亮暗令牌化并去掉暗色 `filter`;
    筛选胶囊新增选中态;
  - `webapp/static/index.html` 补 5 个 `label for`、`viewport interactive-widget=resizes-content`、
    skip-link 与 `main id="main-content" tabindex="-1"`;缓存穿透随施工收口为 tokens v5 / app v7 /
    app-core v4 / app-board v3 / app-manage v5,`SHELL_CACHE` 最终 `harness-shell-v21`。
- **启动单点、SW 预缓存缺口与一致性门禁(F3+F4+F5)**:`app-core.js` 删除尾部重复 `boot()` 调用、
  `boot()` 首行加 `window.__booted` 幂等护栏、`showLogin` 聚焦后置到视图过渡收场之后、
  `withViewTransition`/`toggleTheme`/`showView` 派生链补 `.catch(() => {})`;`sw.js` 补入
  `apple-touch-icon-180.png?v=6` 等预缓存项并保持与 `index.html` 引用一致;`tests/test_pwa.py` 新增
  `TestShellConsistency` 6 例(逐例反向验证)与 `TestShowAppTabResume` 3 例(经
  `tests/fixtures/showapp_vt_harness.mjs` 加载真实 `app-core.js`);`scripts/browser_smoke.mjs` 删除
  两条已知失败登记、改写 `CAUSE_LOGIN_PAGE_401` 事实并新增 1.7 / 3.15 / 8.4 检查。
- **`scripts/browser_smoke.mjs`**:零依赖 Node >= 22 真实浏览器冒烟(经 DevTools Protocol 驱动无头
  Chrome/Edge,照 exe 数据家目录做法在系统临时目录建 `HARNESS_HOME`,测试凭据每次随机,不带 LLM 变量),
  覆盖登录、看板、五视图、侧栏/主题/AI 面板/弹窗/toast、评测、沉淀、三档宽度 × 亮暗主题、reduced-motion;
  `scripts/README.md` 登记并新增 `tests/test_scripts_readme.py` 2 例约束测试引用清单与描述真实性。
- **LLM 输出与调用健壮性(B1)**:`llm/runtime.py` 提取 `MAX_PROMPT_CHARS=6000` 单源,补齐响应字段
  `.get()` 类型校验、缓存命中 dict 校验与重试异常元组(含 HTTPException/LLMError);`llm/workflows.py`
  非 str 字段当空串、饱和值类型/有限性/范围治理、诊断 prompt 按整条记录预算并附闭合行与截断标记、
  K=0 抛 `LLMError`、未送评审尾项统一归一与防幻觉过滤;`llm/mocks.py` 段解析非空非法 JSON/类型不符
  抛 `LLMError` 并对 V/C float 容错;`tests/test_llm.py` 30→49。
- **数据集摄取校验收口(B2)**:`scripts/import_dataset.py` 移除非数组 `segments` 静默强转并按类型报错、
  CSV 行多列显式拒绝、`lane_count` 为不小于 1 的整数且 `capacity_per_lane`/`free_flow_speed` 大于 0、
  JSON/CSV 统一 `utf-8-sig` 并捕获 `UnicodeDecodeError`、`captured_at` 只认 `YYYY-MM-DD HH:MM` 且旗标
  优先按 `is None` 取值;`tests/test_import_dataset.py` 7→35;`scripts/README.md`、`pipeline/README.md` 同步。
- **发布件版本对齐(B3)**:`docker-compose.yml` 镜像标签对齐(2.1.0→2.3.0,本发布随版本升 2.4.0);
  `scripts/check_release.py` 版本断言由 4 处扩为 5 处(新增通用换行读取的 compose image 标签检查);
  `tests/test_check_release.py` 5 例覆盖正向五处、三条反例与 CRLF;部署入口同步
  `docs/DEPLOY.md`、`docs/GET-START.md`、`packaging/deploy-guide.md`(Linux 宿主机 `mkdir -p drafts llm_cache`
  + `chown -R 1000:1000`、`/readyz` 健康检查、删去手动 `docker tag` 对号步骤)。
- **主操作收敛与对比页空态行动入口(U10)**:任务区「+ 沉淀」固定为次按钮、AI 面板「生成草稿」
  「生成诊断」改次按钮(草稿确认主按钮保持);对比页空态新增「去评测看板发起评测」按钮并绑定
  `switchTab("dashboard")`;接线断言进 `tests/test_tokens.py` 与浏览器冒烟 3.10b/4.2c/6.1。
- **手机 390 首屏与导航收口(U11)**:960px 档导航项 `flex:none` + `min-height:44px` 保住文字与热区并
  扩入窄屏任务区收起规则;640px 档压缩品牌/导航/脚部外壳;`app-manage.js` 新增只读
  `syncMobileTaskDefault` 与一次性 `matchMedia` change 监听,显式 `setTaskCollapsed` 清除自动标记;
  窄屏由收起转展开时对 `#taskpanel` 调 `scrollIntoView({block:"start"})`;`tests/test_layout_css.py`
  8→15(`TestMobileTaskExpand` 经 `tests/fixtures/taskpanel_expand_harness.mjs` 复现窄屏滚动/桌面不滚/
  窄屏收起不滚);浏览器冒烟新增 7.390.mobile 与 1.8/6.3/7.1440.dark.cases.sem 检查。

### Changed(变更)

- 版本号 2.3.0 → 2.4.0(五处同步:根 `pyproject.toml` / `sdk/pyproject.toml` /
  `sdk/harness_client/__init__.py` / `FastAPI(version=)` / `docker-compose.yml` 的 `image:` 标签);
  `docs/openapi.json` 由 `scripts/export_openapi.py` 重导,`info.version` 随动为 2.4.0,路径/操作无 schema 漂移;
- `sdk/dist/` wheel 与 sdist 重建并替换 2.3.0 旧构建:
  `transportation_harness_sdk-2.4.0-py3-none-any.whl` / `.tar.gz`(wheel METADATA Version 2.4.0、
  `__version__ = "2.4.0"`);`sdk/README.md` 文件表随动(版本、dist 文件名、五处同步说明);
- 文档按维护矩阵同步:`README.md`(版本五处同步)、`docs/API.md`(样例版本、空评测集 400、改密下限 8~64 位)、
  `webapp/static/help.html`(同口径)、`docs/ARCHITECTURE.md`(scripts 登记 `browser_smoke` 与前端行数)、
  `docs/TESTING.md`(21 文件 423 例,前端测试命令)、`docs/GET-START.md`(版本与 423 数字)、
  `docs/LLM.md`(49 例与新增治理覆盖)、`llm/README.md`(49 例)、`webapp/README.md`(文件行数、SW 缓存 v21、
  `app.py:172` 挂载行号)、`tests/README.md`(用例分布、新增 4 个测试文件与 2 个 `.mjs` 桩)、
  `AGENTS.md`「当前状态」(423 passed / 21 文件 / 2.4.0 五处同步 / 发布一致性五处)、`TODO.md`;
- 复审修复:showApp 页签衔接改为只在视图过渡正常收场时恢复 `sessionStorage` 页签(被新过渡跳过时不抢切、
  清理 900ms 兜底),`scripts/browser_smoke.mjs` 3.15 点击前等待过渡收场并在 settle 后断言;
  `scripts/README.md` 测试引用段补 `backup.py` 并改写 `browser_smoke.mjs` 描述(实为两测试读取正文断言);
  H1 补 `except Exception` 分支与 `tests/test_runner.py` 五类非 `OSError` 坏文件断言。

### Fixed(缺陷修复)

- `harness/judge.py` 容差边界误判;`harness/runner.py` 判分器异常中断整轮评测、非 `OSError` 数据集异常
  穿出致 HTTP 500、`OSError` 路径泄露;`scripts/run_eval.py` 与 HTTP 边界空评测集继续产出 0/0 报告;
- 看板双启动、视图过渡被抢时未捕获 `AbortError` 与 `showApp` 抢切旧页签;SW 预缓存漏 `apple-touch-icon`
  与脚本引用版本不一致;登录页聚焦时序;
- `scripts/import_dataset.py` 非数组 segments 静默变空、CSV 多列不报错、数值边界(0 分母/非整数车道)、
  非 UTF-8 输入崩溃、`captured_at` 格式与空旗标回落;
- LLM 响应畸形结构/非 dict/缓存污染/HTTPException 不重试或回 502 不稳定、诊断提示词超预算与尾项绕过
  防幻觉、非 str 字段渲染成 `None`/数字、饱和值越界、Mock 段解析静默;
- 令牌对比度不达 AA(U1 起点亮 `--t4` 对白卡 2.63、暗 `--t4` 对暗卡 3.34、侧栏标签 3.08)、焦点环不可见、
  占位符与暗色状态胶囊对比度、筛选选中态缺失、主操作按钮语义泛化、390 导航文字被压没/热区不足、
  窄屏任务区默认展开占首屏与展开后落视口上方;
- `docker-compose.yml` 标签滞后、`check_release.py` 漏检 compose 标签、部署路线 B/B+ 的属主与健康检查
  步骤漂移、`docs/API.md` 与 `help.html` 改密下限 6~64 位与 `webapp/auth.py` 的 8~64 位不一致。

### 未做(转入 v2.4.1)

- H2 与 B6(资产写入安全:同秒归档覆盖、case 沉淀非原子、取号回收、草稿确认竞态;与 B5 同改
  `harness/storage.py` 与 `webapp/app.py`)及 B5 复审意见(鉴权比较 bytes 化、资产读取容错、
  `tests/conftest.py` 的 `_CORRUPT`/`_LOGGED` 逐用例隔离、孤立代理项拒绝、diagnose 文档与 help 同文案);
- B16(账号库持久化:HARNESS_AUTH_DIR、compose 账号卷、POSIX 0600 原子写)与 B17(备份覆盖面:
  `--with-llm`、缺目录告警、损坏校验);
- U9(动效收敛、触控热区、毛玻璃与外壳确定性缺陷)与 U3/U6/U5/U4(请求超时与 401 出口、toast 队列与
  原生 dialog、外壳断点与三栏贴合、看板结论先行与进度带);
- B7/B9/B10/B12(统一错误体与请求 ID/结构化日志、限流与 HTTP 缓存、会话可撤销与登录锁修正、长任务
  异步 202+轮询)与 H3/H4/H5(自进化结论一致性、LLM 判分降级可见、管线零值守卫与分流落点);
- 视觉复核第 1 条「结论先行」与第 2 条「自进化运行闭环」卡结构改造(四站环路/信号灯/车流点与产品
  六步口径先定夺),以及 U7(看板图表、对比与回放收口)、W(欢迎/登录页、文档中心、`--hv-*` 并表、
  help.html 改引 tokens.css、hero 扫光与毛玻璃清理)、F1(小程序 wxss 对齐)与登录页 `--hv-*` 余项;
- 现有视觉遗留(旧装饰质感/渐变文字/毛玻璃、case 库标题截断与 1024 固定宽、toast 遮挡与无撤销、
  登录页极光风、390 关键热区、结论句缺失等)随上述 U 项并入 v2.4.1,不在本版硬塞。

### 验证(本机实测)

- `python -X utf8 scripts/export_openapi.py` → OpenAPI 3.1.0 -> docs\openapi.json,路径数:31;
  `python -X utf8 scripts/check_release.py` → 版本号一致:2.4.0 <- 5 处 / OpenAPI 无漂移 31 路径 /
  `RELEASE CHECK PASS`;
- `python -X utf8 -m pytest` → **423 passed, 1 warning in 32.25s**(warning 为已安装 fastapi 的
  testclient 弃用提示,与本次改动无关);`python -X utf8 -m pytest --collect-only -q` → 21 文件 423 例;
- `python -X utf8 -m ruff check .` → `All checks passed!`(退出码 0);
  `python -X utf8 scripts/verify.py` 默认与 `--evalset evalset_scenario_rain` 均 `VERIFY PASS`;
- `python -X utf8 -m build ./sdk` → 成功产出 2.4.0 wheel/sdist(2.3.0 旧构建已替换);
- API 面实测:OpenAPI 31 路径 / 35 操作(`/api/*` 27 路径 / 31 操作);SDK AST 公开方法 30;
  评测资产 18 replaycase / 2 评测集 / 6 数据集 / reports 30;
- `python -X utf8 ../文档标准/check_docs.py Transportation_Harnesss` → 阻断 无,提醒 无(退出码 0)

## 2026-12-16 · v2.4.1 视觉与体验遗留修复(缺陷修复)

> 版本判定:2.4.0 → 2.4.1(补丁版)。本批全部是缺陷与体验修复:端点/操作数不变(OpenAPI 31 路径 / 35 操作),
> 无对外契约破坏;`GET /api/reports/{id}` 响应补 `report_id` 属补全既有 EvalResult 契约(与列表项及
> `/api/eval/run` 保持一致),不构成新增对外能力。

### Added(新增)

- **验证基建扩展(F3)**:`scripts/browser_smoke.mjs` 新增结论条与主操作、Settings 正常态侧桩与真实 403 还原、
  四站闭环单灯四态状态机与几何断言、视觉与动效基线、三条真实撤销链路(沉淀 case / 草稿确认 / 生成草稿)、
  toast 可访问性与遮挡救援、键盘 Tab/Enter 与命令面板 ARIA、390 触控热区扫描、1024 任务区列表宽度断言;
  登录页截图补齐亮暗 × 1440/1024/390 六张并去重;
- **前端回归守卫**:新增 `tests/test_board_frontend.py`(6 例,经 `tests/fixtures/board_logic_harness.mjs`
  在 Node vm 跑真实 `app-board.js`)与 `tests/test_release_frontend.py`(39 例);`tests/test_tokens.py` 扩展
  MATRIX 与静态守卫(含 `--on-primary × --primary-h` 对比度、禁止实色 `--primary/--primary-h` 底写死白字、
  新组件令牌亮暗成对声明、`--topbar-bg` 不透明/中性阴影、help 色板与 theme-color/manifest 对齐、去 `--hv-*`);
  `tests/test_layout_css.py`、`tests/test_pwa.py`、`tests/test_webapp.py` 等随批补断言与重基线;
- **交互与设计能力**:四站闭环单灯四态 `loopStationsModel`(前两站原生 button、后两站 role=group,窄版闭合
  虚线环 + 编号箭头)、toast 可撤销队列 + 错误抢占 + `hideToast`/`rescueToastOverlap`、看板结论条
  `setConclusion` 与唯一主操作收敛、同评测集过滤/共享基线差值/失败重试;`tokens.css` 补齐 `--sig-*`、
  `--baseline-*`、`--scrim`、`--toast-*` 等亮暗成对新组件令牌。

### Changed(变更)

- **视觉地基与去装饰(F1)**:tokens.css 中性面/文字/线收口为石墨中性(亮 `#f4f4f5`/`#ffffff`,暗
  `#101012`/`#18181b`),`--topbar-bg` 改为不透明同 `--surface`,阴影改中性 rgba;app.css 清除整套 `--hv-*`
  定义与引用、极光/背景图、顶栏模糊、彩色光环与悬停抬升;help.html 内联色板逐键对齐并去掉顶栏模糊、
  主按钮高光/辉光与位移;theme-color 与 manifest 同步新中性色;六处非交互数据/装饰不再消费靛蓝动作色
  (`.rp-score`/`.mini-bar > i`/`.ai-sec > h4 .ico-svg`/`.loopback .lb-label .ico-svg`/`.round`/`.rp-step`);
  两处主按钮白字改用 `var(--on-primary)`;
- **结构、动效与可访问性(F2)**:结论先行与唯一主操作落位;Case 行原生 button 化并补期望判定/44px 热区;
  1024 任务区与 960 触控补齐;cmdk ARIA 与旧文案/旧动效清理完成;闭环纵向降级容器阈值 760px→720px;
  `app-core.js` 移动端滚动回顶与滚动监听最小修补;
- **验证收口(F3)**:同步重基线 test_tokens/test_layout_css/test_release_frontend/test_pwa 与 scripts/README;
  `index.html`/`sw.js` 缓存版本统一递增(`harness-shell-v22`,资源 `?v=` 同步)并移除 hero-bg 预缓存;
- 版本号 2.4.0 → 2.4.1(五处同步:根 `pyproject.toml` / `sdk/pyproject.toml` /
  `sdk/harness_client/__init__.py` / `FastAPI(version=)` / `docker-compose.yml` 的 `image:` 标签);
  `docs/openapi.json` 由 `scripts/export_openapi.py` 重导,`info.version` 随动为 2.4.1,路径/操作无变化;
  `sdk/dist/` 重建并替换 2.4.0 旧构建(`transportation_harness_sdk-2.4.1-py3-none-any.whl` / `.tar.gz`,
  wheel METADATA Version 2.4.1、`__version__ = "2.4.1"`);
- 文档按维护矩阵同步:`AGENTS.md`「当前状态」(538 例 / 23 文件 / 2.4.1 五处同步)、`TODO.md`、
  `docs/TESTING.md`、`docs/API.md`(详情响应 `report_id` 与样例版本)、`docs/GET-START.md`、
  `docs/ARCHITECTURE.md`(页面行数、四站数据流口径)、`webapp/README.md`(文件行数/SW 缓存 v22/资产引用/
  browser_smoke 覆盖)、`scripts/README.md`、`tests/README.md`(23 文件分布与 3 个 fixtures 桩)、
  `sdk/README.md`、`docs/LLM.md`、`llm/README.md`、`README.md`、`webapp/static/help.html`。

### Fixed(缺陷修复)

- 视觉:极光/渐变文字/毛玻璃/彩色光环/悬停抬升清除;KPI 实色、无 `background-clip` 与侧栏/卡片/按钮
  回归守卫保持通过;`--on-primary` 亮暗对比度修正;闭环卡纵向降级阈值改 720px(避免真实滚动条挤压误降级);
- 数据与交互:`GET /api/reports/{id}` 响应补 `report_id`(详情标题/结论/对比/导出依赖)并加回归测试;
  `findBaselineReport` 在目标版本即当前基线时返回 null、回退报告改标「较上一份报告」;快捷对比按
  `evalset` 过滤候选、无同集候选时 toast 且不写 sessionStorage preset;`dashOverview`/`renderDashboard`
  递增 `reportSeq`,迟到成功/失败的报告详情不再覆盖总览工作区与结论;
- 可访问性与体验:四站闭环单灯四态与键盘可达、toast 读屏/避让/撤销、Case 行期望判定与 44px 热区、
  390 触控热区与 1024 任务区宽度、登录页平实化与六张截图覆盖、导航/筛选 0ms 与 reduced-motion 回归;
- 移除 6 处非交互数据/装饰消费 `--primary`(`.rp-score`/`.mini-bar > i`/`.ai-sec > h4 .ico-svg`/
  `.loopback .lb-label .ico-svg`/`.round`/`.rp-step`),静态回归先红后绿钉住。

### 已知遗留(非阻断)

- 登录失败提示硬编码浅色,亮色对比度 1.66:1(medium);
- 避让探测范围、linklike 宽度、部分字面色(low)。

### 验证

- 前序验收记录:定向复跑 `tests/test_board_frontend.py`、`tests/test_release_frontend.py`、`tests/test_tokens.py`、
  `tests/test_layout_css.py` → 198 passed(exit 0);冒烟
  `node scripts/browser_smoke.mjs --out .zcode/browser-smoke/fix-review-fix` → 检查 174 项:通过 170,
  失败 0,已知产品缺陷 4;截图 52 张;
- 本环节实测:`python -X utf8 -m pytest -o addopts="" --collect-only -q` → 538 tests collected(23 个测试
  文件);`python -X utf8 scripts/export_openapi.py` → OpenAPI 3.1.0 / info.version 2.4.1 / 31 路径(35 操作);
  `python -X utf8 -m build ./sdk` → 成功产出 2.4.1 wheel 与 sdist;
  `python -X utf8 -m pytest tests/test_check_release.py tests/test_scripts_readme.py tests/test_webapp.py::TestOpsApi::test_health_exposes_app_version -q`
  → 9 passed(退出码 0);`python -X utf8 -m ruff check .` → `All checks passed!`(退出码 0);
  `python -X utf8 ../文档标准/check_docs.py Transportation_Harnesss` → 阻断 无,提醒 无(退出码 0);
- 全量 `python -m pytest` / `scripts/verify.py` / `scripts/check_release.py` 由发布流程统一执行,本环节未重复运行。
