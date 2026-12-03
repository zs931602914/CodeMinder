// 真实渲染进程探针：加载 .webpack/renderer 的真实 bundle（桩掉 electronAPI），让真实的 XTermWrapper 跑起来，
// 量出真实样式/DOM 环境下的行高，并验证「滚轮向上翻阅后被拽回底部」的机制（见 scroll-wheel-probe.js）。
//
// 运行: node_modules/electron/dist/electron.exe tools/scroll-wheel-real-probe.js   （需要先 npm start 过一次以生成 .webpack/renderer）
//       PROBE_PRIVACY=0|1  是否开启防窥（默认 1：线上出问题的就是防窥，fontSize 13 → 小数行高）
//       PROBE_TAIL=0|1     滚轮后是否模拟触控板惯性尾巴（一串微小 deltaY 的 wheel 事件，默认 1）
//       PROBE_RENDERER_DIR 渲染 bundle 所在目录（默认 .webpack/renderer/main_window，需含 index.js）
//       PROBE_H            窗口高度（默认 873 → 52 行，与线上一致；行数 mod 3 = 1 才会出现行高取整误差）
// 退出码：复现（视图被拽回底部）为 1，未复现为 0。
//
// 窗口不置顶、不抢焦点（showInactive），缩在右下角。
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const CDP_PORT = Number(process.env.PROBE_CDP_PORT || 9341);
app.commandLine.appendSwitch('remote-debugging-port', String(CDP_PORT));
const PRIVACY = process.env.PROBE_PRIVACY !== '0';
const TAIL = process.env.PROBE_TAIL !== '0';
const WebSocket = require(path.join(root, 'node_modules/ws'));

const rendererDir = path.resolve(root, process.env.PROBE_RENDERER_DIR || '.webpack/renderer/main_window');
if (!fs.existsSync(path.join(rendererDir, 'index.js'))) { console.error('缺少渲染 bundle ' + path.join(rendererDir, 'index.js') + '，请先 npm start 生成'); app.exit(2); }
// 构建产物的 index.html 引用的是绝对路径 /main_window/index.js（靠主进程的协议解析），这里放一个引用相对路径的临时副本
const probeHtml = path.join(rendererDir, 'probe.html');
const probePreload = path.join(rendererDir, 'probe-preload.js');
fs.writeFileSync(probeHtml, '<!doctype html><html><head><meta charset="UTF-8"><title>probe</title><script defer src="./index.js"></script></head><body><div id="root"></div></body></html>');
fs.writeFileSync(probePreload, `
  const { contextBridge } = require('electron');
  let dataCb = null;
  const noop = () => {};
  const unsub = () => () => {};
  contextBridge.exposeInMainWorld('electronAPI', {
    createTerminal: async () => ({ id: 't1', title: 'probe', pid: 0 }),
    destroyTerminal: async () => {}, getSessions: async () => [], setActiveTerminal: noop,
    updateTerminalTitle: async () => {}, toggleTerminalPinned: async () => {},
    terminalWrite: noop, terminalResize: noop,
    clipboardReadForPaste: async () => null, getHookConfig: async () => ({ config: '', hookPath: '', exists: false }), copyHookConfig: async () => ({ success: true }),
    setNotification: noop, clearNotification: noop, triggerNotification: noop,
    onTerminalData: (cb) => { dataCb = cb; return () => { dataCb = null; }; },
    onTerminalExit: unsub, onSessionsUpdate: unsub, onNotificationUpdate: unsub, onDiagAutoCapture: unsub,
    diagDump: noop, diagReportFocus: noop,
    __pushTerminalData: (id, data) => { dataCb && dataCb(id, data); },
  });
`);

