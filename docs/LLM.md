# LLM 集成设计:七个维度的落地映射

本文回答「一个评测型 harness 应该如何合理、克制、有价值地引入 LLM」。
核心立场先讲清楚:

> **LLM 接在闭环的薄弱环节上,而不是处处撒模型。**
> 确定性规则能做的事(数值、等级、崩溃与否)绝不交给模型;LLM 只做规则判不了的三件事:
> 把模糊反馈变成结构化用例(沉淀加速)、给结论文本按细则打分(LLM-as-Judge)、
> 把失败清单变成根因与迭代建议(诊断加速)。每一步都有 Schema 校验、人工确认与审计。

## 总览:七个维度 → 本仓库的落点

| 维度 | 本项目的落地 | 代码位置 |
| --- | --- | --- |
| **Runtime** | 统一模型访问层:OpenAI 兼容端点(OpenAI/DeepSeek/vLLM/Ollama)、强制 JSON 输出、超时重试、响应缓存、调用审计、**离线 Mock 降级** | `llm/runtime.py`、`llm/store.py` |
| **Context & Memory** | 每次调用的上下文由「反馈原文 + 数据集事实 + v2 当前判定」程序化组装,超长截断(token 预算);记忆分三层:响应缓存(情景)、case 库(长期语义)、人工确认记录(校准) | `llm/workflows.py` 的 prompt 组装、`llm_cache/`、`cases/`、`drafts/` |
| **Tool & Workflow** | 工作流优先于自由 Agent:两个确定性编排(草稿沉淀、失败诊断),LLM 是其中可校验的「步骤」;步骤可用的"工具"= 数据集查询、v2 试运行、case 校验落盘 —— 全部是 harness 已有能力 | `llm/workflows.py`、`harness/storage.py` |
| **Human-in-the-loop** | 草稿必须人工确认才成为 replaycase(且走与手工沉淀**完全相同**的校验/落盘路径);诊断结论仅供参考,不自动改任何资产;LLM 判分失败降级可见、可重跑 | `POST /api/llm/drafts/{id}/confirm`、`harness/judge.py` |
| **Multi-Agent 协作** | 失败诊断 = 分析者(按标签归因)+ 评审者(复核、去重、风险提示)的 generator-critic 流水线;**刻意不做自主 Agent 群** —— 评测系统要求可复现,编排必须确定 | `llm/workflows.py:diagnose_failures` |
| **Evaluation & Governance** | 模型输出全部过校验(等级枚举、case_id 防幻觉过滤、长度截断);一切调用进 `llm_runs.jsonl` 审计;响应缓存保证同输入同输出;LLM judge 的分数与理由随报告持久化可复核;成本可见(缓存命中/token 统计) | `llm/store.py`、`llm/judge.py`、`llm/workflows.py` |
| **工程化落地** | 零新增依赖(stdlib urllib);未配 Key 自动降级 Mock,CI 与课堂演示离线可跑;55 个专项测试(`python -m pytest tests/test_llm.py -q`);环境变量两枚即可接入(另有 LLM_EXTRA_BODY 可选透传模型专属参数);.env 零依赖自动加载;Docker 卷持久化草稿与缓存 | `tests/test_llm.py`、`Dockerfile`、`docker-compose.yml` |

## 1. Runtime:统一模型访问层

```
调用方(workflows / judge)
    │  complete_json(purpose, system, user)
    ▼
LLMRuntime(配置:LLM_BASE_URL/LLM_API_KEY/LLM_MODEL,环境变量)
    ├─ 缓存命中? → 直接返回(llm_cache/<sha>.json)
    ├─ POST {base_url}/chat/completions,response_format=json_object
    │    超时 30s,失败重试 1 次;解析容忍 ```json 围栏
    ├─ 写缓存 + 写审计(llm_runs.jsonl:用途/模型/耗时/token/缓存命中)
    ▼
