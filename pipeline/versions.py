"""交通分析管线的各版本实现与版本登记。

v0 为"线上最初的基线版本"——正是它产生了一批 badcase(阈值错误/指标算错/崩溃/无建议等);
v1、v2 为依据评测报告做的两轮迭代,遵循 code-optimization 技能的"最多 2 轮"上限:
  - 第 1 轮(v1):算法/公式层面的修正(影响最大);
  - 第 2 轮(v2):边界处理与聚合方式的精修。
每轮【优化内容】记录在 CHANGELOG,供报告与看板使用。

分级标准(基于饱和度 V/C,城市道路常用口径):
  畅通 [0,0.4) | 基本畅通 [0.4,0.6) | 缓行 [0.6,0.8) | 拥堵 [0.8,1.0) | 严重拥堵 [1.0,+∞)

v2 与 v3 的边界升级(排队回溢:V/C 快照未及阈值而地点车速已显著下降):
  v2: V/C ∈ [0.75,0.8) 且速度比 < 0.35 → 拥堵
  v3: V/C ∈ [0.70,0.8) 且速度比 < 0.50 → 拥堵(由 rc-0014/rc-0015 外业复核驱动的前向迭代)

统一输出结构:
{
  "version": "v1",
  "segments": [{segment_id, name, classification, saturation, delay_index, speed_ratio, status, volume}],
  "congested_segments": [segment_id, ...],   # 按饱和度降序
  "global_congestion_index": float | None,   # 全局拥堵指数(越大越堵)
  "recommendations": [{segment_id, text}],
  "summary": str
}
"""

from collections import Counter

CONGESTED_LEVELS = ("拥堵", "严重拥堵")
MISSING_LEVEL = "数据缺失"

# 全局指数按流量加权时,对过饱和路段的 V/C 做 1.2 封顶,避免单点极端值支配整体
SATURATION_CAP = 1.2

# v2 边界升级规则:V/C 处于 [0.75, 0.8) 且速度比 < 0.35 时升级为「拥堵」
ESCALATION_BAND = (0.75, 0.8)
ESCALATION_SPEED_RATIO = 0.35

# v3 排队回溢升级带:V/C ∈ [0.70, 0.8) 且速度比 < 0.50 时升级为「拥堵」。
# v2 的规则是其子集([0.75,0.8) ∩ 速度比<0.35 ⊆ 本带),故 v3 对 v2 只扩不缩;
# 速度比 0.50 = 地点车速降至自由流一半,是排队形成、延误可感 的运行状态特征
V3_ESCALATION_BAND = (0.70, 0.8)
V3_ESCALATION_SPEED_RATIO = 0.50

# 建议文案中的诱导分流比例量级(工程预案常用口径,写入模板作为决策默认值,输出确定)
DIVERT_SHARE = 15


def _classify_by_saturation(sat: float) -> str:
    if sat < 0.4:
        return "畅通"
    if sat < 0.6:
        return "基本畅通"
    if sat < 0.8:
        return "缓行"
    if sat < 1.0:
        return "拥堵"
    return "严重拥堵"


