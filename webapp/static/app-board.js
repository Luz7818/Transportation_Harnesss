/* Transportation Harness · 看板应用脚本(board · 评测主线)
   无构建拆分(TH-04 第二批):经典脚本共享全局作用域,加载顺序 app-core -> app-board -> app-manage。
   本文件职责:评测看板/版本对比/分析提交/进化回放/报告详情与快捷对比渲染/全局快捷键 */
"use strict";
/* ============ 评测看板 ============ */
let evalsetOptions = [];
let currentEvalset = "evalset_v1";
let currentBaseline = "v0";
let dashMode = "overview";       // overview = 总览工作区,report = 选中报告详情
let selectedReportId = null;
let dashReportFilter = "全部";
let reportSeq = 0;               // 详情请求序号:防快速连点导致乱序覆盖

const verBadge = v => `b${parseInt(String(v).replace(/\D/g, ""), 10) % 4 || 0}`;

/* ============ 同评测集数据与基线差值(结论/KPI/版本卡/任务区/对比/分析/报告详情共用) ============ */
/* list_reports 返回顺序是版本号降序+同版本时间降序(文件名排序),不是全局时间序:
   需要「最新/上一份」的地方一律显式按 timestamp(并列用 report_id)倒序。 */
function sortReportsNewest(reports) {
  return [...(reports || [])].sort((a, b) => {
    const ta = String((a && a.timestamp) || ""), tb = String((b && b.timestamp) || "");
    if (ta !== tb) return tb.localeCompare(ta);
    return String((b && b.report_id) || "").localeCompare(String((a && a.report_id) || ""));
  });
}
function sortEvolutionsNewest(evolutions) {
  return [...(evolutions || [])].sort((a, b) => {
    const ta = String((a && a.timestamp) || ""), tb = String((b && b.timestamp) || "");
    if (ta !== tb) return tb.localeCompare(ta);
    return String((b && b.evolution_id) || "").localeCompare(String((a && a.evolution_id) || ""));
  });
}
function sameEvalsetReports(reports, evalset) {
  return sortReportsNewest((reports || []).filter(r => r && (r.evalset_id || "") === (evalset || "")));
}
function sameEvalsetEvolutions(evolutions, evalset) {
  return sortEvolutionsNewest((evolutions || []).filter(e => e && (e.evalset_id || "") === (evalset || "")));
}
/* 同一评测集内的基线报告(排除目标自身):
   - 先取 version === baselineVersion 的最新报告(按 timestamp + report_id);
   - 否则取同评测集内时间上早于目标、不同 report_id 且不同 version 的上一份(禁止同版本自比);
   - 都没有返回 null,由调用方给明确降级句。 */
function findBaselineReport(target, reports, baselineVersion) {
  if (!target) return null;
  if (baselineVersion && target.version === baselineVersion) return null;  // 目标本身就是当前基线:禁止自比,也不回退旧版本冒充基线
  const set = target.evalset_id || "";
  const pool = sortReportsNewest((reports || []).filter(r =>
    r && r.report_id && r.report_id !== target.report_id && (r.evalset_id || "") === set));
  if (!pool.length) return null;
  if (baselineVersion) {
    const preferred = pool.find(r => r.version === baselineVersion && r.version !== target.version);
    if (preferred) return preferred;
  }
  const targetTs = String(target.timestamp || "");
  return pool.find(r => r.version !== target.version && String(r.timestamp || "") <= targetTs) || null;
}
/* 同评测集基线差值(报告详情 / 对比页 / 分析页共用):无基线返回 null */
function baselineDiffFor(target, reports, baselineVersion) {
  const base = findBaselineReport(target, reports, baselineVersion);
  if (!base) return null;
  return { base, deltaPt: (Number(target.accuracy) - Number(base.accuracy)) * 100 };
}
/* 基线差值文案:命中所选基线版本才称「较基线」,回退到其它版本时称「较上一份报告」 */
function diffBaseLabel(baseVersion, baselineVersion) {
  const base = String(baseVersion ?? "");
  return base === String(baselineVersion ?? "") ? `较基线 ${base}` : `较上一份报告 ${base}`;
}
function fmtDeltaPt(delta) {
  return `${delta >= 0 ? "+" : ""}${delta.toFixed(1)}pt`;
}

/* ============ 四站闭环状态机(纯函数:不读 DOM / 不读全局 currentEvalset) ============ */
/**
 * 四站闭环:badcase 反馈 → 评测集 → 验证 → 归档。
 * 入参 model:
 *   - caseCount:    Case 库总数
 *   - evalset:      { evalset_id, case_count } | null(当前评测集)
 *   - evolutions:   当前评测集(same evalset_id)的进化记录数组
 *   - reports:      当前评测集(same evalset_id)的归档报告数组
 * 站点状态:done(绿) / blocked(红) / current(黄,进行中) / todo(灰);
 *   每站返回 { id, ico, title, sub, tab, state, lamp, status, current, ariaLabel }。
 * 边界与优先级(写死):
 *   - 无 evolution、evolution 缺 baseline/best/rounds(非数组)、accuracy 非数值:验证站按 todo 处理,不抛错;
 *   - 验证站优先级:best.accuracy === 1 或 (reg === 0 && delta > 0) → done;
 *                   reg > 0 或 delta <= 0 → blocked;
 *                   reg = sum(rounds[].regressed.length),delta = (best.accuracy - baseline.accuracy) * 100;
 *   - 仅当所有前序站均为 done 时,才把首个 todo 提升为 current(黄);前序有 blocked/todo/current 时后续不提升;
 *   - 全部 done 时不设 current / aria-current。
 * 前两站(tab 非空)由调用方渲染为原生 button.station.click,后两站渲染为 role="group";
 *   aria-label / ariaLabel 统一为「站名 · 状态」,不只靠颜色传达状态。
 */
function loopStationsModel(model) {
  const m = model || {};
  const caseCount = Number(m.caseCount) || 0;
  const evalset = m.evalset || null;
  const evals = Array.isArray(m.evolutions) ? m.evolutions : [];
  const reps = Array.isArray(m.reports) ? m.reports : [];
  const validEvo = evals.find(e => e && e.baseline && e.best && Array.isArray(e.rounds)
    && Number.isFinite(Number(e.baseline.accuracy)) && Number.isFinite(Number(e.best.accuracy)));
  let verifyState = "todo";
  let verifySub = "重放全部 case 并判分";
  if (validEvo) {
    const reg = validEvo.rounds.reduce((s, r) => s + ((r && Array.isArray(r.regressed)) ? r.regressed.length : 0), 0);
    const delta = (Number(validEvo.best.accuracy) - Number(validEvo.baseline.accuracy)) * 100;
    if (Number(validEvo.best.accuracy) === 1 || (reg === 0 && delta > 0)) verifyState = "done";
    else if (reg > 0 || delta <= 0) verifyState = "blocked";
    else verifyState = "todo";
    verifySub = `较基线 ${fmtDeltaPt(delta)} · ${reg} 项回归`;
  }
  const setCount = evalset ? (Number(evalset.case_count) || 0) : 0;
  const base = [
    { id: "badcase", ico: "inbox", title: "badcase 反馈",
      sub: caseCount > 0 ? `Case 库 ${caseCount} 条 · 线上反馈` : "线上反馈待沉淀",
      tab: "cases", state: caseCount > 0 ? "done" : "todo" },
    { id: "evalset", ico: "database", title: "评测集",
      sub: evalset ? `${evalset.evalset_id} · ${setCount} 条清单` : "尚未建立评测集清单",
      tab: "cases", state: evalset && setCount > 0 ? "done" : "todo" },
    { id: "verify", ico: "flask", title: "验证", sub: verifySub,
      tab: "", state: verifyState },
    { id: "archive", ico: "shield", title: "归档",
      sub: reps.length ? `${reps.length} 份归档报告` : "提升且无回归才归档",
      tab: "", state: reps.length > 0 ? "done" : "todo" },
  ];
  // current 提升:只有前序全部 done 才把首个 todo 提为 current;blocked 保持不变
  let allPrevDone = true;
  for (const st of base) {
    if (allPrevDone && st.state === "todo") { st.state = "current"; break; }
    if (st.state !== "done") allPrevDone = false;
  }
  const lampMap = { done: "g", blocked: "r", current: "a", todo: "off" };
  const statusMap = { done: "已完成", blocked: "需复核", current: "进行中", todo: "未开始" };
  return base.map(st => ({
    ...st,
    lamp: lampMap[st.state],
    status: statusMap[st.state],
    current: st.state === "current",
    ariaLabel: `${st.title} · ${statusMap[st.state]}`,
  }));
}

/* 版本卡片迷你趋势线:该版本历次评测得分轨迹(≥2 次才画,单点无线可言) */
function sparkline(hist) {
  if (!hist || hist.length < 2) return "";
  const W = 200, H = 30, pad = 3.5;
  const accs = hist.map(r => r.accuracy);
  const lo = Math.max(0, Math.min(...accs) - 0.06), hi = Math.min(1, Math.max(...accs) + 0.06);
  const rng = hi - lo || 1;
  const px = i => pad + i * (W - pad * 2) / (hist.length - 1);
  const py = a => H - pad - (a - lo) / rng * (H - pad * 2);
  const pts = hist.map((r, i) => `${px(i).toFixed(1)},${py(r.accuracy).toFixed(1)}`).join(" ");
  const color = VER_COLOR[hist[0].version] || "var(--t3)";
  return `<div class="spark" title="该版本最近 ${hist.length} 次评测得分轨迹">
    <svg viewBox="0 0 ${W} ${H}" aria-hidden="true">
      <polyline class="sp-line" points="${pts}" stroke="${color}" opacity=".85"/>
      ${hist.map((r, i) => `<circle class="sp-dot" cx="${px(i).toFixed(1)}" cy="${py(r.accuracy).toFixed(1)}" r="2.2" fill="${color}"/>`).join("")}
    </svg></div>`;
}

