"""LLM 工作流:把 LLM 接进「沉淀 case」与「定位失败」两个薄弱环节。

编排原则(详见 docs/LLM.md 的 Tool & Workflow / Multi-Agent / Human-in-the-loop):
- 工作流优先:LLM 是确定性编排里的「步骤」,不是自由 Agent —— 每步输入输出都有
  Schema 校验,失败可降级、可重跑;
- LLM 永远不直接写评测资产:草稿必须经人工确认才成为 replaycase,
  诊断结论只是建议,不自动改动任何管线或用例;
- 输出可校验、可追溯:模型/用途/理由随草稿与诊断结果一起落盘。
"""

from __future__ import annotations

import json
import math
from datetime import datetime

from harness import storage
from harness.models import VALID_LEVELS
from harness.runner import ReplayRunner
from pipeline.versions import PIPELINES

from llm import store
from llm.runtime import MAX_PROMPT_CHARS, LLMError, get_runtime

DRAFT_SYSTEM = (
    "你是交通分析评测系统的坏例沉淀助手。根据用户对某路段分析结果的反馈,起草一条可重放的评测用例。\n"
    "只输出 JSON:{\"title\": 不超过40字的坏例标题, \"label\": 2~6字失败标签"
    "(如 阈值错误/指标计算错误/健壮性/结论缺失/边界处理/雨天场景),"
    " \"expected_level\": 「畅通/基本畅通/缓行/拥堵/严重拥堵/数据缺失」之一,"
    " \"expected_saturation\": 数字或 null, \"rationale\": 不超过60字的起草理由}"
)
ANALYZE_SYSTEM = (
    "你是交通分析管线的诊断专家(分析者角色)。输入是某版本在评测集上的失败案例清单。"
    "按失败标签归组,给出每组的根因分析与可执行的迭代建议。"
    "只输出 JSON:{\"items\": [{\"label\": 标签, \"root_cause\": 根因, "
    "\"suggestions\": [建议1, 建议2], \"affected_cases\": [case_id]}]}"
)
REVIEW_SYSTEM = (
    "你是评审者(第二智能体)。复核分析者的诊断:剔除不成立的结论、合并重复项、"
    "补充最大的一个风险提示。只输出 JSON:{\"items\": [与分析者相同的结构], "
    "\"reviewer_notes\": 不超过100字的复核意见}"
)


def _text(value) -> str:
    """LLM 输出字段取值:非 str 一律当空串(避免 null/数字变成 "None"/"123")。"""
    return value if isinstance(value, str) else ""


def _str_list(value) -> list[str]:
    """字符串列表归一:非 list 当空列表,元素非 str 当空串。"""
    if not isinstance(value, list):
        return []
    return [_text(item) for item in value]


def _parse_saturation(value) -> float | None:
    """饱和度治理:只接受 int/float(排除 bool)与可转 float 的数字字符串。"""
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        if isinstance(value, str):
            value = float(value)
        if not math.isfinite(value):
            return None
        sat = round(float(value), 4)
        if not 0 <= sat <= 3:
            return None
        return sat
    except (TypeError, ValueError, OverflowError):
        return None