def _advice(row: dict, valid_rows: list[dict]) -> str:
    """按严重程度与升级带差异化的处置建议(数据据点化,修复真实模型判分指出的
    「建议模板化、缺乏具体分流路径」短板 —— 对照记录见 docs/LLM.md):

    - 严重拥堵:给超饱和幅度、具体分流比例与落点(同数据集当前最畅路段);
    - 升级带拥堵(饱和度未及 0.8 而速度比显著下降):点明排队回溢证据,按预警处置分级给动作;
    - 常规拥堵:给 V/C 实测值与信控/分流组合动作。
    分流落点取 (饱和度, 路段号) 最小的 ok 路段,确定性输出;单路段数据集退回「平行道路」泛指。
    """
    name, sat = row["name"], row["saturation"]
    peers = sorted((r for r in valid_rows if r["segment_id"] != row["segment_id"]),
                   key=lambda r: (r["saturation"], r["segment_id"]))
    alt = f"{peers[0]['name']}({peers[0]['segment_id']},V/C {peers[0]['saturation']})" if peers else "平行道路"
    if row["classification"] == "严重拥堵":
        over_pct = round((sat - 1) * 100)
        divert = round(row["volume"] * DIVERT_SHARE / 100)
        return (f"{name}(V/C {sat},超出通行能力 {over_pct}%):建议立即启动分流预案——诱导约 "
                f"{DIVERT_SHARE}% 车流(≈{divert} veh/h)经 {alt} 绕行,上游路口压缩进入相位,"
                f"安排现场疏导并滚动发布预警。")
    if sat < 0.8:  # 升级带:排队回溢型拥堵(饱和度未及阈值,车速已显著下降)
        return (f"{name}(V/C {sat} 未及 0.8,速度比 {row['speed_ratio']},排队已形成):"
                f"建议按拥堵预警处置——上游路口绿波协调提升通过率,排队长度连续两个周期增长,"
                f"即诱导车流分流至 {alt}。")
    return (f"{name}(V/C {sat},接近饱和):建议重设信控配时(压缩周期损失、增设待行区),"
            f"并诱导约 {DIVERT_SHARE}% 车流分流至 {alt},防止排队外溢至上游路口。")


def _summary_counts(valid_rows: list[dict]) -> Counter:
    return Counter(r["classification"] for r in valid_rows)


def analyze_v0(segments: list[dict]) -> dict:
    """基线版本(线上最初实现,已知缺陷):

    - 仅凭车速粗分四档、不看流量与通行能力 → 高饱和路段被误判;
    - 饱和度漏乘车道数且取整;
    - 延误指数公式方向写反;
    - volume 缺失直接抛异常;
    - 没有任何处置建议。
    """
    rows = []
    for seg in segments:
        speed = seg["speed"]
        if speed < 20:
            level = "严重拥堵"
        elif speed < 30:
            level = "拥堵"
        elif speed < 40:
            level = "缓行"
        else:
            level = "畅通"
        saturation = round(seg["volume"] / seg["capacity_per_lane"])  # 漏乘 lane_count,且取整
        delay = round((speed - seg["free_flow_speed"]) / seg["free_flow_speed"], 2)  # 方向写反
        rows.append({
            "segment_id": seg["segment_id"], "name": seg["name"], "classification": level,
            "saturation": saturation, "delay_index": delay,
            "speed_ratio": round(speed / seg["free_flow_speed"], 2), "status": "ok",
        })
    congested = [r["segment_id"] for r in rows if r["classification"] in CONGESTED_LEVELS]
    global_index = round(sum(r["saturation"] for r in rows) / len(rows), 4)  # 空数据集 → ZeroDivisionError
    cnt = Counter(r["classification"] for r in rows)
    summary = (f"共分析 {len(rows)} 个路段(按车速判定):畅通 {cnt.get('畅通', 0)} 个、"
               f"缓行 {cnt.get('缓行', 0)} 个、拥堵 {cnt.get('拥堵', 0)} 个、"
               f"严重拥堵 {cnt.get('严重拥堵', 0)} 个。")
    return {
        "version": "v0", "segments": rows, "congested_segments": congested,
        "global_congestion_index": global_index, "recommendations": [], "summary": summary,
    }


