// 回归探针：鼠标滚轮向上翻阅历史时，视图不得被拽回底部（滚轮后、惯性滑动期间、以及后续输出期间都应停在用户滚到的位置）。
// 症状：防窥模式下滚轮往上滚，内容随后往回（底部方向）弹。
//
// 运行: node_modules/electron/dist/electron.exe tools/scroll-wheel-probe.js
//       XTW_REF=<git ref>       被测的滚动守卫代码改用该版本的 XTermWrapper.tsx（默认读工作区；XTW_REF=HEAD 可复现修复前）
//       PROBE_FONT_SIZE=13|14   字号（默认 13 = 防窥；14 为非防窥对照）
//       PROBE_ROWS=49           行数（默认 49；行数 mod 3 = 1 时 xterm 的 css 行高出现取整误差，线上是 52 行）
//
// 被测对象是 XTermWrapper.tsx 顶部「滚动修复」功能块原文（typescript 转译后注入页面）：correctScrollDesync 等。
// 滚轮经 CDP Input.dispatchMouseEvent 发出，走真实的浏览器输入管线（命中测试 → xterm 的 wheel 监听 → scroll 事件）。
//
// 根因（2026-12-03）：守卫用 DOM 实测行高把 scrollTop 换算成行号，而 xterm 自己用的是 Viewport._currentRowHeight。
// xterm 把画布高度取整到整像素再均摊回每一行：防窥 13px、行数 mod 3 = 1 时 DOM 行高 15.3229px，xterm 内部 23/1.5 = 15.3333px，
// 累积到约 735 行后两边取整差 1。守卫据此 scrollToLine(Y+1) → xterm 重写滚动条并置 _ignoreNextScrollEvent → 该 scroll 事件被吞
// → 守卫又算出 Y+2 → … 每帧往底部爬一行，直到 400ms 内没有新的滚轮输入。非防窥 14px 时行高 16px 整除，两边一致，问题不出现。
const { app, BrowserWindow } = require('electron');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const ts = require(path.join(root, 'node_modules/typescript'));
const WebSocket = require(path.join(root, 'node_modules/ws'));
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
// 与应用一致：禁用原生遮挡检测；否则测试窗口被其他窗口盖住时页面被判定遮挡、rAF 节流，帧时序全乱
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
// 滚轮经 CDP 发出（走真实的浏览器输入管线与帧时序）。webContents.debugger 在本机不回调，改用远程调试端口 + ws
const CDP_PORT = Number(process.env.PROBE_CDP_PORT || 9339);
app.commandLine.appendSwitch('remote-debugging-port', String(CDP_PORT));
const FONT_SIZE = Number(process.env.PROBE_FONT_SIZE || 13);
const ROWS = Number(process.env.PROBE_ROWS || 49);

const XTW = 'src/renderer/components/XTermWrapper.tsx';
const source = process.env.XTW_REF
  ? execFileSync('git', ['-C', root, 'show', `${process.env.XTW_REF}:${XTW}`], { encoding: 'utf8' })
  : read(XTW);
// 取出「滚动修复」功能块（从 SCROLL_KEYS 到「滚动修复结束」）
const start = source.indexOf('const SCROLL_KEYS = ');
const end = source.indexOf('// ===== 滚动修复结束 =====');
const fixBlock = start < 0 || end < 0 ? '' : ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, isolatedModules: true },
}).outputText;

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