async function renderDashboard() {
  ++reportSeq;   // 看板重绘使旧报告详情请求失效
  closeSheet();  // 看板重渲染(如评测完成)时,避免弹层内容与数据脱节
  setConclusion("正在加载评测看板…", null);
  $("#tab-dashboard").innerHTML =
    `<div class="skeleton" style="height:96px"></div><div class="skeleton" style="height:190px"></div>
     <div class="skeleton" style="height:220px"></div><div class="skeleton" style="height:130px"></div>`;
  let versions, reports, evolutions, health, evalsets, activity;
  try {
    [versions, reports, evolutions, health, evalsets, activity] = await Promise.all([
      api("/api/versions"), api("/api/reports"), api("/api/evolutions"), api("/api/health"),
      api("/api/evalsets"), api("/api/activity?limit=10")]);
  } catch (e) {
    $("#tab-dashboard").innerHTML = `<div class="card">${emptyBox("alert", "加载失败", esc(e.message))}</div>`;
    setConclusion(`看板加载失败:${esc(e.message)}`, "重试", () => renderDashboard(), "请检查服务连接后重试");
    return;
  }
  evalsetOptions = evalsets || [];
  if (!evalsetOptions.some(e => e.evalset_id === currentEvalset)) currentEvalset = evalsetOptions[0]?.evalset_id || "evalset_v1";
  if (versions.length && !versions.some(v => v.version === currentBaseline)) currentBaseline = versions[0].version;
  window.__dashData = { versions, reports, evolutions, health, activity, evalsets: evalsetOptions };
  renderDashTaskPanel(reports);
  renderDashWorkspace();
}

/* ---- 任务区:评测报告列表(按当前评测集过滤 + 版本筛选 + 文本搜索),点选进工作区详情 ---- */
let dashSearch = "";
function renderDashTaskPanel(reports) {
  const setReports = sameEvalsetReports(reports, currentEvalset);
  const filters = ["全部", ...new Set(setReports.map(r => r.version))];
  if (!filters.includes(dashReportFilter)) dashReportFilter = "全部";
  $("#tp-head-slot").innerHTML = `
    <div class="tp-head"><b>${icon("layers", 14)} 评测报告</b>
      <span class="chip2 plain num">${setReports.length}</span>
      ${dashMode === "report" ? `<button class="btn sm secondary" onclick="dashOverview()">${icon("dashboard", 13)} 总览</button>` : ""}
      <button class="icon-btn" style="width:24px;height:24px;flex:none" onclick="setTaskCollapsed(true)" title="收起任务区" aria-label="收起任务区">‹</button></div>`;
  $("#tp-list").innerHTML = `
    <div class="tp-tools"><div class="chips">${filters.map(f =>
      `<button type="button" class="chip2 ${f === dashReportFilter ? "" : "plain"} click" onclick="setDashFilter('${esc(f)}')">${esc(f)}</button>`).join("")}</div></div>
    <div class="tp-search"><input id="dash-search" value="${esc(dashSearch)}" autocomplete="off"
      placeholder="搜索报告 ID / 版本…" oninput="setDashSearch(this.value)"></div>
    <div id="tp-items"></div>`;
  renderDashReportItems(setReports);
  $("#tp-foot").style.display = "";
  $("#tp-foot").textContent = `评测集 ${currentEvalset}:报告按版本 × 评测时间归档;点选任意报告,在工作区查看分标签通过率与逐 case 明细。`;
}
/* 搜索键入只重绘条目区,不重建输入框:焦点与输入法组合态不丢 */
function renderDashReportItems(reports) {
  const box = $("#tp-items");
  if (!box) return;
  const setReports = sameEvalsetReports(reports, currentEvalset);
  const kw = dashSearch.trim().toLowerCase();
  const shown = setReports.filter(r => (dashReportFilter === "全部" || r.version === dashReportFilter)
    && (!kw || r.report_id.toLowerCase().includes(kw) || r.version.toLowerCase().includes(kw)));
  box.innerHTML = shown.length ? shown.map(r => `
      <button type="button" class="tp-item ${selectedReportId === r.report_id ? "sel" : ""}" onclick="selectReport('${esc(r.report_id)}')">
        <span class="ti-top"><span class="ver-badge ${verBadge(r.version)}" style="font-size:10.5px;padding:1.5px 7px">${esc(r.version)}</span>
          <span class="ti-title num" title="${esc(r.report_id)}">${esc(r.report_id)}</span></span>
        <span class="ti-meta"><span class="num" style="font-weight:700;color:${r.accuracy === 1 ? "var(--ok)" : "var(--t1)"}">${pct(r.accuracy)}</span>
          <span class="num">${r.passed_count}/${r.total}</span><span style="opacity:.5">·</span><span class="num">${esc(fmtTs(r.timestamp))}</span></span>
      </button>`).join("")
    : `<div class="tp-empty">${kw ? `没有匹配「${esc(dashSearch.trim())}」的报告`
      : (setReports.length ? "该版本暂无报告<br>在总览页运行评测即可生成"
        : `当前评测集 ${esc(currentEvalset)} 暂无报告<br>在总览页运行评测即可生成`)}</div>`;
}
function setDashSearch(v) { dashSearch = v; renderDashReportItems((window.__dashData || {}).reports || []); }
function setDashFilter(f) { dashReportFilter = f; renderDashTaskPanel((window.__dashData || {}).reports || []); }
async function selectReport(id) {
  dashMode = "report"; selectedReportId = id;
  if (!window.__dashData) {
    try { window.__dashData = { reports: await api("/api/reports") }; }
    catch (e) {
      toast(e.message, true);
      setConclusion(`报告列表加载失败:${esc(e.message)}`, "重试", () => selectReport(id), "点击重试重新载入报告列表");
      return;
    }
  }
  renderDashTaskPanel(window.__dashData.reports);
  renderDashWorkspace();
}
function dashOverview() {
  ++reportSeq;   // 切回总览使在途报告详情请求失效
  dashMode = "overview"; selectedReportId = null;
  const reports = (window.__dashData || {}).reports;
  if (reports) renderDashTaskPanel(reports);
  renderDashWorkspace();
}

/* ---- 工作区分发:总览 / 报告详情 ---- */
function renderDashWorkspace() {
  const d = window.__dashData;
  if (!d) return;
  if (dashMode === "report" && selectedReportId) { renderReportWorkspace(selectedReportId); return; }
  renderDashOverview(d);
}
function dashboardWorkspaceActive() {
  const app = $("#app"), tab = $("#tab-dashboard");
  return !!tab && tab.classList.contains("active") && (!app || !app.classList.contains("hidden"));
}

async function renderReportWorkspace(reportId) {
  const seq = ++reportSeq;
  if (dashboardWorkspaceActive()) setConclusion("正在加载报告详情…", null);
  $("#tab-dashboard").innerHTML =
    `<div class="skeleton" style="height:130px"></div><div class="skeleton" style="height:260px"></div>`;
  let rep;
  try { rep = await api("/api/reports/" + encodeURIComponent(reportId)); }
  catch (e) {
    if (seq !== reportSeq || dashMode !== "report" || selectedReportId !== reportId) return;
    $("#tab-dashboard").innerHTML = `<div class="card">${emptyBox("alert", "报告加载失败", esc(e.message))}</div>`;
    if (dashboardWorkspaceActive()) {
      setConclusion(`报告 ${esc(reportId)} 加载失败:${esc(e.message)}`, "重试",
        () => renderReportWorkspace(reportId), "点击重试重新载入该报告");
    }
    return;
  }
  if (seq !== reportSeq || dashMode !== "report" || selectedReportId !== reportId) return;   // 已切换到别的报告/视图,丢弃本次结果
  rep = { ...rep, report_id: rep.report_id || reportId };   // 详情响应缺 report_id 时按路径补回
  const reports = (window.__dashData && window.__dashData.reports) || [];
  const diff = baselineDiffFor(rep, reports, currentBaseline);
  $("#tab-dashboard").innerHTML = `
    <div class="card">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <button class="btn sm secondary" onclick="dashOverview()">${icon("dashboard", 13)} 返回总览</button>
        <b style="flex:1;min-width:0;font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(rep.report_id)}</b>
      </div>
      <p class="desc" style="margin-top:6px">评测集 ${esc(rep.evalset_id || "—")} · 归档于 ${esc(fmtTs(rep.timestamp || ""))}</p>
      ${reportDetailHtml(rep, diff)}
    </div>`;
  if (dashboardWorkspaceActive()) {   // 只在看板工作区激活时写结论,不覆盖其它页签
    const main = diff
      ? `${esc(rep.version)} 在 ${esc(rep.evalset_id || currentEvalset)} 通过率 ${pct(rep.accuracy)},${esc(diffBaseLabel(diff.base.version, currentBaseline))} ${fmtDeltaPt(diff.deltaPt)},可在「版本对比」查看逐 case 回归差分`
      : `${esc(rep.version)} 在 ${esc(rep.evalset_id || currentEvalset)} 通过率 ${pct(rep.accuracy)},同评测集暂无基线报告可对比`;
    setConclusion(main, "返回总览", () => dashOverview(),
      `报告 ${esc(rep.report_id)} · 归档于 ${esc(fmtTs(rep.timestamp || ""))}`);
  }
}