app.whenReady().then(async () => {
  // 窗口高度决定行数；行数 mod 3 = 1 时 css 行高才会出现取整误差（线上 52 行）
  const win = new BrowserWindow({ width: 1100, height: Number(process.env.PROBE_H || 873), show: false, x: 1440, y: 440, skipTaskbar: true, webPreferences: { preload: probePreload, backgroundThrottling: false } });
  win.showInactive();
  const consoleLines = [];
  win.webContents.on('console-message', (e, level, message) => { if (/^\[diag\]/.test(message)) consoleLines.push(message); });
  await win.loadFile(probeHtml);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const js = (code) => win.webContents.executeJavaScript(code);
  // 等 XTermWrapper 挂载
  for (let i = 0; i < 100; i++) { if (await js('!!document.querySelector(\'.xterm-viewport\')')) break; await sleep(100); }
  await sleep(300);
  if (PRIVACY) { await js('document.querySelector(\'.privacy-toggle-btn\').click()'); await sleep(600); }

  const measure = () => js(`(() => {
    const rows = document.querySelectorAll('.xterm-rows > div');
    const screen = document.querySelector('.xterm-screen').getBoundingClientRect();
    const first = rows[0];
    const cs = getComputedStyle(first);
    return { dpr: window.devicePixelRatio, rows: rows.length, screenH: screen.height, rowH: screen.height / rows.length,
      h: first.getBoundingClientRect().height, styleH: first.style.height, lineH: cs.lineHeight, fontSize: cs.fontSize,
      scrollTopStyle: first.style.cssText, topText: first.textContent.slice(0, 20), vpScrollTop: document.querySelector('.xterm-viewport').scrollTop,
      scrollAreaH: document.querySelector('.xterm-scroll-area').style.height, vpClientH: document.querySelector('.xterm-viewport').clientHeight };
  })()`);
  const m0 = await measure();
  console.log(`防窥=${PRIVACY ? 1 : 0}  dpr=${m0.dpr} rows=${m0.rows} screenH=${m0.screenH} rowH=${m0.rowH.toFixed(5)} h=${m0.h.toFixed(5)} styleH=${m0.styleH} lineHeight=${m0.lineH} fontSize=${m0.fontSize}`);
  console.log(`  h/rowH = ${(m0.h / m0.rowH).toFixed(7)}  （守卫 round(scrollTop/h) 与 xterm round(scrollTop/rowH) 在 ydisp ≥ ${m0.h < m0.rowH ? Math.round(0.5 / (m0.rowH / m0.h - 1)) : '∞'} 行起会差 1）`);

  // 灌满回滚区
  await js(`window.electronAPI.__pushTerminalData('t1', Array.from({ length: 1200 }, (_, i) => 'line ' + i + '\\r\\n').join(''))`);
  await sleep(500);
  // 缓冲满后首行文本即当前视图顶部的缓冲行，用它的编号变化判断视图是否被拽向底部（编号变大 = 更新的内容 = 靠近底部）
  const firstLineNo = async () => { const t = (await measure()).topText; return parseInt((t.match(/line (\d+)/) || [])[1], 10); };
  const bottom = await measure();
  console.log(`  灌满后: scrollTop=${bottom.vpScrollTop} scrollArea=${bottom.scrollAreaH} clientH=${bottom.vpClientH} 首行="${bottom.topText}"`);

  // CDP 滚轮
  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
  const target = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  let seq = 0; const pending = new Map();
  ws.on('message', (d) => { const m = JSON.parse(d); if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); (m.error ? rej(new Error(m.error.message)) : res(m.result)); } });
  const send = (method, params) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const rect = await js(`(() => { const r = document.querySelector('.xterm-screen').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  const wheel = (deltaY) => send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: rect.x, y: rect.y, deltaX: 0, deltaY });
  const snap = async (label) => { const s = await measure(); console.log(`  ${label}: scrollTop=${s.vpScrollTop.toFixed(2)} 首行="${s.topText}"`); return s; };

  console.log('\n滚轮 ↑×4（每格 100px）');
  // 逐帧采样滚动条位置（每 50ms），同时记录 wheel 事件是否落在终端内（守卫的 byUser 判定依据）
  await js(`(() => { window.__samples = []; window.__wheelLog = []; const t0 = performance.now();
    const tick = () => { window.__samples.push([Math.round(performance.now() - t0), Math.round(document.querySelector('.xterm-viewport').scrollTop)]); requestAnimationFrame(tick); }; requestAnimationFrame(tick);
    window.addEventListener('wheel', (e) => window.__wheelLog.push([Math.round(performance.now() - t0), e.deltaY, document.querySelector('.xterm').contains(e.target) ? 1 : 0, (e.target.className || e.target.tagName).toString().slice(0, 20)]), true); })()`);
  for (let i = 0; i < 4; i++) { await wheel(-100); await sleep(35); }
  await sleep(120);
  const s1 = await snap('滚轮后');
  consoleLines.length = 0;
  if (TAIL) {
    console.log('模拟触控板惯性尾巴：每 40ms 一个 deltaY=-0.3 的 wheel 事件，共 15 个（600ms）');
    for (let i = 0; i < 15; i++) { await wheel(-0.3); await sleep(40); }
  }
  await sleep(500);
  const s2 = await snap('尾巴后');
  if (process.env.PROBE_TRACE) {
    const samples = await js('window.__samples'); const wheelLog = await js('window.__wheelLog');
    // 只打印位置发生变化的采样点，看滚动条何时被谁推动
    let last = null; const moves = [];
    for (const [t, v] of samples) { if (last === null || v !== last) { moves.push(`${t}ms:${v}`); last = v; } }
    console.log('  滚动条轨迹: ' + moves.join('  '));
    console.log('  wheel 事件(时刻, deltaY, 在终端内, 目标): ' + wheelLog.map((w) => w.join(',')).join(' | '));
  }
  const drift = (await firstLineNo()) - (parseInt((s1.topText.match(/line (\d+)/) || [])[1], 10));
  console.log(`\n首行编号变化 = ${drift > 0 ? '+' : ''}${drift}（>0 表示视图被拽向底部；期望 0）`);
  const guardLogs = consoleLines.filter((l) => /来源=scrollLines/.test(l));
  console.log(`  期间 [diag] ${consoleLines.length} 条，其中守卫 scrollLines ${guardLogs.length} 条`);
  for (const l of guardLogs.slice(0, 6)) console.log('   ' + l.replace(/^\[diag\] \S+ /, '').slice(0, 160));
  console.log(drift > 0 ? `\nREPRODUCED: 视图被拽回底部（+${drift} 行）` : '\nOK: 视图停在用户滚到的位置');
  fs.unlinkSync(probeHtml); fs.unlinkSync(probePreload);
  app.exit(drift > 0 ? 1 : 0);
}).catch((e) => { console.error(e); try { fs.unlinkSync(probeHtml); fs.unlinkSync(probePreload); } catch {} app.exit(2); });