def _budgeted_section(prefix: str, section: str, records: list,
                      *, wrap_items: bool) -> tuple[str, int]:
    """按整条记录组装带段界的 prompt;返回 (prompt, 实际放入条数)。

    只放能完整放下的前 K 条;发生截断时在 JSON 之后先写闭合行再写截断标记,
    记录非空却一条都放不下(K=0)时抛 LLMError,绝不发空清单。
    """
    total = len(records)
    header = f"{prefix}[{section}]\n"

    def render(k: int) -> str:
        payload = {"items": records[:k]} if wrap_items else records[:k]
        body = json_dumps(payload)
        if k < total:
            return (f"{header}{body}\n[-{section}]\n"
                    f"[截断] 仅列出前 {k}/{total} 条")
        return f"{header}{body}"

    if total == 0:
        return render(0), 0
    # 线性预算:每条只序列化一次,用前缀长度 O(1) 估算任意前 k 条的长度,
    # 再单次渲染命中项;避免旧实现从 total 逐条递减重序列化的 O(N²) 开销
    item_lens = [len(json_dumps(record)) for record in records]
    prefix = [0] * (total + 1)
    for i, length in enumerate(item_lens, 1):
        prefix[i] = prefix[i - 1] + length

    def prompt_length(k: int) -> int:
        if wrap_items:
            body_len = 13 + prefix[k] + 2 * (k - 1) if k else 13
        else:
            body_len = 2 + prefix[k] + 2 * (k - 1) if k else 2
        suffix_len = (len(f"\n[-{section}]\n[截断] 仅列出前 {k}/{total} 条")
                      if k < total else 0)
        return len(header) + body_len + suffix_len

    for k in range(total, 0, -1):
        if prompt_length(k) <= MAX_PROMPT_CHARS:
            prompt = render(k)
            if k < total:
                print(f"[llm] {section}过长,仅列出前 {k}/{total} 条"
                      f"(提示词预算 {MAX_PROMPT_CHARS} 字符)")
            return prompt, k
    print(f"[llm] {section}过长,仅列出前 0/{total} 条"
          f"(提示词预算 {MAX_PROMPT_CHARS} 字符)")
    raise LLMError(f"{section}单条记录超出提示词预算 {MAX_PROMPT_CHARS} 字符,无法诊断")


def _normalize_items(raw_items: list, failures: list[dict],
                     real_ids: set[str]) -> list[dict]:
    """诊断条目治理:跳过非 dict/缺 label,非 str 当空串,受影响 case 与真实失败集求交。"""
    items = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        label_raw = _text(item.get("label"))
        if not label_raw:
            continue
        affected = []
        raw_affected = item.get("affected_cases")
        if isinstance(raw_affected, list):
            affected = [cid for cid in raw_affected
                        if isinstance(cid, str) and cid in real_ids]
        items.append({
            "label": label_raw[:20],
            "root_cause": _text(item.get("root_cause"))[:300],
            "suggestions": [s[:200] for s in _str_list(item.get("suggestions"))][:5],
            "affected_cases": affected or sorted(
                f["case_id"] for f in failures if f["label"] == label_raw),
        })
    return items


def draft_replaycase(complaint: str, dataset_name: str, segment_id: str | None = None) -> dict:
    """坏例沉淀助手:反馈原文 → 结构化 replaycase 草稿(pending,待人工确认)。"""
    complaint = str(complaint).strip()
    if not (5 <= len(complaint) <= 500):
        raise ValueError("反馈原文长度需在 5~500 字符之间")
    segments = storage.load_dataset(dataset_name)  # 非法名/不存在 → ValueError/FileNotFoundError
    by_id = {s["segment_id"]: s for s in segments}
    if segment_id is not None and segment_id not in by_id:
        raise ValueError(f"路段 {segment_id!r} 不在数据集中")

    out = PIPELINES["v2"](segments)  # 用当前最佳版本做参照判定
    judged = [f"{r['segment_id']} {r['name']}: {r['classification']}, "
              f"饱和度 {r['saturation'] if r['saturation'] is not None else '-'}"
              for r in out["segments"]]
    if segment_id is None:
        congested = out["congested_segments"]
        segment_id = congested[0] if congested else (segments[0]["segment_id"] if segments else None)

    seg_lines = "\n".join(f"{s['segment_id']} {s['name']} volume={s.get('volume')} "
                          f"speed={s.get('speed')}" for s in segments)
    user = (f"[用户反馈原文]\n{complaint}\n[-用户反馈原文]\n"
            f"[数据集]\n{dataset_name}\n[候选路段]\n{seg_lines}\n"
            f"[v2 当前判定]\n" + "\n".join(judged))

    runtime = get_runtime()
    data = runtime.complete_json(purpose="draft", system=DRAFT_SYSTEM, user=user)
    if not isinstance(data, dict):
        raise LLMError("LLM 草稿输出不是 JSON 对象")

    title = _text(data.get("title")).strip()[:80]
    label = _text(data.get("label")).strip()[:20] or "未分类"
    level = _text(data.get("expected_level")).strip()
    if not title:
        raise ValueError("LLM 草稿缺少标题,请重试或手动沉淀")
    if level not in VALID_LEVELS:  # 治理:模型输出必须过校验,非法值不落盘
        raise ValueError(f"LLM 输出的期望等级非法:{level!r}(必须是 {'/'.join(VALID_LEVELS)})")
    sat = _parse_saturation(data.get("expected_saturation"))

    draft_fields = {
        "status": "pending",
        "complaint": complaint,
        "dataset_name": dataset_name,
        "segment_id": segment_id,
        "title": title,
        "label": label,
        "expected_level": level,
        "expected_saturation": sat,
        "rationale": _text(data.get("rationale"))[:200],
        "llm": {"model": runtime.model, "kind": runtime.kind, "purpose": "draft"},
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "confirmed_case_id": None,
    }
    return store.create_draft(draft_fields)  # 取号 + 落盘在同一把锁内


