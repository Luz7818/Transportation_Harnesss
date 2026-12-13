"""重放引擎(runner):批量把 replaycase 喂给指定版本的管线,并调用 judge 判分、汇总成 EvalResult。"""

from __future__ import annotations

import time
from datetime import datetime

from harness import storage
from harness.judge import CompositeJudge, case_score
from harness.models import CaseResult, CheckResult, CheckSpec, EvalResult, ReplayCase


class ReplayRunner:
    def __init__(self, judge=None):
        self.judge = judge or CompositeJudge()

    def run_case(self, version_key: str, analyze, case: ReplayCase) -> CaseResult:
        t0 = time.perf_counter()
        output, error = None, None
        try:
            segments = storage.load_dataset(case.dataset_name)
        except OSError:  # 文件不存在/不可读(FileNotFoundError、PermissionError 等整族):消息带服务器绝对路径,不进报告
            error = f"数据集不存在或不可读: {case.dataset_name}"
        except Exception as exc:  # 数据集内容有问题(非法名/JSON 半截/非 UTF-8/缺 segments 键…),这几种消息不带路径:
            error = f"{type(exc).__name__}: {exc}"  # 照「类型: 消息」记进报告;一条坏 case 不许打断整轮评测
        else:
            try:
                output = analyze(segments)
            except Exception as exc:  # 崩溃本身就是被测行为之一(健壮性类 badcase)
                error = f"{type(exc).__name__}: {exc}"
        check_results = [self._judge_one(case.case_id, spec, output, error) for spec in case.checks]
        passed, score = case_score(case, check_results)
        return CaseResult(
            case_id=case.case_id, title=case.title, label=case.label, version=version_key,
            passed=passed, score=score, checks=check_results, error=error,
            duration_ms=round((time.perf_counter() - t0) * 1000, 2),
        )

    def _judge_one(self, case_id: str, spec: CheckSpec, output: dict | None,
                   error: str | None) -> CheckResult:
        """单条检查判分:判分器自身抛异常(如手写 case 的 expected/tol 类型笔误)时,
        转成该检查的失败结果 —— 一条坏规则不许中断整轮评测。"""
        try:
            return self.judge.judge_one(spec, output, error)
        except Exception as exc:  # 降级必须可见:原因写进检查明细,同时落一行服务端日志
            print(f"[harness] 判分器异常,该检查判失败:{case_id} {spec.type} "
                  f"{type(exc).__name__}: {exc}")
            rule = (f"类型={spec.type} 路段={spec.segment} 字段={spec.field} "
                    f"期望={spec.expected} 容差={spec.tol}")
            return CheckResult(spec.type, spec.segment or spec.field or "-", spec.expected, None, False,
                               f"判分器异常({type(exc).__name__}: {exc});规则:{rule}")

    def run_evalset(self, version_key: str, analyze, evalset: dict, cases: list[ReplayCase]) -> EvalResult:
        t0 = time.perf_counter()
        results = [self.run_case(version_key, analyze, c) for c in cases]
        passed_count = sum(1 for r in results if r.passed)
        label_stats: dict[str, dict[str, int]] = {}
        for r in results:
            st = label_stats.setdefault(r.label, {"passed": 0, "total": 0})
            st["total"] += 1
            st["passed"] += int(r.passed)
        return EvalResult(
            version=version_key, evalset_id=evalset["evalset_id"],
            timestamp=datetime.now().isoformat(timespec="seconds"),
            total=len(results), passed_count=passed_count,
            accuracy=round(passed_count / len(results), 4) if results else 0.0,
            label_stats=label_stats, results=results,
            duration_ms=round((time.perf_counter() - t0) * 1000, 2),
        )