// 页面初始化脚本：每个场景重新 loadURL 后执行，保证各场景互不影响
const INIT = `
  (() => {
    ${fixBlock}
    const terminal = new Terminal({
      theme: { background: '#1e1e1e' }, fontFamily: 'Consolas, Monaco, "Courier New", monospace', fontSize: ${FONT_SIZE}, cursorBlink: true, cursorStyle: 'bar',
      scrollback: 1000, allowProposedApi: true, cols: 80, rows: 24, scrollOnUserInput: false, rightClickSelectsWord: true,
    });
    terminal.open(document.getElementById('t'));
    const Fit = (window.FitAddon && window.FitAddon.FitAddon) || window.FitAddon;
    const fitAddon = new Fit(); terminal.loadAddon(fitAddon);
    fitAddon.fit();
    // 行数固定成指定值（比容器高也无妨，线上画布就比视口高一截）：css 行高 = round(rows×device 行高/dpr)/rows，与行数有关
    terminal.resize(Math.max(1, fitAddon.proposeDimensions().cols - 1), ${ROWS});
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const core = terminal._core;
    const vp = () => document.querySelector('.xterm-viewport');
    const domRowH = () => { const row = terminal.element.querySelector('.xterm-rows > div'); return row ? row.getBoundingClientRect().height : 0; };
    window.__state = () => {
      const b = terminal.buffer.active;
      return { rows: terminal.rows, dpr: window.devicePixelRatio, ydisp: b.viewportY, ybase: b.baseY, lines: b.length, iss: core._bufferService.isUserScrolling ? 1 : 0,
        flag: core.viewport._ignoreNextScrollEvent ? 1 : 0, scrollTop: Math.round(vp().scrollTop * 100) / 100, rowH: core.viewport._currentRowHeight, h: domRowH() };
    };
    // 公开 onScroll 的逐条归因（调用栈里的方法名在 xterm 包里保留）；只记 ydisp 真正变化的事件
    window.__events = [];
    let lastY = terminal.buffer.active.viewportY;
    terminal.onScroll(() => {
      const y = terminal.buffer.active.viewportY;
      if (y === lastY) return;
      const clean = (s) => s.trim().replace(/^at /, '').split('(')[0].trim();
      const fn = (new Error().stack || '').split(String.fromCharCode(10)).slice(1, 40).map(clean).join(' '); // 只看函数名：栈里的 data URL 内含整份 xterm 源码，直接 includes 会误命中
      const cause = fn.includes('_handleScroll') ? '滚动条'
        : fn.includes('BufferService.scrollLines') ? '守卫' // 滚动条路径的 scrollLines 是被抑制的、不发公开事件；公开的 scrollLines 在页面里只有守卫会调
        : fn.includes('BufferService.scroll') ? '输出新行'
        : fn.includes('eraseInDisplay') ? 'ESC[3J' : '其它';
      window.__events.push({ t: Math.round(performance.now()), from: lastY, to: y, cause });
      lastY = y;
    });
    let undoGuard = () => {};
    window.__attachGuard = (on) => {
      undoGuard(); undoGuard = () => {};
      if (on && typeof correctScrollDesync === 'function') undoGuard = correctScrollDesync(terminal);
    };
    // 人为布置 xterm 的「下一个 scroll 事件是自己写的、忽略」标志，模拟输出密集时标志错位吞掉用户滚动的情形
    window.__armIgnoreFlag = () => { core.viewport._ignoreNextScrollEvent = true; };
    window.__fill = async (n) => { // 灌 n 行，把回滚区写满
      const out = []; for (let i = 0; i < n; i++) out.push('line ' + i + '\\r\\n');
      terminal.write(out.join('')); await sleep(200); await frame();
    };
    window.__lines = async (n, gap) => { // 每隔 gap ms 输出一行
      for (let i = 0; i < n; i++) { terminal.write('more ' + i + '\\r\\n'); if (gap) await sleep(gap); }
      await sleep(60); await frame();
    };
    window.__settle = async () => { await sleep(120); await frame(); return window.__state(); };
    window.__dropEvents = () => { window.__events = []; lastY = terminal.buffer.active.viewportY; };
  })();
`;

