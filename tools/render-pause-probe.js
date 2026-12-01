// 回归探针：xterm 的渲染暂停（RenderService._isPaused，由 IntersectionObserver 驱动）不得在「终端可见」时卡死。
// 症状：输出/输入到了却不显示（解析照常、onRender 停止），切标签/拖动窗口才一次性刷出。
//
// 运行: node_modules/electron/dist/electron.exe tools/render-pause-probe.js
//       XTW_REF=<git ref>   被测代码改用该版本的 XTermWrapper.tsx（默认读工作区）
//
// 真实 IntersectionObserver 为何对可见终端误报「不可见」尚未在隔离环境复现，这里用可控的观察器桩直接制造误报，
// 断言的是纠正行为本身。被测对象是 XTermWrapper.tsx 里 unpauseRenderWhenVisible 的原文（项目的 typescript 转译后注入页面）。
const { app, BrowserWindow } = require('electron');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const ts = require(path.join(root, 'node_modules/typescript'));
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
// 与应用一致：禁用原生遮挡检测；否则测试窗口被其他窗口盖住时页面被判定遮挡、rAF 节流，帧计数不稳定
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const XTW = 'src/renderer/components/XTermWrapper.tsx';
const source = process.env.XTW_REF
  ? execFileSync('git', ['-C', root, 'show', `${process.env.XTW_REF}:${XTW}`], { encoding: 'utf8' })
  : read(XTW);
// 取出函数定义（到顶层首个 "};" 为止）；HEAD 上函数尚不存在时按「无修复」跑，让失败落在行为上
const start = source.indexOf('const unpauseRenderWhenVisible = ');
const underTest = start < 0 ? 'const unpauseRenderWhenVisible = undefined;' : ts.transpileModule(
  source.slice(start, source.indexOf('\n};', start) + 3), { compilerOptions: { target: ts.ScriptTarget.ES2020, isolatedModules: true } }).outputText;

const wanted = ['*', 'html', 'body', '#root', '.terminal-content', '.terminal-wrapper', '.terminal-wrapper.active',
  '.xterm-container', '.xterm-container .xterm', '.xterm-container .xterm-viewport',
  '.xterm-container .xterm-screen', '.xterm-container .xterm-rows'];
