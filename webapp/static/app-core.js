/* Transportation Harness · 看板应用脚本(core · 基础设施层)
   无构建拆分(TH-04 第二批):经典脚本共享全局作用域,加载顺序 app-core -> app-board -> app-manage。
   本文件职责:图标库/工具/主题/视图分流与登录/健康检查/命令面板/点击轨道环/导航/面板拖拽/PWA */
"use strict";
/* ============ SVG 图标库(Lucide 风格,统一 24 viewBox 线性图标) ============ */
const ICONS = {
  /* —— 核心语义图标(定制:信号灯 · 车道虚线 · 循环节点母题)—— */
  dashboard: '<rect x="3.5" y="4" width="17" height="16" rx="3"/><circle cx="8" cy="8" r="1.3" fill="currentColor" stroke="none"/><circle cx="8" cy="12" r="1.3" fill="currentColor" stroke="none" opacity=".55"/><circle cx="8" cy="16" r="1.3" fill="currentColor" stroke="none" opacity=".3"/><path d="M13 16v-4.5"/><path d="M16.5 16v-7"/>',
  database: '<path d="m12 3 9 4.5-9 4.5L3 7.5 12 3Z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/><path d="M9.5 7.5h5" stroke-dasharray="1.6 1.8"/>',
  scale: '<rect x="3.5" y="4.5" width="7" height="12" rx="2.2"/><rect x="13.5" y="4.5" width="7" height="12" rx="2.2"/><circle cx="7" cy="8.5" r="1.1" fill="currentColor" stroke="none"/><circle cx="7" cy="12.5" r="1.1"/><circle cx="17" cy="8.5" r="1.1"/><circle cx="17" cy="12.5" r="1.1" fill="currentColor" stroke="none"/><path d="M7 16.5v2M17 16.5v2"/><path d="M4.5 21h5"/><path d="M14.5 21h5"/>',
  flask: '<path d="M9.5 3h5"/><path d="M10.5 3v5.2L5.6 17.5A2 2 0 0 0 7.4 20.5h9.2a2 2 0 0 0 1.8-3L13.5 8.2V3"/><path d="M8 15h8" stroke-dasharray="2 2.2"/>',
  rocket: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/><circle cx="14.5" cy="9.5" r="1.4"/>',
  filetext: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
  cycle: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  trend: '<polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/><polyline points="16 7 22 7 22 13"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><circle cx="12" cy="10.8" r="1.6" fill="currentColor" stroke="none"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  unlock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
  target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
  branch: '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  swap: '<path d="M8 3 4 7l4 4"/><path d="M4 7h16"/><path d="m16 21 4-4-4-4"/><path d="M20 17H4"/>',
  inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  activity: '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/><circle cx="2" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="22" cy="12" r="1.2" fill="currentColor" stroke="none"/>',
  layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
  chevR: '<path d="m9 18 6-6-6-6"/>',
  panelLeft: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>',
  arrowR: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  bulb: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>',
  tool: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  gauge: '<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
  settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  spark: '<path d="M12 3l1.9 5.7a1 1 0 0 0 .63.63L20.2 11.2a.57.57 0 0 1 0 1.08l-5.7 1.9a1 1 0 0 0-.63.63L12 20.4a.57.57 0 0 1-1.08 0l-1.9-5.7a1 1 0 0 0-.63-.63l-5.7-1.9a.57.57 0 0 1 0-1.08l5.7-1.9a1 1 0 0 0 .63-.63L11 3a.57.57 0 0 1 1 0z"/><circle cx="11.7" cy="11.9" r="1.1" fill="currentColor" stroke="none"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  book: '<path d="M12 7v14" stroke-dasharray="2.2 2.4"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
};
const icon = (name, size = 18) =>
  `<svg class="ico-svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;
/* ============ 通用工具 ============ */
const LEVELS = ["畅通", "基本畅通", "缓行", "拥堵", "严重拥堵", "数据缺失"];
const LV_KEY = { "畅通": "a", "基本畅通": "b", "缓行": "c", "拥堵": "d", "严重拥堵": "e", "数据缺失": "x" };
const VER_COLOR = { v0: "#95a0b8", v1: "#64748b", v2: "#079455", v3: "#f79009" };
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pct = x => (x * 100).toFixed(1) + "%";
const fmtTs = s => {
  if (!s) return "—";
  const d = String(s).replace(/\D/g, "");
  if (d.length < 8) return String(s);
  const y = d.slice(0, 4), mo = d.slice(4, 6), da = d.slice(6, 8);
  const hm = d.length >= 12 ? ` ${d.slice(8, 10)}:${d.slice(10, 12)}` : "";
  return (y === String(new Date().getFullYear()) ? `${mo}-${da}` : `${y}-${mo}-${da}`) + hm;
};
const lvPill = lv => `<span class="sig lv lv-${LV_KEY[lv] || "x"}"><i></i>${esc(lv)}</span>`;
const pill = p => p === null || p === undefined ? `<span class="sig state-neutral"><i></i>—</span>`
  : (p ? `<span class="sig state-ok"><i></i>PASS</span>` : `<span class="sig state-bad"><i></i>FAIL</span>`);
const deltaTag = d => d > 0.0005 ? `<span class="delta up">▲ ${pct(d)}</span>`
  : (d < -0.0005 ? `<span class="delta down">▼ ${pct(-d)}</span>` : `<span class="delta zero">持平</span>`);
const stopTag = reason => /全部通过/.test(reason) ? `<span class="sig state-ok"><i></i>${esc(reason)}</span>`
  : /收益/.test(reason) ? `<span class="sig state-neutral"><i></i>${esc(reason)}</span>` : `<span class="sig state-warn"><i></i>${esc(reason)}</span>`;
const emptyBox = (ico, title, sub, action = "") =>
  `<div class="empty"><div class="e-ico">${icon(ico, 26)}</div><div class="e-t">${title}</div><div class="e-s">${sub}</div>${action}</div>`;

/* 全局 API 加载条:请求在途时顶缘滑块可见,全部结束(含小延迟防闪烁)后隐藏。
   quiet=true 的调用(如 30s 健康心跳)不点亮进度条,保持界面安静 */
let _inflight = 0;
function apiBusy(delta) {
  _inflight = Math.max(0, _inflight + delta);
  clearTimeout(apiBusy._t);
  if (_inflight > 0) $("#api-progress").classList.add("on");
  else apiBusy._t = setTimeout(() => $("#api-progress").classList.remove("on"), 260);
}
async function api(url, body, method, quiet) {
  const m = method || (body ? "POST" : "GET");
  const opt = body || m !== "GET"
    ? { method: m, headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined } : {};
  let res;
  if (!quiet) apiBusy(1);
  try { res = await fetch(url, opt); }
  catch (e) { throw new Error("无法连接服务器,请确认服务已启动"); }
  finally { if (!quiet) apiBusy(-1); }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const e = new Error(err.detail || `请求失败(${res.status})`);
    e.status = res.status;   // 调用方按状态码分支(如 403 需给放开指引),detail 原文不丢
    throw e;
  }
  return res.json();
}
/* ---- toast:底部居中安全位;撤销类走 FIFO 队列,错误提示立即抢占,普通提示不被队列饿死 ---- */
let _toastCur = null, _toastQueue = [], _toastTimer = null, _toastRescueRaf = 0;
function _toastItem(msg, isErr, opts) {
  const o = opts || {};
  return { msg: String(msg ?? ""), isErr: !!isErr, opts: o,
           key: o.key != null ? String(o.key) : null,
           duration: o.duration || (o.actionLabel ? 8000 : 3400) };
}
/* 清空当前 toast(摘 .show、清 action/innerHTML、置 inert/hidden);隐藏后 .toast-act 不可 Tab 聚焦 */
function hideToast() {
  const el = $("#toast");
  clearTimeout(_toastTimer); _toastTimer = null;
  _toastCur = null;
  _toastQueue = [];
  if (_toastRescueRaf) { cancelAnimationFrame(_toastRescueRaf); _toastRescueRaf = 0; }
  if (!el) return;
  el.classList.remove("show", "err");
  el.innerHTML = "";
  el.inert = true;
  el.hidden = true;
}
/* 使指定 key 的 toast 失效(如草稿确认后,该草稿旧的生成 toast 不再可撤销) */
function invalidateToast(key) {
  if (key == null) return;
  const k = String(key);
  _toastQueue = _toastQueue.filter(it => it.key !== k);
  if (_toastCur && _toastCur.key === k) _toastAdvance();
}
function _toastAdvance() {
  if (!_toastCur) return;
  _toastCur = null;
  if (_toastQueue.length) _toastRender(_toastQueue.shift());
  else hideToast();
}
function _toastRender(item) {
  const el = $("#toast");
  if (!el) return;
  clearTimeout(_toastTimer); _toastTimer = null;
  _toastCur = item;
  const action = item.opts.actionLabel
    ? `<button type="button" class="toast-act">${esc(item.opts.actionLabel)}</button>` : "";
  el.innerHTML = `${icon(item.isErr ? "alert" : "check", 16)}<span>${esc(item.msg)}</span>${action}`;
  el.classList.toggle("err", item.isErr);
  el.classList.remove("show");
  el.hidden = false;
  el.inert = false;
  const actBtn = el.querySelector(".toast-act");
  if (actBtn) actBtn.addEventListener("click", async () => {
    if (_toastCur !== item) return;
    _toastAdvance();
    if (typeof item.opts.onAction === "function") {
      try { await item.opts.onAction(); }
      catch (e) { toast(e && e.message ? e.message : String(e), true); }
    }
  });
  // 布局写完再挂 .show(过渡从终态开始),随后做遮挡救援
  requestAnimationFrame(() => {
    if (_toastCur !== item || !el) return;
    el.classList.add("show");
    rescueToastOverlap();
  });
  _toastTimer = setTimeout(() => {
    if (_toastCur === item) _toastAdvance();
  }, item.duration);
}
/* 显示提示:toast(msg, isErr, opts);无 action 默认 3400ms;actionLabel 即使无 onAction 也渲染 .toast-act */
function toast(msg, isErr = false, opts = {}) {
  const item = _toastItem(msg, isErr, opts);
  if (item.isErr) {   // 错误提示立即抢占不排队;正在展示的撤销 toast 放回队首保留可撤销
    if (_toastCur && _toastCur.opts && _toastCur.opts.actionLabel) _toastQueue.unshift(_toastCur);
    _toastCur = null;
    _toastRender(item);
    return;
  }
  if (item.opts.actionLabel) {
    if (_toastCur) { _toastQueue.push(item); return; }
    _toastRender(item);
    return;
  }
  // 普通提示立即显示,不被撤销队列饿死;当前撤销 toast 放回队首,随后自动补位
  if (_toastCur && _toastCur.opts && _toastCur.opts.actionLabel) _toastQueue.unshift(_toastCur);
  _toastCur = null;
  _toastRender(item);
}
/* toast 与聚焦控件相交时把控件滚到视口中部(不抢焦点);focusin 委托 + rAF 后量 toast 与 activeElement/#baseline-pick 的矩形 */
function rescueToastOverlap() {
  const el = $("#toast");
  if (!el || el.hidden || !el.classList.contains("show")) return;
  const active = document.activeElement;
  const isEl = active && active !== document.body && active !== document.documentElement
    && typeof active.getBoundingClientRect === "function";
  const contains = node => typeof el.contains === "function" && el.contains(node);
  const probe = isEl && !contains(active) ? active : $("#baseline-pick");
  if (!probe || contains(probe) || typeof probe.getBoundingClientRect !== "function") return;
  const r = el.getBoundingClientRect(), p = probe.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0 && p.width > 0 && p.height > 0)) return;
  const ix = Math.max(0, Math.min(r.right, p.right) - Math.max(r.left, p.left));
  const iy = Math.max(0, Math.min(r.bottom, p.bottom) - Math.max(r.top, p.top));
  if (ix * iy <= 0) return;
  try { probe.scrollIntoView({ block: "center" }); } catch {}
}
document.addEventListener("focusin", () => {
  if (_toastRescueRaf) cancelAnimationFrame(_toastRescueRaf);
  _toastRescueRaf = requestAnimationFrame(() => { _toastRescueRaf = 0; rescueToastOverlap(); });
});
/* 结论先行条:全站顶部的数据结论 + 唯一主操作 */
function setConclusion(html, actionLabel, actionFn, subHtml = "") {
  const box = $("#page-conclusion");
  if (!box) return;
  if (!html) {
    box.hidden = true; box.innerHTML = ""; window.__conclusionAction = null; return;
  }
  box.hidden = false;
  window.__conclusionAction = typeof actionFn === "function" ? actionFn : null;
  box.innerHTML = `<div class="concl-text">${html}${subHtml ? `<small>${subHtml}</small>` : ""}</div>`
    + (actionLabel
      ? `<button class="btn concl-action" type="button" onclick="window.__conclusionAction && window.__conclusionAction(this)">${esc(actionLabel)}</button>`
      : "");
}
/* 下载 / 复制:导出报告、导出 case、命令面板共用 */
function downloadJson(name, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {   // 非安全上下文回退:隐藏 textarea + execCommand
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch {}
    ta.remove();
    return ok;
  }
}
/* 弹层退场:先播 .closing 动画,播完再真正隐藏(怎么进来就怎么出去) */
function animateHide(mask, after) {
  if (mask.classList.contains("closing") || mask.classList.contains("hidden")) return;
  mask.classList.add("closing");
  clearTimeout(mask._hideT);   // 计时器挂在元素上:退场途中被重新激活时可在 showView 里精确取消
  mask._hideT = setTimeout(() => {
    mask.classList.add("hidden");
    mask.classList.remove("closing");
    if (after) after();
  }, 190);
}
async function withBusy(btn, fn) {
  if (!btn) return fn();
  const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = `${icon("cycle", 15)} 运行中…`;
  try { return await fn(); }
  catch (e) { toast(e && e.message ? e.message : String(e), true); }
  finally { btn.disabled = false; btn.innerHTML = old; }
}
/* 样式化确认弹窗(替代原生 confirm):返回 Promise,await 后拿布尔 */
let _confirmResolve = null;
function askConfirm(title, text, opts = {}) {
  if (_confirmResolve) settleConfirm(false);   // 前一次未结算:按取消收场,防悬挂
  $("#confirm-title").textContent = title;
  $("#confirm-text").textContent = text;
  $("#confirm-ico").innerHTML = icon(opts.icon || "trash", 16);
  const yes = $("#confirm-yes");
  yes.className = "btn" + (opts.danger === false ? "" : " danger");
  yes.textContent = opts.yes || "确认删除";
  $("#confirm-no").textContent = opts.no || "取消";
  $("#confirm-mask").classList.remove("hidden");
  setTimeout(() => yes.focus(), 80);
  return new Promise(res => { _confirmResolve = res; });
}
function settleConfirm(v) {
  const res = _confirmResolve; _confirmResolve = null;
  animateHide($("#confirm-mask"));
  if (res) res(v);
}
/* 等待 async 渲染产物就绪后执行(渲染含多次取数,固定延时必竞态);超时静默放弃 */
function whenReady(get, cb, timeout = 6000) {
  const t0 = performance.now();
  (function tick() {
    const v = get();
    if (v) return cb(v);
    if (performance.now() - t0 > timeout) return;
    setTimeout(tick, 70);
  })();
}
/* 进度条无需动画:各渲染器直接把终态 width 写进内联 style */

/* 即时回顶:桌面滚 #scroll-area(内部滚动容器),≤960px 外壳纵向堆叠后滚 window(即时,不引入 smooth) */
function scrollToTop() {
  const scroller = $("#scroll-area");
  if (scroller) {
    if (typeof scroller.scrollTo === "function") scroller.scrollTo({ top: 0 });
    if (typeof scroller.scrollTop === "number") scroller.scrollTop = 0;
  }
  if (typeof window.scrollTo === "function") window.scrollTo(0, 0);
}

function switchTab(tab) {
  try { sessionStorage.setItem("harness_tab", tab); } catch {}  // 刷新工作台后恢复所在页签
  $$(".nav-item[data-tab]").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  const [t, sub] = TITLES[tab] || TITLES.dashboard;
  const titleEl = $("#page-title"), subEl = $("#page-sub");
  if (titleEl) titleEl.textContent = t;
  if (subEl) subEl.textContent = sub;
  setConclusion("正在汇总当前评测状态…", null);   // 各渲染器完成取数后写入带基线的结论句
  $$("main section").forEach(s => s.classList.toggle("active", s.id === "tab-" + tab));
  scrollToTop();
  const taskFn = typeof TASK_RENDERERS !== "undefined" && TASK_RENDERERS[tab];
  const pageFn = typeof renderers !== "undefined" && renderers[tab];
  const hasTask = !!taskFn;
  const appEl = $("#app");
  if (appEl) appEl.classList.toggle("has-task", hasTask);
  if (taskFn) taskFn();   // 任务页:同时渲染左栏列表与中栏工作区
  else if (pageFn) pageFn();
}

/* 减弱动态开关:回放直出/轨道环共用 */
const REDUCED = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
/* ============ 主题(明/暗) ============ */
/* 即时落主题(不做颜色补间/圆形揭示) */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("harness_theme", theme); } catch {}
  $$("[data-theme-toggle]").forEach(btn => { btn.innerHTML = icon(theme === "dark" ? "sun" : "moon", 14); });
  document.querySelector('meta[name="theme-color"]')   // 移动端状态栏/标题栏随主题联动
    ?.setAttribute("content", theme === "dark" ? "#101012" : "#f4f4f5");
  applyHeroTheme();   // 欢迎页/登录页与工作台共用同一主题,不再各存一份
}
$$("[data-theme-toggle]").forEach(btn =>
  btn.addEventListener("click", () => toggleTheme()));
applyTheme(document.documentElement.dataset.theme || "light");

/* 欢迎页/登录页主题:与工作台同步(同一 data-theme,两处按钮等效) */
function applyHeroTheme() {
  const light = document.documentElement.dataset.theme === "light";
  $("#view-welcome").classList.toggle("hero-light", light);
  $("#view-login").classList.toggle("hero-light", light);
  $$("[data-hero-toggle]").forEach(btn => { btn.innerHTML = icon(light ? "moon" : "sun", 14); });
}
$$("[data-hero-toggle]").forEach(btn =>
  btn.addEventListener("click", () => toggleTheme()));
/* ============ 视图分流与登录 ============ */
const views = { welcome: $("#view-welcome"), login: $("#view-login"), app: $("#app") };
/* 主题切换统一入口(无参兼容命令面板/键盘):即时切换明暗 */
function toggleTheme() {
  applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
}

/* 视图切换(开始页 ↔ 登录 ↔ 工作台):即时显隐,不做纵深推拉/快照形变 */
function showView(name) {
  for (const [k, el] of Object.entries(views)) {
    if (k === name) {
      clearTimeout(el._hideT);
      el.classList.remove("closing", "hidden");
    } else if (!el.classList.contains("hidden")) {
      clearTimeout(el._hideT);
      el.classList.remove("closing");
      el.classList.add("hidden");
    }
  }
  try { sessionStorage.setItem("harness_view", name); } catch {}  // 供刷新后就地恢复
}
function showWelcome() { showView("welcome"); }
function showLogin() {
  const err = $("#login-err"); if (err) err.innerHTML = "";
  showView("login");
  const user = $("#login-user");
  if (user && typeof user.focus === "function") user.focus();
}
function showApp(username) {
  const name = username || "A";
  const un = $("#user-name"); if (un) un.textContent = name;
  const ua = $("#user-avatar"); if (ua) ua.textContent = (name[0] || "A").toUpperCase();
  const ur = $("#user-row"); if (ur && ur.style) ur.style.display = "";
  showView("app");
  let tab = null;
  try { tab = sessionStorage.getItem("harness_tab"); } catch {}
  const taskOk = typeof TASK_RENDERERS !== "undefined" && TASK_RENDERERS[tab];
  const pageOk = typeof renderers !== "undefined" && renderers[tab];
  switchTab(taskOk || pageOk ? tab : "dashboard");
  if (typeof loadHealth === "function") loadHealth();
  if (typeof initAiPanel === "function") initAiPanel();
}
async function enterApp() {
  try { showApp((await api("/api/auth/me")).username); }
  catch { showLogin(); }
}
async function boot() {
  if (window.__booted) return;   // 幂等护栏:app-core 与 app-manage 双入口只真正启动一次
  window.__booted = true;
  loadHealth();
  const who = async () => { try { return (await api("/api/auth/me")).username; } catch { return null; } };
  // 刷新(同标签页重载):停在离开时的视图;全新打开:已登录 → 欢迎页,未登录 → 登录页
  let navType = "navigate";
  try { navType = (performance.getEntriesByType("navigation")[0] || {}).type || "navigate"; } catch {}
  if (navType === "reload") {
    let v = null;
    try { v = sessionStorage.getItem("harness_view"); } catch {}
    if (v === "welcome") return;
    if (v === "login") return showLogin();
    if (v === "app") { const u = await who(); if (u) return showApp(u); return showLogin(); }
  }
  const u = await who();
  /* 等待鉴权期间用户可能已自行导航(弱网/慢回包):已进入工作台则不再落回壳视图 */
  if (views.app.classList.contains("hidden") === false) return;
  if (u) showWelcome(); else showLogin();
}
async function doLogin(btn) {
  const old = btn.textContent; btn.disabled = true; btn.textContent = "登录中…";
  $("#login-err").innerHTML = "";
  try {
    const out = await api("/api/auth/login", {
      username: $("#login-user").value.trim(), password: $("#login-pass").value,
    });
    showWelcome(); toast(`欢迎回来,${out.username}`);
    // 初始口令未改时业务接口是 403 门禁状态:立刻引导改密,而不是让用户逐页撞 403
    const h = await api("/api/health");
    if (h.default_credentials) {
      openPasswordModal();
      $("#pw-err").innerHTML = `<div class="hint warn">${icon("alert", 15)}
        <span>初始口令尚未修改:改掉口令之前,业务接口一律 403,看板各页暂无数据。请设置新口令。</span></div>`;
    }
  } catch (e) {
    $("#login-err").innerHTML = `<div id="login-hint" style="display:block;background:rgba(240,68,56,.12);border-color:rgba(240,68,56,.4);color:#fda29b">${esc(e.message)}</div>`;
  } finally { btn.disabled = false; btn.textContent = old; }
}
async function doLogout() {
  try { await api("/api/auth/logout", {}); } catch {}
  toast("已退出登录");
  showLogin();
}
function openPasswordModal() {
  $("#pw-old").value = ""; $("#pw-new").value = ""; $("#pw-new2").value = ""; $("#pw-err").innerHTML = "";
  $("#modal-mask").classList.remove("hidden");
}
function closeModal() { animateHide($("#modal-mask")); }
async function doChangePassword(btn) {
  const nw = $("#pw-new").value, nw2 = $("#pw-new2").value;
  $("#pw-err").innerHTML = "";
  if (nw !== nw2) { $("#pw-err").innerHTML = `<div class="hint warn">${icon("alert", 15)}<span>两次输入的新密码不一致</span></div>`; return; }
  const old = btn.textContent; btn.disabled = true; btn.textContent = "保存中…";
  try {
    await api("/api/auth/password", { old_password: $("#pw-old").value, new_password: nw });
    closeModal(); toast("密码已修改,业务接口已开放");
    loadHealth();  // 刷新 default_credentials 状态(登录页提示随之消失)
  } catch (e) {
    $("#pw-err").innerHTML = `<div class="hint warn">${icon("alert", 15)}<span>${esc(e.message)}</span></div>`;
  } finally { btn.disabled = false; btn.textContent = old; }
}
$("#modal-mask").addEventListener("click", e => { if (e.target === $("#modal-mask")) closeModal(); });
$("#confirm-mask").addEventListener("click", e => { if (e.target === $("#confirm-mask")) settleConfirm(false); });
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && !$("#confirm-mask").classList.contains("hidden")) settleConfirm(false);
  else if (e.key === "Escape" && !$("#modal-mask").classList.contains("hidden")) closeModal();
});
/* ============ 健康检查 ============ */
let _healthFails = 0;
async function loadHealth(silent = false) {
  try {
    const [h, llm] = await Promise.all([
      api("/api/health", null, "GET", true), api("/api/llm/status", null, "GET", true).catch(() => null)]);
    _healthFails = 0;
    $("#side-ver").textContent = "v" + (h.app_version || "1.5.0");
    $("#side-llm").textContent = llm ? (llm.configured ? `LLM:${llm.model}` : "LLM:Mock") : "LLM:—";
    $("#health-dot").classList.remove("off");
    $("#health-text").textContent = `服务在线 · ${h.case_count} cases`;
    $("#health-chip").innerHTML = `${icon("database", 13)} ${h.case_count} cases · ${h.report_count} 报告`;
    $("#auth-chip").innerHTML = h.auth_mode === "open"
      ? `${icon("unlock", 13)} 演示模式` : `${icon("lock", 13)} 登录模式`;
    $("#login-hint").style.display = h.default_credentials ? "block" : "none";
    const ws = $("#welcome-stats");
    if (ws && !silent) {
      ws.innerHTML = `
      <div class="hstat"><b>${icon("database", 18)}<span class="num">${h.case_count}</span></b>replaycase 用例</div>
      <div class="hstat"><b>${icon("filetext", 18)}<span class="num">${h.report_count}</span></b>评测报告归档</div>
      <div class="hstat"><b>${icon("branch", 18)}<span class="num">${h.versions.length}</span></b>管线版本</div>`;
    }
  } catch {
    _healthFails++;
    if (_healthFails >= 2) {   // 连续两次失败才判离线:心跳对瞬时抖动容错
      $("#health-dot").classList.add("off");
      $("#health-text").textContent = "服务离线";
    }
  }
}
/* 健康心跳:工作台可见期间每 30s 静默刷新;后台页签跳过,回到前台立即补一次 */
setInterval(() => {
  if (!document.hidden && views.app && !views.app.classList.contains("hidden")) loadHealth(true);
}, 30000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && views.app && !views.app.classList.contains("hidden")) loadHealth(true);
});
/* ============ 命令面板(Ctrl/⌘+K) ============ */
let cmdkItems = [], cmdkSel = 0, cmdkReports = [];

async function cmdkActions() {
  const nav = [
    ["dashboard", "评测看板", "dashboard", "页面"],
    ["cases", "Case 管理", "database", "页面"],
    ["compare", "版本对比", "scale", "页面"],
    ["analyze", "分析提交", "flask", "页面"],
    ["settings", "设置", "settings", "页面"],
  ].map(([tab, name, ico, cat]) => ({
    ico, label: name, cat,
    run: () => { if (views.app.classList.contains("hidden")) enterApp().then(() => switchTab(tab)); else switchTab(tab); },
  }));
  nav.push({ ico: "spark", label: "智能助手", cat: "页面",
    run: () => { if (views.app.classList.contains("hidden")) enterApp().then(() => setAiOpen(true)); else setAiOpen(true); } });
  const cmds = [
    { ico: "cycle", label: "运行完整自进化循环", cat: "命令",
      run: () => { switchTab("dashboard");
        whenReady(() => [...$$("#tab-dashboard button")].find(x => x.textContent.includes("运行完整自进化循环")),
          b => runEvolve(b)); } },
    { ico: "play", label: "回放最近一次自进化", cat: "命令",
      run: async () => {
        if (views.app.classList.contains("hidden")) await enterApp();
        const evos = await api("/api/evolutions").catch(() => []);
        if (!evos.length) { toast("还没有进化记录 —— 先运行一次完整自进化", true); return; }
        replayEvolution(evos[0].evolution_id);
      } },
    { ico: "database", label: "导出全部 case JSON", cat: "命令",
      run: async () => {
        const all = await api("/api/cases").catch(() => []);
        if (!all.length) { toast("case 库为空,无可导出", true); return; }
        downloadJson(`replaycases_${new Date().toISOString().slice(0, 10)}.json`, all);
        toast(`已导出 ${all.length} 条 case`);
      } },
    { ico: "panelLeft", label: "展开 / 收起任务区", cat: "命令", run: () => setTaskCollapsed() },
    { ico: "chevR", label: "展开 / 收起侧栏", cat: "命令", run: () => setSideCollapsed() },
    { ico: "sun", label: "切换明暗主题", cat: "命令",
      run: () => toggleTheme() },   // 无坐标/无参:即时切换明暗
    { ico: "book", label: "打开文档中心", cat: "命令", run: () => window.open("/help", "_blank") },
    { ico: "logout", label: "退出登录", cat: "命令", run: () => doLogout() },
  ];
  const reports = await api("/api/reports").catch(() => []);
  cmdkReports = reports;
  const repItems = reports.slice(0, 12).map(r => ({
    ico: "filetext", label: `${r.report_id}(${r.version} ${pct(r.accuracy)})`, cat: "报告",
    run: () => {
      if (views.app.classList.contains("hidden")) enterApp();
      setTimeout(() => showReport(r.report_id), 250);  // 直接开抽屉,无需切 Tab
    },
  }));
  return [...nav, ...cmds, ...repItems];
}

function renderCmdk(q = "") {
  const kw = q.trim().toLowerCase();
  cmdkItems = cmdkAll.filter(it => !kw
    || it.label.toLowerCase().includes(kw) || it.cat.toLowerCase().includes(kw));
  cmdkSel = 0;
  const list = $("#cmdk-list");
  if (list) {
    list.setAttribute("role", "listbox");
    list.innerHTML = cmdkItems.length ? cmdkItems.map((it, i) => `
    <div class="cmdk-item ${i === cmdkSel ? "sel" : ""}" id="cmdk-opt-${i}" role="option" aria-selected="${i === cmdkSel}" data-i="${i}" onclick="runCmdkItem(${i})">
      <span class="ck-ico">${icon(it.ico, 14)}</span>${esc(it.label)}<small>${esc(it.cat)}</small>
    </div>`).join("") : `<div class="cmdk-empty">没有匹配项</div>`;
  }
  const input = $("#cmdk-input");
  if (input) {
    input.setAttribute("aria-expanded", "true");
    if (cmdkItems.length) input.setAttribute("aria-activedescendant", `cmdk-opt-${cmdkSel}`);
    else input.removeAttribute("aria-activedescendant");
  }
}
function runCmdkItem(i) {
  const it = cmdkItems[i];
  if (!it) return;
  cmdkItems = []; cmdkAll = [];   // 一次性消费,防重入
  closeCmdk();
  try { it.run(); } catch (e) { toast(e.message || String(e), true); }
}
let cmdkAll = [];
async function openCmdk() {
  if (cmdkAll.length === 0) cmdkAll = await cmdkActions();
  $("#cmdk-mask").classList.remove("hidden");
  const input = $("#cmdk-input");
  input.value = ""; renderCmdk();
  input.setAttribute("aria-expanded", "true");
  setTimeout(() => input.focus(), 30);
}
function closeCmdk() {
  const input = $("#cmdk-input");
  if (input) {
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }
  animateHide($("#cmdk-mask"));
}
$("#cmdk-mask").addEventListener("click", e => { if (e.target === $("#cmdk-mask")) closeCmdk(); });
$("#cmdk-input").addEventListener("input", e => renderCmdk(e.target.value));
$("#cmdk-input").addEventListener("keydown", e => {
  if (e.key === "ArrowDown") { e.preventDefault(); cmdkSel = Math.min(cmdkSel + 1, cmdkItems.length - 1); }
  else if (e.key === "ArrowUp") { e.preventDefault(); cmdkSel = Math.max(cmdkSel - 1, 0); }
  else if (e.key === "Enter") {
    e.preventDefault();
    const el = $$("#cmdk-list .cmdk-item")[cmdkSel];
    if (el) runCmdkItem(parseInt(el.dataset.i, 10));
    return;
  }
  else return;
  const items = $$("#cmdk-list .cmdk-item");
  items.forEach((el, i) => {
    el.classList.toggle("sel", i === cmdkSel);
    el.setAttribute("aria-selected", String(i === cmdkSel));
  });
  items[cmdkSel]?.scrollIntoView({ block: "nearest" });
  const input = $("#cmdk-input");
  if (input && items.length) input.setAttribute("aria-activedescendant", `cmdk-opt-${cmdkSel}`);
});
/* ============ 导航 ============ */
/* 手机菜单:状态/主题/账号收进顶栏菜单按钮(≤640px) */
function toggleMobileMenu(force) {
  const app = $("#app"), btn = $("#mobile-menu-btn");
  const next = force === undefined ? !app.classList.contains("mobile-menu-open") : !!force;
  app.classList.toggle("mobile-menu-open", next);
  if (btn) btn.setAttribute("aria-expanded", String(next));
}
const TITLES = {
  dashboard: ["评测看板", "四站闭环:badcase → 评测集 → 验证 → 归档"],
  cases: ["Case 管理", "badcase 反馈站:把线上反馈沉淀为可重放的评测用例"],
  compare: ["版本对比", "验证与归档站:逐 case 差分守护每一次迭代不引入回归"],
  analyze: ["分析提交", "用任意版本的管线分析任意数据集"],
  settings: ["设置", "运行时配置托管:看板直接读写服务器 .env,热生效项免重启"],
};
// 图标注入(HTML 里用 data-ico 占位,避免重复书写长 SVG)
$$("[data-ico]").forEach(el => { el.innerHTML = icon(el.dataset.ico, el.dataset.icoSize || 18); });
document.querySelector(".nav-scroll").addEventListener("click", e => {
  const btn = e.target.closest("button[data-tab]");
  if (btn) { toggleMobileMenu(false); switchTab(btn.dataset.tab); }
});
// AI 右栏侧轨:任何页面都可展开 / 收起智能助手
$("#ai-rail").addEventListener("click", () => setAiOpen());
/* ============ 面板宽度拖拽(导航 / 任务区 / AI 面板,宽度记忆于 localStorage) ============ */
const PANE_DEFS = {
  side: { min: 64, max: 280, base: 248, delta: 1 },     // 拖左收窄至图标轨;拖右至 280 恰好容下完整内容
  task: { min: 208, max: 400, base: 272, delta: 1 },
  ai:   { min: 300, max: 560, base: 396, delta: -1 },   // 面板在右侧:拖左加宽
};
const PANE_STORE = "harness_pane_w";
const WORKSPACE_MIN = 560;   // 中栏工作区保底宽度;再窄由容器查询转为纵向堆叠
const FIXED_CHROME = 51;     // 三个拖拽柄 15px + AI 侧轨 36px,不随拖拽变化

function panePx(name) {
  // 宽度真值源 = CSS 变量;不读 getBoundingClientRect,避免展开动画未结束时取到中间值
  const v = parseFloat(document.documentElement.style.getPropertyValue(`--pane-${name}`));
  return Number.isNaN(v) ? PANE_DEFS[name].base : v;
}
function setPaneWidth(name, px, persist = true) {
  const def = PANE_DEFS[name];
  const aiOpen = $("#aipanel").classList.contains("open");
  const others = Object.keys(PANE_DEFS)
    .filter(n => n !== name && (n !== "ai" || aiOpen))
    .reduce((sum, n) => sum + panePx(n), 0);
  const max = Math.min(def.max, innerWidth - others - WORKSPACE_MIN - FIXED_CHROME);
  const w = Math.round(Math.min(Math.max(px, def.min), Math.max(def.min, max)));
  document.documentElement.style.setProperty(`--pane-${name}`, w + "px");
  if (persist) {
    const all = paneWidths(); all[name] = w;
    try { localStorage.setItem(PANE_STORE, JSON.stringify(all)); } catch {}
  }
}
function paneWidths() {
  try { return JSON.parse(localStorage.getItem(PANE_STORE)) || {}; } catch { return {}; }
}
(function initPaneResize() {
  const saved = paneWidths();
  for (const name of Object.keys(PANE_DEFS)) {
    if (typeof saved[name] === "number") setPaneWidth(name, saved[name], false);
  }
  $$(".pane-resizer").forEach(handle => {
    const name = handle.dataset.resize;
    let startX = 0, startW = 0;
    handle.addEventListener("pointerdown", e => {
      if (name === "ai" && !$("#aipanel").classList.contains("open")) return;
      startX = e.clientX;
      startW = panePx(name);
      try { handle.setPointerCapture(e.pointerId); } catch {}  // 某些合成/触控环境会抛,不阻塞拖拽
      handle.classList.add("dragging");
      document.body.classList.add("col-resizing");
    });
    handle.addEventListener("pointermove", e => {
      if (!handle.classList.contains("dragging")) return;
      setPaneWidth(name, startW + (e.clientX - startX) * PANE_DEFS[name].delta);
    });
    const stop = () => {
      handle.classList.remove("dragging");
      document.body.classList.remove("col-resizing");
    };
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
    handle.addEventListener("dblclick", () => {   // 双击恢复默认宽度
      const all = paneWidths(); delete all[name];
      try { localStorage.setItem(PANE_STORE, JSON.stringify(all)); } catch {}
      document.documentElement.style.removeProperty(`--pane-${name}`);
    });
  });
  // 窗口缩放后重新钳制:面板按已存宽度收敛,工作区不会被挤到显示不全
  let resizeRaf = 0;
  window.addEventListener("resize", () => {
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      const saved = paneWidths();
      for (const name of Object.keys(PANE_DEFS)) {
        if (typeof saved[name] === "number") setPaneWidth(name, saved[name], false);
      }
    });
  });
})();
// 登录框回车提交
$("#view-login").addEventListener("keydown", e => {
  if (e.key === "Enter" && document.activeElement && document.activeElement.tagName === "INPUT") {
    const btn = $("#view-login .btn"); if (btn && !btn.disabled) doLogin(btn);
  }
});
// 长页面回到顶部;顶栏离开顶部后落影,增强滚动层次
// 桌面由 #scroll-area 内部滚动驱动;≤960px 时 .main 转 overflow:visible,实际滚动在 window
const scrollArea = $("#scroll-area");
function scrollYNow() {
  return Math.max(
    (scrollArea && scrollArea.scrollTop) || 0,
    (typeof window.scrollY === "number" ? window.scrollY : 0)
      || (document.documentElement && document.documentElement.scrollTop) || 0
      || (document.body && document.body.scrollTop) || 0,
  );
}
function syncScrollChrome() {
  const y = scrollYNow();
  const backTop = $("#back-top"), topbar = $(".topbar");
  if (backTop) backTop.classList.toggle("show", y > 420);
  if (topbar) topbar.classList.toggle("scrolled", y > 8);
}
$("#back-top").addEventListener("click", () => { scrollToTop(); syncScrollChrome(); });
if (scrollArea) scrollArea.addEventListener("scroll", syncScrollChrome, { passive: true });
window.addEventListener("scroll", syncScrollChrome, { passive: true });
/* 控制台小彩蛋:给看控制台的工程师一句话 */
try { console.log(
  "%c Transportation Harness %c 评测驱动 / 回归守护 / 持续进化 ",
  "background:#4f46e5;color:#fff;padding:3px 8px;border-radius:4px 0 0 4px;font:700 12px/1.7 'Segoe UI',sans-serif",
  "background:#eef1ff;color:#4338ca;padding:3px 8px;border-radius:0 4px 4px 0;font:600 12px/1.7 'Segoe UI',sans-serif",
  "\nCtrl/\u2318+K 命令面板 \u00b7 Web / \u5c0f\u7a0b\u5e8f / CLI 三端同一套 API \u00b7 \u4e00\u5207\u7686 JSON",
); } catch (e) {}
/* ============ PWA:Service Worker / 安装 / 离线提示 ============ */
// beforeinstallprompt 可能在脚本执行早期触发,监听需最先挂上
let _pwaInstallEvent = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  _pwaInstallEvent = e;
  const btn = $("#pwa-install");
  if (btn) btn.style.display = "";
});
window.addEventListener("appinstalled", () => {
  const btn = $("#pwa-install");
  if (btn) btn.style.display = "none";
  toast("已安装到设备,可从桌面 / 主屏幕打开");
});
(function setupPwa() {
  const btn = $("#pwa-install");
  if (btn) btn.addEventListener("click", async () => {
    if (!_pwaInstallEvent) return;
    _pwaInstallEvent.prompt();
    const choice = await _pwaInstallEvent.userChoice;
    if (choice.outcome === "accepted") btn.style.display = "none";
    _pwaInstallEvent = null;
  });
  if (!("serviceWorker" in navigator)) return;
  if (!window.isSecureContext) {
    // 公网 http IP 属非安全上下文:浏览器禁用 SW,优雅降级,功能不受影响
    console.info("[PWA] 非安全上下文(需 localhost / HTTPS),Service Worker 未注册。");
    return;
  }
  window.addEventListener("load", async () => {
    try {
      const reg = await navigator.serviceWorker.register("/sw.js");
      reg.addEventListener("updatefound", () => {
        const sw = reg.installing;
        if (!sw) return;
        sw.addEventListener("statechange", () => {
          if (sw.state === "installed" && navigator.serviceWorker.controller) {
            toast("新版本已就绪,刷新页面即可生效");
          }
        });
      });
    } catch (err) {
      console.info("[PWA] Service Worker 注册失败(不影响使用):", err);
    }
  });
  window.addEventListener("offline", () => toast("网络已断开,展示的是离线缓存数据", true));
  window.addEventListener("online", () => toast("网络已恢复"));
})();