function renderDashOverview(d) {
  if (evalsetOptions.length && !evalsetOptions.some(e => e.evalset_id === currentEvalset)) {
    currentEvalset = evalsetOptions[0].evalset_id;
  }
  const { versions, reports, evolutions, health, activity } = d;
  if (versions.length && !versions.some(v => v.version === currentBaseline)) currentBaseline = versions[0].version;
  const evalsetInfo = evalsetOptions.find(e => e.evalset_id === currentEvalset) || null;
  const sameSetReports = sameEvalsetReports(reports, currentEvalset);
  const sameSetEvolutions = sameEvalsetEvolutions(evolutions, currentEvalset);
  const latestRep = sameSetReports[0] || null;
  const lastEvo = sameSetEvolutions.find(e => e && e.baseline && e.best && Array.isArray(e.rounds)) || null;
  const setCaseCount = evalsetInfo ? Number(evalsetInfo.case_count) || 0
    : (lastEvo ? Number(lastEvo.total_cases) || 0 : Number(health.case_count) || 0);
  const evalsetSelect = `<select id="evalset-pick" style="width:100%" onchange="onEvalsetChange()">
    ${evalsetOptions.map(e => `<option value="${esc(e.evalset_id)}" ${e.evalset_id === currentEvalset ? "selected" : ""}>${esc(e.evalset_id)} · ${e.case_count} 条</option>`).join("")}
  </select>`;
  const baselineSelect = `<select id="baseline-pick" style="width:100%" onchange="onBaselineChange()">
    ${versions.map(v => `<option value="${esc(v.version)}" ${v.version === currentBaseline ? "selected" : ""}>${esc(v.version)} · ${esc(v.name)}</option>`).join("")}
  </select>`;

  /* --- 结论先行:一句带比较基线的中文结论 + 唯一主操作(KPI 下移为第二层),全部基于当前评测集过滤结果 --- */
  let conclMain, conclSub;
  if (lastEvo && lastEvo.baseline && lastEvo.best) {
    const deltaPt = (lastEvo.best.accuracy - lastEvo.baseline.accuracy) * 100;
    const regCount = (lastEvo.rounds || []).reduce((s, r) => s + ((r.regressed || []).length), 0);
    const verdict = regCount === 0 && deltaPt > 0 ? "可晋级" : (lastEvo.best.accuracy === 1 ? "已全部通过" : "需复核");
    conclMain = `${esc(lastEvo.best.version)} 较基线 ${esc(lastEvo.baseline.version)} 通过率 ${fmtDeltaPt(deltaPt)}、${regCount} 项回归,${verdict}`;
    conclSub = `评测集 ${esc(lastEvo.evalset_id || currentEvalset)} · 该次进化的基线 ${esc(lastEvo.baseline.version)} · ${esc(lastEvo.total_cases)} 条用例 · 最近进化 ${esc(fmtTs(lastEvo.timestamp))}`;
  } else if (latestRep) {
    const diff = baselineDiffFor(latestRep, sameSetReports, currentBaseline);
    if (diff) {
      conclMain = `${esc(latestRep.version)} ${esc(diffBaseLabel(diff.base.version, currentBaseline))} 通过率 ${fmtDeltaPt(diff.deltaPt)},${diff.deltaPt > 0 ? "可晋级" : "需复核"}`;
      conclSub = `评测集 ${esc(currentEvalset)} · 同评测集 ${sameSetReports.length} 份报告 · 可在「版本对比」查看逐 case 回归差分`;
    } else if (sameSetReports.length === 1) {
      conclMain = `评测集 ${esc(currentEvalset)} 仅有 ${esc(latestRep.version)} 一份报告(通过率 ${pct(latestRep.accuracy)}),尚无可对比基线,继续评测后生成带基线的结论`;
      conclSub = `当前基线 ${esc(currentBaseline)} · 同评测集需另一版本报告才能给出可晋级判断`;
    } else if (latestRep.version === currentBaseline) {
      conclMain = `最新 ${esc(latestRep.version)} 即当前基线版本(仅基线报告),不进行同版本自比;继续评测其它版本后生成结论`;
      conclSub = `评测集 ${esc(currentEvalset)} · 同评测集 ${sameSetReports.length} 份报告 · 当前基线 ${esc(currentBaseline)}`;
    } else {
      conclMain = `评测集 ${esc(currentEvalset)} 尚无同评测集可对比基线(${sameSetReports.length} 份报告均为同版本),继续评测其它版本后生成结论`;
      conclSub = `当前基线 ${esc(currentBaseline)} · 同版本报告不参与自比`;
    }
  } else {
    conclMain = `尚未建立基线结论:以 ${esc(currentBaseline)} 为基线、${esc(currentEvalset)} 为评测集,运行一次后生成带基线的结论`;
    conclSub = "先运行测评或完整自进化循环,让每个结论都有数字背书";
  }
  setConclusion(conclMain, "继续进化", (btn) => runEvolve(btn), conclSub);

  /* --- KPI(第二层;空值用 --t4 文本「—」,数字一律实色 tabular-nums;全部从当前评测集过滤结果算) --- */
  let bestInfo = null;
  if (lastEvo && lastEvo.best) {
    bestInfo = { version: lastEvo.best.version, accuracy: lastEvo.best.accuracy,
      foot: `最近 ${lastEvo.best.passed_count}/${lastEvo.best.total} 通过` };
  } else if (sameSetReports.length) {
    let bestRep = sameSetReports[0];
    for (const r of sameSetReports) if (Number(r.accuracy) > Number(bestRep.accuracy)) bestRep = r;
    bestInfo = { version: bestRep.version, accuracy: bestRep.accuracy,
      foot: `同评测集 ${sameSetReports.length} 份报告中最佳` };
  }
  const kpis = `
    <div class="kpis">
      <div class="kpi"><div class="k-top"><span class="k-label">当前最佳版本</span><span class="k-ico">${icon("target", 16)}</span></div>
        <div class="k-value num${bestInfo ? "" : " empty"}">${bestInfo ? `${esc(bestInfo.version)} <small>${pct(bestInfo.accuracy)}</small>` : "—"}</div>
        <div class="k-foot">${bestInfo ? esc(bestInfo.foot) : "尚未运行评测或自进化"}</div></div>
      <div class="kpi"><div class="k-top"><span class="k-label">评测集规模</span><span class="k-ico">${icon("database", 16)}</span></div>
        <div class="k-value num">${setCaseCount}</div>
        <div class="k-foot">当前评测集 ${esc(currentEvalset)} · 共 ${health.case_count} 条 case</div></div>
      <div class="kpi"><div class="k-top"><span class="k-label">自进化运行</span><span class="k-ico">${icon("cycle", 16)}</span></div>
        <div class="k-value num">${sameSetEvolutions.length}</div>
        <div class="k-foot">${lastEvo ? stopTag(lastEvo.stop_reason) : "闭环四站见下方"}</div></div>
      <div class="kpi"><div class="k-top"><span class="k-label">评测报告</span><span class="k-ico">${icon("filetext", 16)}</span></div>
        <div class="k-value num">${sameSetReports.length}</div>
        <div class="k-foot">评测集 ${esc(currentEvalset)} · 点左侧列表看明细</div></div>
    </div>`;

  /* --- 自进化闭环:四站闭合环路 + 每站一盏信号灯(绿/黄/红/灰四态)+ 运行态三车流点 --- */
  const stations = loopStationsModel({
    caseCount: Number(health.case_count) || 0,
    evalset: evalsetInfo || { evalset_id: currentEvalset, case_count: lastEvo ? Number(lastEvo.total_cases) || 0 : 0 },
    evolutions: sameSetEvolutions,
    reports: sameSetReports,
  });
  const stationHtml = (st, i) => {
    const cls = `station${st.tab ? " click" : ""}${st.current ? " is-current" : ""}`;
    const inner = `<span class="sig-lights" aria-hidden="true"><i class="lamp ${st.lamp}"></i></span>
      <span class="s-num" aria-hidden="true">${String(i + 1).padStart(2, "0")}</span>
      <span class="s-title">${esc(st.title)}</span><span class="s-sub">${esc(st.sub)}</span>`;
    if (st.tab) {
      return `<button type="button" class="${cls}" aria-label="${esc(st.ariaLabel)}"${st.current ? ' aria-current="step"' : ""} onclick="switchTab('${st.tab}')">${inner}</button>`;
    }
    return `<div class="${cls}" role="group" aria-label="${esc(st.ariaLabel)}"${st.current ? ' aria-current="step"' : ""}>${inner}</div>`;
  };
  const loop = `
    <div class="card">
      <h3><span class="h-ico">${icon("cycle", 16)}</span>自进化运行闭环</h3>
      <p class="desc">四站闭环:badcase 反馈 → 评测集 → 验证 → 归档;归档报告与新 badcase 持续回流。</p>
      <div class="loop">
        <div class="loop-ring">
          <div class="loop-track" aria-hidden="true">
            <i class="flow-dot d1"></i><i class="flow-dot d2"></i><i class="flow-dot d3"></i>
          </div>
          ${stations.map(stationHtml).join("")}
        </div>
        <div class="loopback"><div class="lb-label">${icon("cycle", 13)}badcase 回流 → 评测集增长 → 下一轮验证</div></div>
      </div>
    </div>`;

  /* --- 进化时间线:仅当前评测集;节点按判定色(无回归=绿 / 有回归=红),基线带绿灯标牌 --- */
  const timeline = `
    <div class="card">
      <h3><span class="h-ico">${icon("activity", 16)}</span>进化时间线</h3>
      <p class="desc">得分逐轮爬升,每轮验证「提升且无回归」,达标即收束。</p>
      ${sameSetEvolutions.length ? `<div class="tl">${sameSetEvolutions.map(e => {
        const regCount = (e.rounds || []).reduce((s, r) => s + ((r.regressed || []).length), 0);
        const chips = [`<span class="traj-chip baseline"><i class="sig-lamp"></i><span class="tv">${esc(e.baseline.version)}</span><b>${pct(e.baseline.accuracy)}</b><em class="base-tag">进化基线</em></span>`];
        let prevAcc = e.baseline.accuracy;
        for (const r of e.rounds) {
          chips.push(`<span class="traj-arrow">${icon("arrowR", 13)}</span>`);
          chips.push(`<span class="traj-chip ${r.version === e.best.version ? "best" : ""}"><span class="tv">${esc(r.version)}</span><b>${pct(r.accuracy)}</b>${deltaTag(r.accuracy - prevAcc)}</span>`);
          prevAcc = r.accuracy;
        }
        return `<div class="tl-item ${regCount ? "warn" : "ok"}">
          <div class="tl-head"><b>${esc(fmtTs(e.timestamp))}</b>
            <span class="sig state-neutral"><i></i>${esc(e.evalset_id)} · ${e.total_cases} 条</span>
            ${stopTag(e.stop_reason)}
            <button class="btn sm secondary" style="margin-left:auto" onclick="replayEvolution('${esc(e.evolution_id)}')">${icon("play", 12)} 回放</button></div>
          <div class="tl-traj">${chips.join("")}</div>
          ${e.rounds.map(r => `<details class="changes"><summary>第 ${r.round} 轮「${esc(r.version_name)}」:新通过 ${r.newly_passed.length},回归 ${r.regressed.length}</summary>
            <ul>${r.changes.map(c => `<li>${esc(c)}</li>`).join("")}</ul>
            <button class="btn sm secondary" style="margin-top:8px" onclick="quickCompareVersion('${esc(r.version)}', '${esc(currentEvalset)}')">${icon("scale", 13)} 与上一版本对比</button></details>`).join("")}
        </div>`;
      }).join("")}</div>`
        : emptyBox("activity", "当前评测集还没有进化记录", "在右侧「评测与自进化」运行完整循环")}
    </div>`;

  /* --- 版本卡片:仅使用当前评测集报告;.base-sign 只跟随 currentBaseline 下拉 --- */
  const latestByVersion = {};
  for (const r of sameSetReports) if (!latestByVersion[r.version]) latestByVersion[r.version] = r;
  const baseVer = currentBaseline;
  const cards = `<div class="grid" style="margin-top:auto;padding-top:14px">${versions.map(v => {
    const rep = latestByVersion[v.version], acc = rep ? rep.accuracy : null;
    const isBase = v.version === baseVer;
    return `<div class="vcard${isBase ? " is-baseline" : ""}">
      <div class="ver">
        <span class="ver-badge ${verBadge(v.version)}">${esc(v.version)}</span>
        <div class="vn"><b>${esc(v.name)}</b><span>${rep ? `${rep.passed_count}/${rep.total} 条通过` : "点击下方按钮首次评测"}</span></div>
        ${isBase ? `<span class="base-sign"><i class="sig-lamp"></i>当前基线</span>` : ""}
        <div class="score ${rep ? "" : "dim"}">${rep ? pct(acc) : "未评测"}</div>
      </div>
      <div class="bar"><div style="width:${acc !== null ? (acc * 100).toFixed(1) : 0}%"></div></div>
      ${sparkline(sameSetReports.filter(r => r.version === v.version).slice(0, 8).reverse())}
      ${v.changes.length ? `<details class="changes"><summary>本轮优化内容(${v.changes.length})</summary>
        <ul>${v.changes.map(c => `<li>${esc(c)}</li>`).join("")}</ul></details>` : ""}
      <div class="act">
        ${rep ? `<button class="btn sm secondary" onclick="quickCompareVersion('${esc(v.version)}', '${esc(currentEvalset)}')" title="与上一版本逐 case 差分">${icon("scale", 13)} 对比</button>` : ""}
        <button class="btn sm secondary" onclick="runEval(this,'${esc(v.version)}')">${icon("play", 13)} 运行评测</button>
      </div>
    </div>`;
  }).join("")}</div>`;

  const evalCard = `
    <div class="card" style="padding-bottom:16px">
      <h3><span class="h-ico">${icon("play", 16)}</span>评测与自进化</h3>
      <p class="desc">单版本可快速重跑;完整循环按「逐版本验证 + 收益递减」自动收束。</p>
      <label style="margin-top:0">评测范围</label>
      ${evalsetSelect}
      <label>基线版本(增量验证新版本时选当前最佳)</label>
      ${baselineSelect}
      <p style="margin:14px 0 0"><button class="btn secondary" id="dash-evolve" style="width:100%" onclick="runEvolve(this)">${icon("cycle", 16)} 运行完整自进化循环</button></p>
      <div id="evolve-out"></div>
      ${cards}
    </div>`;

  /* --- 入口磁贴:得分趋势 / 最近动态(点击弹层查看) --- */
  const trendSub = sameSetReports.length >= 2
    ? `${sameSetReports.length} 份报告 · 最新 ${esc(latestRep.version)} ${pct(latestRep.accuracy)}`
    : "同评测集报告不足两份,先运行评测生成趋势";
  const actSub = activity.length ? `最新:${esc(activity[0].title)}` : "暂无动态";
  const entries = `
    <div class="entry-row">
      <button class="entry-card" onclick="openSheet('trend')">
        <span class="e-ico">${icon("trend", 18)}</span>
        <span class="e-body"><b>评测得分趋势</b><small>${trendSub}</small></span>
        <span class="e-arrow">${icon("chevR", 16)}</span>
      </button>
      <button class="entry-card" onclick="openSheet('act')">
        <span class="e-ico">${icon("activity", 18)}</span>
        <span class="e-body"><b>最近动态</b><small>${actSub}</small></span>
        <span class="e-arrow">${icon("chevR", 16)}</span>
      </button>
    </div>`;
  $("#tab-dashboard").innerHTML = `
    ${kpis}
    ${entries}
    ${loop}
    <div class="dash-grid">
      <div class="dash-col">${timeline}</div>
      <div class="dash-col">${evalCard}</div>
    </div>`;
}