const rules = [];
for (const m of read('src/renderer/styles/app.css').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  const sels = m[1].replace(/\/\*[\s\S]*?\*\//g, ' ').split(',').map((s) => s.trim());
  if (sels.some((s) => wanted.includes(s))) rules.push(`${m[1].replace(/\/\*[\s\S]*?\*\//g, ' ').trim().replace(/\s+/g, ' ')} {${m[2].replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim()}}`);
}
const html = `<!doctype html><html><head><meta charset="utf-8">
<style>${read('node_modules/xterm/css/xterm.css')}</style><style>${rules.join('\n')}</style></head><body><div id="root">
<div class="terminal-content"><div class="terminal-wrapper active"><div class="xterm-container"><div id="t"></div></div></div></div>
</div></body></html>
<script>${read('node_modules/xterm/lib/xterm.js')}</script>
<script>${read('node_modules/xterm-addon-fit/lib/xterm-addon-fit.js')}</script>`;

app.whenReady().then(async () => {
  // 窗口必须真实显示：隐藏窗口里 rAF 帧会延迟数百毫秒，挂起帧会串到下一步造成误判。小窗置顶、几秒钟即可。
  const win = new BrowserWindow({ width: 760, height: 420, show: true, x: 60, y: 60, alwaysOnTop: true, webPreferences: { backgroundThrottling: false } });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await win.webContents.executeJavaScript(`
    (() => {
      // 可控的 IntersectionObserver 桩：行为同真实实现（observe 即回报一次），并可由测试制造「误报」
      window.__ioStub = { observers: [] };
      window.IntersectionObserver = class {
        constructor(cb) { this.cb = cb; this.targets = new Set(); window.__ioStub.observers.push(this); }
        observe(t) {
          this.targets.add(t);
          // 真实观察器在下一次渲染更新（布局完成后）才首次回调；此刻 .xterm-screen 还没有高度，不能同步回报
          requestAnimationFrame(() => setTimeout(() => this.cb([{ isIntersecting: t.getBoundingClientRect().height > 0, intersectionRatio: 1, target: t }], this), 0));
        }
        unobserve(t) { this.targets.delete(t); }
        disconnect() { this.targets.clear(); }
      };
      window.__ioMisreport = (intersects) => { // 让所有观察器对 .xterm-screen 回报指定状态
        for (const o of window.__ioStub.observers) for (const t of o.targets) {
          const r = t.getBoundingClientRect();
          o.cb([{ isIntersecting: intersects, intersectionRatio: intersects ? 1 : 0, target: t, boundingClientRect: r, rootBounds: null }], o);
        }
      };
      ${underTest}
      const terminal = new Terminal({
        fontFamily: 'Consolas, Monaco, "Courier New", monospace', fontSize: 14, cursorBlink: true, cursorStyle: 'bar',
        scrollback: 1000, allowProposedApi: true, cols: 80, rows: 24, scrollOnUserInput: false, rightClickSelectsWord: true,
      });
      terminal.open(document.getElementById('t'));
      const Fit = (window.FitAddon && window.FitAddon.FitAddon) || window.FitAddon;
      const fitAddon = new Fit(); terminal.loadAddon(fitAddon);
      fitAddon.fit();
      const dims = fitAddon.proposeDimensions();
      terminal.resize(Math.max(1, dims.cols - 1), dims.rows);
      let renders = 0, undo = () => {};
      terminal.onRender(() => { renders++; });
      window.__attachFix = (active) => { undo(); undo = typeof unpauseRenderWhenVisible === 'function' ? unpauseRenderWhenVisible(terminal, active) : () => {}; };
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const rs = () => terminal._core._renderService;
      // 等渲染队列里的帧全部落地（或超时），避免上一步挂起的帧串到下一步
      window.__settle = async () => { const t0 = performance.now(); while (rs()._renderDebouncer._animationFrame !== undefined && performance.now() - t0 < 1500) await sleep(20); };
      // 写 n 行（每 25ms 一行），共等待 waitMs，返回：期间 onRender 次数、光标下移行数（= 已解析）、_isPaused
      const lineOf = () => { const b = terminal.buffer.active; return b.baseY + b.cursorY; }; // 光标所在行 = 已解析的行数
      window.__feed = async (n, waitMs) => {
        const r0 = renders, l0 = lineOf();
        for (let i = 0; i < n; i++) { terminal.write('line\\r\\n'); await sleep(25); }
        await window.__settle(); // 等队列里的帧落地再计数
        await sleep(waitMs);
        return { renders: renders - r0, parsed: lineOf() - l0, paused: rs()._isPaused };
      };
    })();
  `);
  const feed = (n, wait) => win.webContents.executeJavaScript(`window.__feed(${n}, ${wait})`);
  const attach = (active) => win.webContents.executeJavaScript(`window.__attachFix(${active})`);
  const misreport = async (v) => { await win.webContents.executeJavaScript('window.__settle()'); await win.webContents.executeJavaScript(`window.__ioMisreport(${v})`); };
  const setShown = (v) => win.webContents.executeJavaScript(`document.querySelector('.terminal-wrapper').classList.toggle('active', ${v})`);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let failed = 0;
  const check = (name, ok, detail) => { if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`); };

  console.log(`\n被测版本：${process.env.XTW_REF || '工作区'}（${start < 0 ? '函数不存在 → 按无修复运行' : '含 unpauseRenderWhenVisible'}）`);
  console.log('\n# 1 基线：可见终端正常渲染');
  await attach('() => true');
  let r = await feed(10, 100);
  check('可见时有 onRender', r.renders > 0 && !r.paused, JSON.stringify(r));

  console.log('\n# 2 观察器误报「不可见」后继续输出 → 应在 1.5s 内恢复渲染');
  await misreport(false);
  r = await feed(20, 1500);
  check('解析在继续', r.parsed > 0, `新增解析行=${r.parsed}`);
  check('渲染已恢复（不再处于 _isPaused）', r.renders > 0 && r.paused === false, `onRender=${r.renders} _isPaused=${r.paused}`);

  console.log('\n# 3 对照：标签被隐藏（display:none）时误报 → 不得恢复（隐藏终端本就不该渲染）');
  await setShown(false); await sleep(100);
  await misreport(false);
  r = await feed(10, 1200);
  check('隐藏时保持暂停', r.paused === true && r.renders === 0, `_isPaused=${r.paused} onRender=${r.renders}`);
  await setShown(true); await sleep(100); await misreport(true); // 恢复显示：真实观察器此时会回报可见
  r = await feed(5, 100);
  check('重新显示后恢复渲染', r.renders > 0 && !r.paused, JSON.stringify(r));

  console.log('\n# 4 对照：isActive() 为假（非当前标签）时误报 → 不得恢复');
  await attach('() => false');
  await misreport(false);
  r = await feed(10, 1200);
  check('非当前标签保持暂停', r.paused === true && r.renders === 0, `_isPaused=${r.paused} onRender=${r.renders}`);

  console.log(failed ? `\nFAILED: ${failed} 项不达标` : '\nPASSED');
  app.exit(failed ? 1 : 0);
}).catch((e) => { console.error(e); app.exit(2); });