def diagnose_failures(version: str = "v2", evalset_name: str = "evalset_v1") -> dict:
    """失败诊断(双角色):分析者按标签归因 → 评审者复核收敛,输出迭代建议。"""
    if version not in PIPELINES:
        raise ValueError(f"未知版本 {version!r}")
    evalset = storage.load_evalset(evalset_name)
    cases = storage.load_evalset_cases(evalset_name)
    if not cases:
        raise ValueError(f"评测集 {evalset_name} 为空")
    er = ReplayRunner().run_evalset(version, PIPELINES[version], evalset, cases)

    failures = []
    for r in er.results:
        if r.passed:
            continue
        detail = ";".join(c.detail for c in r.checks if not c.passed) or (r.error or "未通过")
        failures.append({"case_id": r.case_id, "label": r.label,
                         "title": r.title, "detail": detail[:200]})
    meta = {"version": version, "evalset_id": er.evalset_id, "accuracy": er.accuracy,
            "total": er.total, "passed": er.passed_count,
            "failure_count": len(failures), "model": get_runtime().model}
    if not failures:
        return {"items": [], "reviewer_notes": "全部案例通过,无需诊断。", "meta": meta}

    runtime = get_runtime()
    analyze_user, _ = _budgeted_section(
        f"[得分] {er.passed_count}/{er.total}\n", "失败清单", failures, wrap_items=False)
    analyzed = runtime.complete_json(purpose="diagnose-analyze",
                                     system=ANALYZE_SYSTEM, user=analyze_user)
    if not isinstance(analyzed, dict):
        raise LLMError("LLM 分析输出不是 JSON 对象")
    if "items" in analyzed:
        analyzed_items = analyzed["items"]
        if not isinstance(analyzed_items, list):
            raise LLMError("LLM 分析输出的 items 必须是 JSON 数组")
    else:
        analyzed_items = []

    review_user, sent_k = _budgeted_section("", "分析结果", analyzed_items, wrap_items=True)
    review = runtime.complete_json(purpose="diagnose-review", system=REVIEW_SYSTEM,
                                   user=review_user)
    if not isinstance(review, dict):
        raise LLMError("LLM 评审输出不是 JSON 对象")
    if "items" in review:
        review_items = review["items"]
        if not isinstance(review_items, list):
            raise LLMError("LLM 评审输出的 items 必须是 JSON 数组")
        unreviewed_items = analyzed_items[sent_k:]
    else:
        review_items = analyzed_items
        unreviewed_items = []

    real_ids = {f["case_id"] for f in failures}
    items = (_normalize_items(review_items, failures, real_ids)
             + _normalize_items(unreviewed_items, failures, real_ids))
    return {"items": items, "reviewer_notes": _text(review.get("reviewer_notes"))[:300],
            "meta": meta}


def json_dumps(obj) -> str:
    return json.dumps(obj, ensure_ascii=False)