/* ---- 看板弹层:得分趋势 / 最近动态 ---- */
const KIND_ICON = { case: "database", eval: "flask", evolve: "cycle", draft: "spark" };
function activityFeedHtml(activity) {
  return `<div class="act-feed">${activity.map(a => `
    <div class="act-item">
      <span class="act-ico k-${esc(a.kind)}">${icon(KIND_ICON[a.kind] || "activity", 14)}</span>
      <div class="act-body">
        <div class="act-t">${esc(a.title)}${a.tag ? ` <span class="chip2 plain" style="padding:1px 9px;font-size:11px">${esc(a.tag)}</span>` : ""}</div>
        <div class="act-d">${esc(a.detail)}</div>
      </div>
      <span class="act-time num">${esc(fmtTs(a.ts))}</span>
    </div>`).join("") || `<div class="muted">暂无动态</div>`}</div>`;
}
function openSheet(kind) {
  const d = window.__dashData || {};
  if (kind === "trend") {
    const reports = sameEvalsetReports(d.reports || [], currentEvalset);
    $("#sheet-ico-slot").innerHTML = icon("trend", 16);
    $("#sheet-title").textContent = "评测得分趋势";
    $("#sheet-body").innerHTML = reports.length >= 2
      ? `<p class="desc" style="margin:0 0 10px">连线即管线成长曲线:迭代后应单调上升,回落即为回归信号。</p>${areaChart(reports)}`
      : emptyBox("trend", "当前评测集报告不足两份,暂无趋势", "先在「评测与自进化」运行评测");
  } else {
    $("#sheet-ico-slot").innerHTML = icon("activity", 16);
    $("#sheet-title").textContent = "最近动态";
    $("#sheet-body").innerHTML = `<p class="desc" style="margin:0 0 10px">沉淀、评测、自进化与 LLM 草稿的统一时间流。</p>${activityFeedHtml(d.activity || [])}`;
  }
  $("#sheet-mask").classList.remove("hidden");
}
function closeSheet() { animateHide($("#sheet-mask")); }
$("#sheet-mask").addEventListener("click", e => { if (e.target === $("#sheet-mask")) closeSheet(); });

/* 下拉切换:只用缓存同步重绘当前评测集过滤后的同一集合,保留选中值与焦点(不重新取数) */
function _rerenderDashKeepingFocus(keepId) {
  const d = window.__dashData;
  if (!d) return;
  renderDashTaskPanel(d.reports);
  renderDashWorkspace();
  if (keepId) {
    const el = document.getElementById(keepId);
    if (el && typeof el.focus === "function") el.focus();
  }
}
function onEvalsetChange() {
  const sel = $("#evalset-pick");
  if (sel) currentEvalset = sel.value;
  _rerenderDashKeepingFocus("evalset-pick");
}
function onBaselineChange() {
  const sel = $("#baseline-pick");
  if (sel) currentBaseline = sel.value;
  _rerenderDashKeepingFocus("baseline-pick");
}

/* 图表几何常量(构建与悬停计算共用) */
const CHART = { W: 780, H: 230, L: 46, R: 18, T: 16, B: 32 };
let chartData = [];   // 当前看板趋势图的数据(单图表假设)

function areaChart(reports) {
  const data = [...reports].reverse();  // 旧 → 新
  chartData = data;
  const { W, H, L, R, T, B } = CHART;
  const iw = W - L - R, ih = H - T - B;
  const px = i => L + (data.length === 1 ? iw / 2 : i * iw / (data.length - 1));
  const py = a => T + (1 - a) * ih;
  const gridY = [0, .25, .5, .75, 1].map(a =>
    `<line x1="${L}" y1="${py(a)}" x2="${W - R}" y2="${py(a)}" stroke="var(--chart-grid)" stroke-width="1"/>
     <text x="${L - 8}" y="${py(a) + 4}" font-size="10.5" fill="var(--t4)" text-anchor="end">${a * 100}%</text>`).join("");
  const pts = data.map((r, i) => `${px(i).toFixed(1)},${py(r.accuracy).toFixed(1)}`);
  const line = pts.join(" ");
  const area = `M ${px(0).toFixed(1)},${py(0)} L ${line.replace(/ /g, " L ")} L ${px(data.length - 1).toFixed(1)},${py(0)} Z`;
  const dots = data.map((r, i) => {
    const last = i === data.length - 1;
    return `<circle class="cg-dot" data-i="${i}" cx="${px(i).toFixed(1)}" cy="${py(r.accuracy).toFixed(1)}" r="${last ? 5.5 : 4.5}"
      fill="${VER_COLOR[r.version] || "var(--t3)"}" stroke="var(--surface)" stroke-width="${last ? 2.5 : 1.5}"
      />`;
  }).join("");
  const labels = data.map((r, i) =>
    `<text x="${px(i)}" y="${H - 10}" font-size="10.5" fill="var(--t4)" text-anchor="middle">${esc(r.version)}</text>`).join("");
  return `<div class="chart-wrap">
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}">
      <defs><linearGradient id="area-g" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#4f46e5" stop-opacity=".2"/><stop offset="1" stop-color="#4f46e5" stop-opacity="0"/>
      </linearGradient></defs>
      ${gridY}
      <path d="${area}" fill="url(#area-g)"/>
      <polyline class="trend-line" points="${line}" fill="none" stroke="var(--primary)" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>
      <line class="cg-guide" x1="0" x2="0" y1="${T}" y2="${H - B}" stroke="var(--t4)" stroke-dasharray="3 3" style="opacity:0"/>
      ${dots}${labels}</svg>
    <div class="chart-tip" aria-hidden="true"></div>
    <div class="chart-note">横轴为时间(旧 → 新),纵轴为评测通过率;悬停查看每份报告详情。</div>
  </div>`;
}