未配置 Key → MockLLMRuntime:输出由输入确定性推导,零网络零成本
```

要点:

- **零 SDK 依赖**:stdlib `urllib` 直发 HTTP,任何 OpenAI 兼容端点通吃;
- **单例 + 可重置**:`get_runtime()` 进程级单例,测试可 `reset_runtime()`;
- **Mock 不是假装配**:它让工作流的**编排结构**(上下文组装 → 结构化输出 → 校验 →
  人工确认 → 落盘)在不配 Key 时完整可演示、可测试;配 Key 后仅替换一个方法,
  其余零改动。

## 2. Context & Memory:上下文组装与三层记忆

**上下文组装**(以坏例草稿为例)是一次调用的全部输入,由代码而非模型拼装:

```
[用户反馈原文] → 用户输入,原样保留(截断至预算内)
[数据集]       → storage.list 数据集元信息
[候选路段]     → 路段事实(volume/speed),让模型"有据可依"
[v2 当前判定]  → 用当前最佳版本实际跑一遍该数据集,把"现在判成什么样"给模型看
```

单次调用预算 `MAX_PROMPT_CHARS=6000`(`llm/runtime.py` 模块常量,也是单次成本上限);
草稿/判分类提示词按字符上限截断,诊断类提示词按整条记录做预算——失败清单(数组)与
分析结果(`{"items": [...]}` 对象,只带 `items` 键)只放能完整放下的前 K 条,发生截断时
在 JSON 之后先写闭合行(换行加 `[-失败清单]` / `[-分析结果]`)再写
`[截断] 仅列出前 K/N 条`;记录非空但一条都放不下(K=0)时直接报错(502),绝不发空清单。

**三层记忆**:

| 层 | 载体 | 作用 |
| --- | --- | --- |
| 情景记忆 | `llm_cache/`(响应缓存,输入哈希寻址) | 同输入同输出:评测可复现、重复请求零成本 |
| 长期语义记忆 | `cases/`(replaycase 库) | 项目本身就是"这个系统犯过什么错"的结构化记忆,LLM 诊断时以它为事实来源 |
| 校准记忆 | `drafts/`(人工确认记录) | 哪些 AI 草稿被人接受/修改,是后续 few-shot 校准 judge 与起草提示词的第一手数据 |

## 3. Tool & Workflow:工作流优先,LLM 是"步骤"

两个编排好的工作流,LLM 只出现在可校验的步骤上:

**工作流 A:坏例沉淀助手**(badcase 反馈站加速)

```
反馈原文 + 数据集 + 路段 → [LLM: 起草] → Schema 校验
  (等级枚举/标题长度/饱和度范围,非法即 400,不落盘)
