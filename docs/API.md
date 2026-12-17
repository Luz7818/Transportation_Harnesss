# API 参考手册

Transportation Harness 的全部能力通过一套 REST API 暴露,网页看板与微信小程序共用同一套接口。
本文是完整的人读参考;运行中的实例还提供:

- **文档中心(本文的网页版)**:`http://127.0.0.1:8765/help`
- **交互式 OpenAPI(Swagger)**:`http://127.0.0.1:8765/docs`,可直接在浏览器里发请求调试

约定:Base URL 为 `http://127.0.0.1:8765`;所有请求与响应均为 JSON;
错误统一返回 `{"detail": "人类可读的中文说明"}`。

## 目录

- [鉴权方式](#鉴权方式)
- [认证与会话](#认证与会话)
- [运行时配置](#运行时配置)
- [元数据](#元数据)
- [交通分析](#交通分析)
- [Case 管理](#case-管理)
- [评测与自进化](#评测与自进化)
- [报告与对比](#报告与对比)
- [LLM 智能层](#llm-智能层)
- [错误码约定](#错误码约定)
- [端到端完整示例](#端到端完整示例)
- [客户端集成](#客户端集成)

---

## 鉴权方式

同一条中间件裁决三种凭据,**按下列顺序判定,任一通过即放行**。
第 0 步是**初始口令门禁**(先于一切凭据):`/api/health` 的 `default_credentials` 为 true 时
(部署者还没提供/改掉初始口令),除 `/api/health` 与 `/api/auth/*` 外的全部 `/api/*`
对三种凭据一律 `403`,直到口令被改掉或启动环境提供 `ADMIN_PASSWORD`。
根路径拨测端点 `/healthz` `/readyz` 不带 `/api/` 前缀,不受该门禁影响——编排器在任何状态下都要能探测容器。
各凭据语义见 [DEPLOY.md](DEPLOY.md):

| 顺序 | 凭据 | 给谁用 | 来源 |
| --- | --- | --- | --- |
| 1 | `X-API-Token: <AUTH_TOKEN>` | SDK / 脚本 / CI / 外部系统（机器通道） | 服务端启动时 `AUTH_TOKEN=<强随机串>`;未设置则此项不参与 |
| 2 | `Authorization: Bearer <会话令牌>` | 小程序等**带不了 Cookie** 的客户端 | `POST /api/auth/login` 响应体的 `token` 字段 |
| 3 | `harness_session` Cookie | 网页看板 | 登录时由服务端 `Set-Cookie`(HttpOnly,7 天) |

第 2、3 项是**同一枚** HMAC 签名会话令牌(`用户名.过期时间` + 签名),只是投递方式不同,
不存在第二套格式;校验都包含签名比对与过期检查,失败即 `401`。

按模式划分:

| 模式 | 启用方式 | 行为 |
| --- | --- | --- |
| **login**(默认) | `AUTH_MODE=login` 或不设置 | 除 `/api/auth/*`、`/api/health` 外,所有 `/api/*` 需上面三种凭据之一 |
| **open** | `AUTH_MODE=open` | 全部放行,以 `demo` 身份进入工作台。**仅限内网演示**(不影响 `/api/settings` 的准入) |
| **自判定** | `/api/settings` | 不经通用 401,由端点自己裁决:总开关开启 + (本机直连 或 已鉴权会话),否则 `403` |

`/api/health` 与 `/api/auth/*` 始终免鉴权,可用于拨测;根路径的 `/healthz`(存活)与
`/readyz`(就绪)同样恒免鉴权 —— 三件拨测端点语义见「元数据」节。
安全内建:口令 PBKDF2 哈希(12 万次迭代)、登录连续失败 5 次锁定 10 分钟、HMAC 签名会话(7 天)、
令牌时序安全比较、文件名白名单防路径穿越、`.env` 原子写 + 写前备份。

> 注意:**登出只清 Cookie**。会话令牌是无状态签名串,`logout` 后那枚 `token` 在到期前仍可用作
> Bearer 凭据 —— 小程序"退出登录"请同时丢弃本地保存的 `token`。

```bash
BASE=http://127.0.0.1:8765      # 换成你的服务地址(本地默认如上;公网见 DEPLOY.md)
USER=admin                      # 用户名:默认 admin,或部署时的 ADMIN_USER
PASS='<你的初始口令>'            # 首次启动由服务端在控制台打印一次(或 ADMIN_PASSWORD 指定)

# ① 网页方式:登录并保存 Cookie
curl -c cookies.txt -X POST $BASE/api/auth/login \
     -H "Content-Type: application/json" \
     -d "{\"username\":\"$USER\",\"password\":\"$PASS\"}"
curl -b cookies.txt $BASE/api/cases

# ② 小程序方式:取响应体里的 token,之后带 Bearer 头
TOKEN=$(curl -s -X POST $BASE/api/auth/login -H "Content-Type: application/json" \
        -d "{\"username\":\"$USER\",\"password\":\"$PASS\"}" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
curl -H "Authorization: Bearer $TOKEN" $BASE/api/cases

# ③ 机器客户端方式:令牌头
curl -H "X-API-Token: <AUTH_TOKEN>" $BASE/api/versions
```

---

## 认证与会话

### POST /api/auth/login — 登录

公开接口。连续失败 5 次锁定 10 分钟。

```jsonc
// 请求
{"username": "admin", "password": "<你的口令>"}
// 200:同时 Set-Cookie: harness_session=<同一个 token> (HttpOnly, 7 天)
{
  "ok": true,
  "username": "admin",
  "token": "<会话令牌>",      // 与写进 Cookie 的值完全相同;带不了 Cookie 就每次带
                              // `Authorization: Bearer <token>`
  "expires_at": 1789000000    // unix 秒整数(该令牌的过期时刻),用于本地判断该不该重登
}
```

错误:`401` 用户名或密码错误;`429` 失败次数过多已锁定(附剩余秒数)。
失败响应体恒为 `{"detail": "…"}`;口令错误与账号锁定共用 `401`/`429` 两种状态码。

### POST /api/auth/logout — 登出

清除会话 Cookie,返回 `{"ok": true}`。不吊销已签发出的 Bearer 令牌(见上方注意)。

### GET /api/auth/me — 当前用户

公开接口,login 模式无有效凭据返回 `401`;open 模式未登录返回 `{"username":"demo"}`。
Bearer 与 Cookie 两种会话凭据都能在这里换出用户名。

```jsonc
{"username": "admin"}
```

### POST /api/auth/password — 修改密码

需登录(Bearer 或 Cookie)。修改成功后重签会话并下发新 Cookie,当前登录不中断。

```jsonc
// 请求
{"old_password": "<旧口令>", "new_password": "<新口令>"}   // 新密码 8~64 位
// 200
{"ok": true}
```

错误:`400` 原密码不正确 / 新密码长度不符。

---

## 运行时配置

读写服务器本地 `.env`(已 gitignored),给 Web 看板的「系统设置」面板用。
**默认关闭**:启动时设 `SETTINGS_ENABLED=1` 才有;`/api/settings` 不走通用 401,
由端点自己裁决,`AUTH_TOKEN`/`ADMIN_PASSWORD`/`CORS_ORIGINS` 这类**启动期才生效**的键
单列在 `requires_restart` 里,改完必须重启进程 —— 也正因为如此,
**任何人都不可能在未登录时通过该接口给自己签发凭据**。

准入(仅两条之一,否则 `403` 并附可操作的 `detail`):

1. 请求携带**已鉴权会话**(`Authorization: Bearer <token>` 或 `harness_session` Cookie);
2. 请求由**本机直连**(TCP 对端为 `127.0.0.1`/`::1`,且不带 `Forwarded`/`X-Forwarded-For`/`X-Real-IP`
   —— 反代之后对端恒为 `127.0.0.1`,故经代理的请求一律要求会话)。

`X-API-Token` 机器令牌**不**在本接口生效:它面向脚本 / SDK / CI 等机器客户端,拿它就能改服务器配置。

### GET /api/settings — 配置快照

```jsonc
{
  "env_file": ".env", "env_file_exists": true,
  "secrets_masked": true,
  "hot_reloaded": [            // 保存后立即生效
    {"key": "LLM_MODEL", "set": true, "value": "gpt-4o-mini", "secret": false,
     "restart_required": false, "source": "env", "default": "gpt-4o-mini",
     "example": "", "description": "模型名"}
  ],
  "requires_restart": [        // 只在启动时读取:改完必须重启进程
    {"key": "AUTH_TOKEN", "set": true, "value": "Ab***(43)",   // 密钥一律掩码:前 2 字符***(长度)
     "secret": true, "restart_required": true, "source": "env", "default": "", "example": ""}
  ],
  "restart_pending_keys": ["AUTH_TOKEN"],   // .env 已改、进程尚未读到的键
  "note": "…requires_restart 里的键只在服务启动时读取,已写入 .env,必须重启进程才生效…"
}
```

`source`:`env`(进程环境变量)/ `file`(仅 `.env` 里写了)/ `default`(都没配)。
密钥项的 `value`/`default` 恒为掩码,明文永不过网;界面上不要回填掩码值。

### PUT /api/settings — 保存配置

```jsonc
// 请求:values 的键必须取自上面的清单;空串表示从 .env 删除该项
{"values": {"LLM_MODEL": "deepseek-chat", "CORS_ORIGINS": "https://你的前端域名"}}
// 200:touched 只列键名,永不回显值;并附最新快照
{
  "ok": true,
  "updated": ["CORS_ORIGINS", "LLM_MODEL"], "removed": [],
  "hot_reloaded": ["LLM_MODEL"], "requires_restart": ["CORS_ORIGINS"],
  "snapshot": { …同 GET… }
}
```

写入语义:值先去掉首尾空白;含换行或控制字符即 `400`(`.env` 是逐行格式,换行可用于注入配置);
未知键、非法端口/来源/JSON、过短的 `AUTH_TOKEN` 等同样的 `400`,且**不写盘**;
落盘 = 备份旧文件到 `backups/env.<时间戳>.bak` → 临时文件 → `os.replace` 原子替换,
注释与未涉及的键原样保留。

错误:`403` 未启用或非本机且无会话;`400` 值不合法;`401` 不会出现在此接口(见上)。

---

## 元数据

### GET /api/health — 健康检查

公开接口,适合 UptimeRobot 等拨测。带资产计数的**全量诊断**:每次调用全量扫描
cases/evalsets/reports,拨测频率别配得太高;编排器探针请用下面的 `/healthz` `/readyz`。

```jsonc
{
  "status": "ok",
  "app_version": "2.4.1",
  "auth_mode": "login",
  "default_credentials": true,   // true = 初始口令未改:业务接口处于 403 门禁状态(见「鉴权方式」第 0 步)
  "versions": ["v0", "v1", "v2", "v3"],
  "case_count": 18, "case_corrupt": 0,   // case_corrupt = 加载失败被跳过的损坏用例数
  "evalset_count": 2, "report_count": 18
}
```

### GET /healthz — 存活探针(liveness)

公开接口,给容器编排器/看门狗判定「**进程是否活着**」:零依赖检查,进程在即 `200`,
不会因资产或权限问题失败——重启判定用它,避免误杀;`uptime_s` 可用于识别反复崩溃重启。

```jsonc
{ "status": "alive", "app_version": "2.4.1", "uptime_s": 86400 }
```

### GET /readyz — 就绪探针(readiness)

公开接口,给编排器(Docker healthcheck/反代上游健康检查)判定「**能否接流量**」:
检查四类存储目录(cases/evalsets/reports/datasets)存在且可列,全过 `200`,
任一失败 `503`(`checks` 逐项布尔 + `detail` 指名未就绪目录)。
刻意不做资产全量扫描:就绪判定要便宜且稳定,单个损坏文件让业务端点报错,不让探针震荡。
Dockerfile 与 docker-compose 的 healthcheck 即指向此端点。

```jsonc
// 200
{ "status": "ready", "app_version": "2.4.1",
  "checks": { "cases": true, "evalsets": true, "reports": true, "datasets": true } }
// 503(存储卷未挂载/权限不足时)
{ "status": "not_ready", "app_version": "2.4.1",
  "checks": { "cases": false, "evalsets": true, "reports": true, "datasets": true },
  "detail": "存储目录未就绪:cases" }
```

### GET /api/versions — 管线版本与 CHANGELOG

```jsonc
[{"version": "v1", "name": "算法修正", "changes": ["拥堵分级改为以饱和度 V/C 为主…", "…"]}]
```

### GET /api/datasets — 情景数据集列表

```jsonc
[{"name": "rain_peak", "description": "雨天早高峰…",
  "scenario": {"tag": "雨天早高峰", "insight": "通行能力 ×0.85、车速普降…"},
  "captured_at": "2026-09-05 08:00", "source": "合成快照"}]
```

内置:`base` 常规早高峰 / `rain_peak` 雨天 / `incident` 事故占道 / `evening_peak` 晚高峰 /
`missing_volume` 缺失数据 / `empty` 空数据。

### GET /api/segments/{dataset} — 数据集内路段列表

供沉淀 case 时下拉选择。

```jsonc
{"dataset": "base", "segments": [{"segment_id": "S-01", "name": "城东大道", "volume": 3000, "speed": 45}]}
```

错误:`400` 非法数据集名;`404` 数据集不存在。

### GET /api/activity — 最近动态(统一时间流)

case 沉淀、评测运行、自进化与 LLM 草稿聚合为倒序 feed,可选 `?limit=12`(1~50)。

```jsonc
[{"ts": "2026-09-16T03:28:47", "kind": "eval",    // case | eval | evolve | draft
  "title": "评测 v2 → 86.7%", "detail": "13/15 通过 · evalset_v1",
  "tag": "v2", "ref": "report_v2_20260916T032847"}]
```

### GET /api/evalsets — 评测集清单列表

```jsonc
[{"evalset_id": "evalset_v1", "description": "由 8 月底线上反馈沉淀的 13 条 replaycase 组成(后追加 rc-0014/rc-0015,现 15 条)",
  "created_at": "2026-08-31", "case_count": 15}]
```

---

## 交通分析

### POST /api/analyze — 用指定版本分析指定数据集

```jsonc
// 请求
{"version": "v2", "dataset_name": "rain_peak"}
```

响应 200(所有版本管线的统一输出结构):

```jsonc
{
  "version": "v2",
  "segments": [{
    "segment_id": "S-02", "name": "学府路",
    "classification": "拥堵",        // 畅通|基本畅通|缓行|拥堵|严重拥堵|数据缺失
    "saturation": 0.91,              // V/C,2 位小数;数据缺失时为 null
    "delay_index": 0.64, "speed_ratio": 0.36,
    "status": "ok", "volume": 3100
  }],
  "congested_segments": ["S-05", "S-02"],   // 按饱和度降序
  "global_congestion_index": 0.8213,        // 流量加权;无有效数据时为 null
  "recommendations": [{"segment_id": "S-02", "text": "学府路:建议优化信号配时…"}],
  "summary": "共分析 10 个路段(有效 10 个,数据缺失 0 个)…"
}
```

错误:`400` 非法数据集名;`404` 未知版本或数据集。

---

## Case 管理

### POST /api/cases — 沉淀 replaycase 并加入评测集

case_id 自动递增生成;「保存文件 + 加入评测集清单」是同一把锁内的原子操作。

| 字段 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `title` | str | 1~80 字符 | 坏例标题 |
| `label` | str | 1~20 字符 | 失败标签(可自建新标签) |
| `dataset_name` | str | 须存在 | 复现所需数据集 |
| `segment` | str | 须在该数据集内 | 路段 ID |
| `expected_level` | str | 六级枚举 | 期望拥堵等级 |
| `expected_saturation` | float? | 0~3,可空 | 期望饱和度(可选,追加 metric 检查) |
| `saturation_tol` | float | 0.0001~0.5,默认 0.01 | 饱和度容差 |
| `notes` | str | ≤200 字符 | 反馈原文 / 复现步骤 |
| `add_to_evalset` | bool | 默认 true | 是否同时加入 evalset_v1 |

```jsonc
// 请求
{"title": "学府路应判为拥堵而非严重拥堵", "label": "阈值错误",
 "dataset_name": "base", "segment": "S-02",
 "expected_level": "拥堵", "expected_saturation": 0.91,
 "notes": "用户点踩:该路段 V/C 已超 0.9"}
// 200
{"saved": "cases/阈值错误/rc-0015.json", "added_to_evalset": true, "case": {"case_id": "rc-0015", "…": "…"}}
```

错误:`400` 字段校验失败;`404` 数据集不存在。

### GET /api/cases — 全部 replaycase

返回 ReplayCase 数组(按 case_id 排序):

```jsonc
[{"case_id": "rc-0001", "title": "学府路(V/C 0.91)被按车速误判为「严重拥堵」",
  "label": "阈值错误", "dataset_name": "base", "source": "线上点踩",
  "created_at": "2026-08-31T00:39:00", "notes": "…",
  "checks": [
    {"type": "classify", "segment": "S-02", "expected": "拥堵"},
    {"type": "metric", "segment": "S-02", "field": "saturation", "expected": 0.91, "tol": 0.01}
  ]}]
```

checks 的 `type` 取值:

| type | 语义 | 关键字段 |
| --- | --- | --- |
| `classify` | 某路段拥堵等级应等于期望 | `segment`, `expected` |
| `metric` | 指标容差内近似相等;`segment` 缺省表示全局字段 | `segment?`, `field`, `expected`, `tol` |
| `no_crash` | 管线必须正常返回不抛异常 | — |
| `recommendations` | 每个拥堵/严重拥堵路段必须有处置建议 | — |
| `congested_empty` | 拥堵路段列表应为空(空数据降级) | — |
| `conclusion_keyword` | 结论文本须覆盖关键词(启发式 judge,可替换为 LLM) | `keywords[]` |
| `conclusion_quality` | 结论文本由 LLM 按评分细则(覆盖性/可执行性/简洁性)打 0~1 分,`>= min_score` 才算通过(未配密钥走离线 Mock) | `min_score?` |

### POST /api/cases/batch-delete — 批量删除

单锁内逐个删除并同步所有评测集清单;单次上限 200 条。

```jsonc
// 请求
{"ids": ["rc-0014", "rc-0015", "rc-9999"]}
// 200
{"deleted": ["rc-0014", "rc-0015"], "missing": ["rc-9999"]}
```

### DELETE /api/cases/{case_id} — 删除 case

从磁盘删除并同时从**所有**评测集清单移除(已归档报告不受影响)。

```jsonc
// 200
{"deleted": "rc-0015"}
```

错误:`404` case 不存在。

---

## 评测与自进化

### POST /api/eval/run — 单版本评测并归档报告

```jsonc
// 请求
{"version": "v2", "evalset": "evalset_v1"}
```

响应 200(EvalResult),同时归档 `reports/report_<版本>_<时间>.json`:

```jsonc
{
  "report_id": "report_v2_20260915T021603",
  "version": "v2", "evalset_id": "evalset_v1", "timestamp": "2026-09-15T02:16:03",
  "total": 13, "passed_count": 13, "accuracy": 1.0,
  "label_stats": {"阈值错误": {"passed": 4, "total": 4}},
  "results": [{"case_id": "rc-0001", "title": "…", "label": "阈值错误", "version": "v2",
               "passed": true, "score": 1.0, "error": null,
               "checks": [{"type": "classify", "target": "S-02", "expected": "拥堵",
                           "actual": "拥堵", "passed": true, "detail": "期望「拥堵」,实际「拥堵」"}],
               "duration_ms": 1.8}],
  "duration_ms": 21.4
}
```

错误:`404` 未知版本或评测集;`400` 评测集为空(没有任何 replaycase,不归档 0/0 报告)或引用了不存在的 case。

### POST /api/evolve/run — 一键自进化

基线 → 逐登记版本验证(提升且无回归检查,收益 <5% 或全部通过即提前停止)→ 归档
Markdown + JSON 报告。请求体可省略(兼容旧客户端,默认 baseline=v0);同一时刻仅允许一个循环。

```jsonc
// 请求(可选):baseline 传当前最佳版本即可增量验证新登记的版本
{"evalset": "evalset_scenario_rain", "baseline": "v2"}
```

响应 200(自进化摘要,同时归档 `reports/evolution_*.json`):

```jsonc
{
  "evolution_id": "evolution_20260915_021603",
  "evalset_id": "evalset_v1", "total_cases": 13,
  "baseline": {"version": "v0", "accuracy": 0.0769, "passed_count": 1, "total": 13,
               "failures_by_label": {"阈值错误": ["rc-0001 学府路…"]}},
  "rounds": [{"round": 1, "version": "v1", "version_name": "算法修正", "changes": ["…"],
              "accuracy": 0.8462, "improvement": 0.7692,
              "newly_passed": ["rc-0001"], "regressed": [], "remaining_failures": {}}],
  "pending_versions": [],              // 因单轮上限(EVOLVE_MAX_ROUNDS,默认 2)未验证的版本
  "stop_reason": "评测集已全部通过", "iterations_used": 2,
  "best": {"version": "v2", "accuracy": 1.0, "passed_count": 13, "total": 13},
  "md_report": "reports/report_evolution_20260915_021603.md",
  "timestamp": "20260915_021603"
}
```

错误:`404` 未知基线版本或评测集;`400` 基线已是最末登记版本（其后没有待验证版本）或评测集为空(不归档 0/0 报告);`409` 自进化循环正在运行中。

### GET /api/cases/{case_id} — 单条 replaycase 详情

含完整判分规则 checks。错误:`404` case 不存在。

---

## 报告与对比

### GET /api/reports — 报告列表(时间倒序)

```jsonc
[{"report_id": "report_v2_20260915T021603", "version": "v2", "evalset_id": "evalset_v1",
  "accuracy": 1.0, "passed_count": 13, "total": 13, "timestamp": "2026-09-15T02:16:03"}]
```

### GET /api/reports/{report_id} — 单份报告详情

返回与 `/api/eval/run` 相同的完整 EvalResult 结构(响应补带 `report_id`,与列表项一致;看板详情标题/结论/对比/导出依赖该字段)。错误:`404` 报告不存在。

### GET /api/evolutions — 自进化运行记录(时间倒序)

每次自进化归档一条 `reports/evolution_*.json`,此处返回其摘要列表,供看板时间线回放。

### GET /api/evolutions/{evolution_id} — 单次自进化完整记录

错误:`404` 记录不存在。

### GET /api/compare?a=&b= — 两份报告逐 case 差分

回归验证的核心接口:

```jsonc
{
  "a": {"report_id": "report_v0_…", "version": "v0", "accuracy": 0.0769},
  "b": {"report_id": "report_v2_…", "version": "v2", "accuracy": 1.0},
  "newly_passed": ["rc-0001", "rc-0002"],
  "regressed": [],
  "rows": [{"case_id": "rc-0001", "title": "…", "label": "阈值错误",
            "a_passed": false, "b_passed": true, "a_score": 0.5, "b_score": 1.0,
            "check_diffs": [{"type": "classify", "target": "S-02", "expected": "拥堵",
                             "status": "fixed",
                             "a_detail": "期望「严重拥堵」…", "b_detail": "期望「拥堵」…"}]]
}
```

`check_diffs` 为 checks 级明细差分(按条目配对,只含变化项),status 取值
fixed / regressed / changed / both_failed / added / removed,供前端行内高亮。

评测集扩充后对比旧报告时,仅两轮共有的 case 参与回归判定。两份报告必须出自
同一评测集(归档报告均带 `evalset_id`,见 `harness/runner.py`):跨评测集或任一
报告缺该字段回 400——按 case_id 并集配对会把单侧 case 混入差分,令
`newly_passed`/`regressed` 失真;看板对比下拉已按 A 侧的评测集过滤 B 的选项。

---

## LLM 智能层

LLM 只接在闭环的薄弱环节上(坏例沉淀加速 / 结论文本评分 / 失败诊断),全部带 Schema
校验、人工确认与调用审计。未配置 `LLM_API_KEY` 时自动降级为离线确定性 Mock。
七维设计(Runtime / Context & Memory / Tool & Workflow / Human-in-the-loop /
Multi-Agent / Evaluation & Governance / 工程化)见 [LLM.md](LLM.md)。

### GET /api/llm/status — Runtime 状态与调用审计

```jsonc
{"kind": "mock", "model": "mock-deterministic", "configured": false,
 "env": ["LLM_BASE_URL", "LLM_API_KEY", "LLM_MODEL"], "cache_count": 12,
 "recent_runs": [{"ts": "…", "purpose": "judge", "elapsed_ms": 0.8,
                  "cache_hit": false, "usage": {}}]}
```

### POST /api/llm/drafts — 坏例沉淀助手(草稿,pending)

```jsonc
// 请求
{"complaint": "用户点踩:学府路 V/C 0.91 被误判为缓行,应为拥堵",
 "dataset_name": "base", "segment_id": "S-02"}     // segment_id 可省,助手自动定位
// 200:仅生成草稿,不入库 —— 必须人工确认
{"draft_id": "draft-0001", "status": "pending", "title": "…", "label": "阈值错误",
 "expected_level": "拥堵", "expected_saturation": 0.91,
 "rationale": "…", "llm": {"model": "…", "kind": "…", "purpose": "draft"}}
```

错误:`400` 输入或模型输出未过校验;`404` 数据集不存在;`502` LLM 调用失败。

### POST /api/llm/drafts/{id}/confirm — 人工确认草稿 → 正式 replaycase

请求体可携带编辑覆盖(`title` / `label` / `expected_level` / `expected_saturation` / `notes`,
均可省略即沿用草稿值)。确认后走与手工沉淀**完全相同**的校验与落盘路径,并自动加入评测集。

```jsonc
// 200
{"saved": "cases/阈值错误/rc-0015.json", "added_to_evalset": true,
 "case": {"…": "…"}, "draft_id": "draft-0001"}
```

错误:`400` 字段校验失败(人工编辑也不能绕过);`404` 草稿不存在;`409` 草稿已处理。

### GET /api/llm/drafts — 草稿列表 · DELETE /api/llm/drafts/{id} — 丢弃草稿

### POST /api/llm/diagnose — 失败诊断(分析者 + 评审者双智能体)

```jsonc
// 请求
{"version": "v2", "evalset": "evalset_v1"}
// 200
{"items": [{"label": "阈值错误", "root_cause": "…", "suggestions": ["…"],
            "affected_cases": ["rc-0001"]}],
 "reviewer_notes": "评审者复核意见…",
 "meta": {"version": "v2", "accuracy": 1.0, "total": 13, "passed": 13,
          "failure_count": 0, "model": "…"}}
```

结果仅供参考,不自动改动任何资产;`affected_cases` 经防幻觉过滤,只含真实失败的 case。

**LLM-as-Judge**:在 replaycase 的 checks 中声明
`{"type": "conclusion_quality", "min_score": 0.8}`,评测时由 LLM 按评分细则
(覆盖性/可执行性/简洁性)给结论文本打分,分数与理由随报告持久化可复核;
LLM 故障时该检查降级为"未通过 + 原因可见",不影响整轮评测。

---

## 错误码约定

所有错误统一为 `{"detail": "人类可读的中文说明"}`。

| 状态码 | 含义 | 典型场景 |
| --- | --- | --- |
| `400` | 参数校验失败 | 标题超长、路段不在数据集、期望等级非法、名称含路径字符;`.env` 值非法(未知键、含换行、端口越界) |
| `401` | 未登录或会话过期 | 三种凭据(X-API-Token / Bearer 会话令牌 / Cookie)都缺失或无效;口令错误 |
| `403` | 已识别但无权 | 初始口令未改时,全部业务接口都 403(门禁);或仅 `/api/settings`:总开关未开启,或既非本机直连也无已鉴权会话 |
| `404` | 资源不存在 | 未知版本 / 数据集 / 评测集 / 报告 / case |
| `409` | 冲突 | 自进化循环正在运行,重复触发 |
| `429` | 请求被限流 | 登录连续失败 5 次,账号锁定 10 分钟 |
| `502` | 上游调用失败 | LLM 端点不可用或输出未过校验(智能层接口) |
| `500` | 服务器内部错误 | 未预期异常,响应固定为通用提示「服务器内部错误,详情见服务端日志」,异常细节只进服务端日志 |

---

## 端到端完整示例

```bash
BASE=http://127.0.0.1:8765
H="X-API-Token: <AUTH_TOKEN 的值>"
J="Content-Type: application/json"

# 1) 沉淀一条 badcase(自动加入评测集)
curl -s -X POST $BASE/api/cases -H "$H" -H "$J" -d '{
  "title":"学府路应判为拥堵而非严重拥堵","label":"阈值错误",
  "dataset_name":"base","segment":"S-02","expected_level":"拥堵"}'

# 2) 对 v2 跑单版本评测
curl -s -X POST $BASE/api/eval/run -H "$H" -H "$J" \
     -d '{"version":"v2","evalset":"evalset_v1"}'

# 3) 一键自进化(基线 → 最多 2 轮 → 归档)
curl -s -X POST $BASE/api/evolve/run -H "$H" -H "$J" -d '{"evalset":"evalset_v1"}'

# 4) 取两份报告做回归差分(报告 ID 从 GET /api/reports 获取)
curl -s "$BASE/api/compare?a=report_v1_…&b=report_v2_…" -H "$H"
```

## 客户端集成

**Python SDK(推荐)**:`pip install ./sdk` 后导入名 `harness_client`,
除 `/api/settings`(服务器本机运行时配置,不认机器令牌故不入 SDK)与两条拨测路由 `/healthz` `/readyz`
外方法与端点一一对应,
评测结果/版本对比返回强类型模型,自带 `harness-client` 命令行;
完整示例见 [INTEGRATION](INTEGRATION.md)。原生 HTTP 备选:

```python
import requests

BASE = "http://127.0.0.1:8765"
H = {"X-API-Token": "<你的令牌>"}

# 用 v2 分析雨天情景
out = requests.post(f"{BASE}/api/analyze", headers=H, timeout=10,
                    json={"version": "v2", "dataset_name": "rain_peak"}).json()
print(out["summary"])

# 跑一轮完整自进化
summary = requests.post(f"{BASE}/api/evolve/run", headers=H, timeout=120,
                        json={"evalset": "evalset_v1"}).json()
print(summary["best"], summary["stop_reason"])
```

**微信小程序**:修改 `miniprogram/config.js` 的 `BASE_URL`(不要写任何令牌),
登录页换会话令牌后 `utils/api.js` 自动携带 `Authorization: Bearer <token>` 头。
正式发布需 HTTPS + 备案域名,清单见 [DEPLOY.md](DEPLOY.md)。

## 相关文档

- [README](../README.md) — 项目总览、架构图与快速开始
- [ARCHITECTURE](ARCHITECTURE.md) — 架构分层与设计决策
- [DEPLOY](DEPLOY.md) — 公网部署三条路线与小程序发布清单
- 运行实例的[文档中心](http://127.0.0.1:8765/help)与[交互式 API](http://127.0.0.1:8765/docs)