/* 图表悬停:参考线 + 浮动提示(事件委托 + rAF 节流,图表重渲染无需重绑) */
let chartMoveRaf = 0, chartMoveEvt = null;
document.addEventListener("mousemove", (e) => {
  chartMoveEvt = e;
  if (chartMoveRaf) return;
  chartMoveRaf = requestAnimationFrame(() => {
    chartMoveRaf = 0;
    const ev = chartMoveEvt; chartMoveEvt = null;
    if (!ev) return;
    const wrap = ev.target && ev.target.closest ? ev.target.closest(".chart-wrap") : null;
    const tip = document.querySelector(".chart-tip.show");
    const guide = document.querySelector(".cg-guide");
    if (!wrap || !chartData.length) {
      if (tip) tip.classList.remove("show");
      if (guide) guide.style.opacity = 0;
      return;
    }
    const svg = wrap.querySelector("svg");
    const rect = svg.getBoundingClientRect();
    const fx = Math.min(Math.max((ev.clientX - rect.left) / rect.width, 0), 1);
    const n = chartData.length;
    const i = Math.round(fx * (n - 1));
    const r = chartData[i];
    const { W, L, R, T, B } = CHART;
    const vx = L + (n === 1 ? (W - L - R) / 2 : i * (W - L - R) / (n - 1));
    const cssX = vx / W * rect.width;
    guide.setAttribute("x1", vx); guide.setAttribute("x2", vx);
    guide.style.opacity = .8;
    const tipEl = wrap.querySelector(".chart-tip");
    tipEl.innerHTML = `<b>${esc(r.version)}</b> <span class="num">${pct(r.accuracy)}</span>
      <em>${esc(r.report_id)}</em><em>${esc(fmtTs(r.timestamp))} · ${r.passed_count}/${r.total} 通过</em>`;
    tipEl.classList.add("show");
    const wrapRect = wrap.getBoundingClientRect();
    const left = Math.min(Math.max(cssX + 12, 4), wrapRect.width - 230);
    tipEl.style.left = left + "px";
    tipEl.style.top = Math.max((ev.clientY - wrapRect.top) - 30, 4) + "px";
  });
});

/* 闭环「车流虚线 + 光点巡航」开关:贴 withBusy 生命周期 —— 发起挂 .running,resolve 摘除刹停
   (withBusy 吞错不抛,await 后必达,成功失败同路);纯类切换,动画全在 CSS,不加轮询 */
function loopRunning(on) {
  $$(".loop-track").forEach(el => el.classList.toggle("running", on));
  $$(".loop-ring").forEach(el => el.classList.toggle("running", on));
}

async function runEval(btn, version) {
  loopRunning(true);
  await withBusy(btn, async () => {
    const rep = await api("/api/eval/run", { version, evalset: currentEvalset });
    toast(`${version} 在 ${currentEvalset} 上评测完成:${rep.passed_count}/${rep.total}(${pct(rep.accuracy)})`);
    await renderDashboard();
  });
  loopRunning(false);
}

async function runEvolve(btn) {
  loopRunning(true);
  const evolveEvalset = currentEvalset;
  await withBusy(btn, async () => {
    const s = await api("/api/evolve/run", { evalset: evolveEvalset, baseline: currentBaseline });
    const b = s.baseline;
    const rounds = s.rounds.map(r => `
      <div class="round">
        <div class="head"><b>第 ${r.round} 轮 · ${esc(r.version)}(${esc(r.version_name)})</b>
          <span class="chip2 plain num">${r.passed_count}/${r.total} · ${pct(r.accuracy)}</span></div>
        <div class="muted">优化:${r.changes.map(esc).join(";")}</div>
        <div class="chips">
          <span class="chip2 plain num">较上轮 ${pct(r.improvement)}</span>
          <span class="sig state-ok"><i></i>新通过 ${r.newly_passed.length}</span>
          <span class="sig ${r.regressed.length ? "state-warn" : "state-ok"}"><i></i>回归 ${r.regressed.length}</span>
        </div>
        ${Object.keys(r.remaining_failures).length
          ? `<div class="muted">剩余失败:${Object.entries(r.remaining_failures).map(([l, items]) => `${l}×${items.length}`).join("、")}</div>` : ""}
      </div>`).join("");
    const pending = (s.pending_versions || []).length
      ? `<div class="hint warn">${icon("alert", 15)}<span>因单轮上限未验证:${s.pending_versions.map(esc).join("、")}
         —— 把基线切到 <b>${esc(s.best.version)}</b> 再运行一轮即可继续验证。</span></div>` : "";
    $("#evolve-out").innerHTML = `
      <div class="hint ok">${icon("check", 15)}<span>循环结束:基线 ${esc(b.version)} ${b.passed_count}/${b.total}(${pct(b.accuracy)})
        → 最佳 <b>${esc(s.best.version)}</b> ${pct(s.best.accuracy)}
        (迭代 ${s.iterations_used} 轮,${esc(s.stop_reason)});报告已归档 <b>${esc(s.md_report)}</b></span></div>
      <p style="display:flex;gap:8px;margin:10px 0 0">
        <button class="btn sm secondary" onclick="replayEvolution('${esc(s.evolution_id)}')">${icon("play", 13)} 回放本次进化</button>
        <button class="btn sm secondary" onclick="quickCompareVersion('${esc(s.best.version)}', '${esc(evolveEvalset)}')">${icon("scale", 13)} 与上一版本对比</button>
      </p>
      ${pending}${rounds}`;
    toast(`自进化完成:最佳 ${s.best.version} ${pct(s.best.accuracy)}`);
    loadHealth();
  });
  loopRunning(false);
}
/* ============ 版本对比 ============ */
function filterCompareB() {
  /* A 的评测集联动过滤 B 的选项:跨评测集组合从源头不可选,/api/compare 的 400 仅作 API 层兜底。
     优先保留与 A 不同报告的可用项,防止 A/B 默认同选一份报告。 */
  const sa = $("#cmp-a"), sb = $("#cmp-b");
  if (!sa || !sb) return;
  const evalset = sa.selectedOptions[0]?.dataset.evalset ?? "";
  let firstUsable = null;
  for (const o of sb.options) {
    const usable = o.dataset.evalset === evalset;
    o.hidden = !usable;
    o.disabled = !usable;
    if (usable && !firstUsable && o.value !== sa.value) firstUsable = o;
  }
  const cur = sb.selectedOptions[0];
  if (firstUsable && (!cur || cur.hidden || sb.value === sa.value)) sb.value = firstUsable.value;
}
async function renderCompare() {
  setConclusion("正在汇总同评测集报告…", null);
  $("#tab-compare").innerHTML =
    `<div class="skeleton" style="height:150px"></div><div class="skeleton" style="height:220px"></div>`;
  let reports, health;
  try {
    [reports, health] = await Promise.all([
      api("/api/reports"), api("/api/health").catch(() => ({}))]);
  } catch (e) {
    $("#tab-compare").innerHTML = `<div class="card">${emptyBox("alert", "对比页加载失败", esc(e.message))}</div>`;
    setConclusion(`对比页加载失败:${esc(e.message)}`, "重试", () => renderCompare(), "请检查服务连接后重试");
    return;
  }
  const sorted = sortReportsNewest(reports);
  const latestRep = sorted[0] || null;
  const latestSet = latestRep ? (latestRep.evalset_id || "") : "";
  const latestSetReports = latestRep ? sameEvalsetReports(sorted, latestSet) : [];
  const latestDiff = latestRep ? baselineDiffFor(latestRep, latestSetReports, currentBaseline) : null;
  const bySet = {};
  for (const r of sorted) (bySet[r.evalset_id || ""] = bySet[r.evalset_id || ""] || []).push(r);
  const pairSet = [latestSet, ...Object.keys(bySet).filter(k => k !== latestSet)]
    .find(k => (bySet[k] || []).length >= 2) || latestSet;
  const pairPool = bySet[pairSet] || [];
  const defB = (pairPool[0] || latestRep || sorted[0] || {}).report_id || "";
  const pairBase = latestRep && (latestRep.evalset_id || "") === pairSet
    ? baselineDiffFor(latestRep, sameEvalsetReports(sorted, pairSet), currentBaseline) : null;
  let defA = pairBase && pairBase.base.report_id !== defB ? pairBase.base.report_id : "";
  if (!defA) defA = (pairPool.find(r => r.report_id !== defB)
    || sorted.find(r => r.report_id !== defB) || {}).report_id || "";
  const options = sorted.map(r =>
    `<option value="${esc(r.report_id)}" data-evalset="${esc(r.evalset_id || "")}"${r.report_id === defA ? " selected" : ""}>${esc(r.report_id)}(${esc(r.version)} ${pct(r.accuracy)})</option>`).join("");
  const optionsB = sorted.map(r =>
    `<option value="${esc(r.report_id)}" data-evalset="${esc(r.evalset_id || "")}"${r.report_id === defB ? " selected" : ""}>${esc(r.report_id)}(${esc(r.version)} ${pct(r.accuracy)})</option>`).join("");
  if (reports.length >= 2) {
    let main, sub;
    if (latestSetReports.length < 2) {
      main = `同评测集 ${esc(latestSet || "—")} 尚无第二份报告,暂无较基线结论 —— 请先在该评测集再运行一次评测`;
      sub = `共 ${reports.length} 份报告 · 当前基线 ${esc(currentBaseline)} · 评测集 ${esc(currentEvalset)}`;
    } else if (latestRep.version === currentBaseline && !latestDiff) {
      main = `最新 ${esc(latestRep.version)} 仅基线报告:该版本即当前基线 ${esc(currentBaseline)},不进行同版本自比`;
      sub = `共 ${reports.length} 份报告 · 评测集 ${esc(latestSet || currentEvalset)} · 当前基线 ${esc(currentBaseline)}`;
    } else if (!latestDiff) {
      main = `最新 ${esc(latestRep.version)} 在同评测集 ${esc(latestSet || "—")} 内未找到可对比基线报告(缺少基线 ${esc(currentBaseline)} 或不同版本的归档报告),暂无较基线差值`;
      sub = `共 ${reports.length} 份报告 · 评测集 ${esc(latestSet || currentEvalset)} · 当前基线 ${esc(currentBaseline)}`;
    } else {
      main = `最新 ${esc(latestRep.version)} ${esc(diffBaseLabel(latestDiff.base.version, currentBaseline))} 通过率 ${fmtDeltaPt(latestDiff.deltaPt)},可对比逐 case 回归差分`;
      sub = `共 ${reports.length} 份报告 · 评测集 ${esc(latestRep.evalset_id || currentEvalset)} · 当前基线 ${esc(currentBaseline)}`;
    }
    setConclusion(main, "对比所选报告", (btn) => doCompare(btn), sub);
  } else {
    setConclusion(
      "报告不足两份:尚无「较基线 ±Xpt」的对比结论",
      "去评测看板发起评测", () => switchTab("dashboard"),
      `当前基线 ${esc(currentBaseline)} · 评测集 ${esc(currentEvalset)} · 已有报告 ${reports.length} 份`);
  }
  const context = `
    <div class="card">
      <h3><span class="h-ico">${icon("activity", 16)}</span>当前上下文</h3>
      <div class="page-context">
        <div class="pc-item"><b>当前基线</b><span>${esc(currentBaseline)}</span></div>
        <div class="pc-item"><b>当前评测集</b><span>${esc(currentEvalset)}</span></div>
        <div class="pc-item"><b>最近一份报告</b><span>${latestRep ? `${esc(latestRep.report_id)} · ${pct(latestRep.accuracy)}` : "尚未生成"}</span></div>
      </div>
    </div>`;
  $("#tab-compare").innerHTML = `
    <div class="card">
      <h3><span class="h-ico">${icon("scale", 16)}</span>报告对比</h3>
      <p class="desc">验证与归档站:迭代是否合格,取决于「目标案例提升 + 历史案例不回归」,这里做逐 case 差分。仅支持同一评测集内的报告对比。</p>
      ${reports.length < 2 ? emptyBox("scale", "至少需要两份报告才能对比", "先在评测看板运行评测生成报告", '<button class="btn secondary" id="cmp-empty-go" type="button">去评测看板发起评测</button>')
        : `<div class="row">
            <div><label>报告 A(基线)</label><select id="cmp-a" onchange="filterCompareB()">${options}</select></div>
            <div><label>报告 B(对比)</label><select id="cmp-b">${optionsB}</select></div>
          </div>
          <p style="display:flex;gap:10px;margin:16px 0 0">
            <button class="btn secondary" id="cmp-go" onclick="doCompare(this)">${icon("scale", 15)} 对比</button>
            <button class="btn secondary" onclick="const a=$('#cmp-a'),b=$('#cmp-b');[a.value,b.value]=[b.value,a.value];filterCompareB()">${icon("swap", 15)} 交换</button>
          </p>
          <div id="cmp-out"></div>`}
    </div>
    ${reports.length < 2 ? `<div class="card">
      <h3><span class="h-ico">${icon("cycle", 16)}</span>对比引导</h3>
      <p class="desc">按四站闭环走,把「感觉变好了」变成「较基线 ±Xpt、无回归」的可见证据。</p>
      <div class="cmp-guide">
        <div class="cg-step"><b>1. badcase 反馈</b><span>在 Case 管理把线上反馈沉淀为可重放用例</span></div>
        <div class="cg-step"><b>2. 评测集</b><span>把用例纳入版本化评测集清单</span></div>
        <div class="cg-step"><b>3. 验证</b><span>在评测看板以当前基线跑一遍评测并对比逐 case 差分</span></div>
        <div class="cg-step"><b>4. 归档</b><span>提升且无回归的报告归档到 reports/,再回流新 badcase</span></div>
      </div>
    </div>` : ""}
    ${context}`;
  const cmpEmptyGo = $("#cmp-empty-go");
  if (cmpEmptyGo) cmpEmptyGo.addEventListener("click", () => switchTab("dashboard"));
  filterCompareB();              // 初始按 A 默认选中项过滤 B
  await doCompareFromPreset();   // 快捷对比入口先把 preset 写入 sessionStorage,这里渲染完即消费(无竞态)
}
const DIFF_BADGE = { fixed: "修复", regressed: "回归", changed: "数值变化",
                     both_failed: "仍失败", added: "新增检查", removed: "移除检查" };
