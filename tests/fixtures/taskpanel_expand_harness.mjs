// 前端回归驱动器:从 app-manage.js 取出真实的 setTaskCollapsed,在最小 DOM 桩里
// 覆盖窄屏展开 / 桌面展开 / 窄屏收起三条路径,记录是否触发滚动。
// 用法:node tests/fixtures/taskpanel_expand_harness.mjs <webapp/static/app-manage.js>;stdout 输出 JSON。
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(process.argv[2], "utf8");

function extractFunction(src, name) {
  const hit = new RegExp(`\\bfunction\\s+${name}\\s*\\([^)]*\\)\\s*\\{`).exec(src);
  if (!hit) throw new Error(`app-manage.js 缺少函数 ${name}`);
  let depth = 0;
  for (let i = hit.index + hit[0].length - 1; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(hit.index, i + 1);
    }
  }
  throw new Error(`app-manage.js 函数 ${name} 的花括号不配平`);
}

const fnSource = extractFunction(source, "setTaskCollapsed");

function makeClassList(initial = []) {
  const classes = new Set(initial);
  return {
    add: (...cs) => cs.forEach(c => classes.add(c)),
    remove: (...cs) => cs.forEach(c => classes.delete(c)),
    toggle: (c, force) => {
      const on = force === undefined ? !classes.has(c) : !!force;
      if (on) classes.add(c); else classes.delete(c);
      return on;
    },
    contains: c => classes.has(c),
  };
}

function run({ narrow, initiallyCollapsed, callWith }) {
  const panelScroll = [];
  const windowScroll = [];
  const stored = new Map();
  const app = { classList: makeClassList(initiallyCollapsed ? ["task-collapsed"] : []), dataset: {} };
  const panel = {
    scrollIntoView: (...args) => panelScroll.push(args.length ? args[0] ?? null : null),
  };
  const elements = { "#app": app, "#taskpanel": panel };
  const windowObj = {
    matchMedia: query => ({
      matches: narrow && query.includes("960px"),
      addEventListener() {}, removeEventListener() {},
    }),
    scrollTo: (...args) => windowScroll.push(args),
  };
  const ctx = vm.createContext({
    $: sel => elements[sel] ?? null,
    window: windowObj,
    document: { querySelector: sel => elements[sel] ?? null },
    localStorage: {
      getItem: k => (stored.has(k) ? stored.get(k) : null),
      setItem: (k, v) => stored.set(k, String(v)),
      removeItem: k => stored.delete(k),
    },
    setTimeout: () => 0,
    clearTimeout() {},
  });
  vm.runInContext(`${fnSource}\n;globalThis.__setTaskCollapsed = setTaskCollapsed;`, ctx);
  if (callWith === null) ctx.__setTaskCollapsed();
  else ctx.__setTaskCollapsed(callWith);
  return {
    collapsed: app.classList.contains("task-collapsed"),
    stored: stored.get("harness_task_collapsed") ?? null,
    panelScroll,
    windowScroll,
    hasScroll: panelScroll.length > 0 || windowScroll.length > 0,
  };
}

const results = {
  narrowExpand: run({ narrow: true, initiallyCollapsed: true, callWith: null }),
  desktopExpand: run({ narrow: false, initiallyCollapsed: true, callWith: null }),
  narrowCollapse: run({ narrow: true, initiallyCollapsed: false, callWith: null }),
};
process.stdout.write(JSON.stringify(results));