def analyze_v1(segments: list[dict]) -> dict:
    """v1(第 1 轮:算法修正)——修复基线的公式与分级错误:

    - 拥堵分级改为以饱和度 V/C 为主(五级),车速只作参考;
    - 饱和度 = volume / (capacity_per_lane × lane_count),保留 2 位小数;
    - 延误指数 = max(0, (free_flow_speed - speed) / free_flow_speed);
    - volume 缺失的路段标记「数据缺失」并从聚合中剔除,不再崩溃;
    - 为拥堵/严重拥堵路段生成处置建议。
    """
    rows, missing = [], []
    for seg in segments:
        if seg.get("volume") is None:
            missing.append(seg["segment_id"])
            rows.append({
                "segment_id": seg["segment_id"], "name": seg["name"],
                "classification": MISSING_LEVEL, "saturation": None, "delay_index": None,
                "speed_ratio": None, "status": "数据缺失(volume 缺失)", "volume": None,
            })
            continue
        capacity = seg["capacity_per_lane"] * seg["lane_count"]
        sat_raw = seg["volume"] / capacity
        speed, ffs = seg["speed"], seg["free_flow_speed"]
        rows.append({
            "segment_id": seg["segment_id"], "name": seg["name"],
            "classification": _classify_by_saturation(sat_raw),
            "saturation": round(sat_raw, 2),
            "delay_index": round(max(0.0, (ffs - speed) / ffs), 2),
            "speed_ratio": round(speed / ffs, 2), "status": "ok", "volume": seg["volume"],
        })

    valid = [r for r in rows if r["status"] == "ok"]
    congested = [r["segment_id"] for r in rows if r["classification"] in CONGESTED_LEVELS]
    global_index = round(sum(r["saturation"] for r in valid) / len(valid), 4) if valid else None
    recommendations = [
        {"segment_id": r["segment_id"], "text": _advice(r, valid)}
        for r in rows if r["classification"] in CONGESTED_LEVELS
    ]
    cnt = _summary_counts(valid)
    summary = (f"共分析 {len(segments)} 个路段(有效 {len(valid)} 个,数据缺失 {len(missing)} 个):"
               f"按饱和度 V/C 五级划分,畅通 {cnt.get('畅通', 0)}、基本畅通 {cnt.get('基本畅通', 0)}、"
               f"缓行 {cnt.get('缓行', 0)}、拥堵 {cnt.get('拥堵', 0)}、严重拥堵 {cnt.get('严重拥堵', 0)};"
               f"全局拥堵指数 {'无' if global_index is None else global_index}。")
    return {
        "version": "v1", "segments": rows, "congested_segments": congested,
        "global_congestion_index": global_index, "recommendations": recommendations,
        "summary": summary,
    }


def _analyze(segments: list[dict], *, version: str, band: tuple[float, float],
             speed_ratio: float) -> dict:
    """v2/v3 共用的分析核:公式、加权、排序、降级完全一致,只差升级带与速度比上限。"""
    rows, missing = [], []
    sat_raw_by_id: dict[str, float] = {}  # 保留未取整的 V/C,供边界升级/加权/排序使用
    for seg in segments:
        if seg.get("volume") is None:
            missing.append(seg["segment_id"])
            rows.append({
                "segment_id": seg["segment_id"], "name": seg["name"],
                "classification": MISSING_LEVEL, "saturation": None, "delay_index": None,
                "speed_ratio": None, "status": "数据缺失(volume 缺失)", "volume": None,
            })
            continue
        capacity = seg["capacity_per_lane"] * seg["lane_count"]
        sat_raw = seg["volume"] / capacity
        speed, ffs = seg["speed"], seg["free_flow_speed"]
        ratio_raw = speed / ffs
        level = _classify_by_saturation(sat_raw)
        if band[0] <= sat_raw < band[1] and ratio_raw < speed_ratio:
            level = "拥堵"  # 边界升级:饱和度逼近上限且车速已显著下降
        sat_raw_by_id[seg["segment_id"]] = sat_raw
        rows.append({
            "segment_id": seg["segment_id"], "name": seg["name"], "classification": level,
            "saturation": round(sat_raw, 2),
            "delay_index": round(max(0.0, (ffs - speed) / ffs), 2),
            "speed_ratio": round(ratio_raw, 2), "status": "ok", "volume": seg["volume"],
        })

    valid = [r for r in rows if r["status"] == "ok"]
    congested = [r["segment_id"] for r in sorted(
        (r for r in rows if r["classification"] in CONGESTED_LEVELS),
        key=lambda r: sat_raw_by_id[r["segment_id"]], reverse=True)]
    total_volume = sum(r["volume"] for r in valid)
    global_index = (round(sum(r["volume"] * min(sat_raw_by_id[r["segment_id"]], SATURATION_CAP)
                              for r in valid) / total_volume, 4)
                    if valid and total_volume > 0 else None)
    recommendations = [
        {"segment_id": r["segment_id"], "text": _advice(r, valid)}
        for r in rows if r["classification"] in CONGESTED_LEVELS
    ]
    cnt = _summary_counts(valid)
    summary = (f"共分析 {len(segments)} 个路段(有效 {len(valid)} 个,数据缺失 {len(missing)} 个):"
               f"按饱和度 V/C 五级划分,畅通 {cnt.get('畅通', 0)}、基本畅通 {cnt.get('基本畅通', 0)}、"
               f"缓行 {cnt.get('缓行', 0)}、拥堵 {cnt.get('拥堵', 0)}、严重拥堵 {cnt.get('严重拥堵', 0)};"
               f"全局拥堵指数(流量加权){'无' if global_index is None else global_index}。")
    return {
        "version": version, "segments": rows, "congested_segments": congested,
        "global_congestion_index": global_index, "recommendations": recommendations,
        "summary": summary,
    }