function diffDetailHtml(r) {
  if (!r.check_diffs || !r.check_diffs.length) return "";
  const items = r.check_diffs.map(d => `
    <div class="diff-item">
      <span class="diff-badge ${d.status}">${DIFF_BADGE[d.status] || d.status}</span>
      <div class="diff-flow"><em>${esc(d.type)}${d.target && d.target !== "summary" ? " · " + esc(d.target) : ""}</em>
        <span class="old">${esc(d.a_detail || "—")}</span><span class="arrow">→</span>${esc(d.b_detail || "—")}</div>
    </div>`).join("");
  return `<tr class="diff-row" data-for="${esc(r.case_id)}"><td colspan="7">${items}</td></tr>`;
}
let cmpRows = [];
async function doCompare(btn) {
  const sa = $("#cmp-a"), sb = $("#cmp-b");
  if (sa && sb && sa.value === sb.value) {
    toast("请选择两份不同的报告再做对比", true);
    return;
  }
  await withBusy(btn, async () => {
    const out = await api(`/api/compare?a=${$("#cmp-a").value}&b=${$("#cmp-b").value}`);
    cmpRows = out.rows;
    const rows = out.rows.map(r => {
      const changed = (r.a_passed !== r.b_passed) || (r.check_diffs && r.check_diffs.length > 0);
      return `<tr>
        <td class="num">${esc(r.case_id)}</td><td>${esc(r.label)}</td><td>${esc(r.title)}</td>
        <td>${pill(r.a_passed)}</td><td>${pill(r.b_passed)}</td>
        <td class="num" style="white-space:nowrap">${r.a_score ?? "—"} → ${r.b_score ?? "—"}${changed
          ? ` <button class="diff-toggle" onclick="toggleDiffRow('${esc(r.case_id)}')">${icon("activity", 12)} ${r.check_diffs.length} 项变化</button>` : ""}</td></tr>${changed ? diffDetailHtml(r) : ""}`;
    }).join("");
    const nFixed = out.rows.reduce((s, r) => s + (r.check_diffs || []).filter(d => d.status === "fixed").length, 0);
    const nReg = out.rows.reduce((s, r) => s + (r.check_diffs || []).filter(d => d.status === "regressed").length, 0);
    const nDiffRows = out.rows.filter(r => r.check_diffs && r.check_diffs.length).length;
    const barRow = (tag, rep) => `<div class="cmp-bar-row">
      <span class="cb-tag" title="${esc(rep.report_id)}">${tag} · ${esc(rep.version)}</span>
      <span class="cb-track"><i style="background:${VER_COLOR[rep.version] || "var(--t3)"};width:${(rep.accuracy * 100).toFixed(1)}%"></i></span>
      <span class="cb-val">${pct(rep.accuracy)}</span></div>`;
    const maxSide = Math.max(out.newly_passed.length, out.regressed.length, 1);
    const diverge = `<div class="diverge" role="img" aria-label="中轴分歧条:左侧提升,右侧回归">
      <div class="dv-side dv-left"><span class="dv-shape">▲</span><span>提升 ${out.newly_passed.length}</span>
        <span class="dv-track"><i class="dv-fill" style="width:${(out.newly_passed.length / maxSide * 100).toFixed(1)}%"></i></span></div>
      <span class="dv-axis" aria-hidden="true"></span>
      <div class="dv-side dv-right"><span class="dv-shape">▼</span><span>回归 ${out.regressed.length}</span>
        <span class="dv-track"><i class="dv-fill" style="width:${(out.regressed.length / maxSide * 100).toFixed(1)}%"></i></span></div>
    </div>`;
    $("#cmp-out").innerHTML = `
      <div class="cmp-bars">${barRow("A 基线", out.a)}${barRow("B 对比", out.b)}</div>
      ${diverge}
      <div class="chips">
        <span class="chip2 plain">A:${esc(out.a.version)} ${pct(out.a.accuracy)}</span>
        <span class="chip2 plain">B:${esc(out.b.version)} ${pct(out.b.accuracy)}</span>
        <span class="sig state-ok"><i></i>新通过 ${out.newly_passed.length} 条</span>
        <span class="sig ${out.regressed.length ? "state-warn" : "state-ok"}"><i></i>回归 ${out.regressed.length} 条</span>
        ${nFixed ? `<span class="sig state-ok"><i></i>判分修复 ${nFixed} 项</span>` : ""}
        ${nReg ? `<span class="sig state-warn"><i></i>判分回归 ${nReg} 项</span>` : ""}
        ${nDiffRows ? `<button class="btn sm secondary" style="margin-left:auto" id="cmp-expand" onclick="toggleAllDiffs(this)">${icon("activity", 13)} 展开全部 ${nDiffRows} 行差分</button>` : ""}
      </div>
      <div class="table-wrap scroll-tbl"><table>
        <thead><tr><th>Case</th><th>标签</th><th>标题</th><th>A</th><th>B</th><th class="num">得分变化</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`;
  });
}
/* 一键展开/收起全部差分行(逐行点太碎;按当前是否有展开行决定方向) */
function toggleAllDiffs(btn) {
  const rows = $$("#cmp-out tr.diff-row");
  if (!rows.length) return;
  const anyOpen = rows.some(r => r.classList.contains("open"));
  rows.forEach(r => r.classList.toggle("open", !anyOpen));
  btn.innerHTML = `${icon("activity", 13)} ${anyOpen ? "展开" : "收起"}全部 ${rows.length} 行差分`;
}
function toggleDiffRow(caseId) {
  const row = document.querySelector(`tr.diff-row[data-for="${CSS.escape(caseId)}"]`);
  if (!row) return;
  row.classList.toggle("open");   // .open 驱动展开动画;CSS 默认 display:none
}
/* ============ 分析提交 ============ */
let cachedDatasets = [];
async function renderAnalyze() {
  setConclusion("正在汇总报告与数据集…", null);
  $("#tab-analyze").innerHTML =
    `<div class="skeleton" style="height:150px"></div><div class="skeleton" style="height:180px"></div>`;
  let versions, datasets, reports;
  try {
    [versions, datasets, reports] = await Promise.all([
      api("/api/versions"), api("/api/datasets"), api("/api/reports").catch(() => [])]);
  } catch (e) {
    $("#tab-analyze").innerHTML = `<div class="card">${emptyBox("alert", "分析页加载失败", esc(e.message))}</div>`;
    setConclusion(`分析页加载失败:${esc(e.message)}`, "重试", () => renderAnalyze(), "请检查服务连接后重试");
    return;
  }
  cachedDatasets = datasets;
  const sorted = sortReportsNewest(reports);
  const latestRep = sameEvalsetReports(sorted, currentEvalset)[0] || null;
  if (latestRep) {
    const diff = baselineDiffFor(latestRep, sorted, currentBaseline);
    const main = diff
      ? `最新报告 ${esc(latestRep.report_id)}:${esc(latestRep.version)} 通过率 ${pct(latestRep.accuracy)},${esc(diffBaseLabel(diff.base.version, currentBaseline))} ${fmtDeltaPt(diff.deltaPt)},可继续提交新数据集分析`
      : `最新报告 ${esc(latestRep.report_id)}:${esc(latestRep.version)} 通过率 ${pct(latestRep.accuracy)},同评测集暂无基线报告可对比,可继续提交新数据集分析`;
    setConclusion(main, "分析当前数据集", (btn) => doAnalyze(btn),
      `共 ${versions.length} 个管线版本 × ${datasets.length} 个数据集`);
  } else {
    setConclusion(
      `尚未生成评测报告:以 ${esc(currentBaseline)} 为基线、${esc(currentEvalset)} 为评测集,先生成基线结论`,
      "分析当前数据集", (btn) => doAnalyze(btn),
      `可用管线 ${versions.length} 个 · 数据集 ${datasets.length} 个`);
  }
  $("#tab-analyze").innerHTML = `
    <div class="card">
      <h3><span class="h-ico">${icon("flask", 16)}</span>发起一次交通分析</h3>
      <p class="desc">用任意版本的管线分析任意情景数据集 —— 情景建模在数据参数里,管线零改动即可被场景检验。</p>
      <div class="row">
        <div><label>管线版本</label><select id="an-version">
          ${versions.map(v => `<option value="${esc(v.version)}">${esc(v.version)} · ${esc(v.name)}</option>`).join("")}</select></div>
        <div><label>情景数据集</label><select id="an-dataset" onchange="onAnalyzeDatasetChange()">
          ${datasets.map(d => `<option value="${esc(d.name)}">${esc(d.name)} · ${esc((d.scenario && d.scenario.tag) || "")}</option>`).join("")}</select></div>
      </div>
      <div id="an-scenario"></div>
      <p style="margin:16px 0 0"><button class="btn secondary" id="an-run" onclick="doAnalyze(this)">${icon("play", 15)} 分析</button></p>
      <div id="an-out"></div>
    </div>
    <div class="card">
      <h3><span class="h-ico">${icon("activity", 16)}</span>当前上下文</h3>
      <div class="page-context">
        <div class="pc-item"><b>当前基线</b><span>${esc(currentBaseline)}</span></div>
        <div class="pc-item"><b>当前评测集</b><span>${esc(currentEvalset)}</span></div>
        <div class="pc-item"><b>最近一份报告</b><span>${latestRep ? `${esc(latestRep.report_id)} · ${pct(latestRep.accuracy)}` : "尚未生成"}</span></div>
      </div>
    </div>`;
  onAnalyzeDatasetChange();
}
function onAnalyzeDatasetChange() {
  const ds = cachedDatasets.find(d => d.name === $("#an-dataset").value);
  $("#an-scenario").innerHTML = ds && ds.scenario
    ? `<div class="hint">${icon("bulb", 15)}<span><b>${esc(ds.scenario.tag)}</b> — ${esc(ds.scenario.insight)}</span></div>` : "";
}
/* 饱和度内联微条:>0.8 拥堵区红、>0.6 缓行区橙,一眼读出拥挤程度;渲染即写终态宽度 */
const satBar = s => {
  if (s === null || s === undefined) return "";
  const v = Math.min(Number(s), 1.2) / 1.2 * 100;
  const tone = s >= 0.8 ? "hot" : s >= 0.6 ? "warm" : "";
  return `<span class="mini-bar ${tone}"><i style="width:${v.toFixed(1)}%"></i></span>`;
};
async function doAnalyze(btn) {
  await withBusy(btn, async () => {
    const out = await api("/api/analyze", {
      version: $("#an-version").value, dataset_name: $("#an-dataset").value,
    });
    const rows = out.segments.map(s => `<tr>
      <td class="num">${esc(s.segment_id)}</td><td>${esc(s.name)}</td>
      <td>${lvPill(s.classification)}</td>
      <td class="num" style="white-space:nowrap">${s.saturation ?? "—"}${satBar(s.saturation)}</td>
      <td class="num">${s.delay_index ?? "—"}</td>
      <td class="num">${s.speed_ratio ?? "—"}</td><td>${esc(s.status)}</td></tr>`).join("");
    const recs = (out.recommendations || []).map(r =>
      `<li style="display:flex;gap:8px;margin-bottom:6px"><span style="color:var(--warn);margin-top:2px">${icon("tool", 14)}</span><span>${esc(r.text)}</span></li>`).join("");
    $("#an-out").innerHTML = `
      <div class="hint ok">${icon("check", 15)}<span><b>${esc(out.summary)}</b></span></div>
      ${rows ? `<div class="table-wrap" style="margin-top:12px"><table>
        <thead><tr><th>路段</th><th>名称</th><th>等级</th><th class="num">饱和度</th><th class="num">延误指数</th><th class="num">速度比</th><th>状态</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`
        : emptyBox("inbox", "该数据集没有路段", "优雅降级为空结果,管线不崩溃")}
      ${recs ? `<p style="margin:14px 0 6px;font-weight:700;font-size:13px">处置建议</p><ul style="margin:0;padding-left:4px;list-style:none;font-size:13px">${recs}</ul>` : ""}`;
  });
}
/* ============ 进化回放动画 ============ */
let replayTimers = [], replaySteps = [], replayIdx = 0, replayEvo = null;