→ 草稿 pending(drafts/) → 人工编辑确认 → 复用手工沉淀的同一校验/落盘路径
→ 正式 replaycase + 加入评测集
```

**工作流 B:失败诊断**(验证站加速)

```
重放评测(真实运行,非缓存) → 失败清单
→ [智能体 1 分析者: 按标签归因] → [智能体 2 评审者: 复核/去重/风险]
→ case_id 防幻觉过滤(只允许引用真实失败 id)→ 建议展示(仅供参考)
```

为什么不做自由 Agent(自己决定调什么工具、循环到满意为止):
评测系统的第一品质是**可复现**。自由 Agent 的路径不可预测,同一天两次运行给两个答案,
回归验证就失去了基准。工作流 + 受控 LLM 步骤是"有用"与"可复现"的平衡点;
若未来引入自主 Agent,也应作为**被测对象**接入本 harness 评测,而不是藏在评测器里。

## 4. Human-in-the-loop:三条硬边界

1. **写路径必经人工**:LLM 草稿确认接口内部复用 `CaseBody` 校验 + `_create_case_from_body`,
   与网页手工沉淀走同一条路 —— 人工确认也不能绕过校验(有测试断言);
2. **诊断仅供参考**:诊断结果不自动建 case、不改管线、不动评测集;
3. **失败可见不静默**:LLM judge 调用失败时该检查记为"未通过 + 原因写入明细",
   由人决定重跑;绝不允许 LLM 故障炸掉整轮评测(有测试断言)。

## 5. Multi-Agent 协作:generator-critic 流水线

诊断工作流实现了最小但完整的双角色协作:

- **分析者**:输入失败清单,按标签聚类归因,产出根因 + 建议;
- **评审者**:以分析者输出为输入,独立复核 —— 剔除不成立、合并重复、补充风险提示;
- **编排者**(纯代码):负责上下文组装、Schema 校验、case_id 幻觉过滤、结构化落盘。

角色 = 系统提示 + 独立上下文 + 固定输出 Schema;协作质量由
`affected_cases 只能引用真实失败 id` 这类**机械校验**兜底,而不是信任模型自觉。
这就是本项目对"多智能体"的立场:**协作价值来自视角分离,可靠性来自编排约束。**

## 6. Evaluation & Governance:模型本身也在治理之下

| 治理项 | 机制 |
| --- | --- |
| 输出合法性 | 等级枚举校验、数值范围钳制、长度截断;非法输出直接拒绝(400),不落盘;模型输出非对象、字段缺失/类型不符、段残缺时回 502 而不是静默为空;解析失败仍重试 1 次 |
| 防幻觉 | 诊断结果中的 case_id 与真实失败集求交,引用不存在 id 的项被替换为真实失败集(有测试);未送评审的 item(超出提示词预算的尾部)同样经归一与防幻觉过滤 |
| 可复现 | 响应缓存按「模型+用途+提示词」哈希寻址;Mock 模式输出纯确定性 |
| 可审计 | `llm_runs.jsonl` 追加写每次调用:时间/用途/模型/耗时/token/缓存命中;`/api/llm/status` 与常驻「智能助手」面板直接可查 |
| 可复核 | LLM judge 的分数与评分理由随 CheckResult 进入评测报告,人工可逐条申诉 |
| 成本可控 | 缓存命中零成本;超长输入截断;调用次数 = 工作流步数(固定),无 Agent 循环失控风险 |
| 可降级 | 无 Key → Mock;真实端点故障 → 重试 1 次 → 明确报错;judge 故障 → 检查降级为未通过且原因可见 |

## 7. 工程化落地

**接入真实模型(两枚环境变量)**:

```bash
LLM_BASE_URL=https://api.deepseek.com/v1   # 或 OpenAI/vLLM/Ollama 等任意兼容端点
LLM_API_KEY=sk-xxx                          # 无鉴权端点可填 EMPTY
LLM_MODEL=deepseek-chat
LLM_EXTRA_BODY={"enable_thinking": false}   # 可选:JSON 对象,原样并入请求体(如关闭 Qwen3 思考模式)
#                                            # {"response_format": null} = 关闭 JSON 引导解码(个别 vLLM 端点必要,见下文实测)
python webapp/app.py
```

`webapp/app.py` 启动时会自动加载仓库根目录的 `.env`(零依赖实现,已存在的环境变量优先于文件),
也可在 Docker/启动脚本里直接注入环境变量。

未配置时一切照常(Mock),常驻右侧的「智能助手」面板与 `/api/llm/status` 会明确标注当前模式。

**零新增依赖**:HTTP 用 stdlib `urllib`,无 openai SDK 锁定 —— 换供应商只改环境变量。

**测试**:`tests/test_llm.py` 覆盖 55 个用例 —— Runtime 配置/缓存/审计/JSON 解析容错、
HTTP 畸形输出与异常重试/502 治理、提示词字符预算与截断标记、字段归一与未送评审尾项防幻觉、
LLMJudge 打分与故障降级、草稿工作流(编号递增/校验拒绝)、诊断工作流(分标签归因/
全通过短路/幻觉过滤)、API 全链路(草稿 → 确认 → 入库 → 重复确认 409 / 非法等级 400)。
全程离线 Mock,CI 无需密钥。

**部署**:`Dockerfile` 已纳入 `llm/`;`docker-compose.yml` 挂载 `drafts/` 与 `llm_cache/`
数据卷;三个运行期产物(`drafts/`、`llm_cache/`、`llm_runs.jsonl`)均入 `.gitignore`(运行期产物不入库)。

**API 一览**(全部需登录/令牌,鉴权与既有接口一致):

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/llm/status` | Runtime 状态与最近调用审计 |
| POST | `/api/llm/drafts` | 反馈原文 → 坏例草稿(pending) |
| GET | `/api/llm/drafts` | 草稿列表 |
| POST | `/api/llm/drafts/{id}/confirm` | 人工确认 → 正式 replaycase(可带编辑覆盖) |
| DELETE | `/api/llm/drafts/{id}` | 丢弃草稿 |
| POST | `/api/llm/diagnose` | 失败诊断(双角色) |

## 真实模型判分 vs 离线 Mock 判分(2.3,2026-09-29 实测)

`conclusion_quality` 检查在 2.0.0 起有了真实判分数据。同一评测集(evalset_v1,15 条)、
同一版本(v3)、同一用例(rc-0015,`conclusion_quality` 阈值 0.7)分别用离线 Mock 与
真实端点跑了一遍,报告都归档在 `reports/`:

| 判分方 | 报告 | rc-0015 文本质量得分 | 整轮结果 |
| --- | --- | --- | --- |
| 离线 Mock(确定性启发式) | `report_v3_20260929T183505.json` | **1.0**(满分) | 15/15 |
| 真实 qwen3.8-27b(SEU openapi) | `report_v3_20260929T184933.json` | **0.70**(恰在阈值) | 15/15,耗时 14.0 s |

真实判分的理由原文:「覆盖性较好,指数与分级齐全;但建议模板化,『视情况绕行』缺乏具体
路口与分流路径,可执行性偏弱;表述简洁无矛盾。」

**怎么读这组数字**:

