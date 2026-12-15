// 前端回归驱动器:在最小 DOM / View Transition 桩里加载真实 app-core.js,
// 复现「欢迎页→工作台」过渡未收场时用户已点别的页签(新过渡抢先跳过旧过渡)的时序。
// 用法:node tests/fixtures/showapp_vt_harness.mjs <webapp/static/app-core.js>;stdout 输出 JSON。
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(process.argv[2], "utf8");

function makeEl(id, hidden = false) {
  const classes = new Set(hidden ? ["hidden"] : []);
  return {
    id,
    classList: {
      add: (...cs) => cs.forEach(c => classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
      contains: c => classes.has(c),
    },
    dataset: {},
    style: { display: "", setProperty() {}, removeProperty() {} },
    textContent: "", innerHTML: "", value: "", offsetWidth: 0,
    addEventListener() {}, removeEventListener() {},
    setAttribute() {}, getAttribute: () => null,
    querySelector: () => null, querySelectorAll: () => [],
    closest: () => null, scrollTo() {}, focus() {}, click() {},
    appendChild() {}, remove() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }),
  };
}

class FakeViewTransition {
  constructor() {
    this.state = "running";
    const ready = {};
    const finished = {};
    this.ready = new Promise((res, rej) => { ready.res = res; ready.rej = rej; });
    this.finished = new Promise((res, rej) => { finished.res = res; finished.rej = rej; });
    this._ready = ready;
    this._finished = finished;
    this.ready.catch(() => {});
    this.finished.catch(() => {});
  }
  skip() {   // 浏览器:新过渡开始时,旧过渡的 ready / finished 以 AbortError 拒绝
    if (this.state !== "running") return;
    this.state = "skipped";
    const err = new Error("Transition was skipped");
    err.name = "AbortError";
    this._ready.rej(err);
    this._finished.rej(err);
  }
  finish() {
    if (this.state !== "running") return;
    this.state = "finished";
    this._ready.res();
    this._finished.res();
  }
}

function makeEnv({ storedTab = "settings" } = {}) {
  const makeStore = init => {
    const map = new Map(Object.entries(init));
    return {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)); },
      removeItem: k => { map.delete(k); },
    };
  };
  const sessionStorage = makeStore({ harness_tab: storedTab, harness_view: "app" });
  const localStorage = makeStore({ harness_theme: "light" });

  const els = new Map();
  const el = sel => {
    if (!els.has(sel)) {
      const id = sel.replace(/^#/, "");
      els.set(sel, makeEl(id, id === "view-login" || id === "app"));
    }
    return els.get(sel);
  };

  const transitions = [];
  let current = null;
  const document = {
    hidden: false,
    documentElement: makeEl("html"),
    body: makeEl("body"),
    activeElement: null,
    addEventListener() {}, removeEventListener() {},
    querySelector(sel) {
      if (sel === "main section.page.active") return null;
      if (typeof sel === "string" && sel.startsWith("#") && !sel.includes(" ")) return el(sel);
      return makeEl("generic");
    },
    querySelectorAll: () => [],
    getElementById: id => el("#" + id),
    createElement: tag => makeEl(tag),
    startViewTransition(callback) {
      if (current) current.skip();
      const vt = new FakeViewTransition();
      transitions.push(vt);
      current = vt;
      callback();   // 同步落地 DOM 交换,便于确定性地驱动切换时序
      return vt;
    },
  };

  let now = 0;
  let nextTimer = 1;
  const timers = new Map();
  const advance = ms => {
    now += ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at);
      if (!due.length) return;
      const [id, t] = due[0];
      timers.delete(id);
      t.fn();
    }
  };
  const windowObj = {
    addEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    isSecureContext: false,
  };
  const ctx = vm.createContext({
    console: { log() {}, info() {}, warn() {}, error() {} },
    document, window: windowObj, navigator: {},
    localStorage, sessionStorage,
    matchMedia: windowObj.matchMedia,
    Element: class Element {},
    performance: { now: () => now },
    setTimeout: (fn, ms = 0) => { const id = nextTimer++; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout: id => { timers.delete(id); },
    setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: fn => { const id = nextTimer++; timers.set(id, { fn: () => fn(now), at: now + 16 }); return id; },
    cancelAnimationFrame: id => { timers.delete(id); },
    fetch: () => new Promise(() => {}),
    Promise,
  });
  ctx.globalThis = ctx;
  vm.runInContext(source + "\n;globalThis.__app = { showApp, showView, switchTab, views };", ctx);
  const app = ctx.__app;
  const calls = [];
  ctx.__calls = calls;
  vm.runInContext(`{
    const realSwitchTab = switchTab;
    switchTab = function (tab) { __calls.push(tab); return realSwitchTab(tab); };
    __app.switchTab = switchTab;
  }`, ctx);
  // app-manage.js(app-core.js 之后加载)才定义的接线与入口
  ctx.renderers = { settings: () => {}, cases: () => {} };
  ctx.TASK_RENDERERS = {};
  ctx.initAiPanel = () => {};
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return { app, transition: transitions, calls, advance, flush, sessionStorage };
}

async function scenario(skip) {
  const env = makeEnv();
  env.app.showApp("smoke");
  if (skip) {
    // 3.14 的视图过渡还在途时,用户点了「Case 管理」:新过渡抢先把旧过渡跳过
    env.app.switchTab("cases");
  } else {
    env.transition.at(-1).finish();
  }
  await env.flush();
  const immediate = [...env.calls];
  env.advance(1000);   // 越过 showApp 的 900ms 兜底:确认它不会迟来抢切
  await env.flush();
  return {
    immediate,
    later: [...env.calls],
    viewTransitions: env.transition.map(vt => vt.state),
    storedTab: env.sessionStorage.getItem("harness_tab"),
  };
}

const results = { skip: await scenario(true), finish: await scenario(false) };
process.stdout.write(JSON.stringify(results));