async function replayEvolution(evoId) {
  try { replayEvo = await api("/api/evolutions/" + encodeURIComponent(evoId)); }
  catch (e) { toast(e.message, true); return; }
  const b = replayEvo.baseline;
  replaySteps = [{ version: b.version, accuracy: b.accuracy,
                   passed: b.passed_count, total: b.total, label: "基线" }];
  for (const r of replayEvo.rounds) {
    replaySteps.push({ version: r.version, accuracy: r.accuracy,
                       passed: r.passed_count, total: r.total,
                       label: `第 ${r.round} 轮 · ${r.version_name}`,
                       changes: r.changes, newly: r.newly_passed.length,
                       regressed: r.regressed.length });
  }
  $("#rp-tag").textContent = replayEvo.evalset_id;
  $("#rp-sub").textContent =
    `${replayEvo.total_cases} 条 replaycase · ${replaySteps.length - 1} 轮迭代 · 停止:${replayEvo.stop_reason}`;
  $("#replay-mask").classList.remove("hidden");
  replayStart();
}
/* 回放终态:分数、进度条与旁白一律对应 lastStep(不是 replayEvo.best) */
function replayFinish() {
  const last = replaySteps[replaySteps.length - 1];
  if (!last) return;
  const base = replaySteps[0];
  const total = (Number(last.accuracy) - Number(base.accuracy)) * 100;
  $("#rp-score").textContent = pct(last.accuracy);
  $("#rp-bar").style.width = (last.accuracy * 100).toFixed(1) + "%";
  $("#rp-step").innerHTML = `<b>回放结束</b>${esc(last.version)} ${pct(last.accuracy)}(较基线 ${fmtDeltaPt(total)})`;
}
/* 从第 startIdx 步起排片:firstDelay 后播首步,此后每步隔 stepDelay;末尾补终态旁白 */
function replayScheduleFrom(startIdx, firstDelay, stepDelay) {
  for (let i = startIdx; i < replaySteps.length; i++) {
    replayTimers.push(setTimeout(() => replayShowStep(i), firstDelay + (i - startIdx) * stepDelay));
  }
  replayTimers.push(setTimeout(replayFinish, firstDelay + replaySteps.length * stepDelay + 300));
}
function replayStart(replay = false) {
  replayTimers.forEach(clearTimeout);
  replayTimers = [];
  replayIdx = 0;
  $("#rp-chips").innerHTML = "";
  $("#rp-step").innerHTML = "";
  $("#rp-bar").style.width = "0%";
  $("#rp-score").textContent = "0%";
  if (REDUCED) {  // 减弱动态:直接呈现终态(最后一步)
    for (let i = 0; i < replaySteps.length; i++) replayShowStep(i);
    replayFinish();
    return;
  }
  replayScheduleFrom(0, replay ? 500 : 600, replay ? 500 : 1500);
}
function replayShowStep(i) {
  replayIdx = i;   // 进度游标
  const s = replaySteps[i];
  const prev = i === 0 ? 0 : replaySteps[i - 1].accuracy;
  // 芯片
  const delta = i === 0 ? "" :
    `<span class="delta ${s.accuracy > prev ? "up" : s.accuracy < prev ? "down" : "zero"}">${s.accuracy > prev ? "▲" : s.accuracy < prev ? "▼" : ""} ${pct(Math.abs(s.accuracy - prev))}</span>`;
  const best = !!(replayEvo && replayEvo.best && s.version === replayEvo.best.version);
  $("#rp-chips").insertAdjacentHTML("beforeend",
    `${i ? '<span class="traj-arrow">' + icon("arrowR", 13) + "</span>" : ""}
     <span class="traj-chip ${best ? "best" : ""}"><span class="tv">${esc(s.version)}</span><b>${pct(s.accuracy)}</b>${delta}</span>`);
  // 同步写当前步分数与进度条(无数字滚动);终态即最后一步
  $("#rp-score").textContent = pct(s.accuracy);
  $("#rp-meta").textContent = `${s.passed}/${s.total} 通过 · ${s.label}`;
  $("#rp-bar").style.width = (s.accuracy * 100).toFixed(1) + "%";
  // 旁白
  const step = $("#rp-step");
  if (i === 0) {
    step.innerHTML = `<b>基线测量(${esc(s.version)})</b>得分 ${s.passed}/${s.total} —— 没有基线的提升是不可证伪的。`;
  } else {
    step.innerHTML = `<b>${esc(s.label)}</b>
      ${s.changes.slice(0, 2).map(esc).join(";")}${s.changes.length > 2 ? "…" : ""}<br>
      新通过 <b class="num">${s.newly}</b> 条${s.regressed ? `<span class="warn"> · 回归 ${s.regressed} 条(应回退本轮改动)</span>` : " · 无回归"}`;
  }
}
function closeReplay() {
  replayTimers.forEach(clearTimeout);
  replayTimers = [];
  animateHide($("#replay-mask"));
}
$("#replay-mask").addEventListener("click", e => { if (e.target === $("#replay-mask")) closeReplay(); });