- **差异是真实且方向合理的**:Mock 按结构完整性给满分(关键词覆盖/篇幅/有建议各占权重),
  真实模型按语义扣「建议模板化、可执行性偏弱」的分 —— 这正是 `_advice()` 模板文案的
  真实短板,Mock 掩盖、真实判分暴露。0.70 恰好压线通过,说明该用例对判分方差敏感,
  是后续改进建议文案质量的最佳靶子(预期修法:v3 的建议按升级带/严重程度差异化)。

## 建议文案可执行性改进落地与真实复验受阻(2026-11-04)

**改进已落地**(TODO 任务 4 的文案侧):`_advice()` 从两行通用模板改为按严重程度与
升级带差异化,引用实测 V/C/速度比,并给出以数据为据的分流落点(同数据集当前最畅路段,
按「饱和度 + 路段号」确定性取最,单路段数据集退回「平行道路」泛指)。rc-0015 所指
S-03 长江路(v3,晚高峰)的新旧对比:

| | 文案 |
| --- | --- |
| 旧(被判 0.70 的版本) | 长江路:建议优化信号配时,视情况引导车流绕行。 |
| 新 | 长江路(V/C 0.72 未及 0.8,速度比 0.47,排队已形成):建议按拥堵预警处置——上游路口绿波协调提升通过率,排队长度连续两个周期增长,即诱导车流分流至 环北路(S-04,V/C 0.26)。 |

严重拥堵(超饱和幅度 + 分流规模 ≈ N veh/h)与常规拥堵(信控配时 + 分流组合)各有专属
模板;全部保留「建议」句式(离线 Mock 判分依据)。离线侧:verify.py 仍 15/15,
四门禁全绿,新增 5 条文案断言进 `tests/test_versions.py::TestAdvice`。

**真实复验受阻(如实归档)**:按上表新文案对 evalset_v1 × v3 重跑真实判分,
网关在 chat/completions 返回 HTTP 403,原文为「token 使用完毕」——密钥有效
(`/models` 返回 200 且所配模型在列),是端点配额耗尽而非代码或配置问题。
本次失败运行中降级路径按设计工作:rc-0015 显式 FAIL(0.667,三条检查过二),
失败原因写入报告明细可复核;两份失败报告按 2.0.0 先例删除(非评测结论)。

**验收判据不变**:端点配额恢复后,复验命令(在仓库根执行;密钥自 `.env` 注入,不入库):

```bash
python - <<'PY'
import os, sys, runpy
sys.path.insert(0, ".")
from webapp import settings
for k, v in settings.read_env_file().items():
    if k.startswith("LLM_"):
        os.environ[k] = v
sys.argv = ["run_eval.py", "--version", "v3", "--evalset", "evalset_v1", "--md"]
runpy.run_path("scripts/run_eval.py", run_name="__main__")
PY
```

预期 rc-0015 `conclusion_quality` > 0.70,新报告归档 `reports/` 后本节补一行对照;
在此之先,任务 4 状态维持「待确认」,不以离线证据代替真实判分结论。
- **结论可复核**:分数与理由随 CheckResult 持久化在报告 JSON 里,审计日志在
  `llm_runs.jsonl`(purpose=judge,含耗时与 token)。
- **端点兼容性实测**(过程中修掉的两个真实问题,均已进 runtime):
  1. 该 vLLM 端点的 JSON 引导解码(`response_format: json_object`)与 qwen3.8-27b 输出
     叠加会产生 `{"{"score": ...}` 双大括号畸形 JSON —— `LLM_EXTRA_BODY` 现支持
     `{"response_format": null}` 显式关闭引导解码(本仓 `.env` 即此配置);
  2. 混合推理模型可能把 `<think>` 思考块混进 `content` —— `_parse_json_content`
     现在会剥思考块、容忍围栏,并从带前后缀噪声的文本里提取首个平衡 JSON 对象。
  过程中两次判分失败的报告已删除(它们是 runtime 修复前的产物,不是评测结论);
  另遇端点网关 420 限流(短窗口高频调用触发),重试需拉开间隔。
- **CI 纪律不变**:以上真实判分是一次性归档证据;CI 与 `verify.py` 仍全程离线 Mock,
  结果确定、零成本、不联网。

## 已知边界与演进方向

- 判分细则与起草提示词是人工先验,尚未用 `drafts/` 的人工修正做自动 few-shot 校准(下一迭代);
- 诊断的建议质量依赖所配模型,当前验收手段是人工评审 + 回归重跑(恰是本 harness 的用法);
- 若引入自主 Agent(自动改管线并提交),必须以"被测对象"身份过同一套评测集 —— harness 不豁免自己。