app.whenReady().then(async () => {
  // 窗口必须真实显示（隐藏窗口 rAF 会被节流），但不置顶、不抢焦点，缩到右下角；禁用遮挡检测后即使被其它窗口盖住帧率也正常
  const win = new BrowserWindow({ width: 640, height: 520, show: false, x: 1900, y: 900, skipTaskbar: true, webPreferences: { backgroundThrottling: false } });
  win.showInactive();
  // Chromium 按 origin 持久化缩放级别（data: 源也算）；之前实验留下的缩放会把 dpr 变成 2.25，每次加载后复位为 1
  const loadPage = async () => {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    win.webContents.setZoomFactor(1);
    await new Promise((r) => setTimeout(r, 80));
    await win.webContents.executeJavaScript(INIT);
  };
  await loadPage();

  // 真实滚轮：经 CDP 走浏览器输入管线
  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
  const target = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  let seq = 0;
  const pending = new Map();
  ws.on('message', (data) => { const msg = JSON.parse(data); if (msg.id && pending.has(msg.id)) { const { res, rej } = pending.get(msg.id); pending.delete(msg.id); (msg.error ? rej(new Error(msg.error.message)) : res(msg.result)); } });
  const send = (method, params) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const rect = await win.webContents.executeJavaScript(`(() => { const r = document.querySelector('.xterm-screen').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  const wheel = (deltaY) => send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: rect.x, y: rect.y, deltaX: 0, deltaY });
  const wheelUp = async (n, gap = 60) => { for (let i = 0; i < n; i++) { await wheel(-100); await new Promise((r) => setTimeout(r, gap)); } };
  // 触控板抬手后的惯性：一串微小 deltaY 的 wheel 事件（不改变滚动位置，但会刷新守卫的「用户在滚」判定）
  const momentumTail = async (n = 15, gap = 40) => { for (let i = 0; i < n; i++) { await wheel(-0.3); await new Promise((r) => setTimeout(r, gap)); } };
  const js = (code) => win.webContents.executeJavaScript(code);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let failed = 0;
  const check = (name, ok, detail) => { if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`); };
  const fmt = (s) => `ydisp=${s.ydisp}/${s.ybase} lines=${s.lines}x${s.rows} iss=${s.iss} flag=${s.flag} scrollTop=${s.scrollTop} rowH=${s.rowH.toFixed(4)} h=${s.h.toFixed(4)} dpr=${s.dpr}`;
  const diffs = (evs) => evs.map((e) => `${e.from}→${e.to}(${e.cause})`).join(' ');
  const guardDown = (evs) => evs.filter((e) => e.cause === '守卫' && e.to > e.from).length;

  const runCase = async (label, guard, opts = {}) => {
    let wheelEvents = []; // 滚轮阶段（记录起点到空闲前）的 ydisp 变化事件
    await loadPage();
    await js(`window.__attachGuard(${guard})`);
    await js('window.__fill(1200)');
    const s0 = await js('window.__state()');
    console.log(`\n== ${label} ==`);
    console.log(`  初始: ${fmt(s0)}`);
    check('回滚区已写满', s0.lines === s0.ybase + s0.rows, `lines=${s0.lines} ybase=${s0.ybase} rows=${s0.rows}`);
    await js('window.__dropEvents()'); // 从滚轮前开始记录：守卫对滚轮本身的补救也在这里
    if (opts.swallowNext) await js('window.__armIgnoreFlag()');
    await wheelUp(opts.notches || 4);
    await sleep(150);
    const s1 = await js('window.__state()');
    console.log(`  滚轮↑×${opts.notches || 4} 后: ${fmt(s1)}`);
    if (opts.expectLost) {
      check('无守卫时这一格确实被吞掉（对照前提成立）', s1.ydisp === s1.ybase && s1.iss === 0, `ydisp=${s1.ydisp} ybase=${s1.ybase}`);
    } else {
      check('滚轮向上生效（ydisp < ybase）', s1.ydisp < s1.ybase, `ydisp=${s1.ydisp} ybase=${s1.ybase}`);
      check('xterm 进入用户翻阅状态', s1.iss === 1);
    }
    wheelEvents = await js('window.__events');
    await js('window.__dropEvents()');
    if (opts.tail) await momentumTail();
    await sleep(opts.idle ?? 300);
    const s2 = await js('window.__state()');
    const evs = await js('window.__events');
    console.log(`  ${opts.tail ? '惯性尾巴 + ' : ''}空闲 ${opts.idle ?? 300}ms 后: ${fmt(s2)}  事件: ${diffs(evs) || '无'}`);
    check('停手后视图不被拽向底部（ydisp 不增大）', s2.ydisp <= s1.ydisp, `ydisp ${s1.ydisp} → ${s2.ydisp}`);
    if (!opts.expectLost) check('守卫没有把视图往底部方向改', guardDown(evs) === 0, diffs(evs));
    if (opts.swallowNext && guard) {
      // 守卫 ② 的本职：被吞的用户滚动要按滚动条所在的行补上（滚轮阶段的事件见 wheelEvents）
      const rescued = wheelEvents.filter((e) => e.cause === '守卫' && e.to < e.from);
      check('被吞的用户滚动被守卫补上（守卫 ②）', rescued.length === 1 && s1.ydisp === Math.round(s1.scrollTop / s1.rowH), `${diffs(wheelEvents)} ydisp=${s1.ydisp} 滚动条所在行=${Math.round(s1.scrollTop / s1.rowH)}`);
    }
    if (opts.lines) {
      await js('window.__dropEvents()');
      if (opts.tail) await momentumTail();
      await js('window.__lines(22, 40)');
      const s3 = await js('window.__state()');
      const evs3 = await js('window.__events');
      console.log(`  惯性尾巴 + 输出 22 行期间: ${fmt(s3)}  事件: ${diffs(evs3)}`);
      check('输出期间视图未被拽向底部（ydisp 不增大）', s3.ydisp <= s2.ydisp, `ydisp ${s2.ydisp} → ${s3.ydisp}`);
      check('逐行锚定（每个输出新行 ydisp−1）', evs3.length > 0 && evs3.every((e) => e.to - e.from === -1 && e.cause === '输出新行'), diffs(evs3));
      check('输出期间守卫没有把视图往底部方向改', guardDown(evs3) === 0, diffs(evs3));
    }
    return { s0, s1, s2, evs };
  };

  console.log(`\n被测版本：${process.env.XTW_REF || '工作区'}（${fixBlock ? '含滚动修复块' : '无滚动修复块 → 全部按无守卫运行'}）  fontSize=${FONT_SIZE}  rows=${ROWS}`);
  await runCase('A 对照：无守卫，滚轮后惯性尾巴 + 空闲 700ms', false, { tail: true, idle: 700 });
  await runCase('B 被测：有守卫，滚轮后空闲 700ms（守卫的「用户在滚」窗口 400ms 内不得回弹）', true, { idle: 700 });
  await runCase('C 被测：有守卫，滚轮后惯性尾巴 + 空闲 700ms', true, { tail: true, idle: 700 });
  await runCase('D 被测：有守卫，滚轮后惯性尾巴 + 持续输出（尾巴期间逐行锚定）', true, { tail: true, idle: 300, lines: true });
  await runCase('E 被测：有守卫，xterm 的忽略标志待命时滚一格 → 守卫 ② 必须把视图补过去', true, { notches: 1, swallowNext: true, idle: 200 });
  await runCase('F 对照：无守卫，忽略标志待命时滚一格 → 这一格被 xterm 吞掉（守卫 ② 要解决的就是它）', false, { notches: 1, swallowNext: true, idle: 200, expectLost: true });

  console.log(failed ? `\nFAILED: ${failed} 项不达标` : '\nPASSED');
  app.exit(failed ? 1 : 0);
}).catch((e) => { console.error(e); app.exit(2); });