/* ============ 报告详情:看板工作区 / 抽屉共用渲染 ============ */
function reportDetailHtml(rep, diff = null) {
  window.__lastReport = rep;   // 导出按钮取用(onclick 属性传不了对象)
  const labels = Object.entries(rep.label_stats).map(([label, st]) => `
    <tr><td>${esc(label)}</td><td class="num">${st.passed}/${st.total}</td><td class="num">${pct(st.passed / st.total)}</td></tr>`).join("");
  const perCase = rep.results.map(r => `
    <tr><td class="num">${esc(r.case_id)}</td><td>${esc(r.label)}</td><td>${pill(r.passed)}</td>
    <td class="num">${r.score.toFixed(2)}</td></tr>`).join("");
  const baselineChip = diff
    ? `<span class="chip2 plain num">${esc(diffBaseLabel(diff.base.version, currentBaseline))} ${fmtDeltaPt(diff.deltaPt)}</span>`
    : `<span class="chip2 plain">同评测集暂无基线报告</span>`;
  return `
    <div class="chips" style="margin-top:0">
      <span class="chip2 plain">版本 ${esc(rep.version)}</span>
      <span class="sig ${rep.accuracy === 1 ? "state-ok" : "state-neutral"} num"><i></i>得分 ${pct(rep.accuracy)}</span>
      ${baselineChip}
      <span class="chip2 plain num">${rep.passed_count}/${rep.total} 通过</span>
      <span class="chip2 plain num">耗时 ${rep.duration_ms} ms</span>
    </div>
    ${rep.changes && rep.changes.length ? `<p style="margin:12px 0 4px;font-weight:700;font-size:13px">优化内容</p>
      <ul style="margin:0;padding-left:18px;font-size:12.5px;color:var(--t3)">${rep.changes.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
    <p style="margin:12px 0 4px;font-weight:700;font-size:13px">分标签通过率</p>
    <div class="table-wrap"><table>
      <thead><tr><th>标签</th><th class="num">通过/总数</th><th class="num">通过率</th></tr></thead>
      <tbody>${labels}</tbody></table></div>
    <p style="margin:12px 0 4px;font-weight:700;font-size:13px">逐 case 结果</p>
    <div class="table-wrap"><table>
      <thead><tr><th>Case</th><th>标签</th><th>结果</th><th class="num">得分</th></tr></thead>
      <tbody>${perCase}</tbody></table></div>
    <p style="margin:14px 0 0;display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn sm secondary" onclick="quickCompare('${esc(rep.report_id)}', '${esc(rep.evalset_id || currentEvalset)}')">${icon("scale", 13)} 与最新版本对比</button>
      <button class="btn sm secondary" onclick="exportReportJson()">${icon("filetext", 13)} 导出 JSON</button></p>`;
}
function exportReportJson() {
  const rep = window.__lastReport;
  if (!rep) return;
  downloadJson(`${rep.report_id}.json`, rep);
  toast(`已导出 ${rep.report_id}.json`);
}
let drawerConclusionSnap = null;
function captureConclusionSnapshot() {
  const box = $("#page-conclusion");
  return box ? { hidden: box.hidden, html: box.innerHTML, action: window.__conclusionAction || null } : null;
}
function restoreConclusionSnapshot(snap) {
  if (!snap) return;
  const box = $("#page-conclusion");
  if (!box) return;
  box.hidden = snap.hidden; box.innerHTML = snap.html; window.__conclusionAction = snap.action;
}
async function showReport(reportId) {
  // 看板页:直接进工作区详情(不打断三栏布局);其他页面沿用抽屉
  if (!views.app.classList.contains("hidden") && $("#tab-dashboard").classList.contains("active")) {
    selectReport(reportId);
    return;
  }
  let rep;
  try { rep = await api("/api/reports/" + reportId); }
  catch (e) { toast(e.message, true); return; }
  rep = { ...rep, report_id: rep.report_id || reportId };   // 详情响应缺 report_id 时按路径补回
  const reports = (window.__dashData && window.__dashData.reports) || cmdkReports || [];
  const diff = baselineDiffFor(rep, reports, currentBaseline);
  drawerConclusionSnap = captureConclusionSnapshot();   // 抽屉不改其它页签结论;关闭时按快照恢复
  $("#drawer-title").textContent = reportId;
  $("#drawer-body").innerHTML = reportDetailHtml(rep, diff);
  $("#drawer-mask").classList.remove("hidden");
  $("#drawer").classList.remove("hidden");
}
function closeDrawer() {
  const mask = $("#drawer-mask"), drawer = $("#drawer");
  mask.classList.add("closing");
  drawer.classList.add("closing");   // 抽屉本体滑右淡出,遮罩同步淡出
  const snap = drawerConclusionSnap; drawerConclusionSnap = null;
  setTimeout(() => {
    for (const el of [mask, drawer]) { el.classList.add("hidden"); el.classList.remove("closing"); }
    restoreConclusionSnapshot(snap);
  }, 250);
}
$("#drawer-mask").addEventListener("click", closeDrawer);
/* ============ 快捷对比:任一报告 vs 同版本最新报告(仅同一评测集) ============ */
async function quickCompare(reportId, evalset = currentEvalset) {
  const set = evalset || "";
  const all = sortReportsNewest(cmdkReports.length ? cmdkReports : await api("/api/reports").catch(() => []));
  const target = all.filter(r => (r.evalset_id || "") === set);
  const rep = target.find(r => r.report_id === reportId);
  if (!rep) { toast(`当前评测集 ${set || "—"} 未找到该报告`, true); return; }
  const latest = target.find(r => r.version === rep.version && r.report_id !== rep.report_id);
  closeDrawer();
  if (!latest) { toast("没有更新的同版本报告可对比(先重跑一次评测)"); return; }
  sessionStorage.setItem("harness_cmp", JSON.stringify({ a: latest.report_id, b: reportId }));
  switchTab("compare");   // renderCompare 渲染完成后自会消费 preset,无需定时器猜时机
}
async function quickCompareVersion(version, evalset = currentEvalset) {
  const set = evalset || "";
  const all = sortReportsNewest(cmdkReports.length ? cmdkReports : await api("/api/reports").catch(() => []));
  const reports = all.filter(r => (r.evalset_id || "") === set);
  if (!reports.length) { toast(`当前评测集 ${set || "—"} 暂无报告可对比`, true); return; }
  const latestOf = v => reports.find(r => r.version === v);
  const cur = latestOf(version);
  if (!cur) { toast(`版本 ${version} 在当前评测集 ${set || "—"} 还没有报告(先运行评测)`, true); return; }
  const order = ["v0", "v1", "v2", "v3", "v4", "v5"];
  const prevV = order[order.indexOf(version) - 1];
  const prev = prevV && latestOf(prevV);
  if (!prev) { toast(`当前评测集 ${set || "—"} 没有 ${prevV || "上一版本"} 的报告可对比`, true); return; }
  sessionStorage.setItem("harness_cmp", JSON.stringify({ a: prev.report_id, b: cur.report_id }));
  switchTab("compare");
}
async function doCompareFromPreset() {
  const preset = sessionStorage.getItem("harness_cmp");
  if (!preset) return;
  sessionStorage.removeItem("harness_cmp");
  const { a, b } = JSON.parse(preset);
  const sa = $("#cmp-a"), sb = $("#cmp-b"), go = $("#cmp-go");
  if (!sa || !sb || !go) return;
  sa.value = a;
  filterCompareB();   // A 变更联动过滤 B;跨评测集的 preset 值仍在选项里,由 /api/compare 的 400 兜底提示
  sb.value = b;
  await doCompare(go);
}
/* ============ 全局快捷键 ============ */
document.addEventListener("keydown", e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    $("#cmdk-mask").classList.contains("hidden") ? openCmdk() : closeCmdk();
  } else if (e.key === "Escape") {
    if (!$("#cmdk-mask").classList.contains("hidden")) closeCmdk();
    if (!$("#sheet-mask").classList.contains("hidden")) closeSheet();
    if (!$("#drawer").classList.contains("hidden")) closeDrawer();
    if (!$("#replay-mask").classList.contains("hidden")) closeReplay();
  }
});