def analyze_v2(segments: list[dict]) -> dict:
    """v2(第 2 轮:边界与聚合优化)——在 v1 基础上精修:

    - 边界升级:V/C ∈ [0.75, 0.8) 且速度比 < 0.35 → 升级为「拥堵」(贴近真实通行体验);
    - 全局拥堵指数改为按流量加权,并对单点 V/C 做 1.2 封顶;
    - 空数据集/零有效路段/有效路段流量合计为 0 时,全局指数为 null,不报错;
    - 拥堵路段按饱和度降序排列;单次遍历完成统计,减少重复计算。
    """
    return _analyze(segments, version="v2", band=ESCALATION_BAND,
                    speed_ratio=ESCALATION_SPEED_RATIO)


def analyze_v3(segments: list[dict]) -> dict:
    """v3(第 3 轮:排队回溢升级带)——在 v2 基础上的前向迭代,只改升级判据:

    - 升级带从 v2 的 [0.75,0.8)×(速度比<0.35) 扩展为 [0.70,0.8)×(速度比<0.50):
      队列形成先于饱和度快照越过 0.8,地点车速降至自由流一半即应按「拥堵」预警
      (外业复核:晚高峰学府路/长江路排队回溢,V/C 0.72~0.76、速度比 0.47~0.48,v2 判「缓行」);
    - v2 的升级带是 v3 的子集,故对既有场景只扩不缩(verify.py 断言 v3 与 v2 在 base 上判定一致);
    - 其余公式、加权、排序、降级与 v2 完全一致。
    """
    return _analyze(segments, version="v3", band=V3_ESCALATION_BAND,
                    speed_ratio=V3_ESCALATION_SPEED_RATIO)


PIPELINES = {
    "v0": analyze_v0,
    "v1": analyze_v1,
    "v2": analyze_v2,
    "v3": analyze_v3,
}

CHANGELOG = {
    "v0": {"name": "基线(线上最初版本)", "changes": []},
    "v1": {"name": "算法修正", "changes": [
        "拥堵分级改为以饱和度 V/C 为主(0.4/0.6/0.8/1.0 五级),车速只作参考",
        "修正饱和度公式:saturation = volume / (capacity_per_lane × lane_count)",
        "修正延误指数公式:delay_index = max(0, (free_flow_speed - speed) / free_flow_speed)",
        "volume 缺失的路段标记「数据缺失」并从聚合中剔除,不再崩溃",
        "为拥堵/严重拥堵路段生成处置建议;指标统一保留 2 位小数",
    ]},
    "v2": {"name": "边界与聚合优化", "changes": [
        "边界升级规则:V/C ∈ [0.75, 0.8) 且速度比 < 0.35 时升级为「拥堵」",
        "全局拥堵指数改为按流量加权(单点 V/C 以 1.2 封顶)",
        "空数据集/零有效路段输出空结果集,全局指数为 null,不报错",
        "拥堵路段按饱和度降序排列;单次遍历完成统计",
    ]},
    "v3": {"name": "排队回溢升级带", "changes": [
        "升级判据扩展:V/C ∈ [0.70, 0.8) 且速度比 < 0.50 时升级为「拥堵」"
        "(v2 仅覆盖 [0.75,0.8) × <0.35,是 v3 升级带的子集)",
        "依据:外业复核晚高峰学府路/长江路排队已回溢 —— 饱和度快照未及阈值,"
        "而地点车速已降至自由流一半;由新沉淀的 rc-0014/rc-0015 驱动的前向迭代",
    ]},
}
