// 回归探针：IME 拼音框（xterm 的 .composition-view）在光标靠近终端右缘时必须整体留在终端内，
// 不被 .terminal-content 的 overflow:clip 裁掉（症状：拼音只剩前几个字母）。
//
// 运行: node_modules/electron/dist/electron.exe tools/ime-composition-probe.js [--shot <png>]
//       XTW_REF=<git ref>   被测代码改用该版本的 XTermWrapper.tsx（默认读工作区）
//
// xterm 要真实布局（量字宽、定位拼音框），vitest/jsdom 跑不了，所以用项目同版 Electron 起真实窗口。
// 被测对象是 XTermWrapper.tsx 里 keepCompositionInView 的原文（用项目的 typescript 转译后注入页面），不是副本。
// 样式取仓库 app.css 中决定终端几何与裁切的规则，xterm 用仓库依赖的版本。
const { app, BrowserWindow } = require('electron');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const ts = require(path.join(root, 'node_modules/typescript'));
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const shotBase = process.argv.indexOf('--shot') >= 0 ? process.argv[process.argv.indexOf('--shot') + 1].replace(/\.png$/i, '') : null;

const XTW = 'src/renderer/components/XTermWrapper.tsx';
const source = process.env.XTW_REF
  ? execFileSync('git', ['-C', root, 'show', `${process.env.XTW_REF}:${XTW}`], { encoding: 'utf8' })
  : read(XTW);
const start = source.indexOf('const keepCompositionInView = ');
if (start < 0) throw new Error(`${XTW} 里找不到 keepCompositionInView`);
const underTest = ts.transpileModule(source.slice(start, source.indexOf('\n};', start) + 3), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, isolatedModules: true },
}).outputText;

// app.css 里决定终端几何/裁切的规则（按选择器整块原样取，去掉注释）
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

// 每个用例：光标列（'last' 最后一列 / 'last-3' 距右缘 3 列 / 0 行首）、逐字母的拼音串
const CASES = [
  { name: '光标在最后一列，拼音 nihaoma', col: 'last', steps: ['n', 'ni', 'nih', 'niha', 'nihao', 'nihaoma'] },
  { name: '光标距右缘 3 列，拼音 zhongguoren', col: 'last-3', steps: ['z', 'zh', 'zho', 'zhon', 'zhong', 'zhongg', 'zhonggu', 'zhongguo', 'zhongguor', 'zhongguore', 'zhongguoren'] },
  { name: '对照：光标在行首，拼音 nihaoma', col: 0, steps: ['n', 'ni', 'nih', 'niha', 'nihao', 'nihaoma'] },
];

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1200, height: 800, show: false });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await win.webContents.executeJavaScript(`
    (() => {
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
    keepCompositionInView(terminal); // 与 XTermWrapper 初始化 effect 里的调用一致
    const content = document.querySelector('.terminal-content');
    const view = terminal.element.querySelector('.composition-view');
    const screen = terminal.element.querySelector('.xterm-screen');
    const flush = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0))));
    const measure = () => {
      const c = content.getBoundingClientRect(), v = view.getBoundingClientRect(), s = screen.getBoundingClientRect();
      return { text: view.textContent, active: view.classList.contains('active'), w: v.width,
        left: v.left, right: v.right, clipLeft: c.left, clipRight: c.right, screenLeft: s.left };
    };
    window.__run = async (col, steps) => {
      const c = col === 'last' ? terminal.cols - 1 : col === 'last-3' ? terminal.cols - 4 : col;
      terminal.write('\\x1b[?1049h\\x1b[2J\\x1b[H' + 'x'.repeat(c) + '\\x1b[1;' + (c + 1) + 'H');
      await flush();
      const ta = terminal.textarea, out = [];
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      for (const s of steps) {
        ta.value = s;
        ta.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: s }));
        await flush(); out.push(measure());
      }
      return out; // 保持组合态，供截图
    };
    window.__end = () => { const ta = terminal.textarea; ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: ta.value })); ta.value = ''; };
    })();
  `);

  let failed = 0;
  for (const c of CASES) {
    const rows = await win.webContents.executeJavaScript(`window.__run(${JSON.stringify(c.col)}, ${JSON.stringify(c.steps)})`);
    console.log(`\n# ${c.name}`);
    for (const m of rows) {
      const clipped = Math.max(0, m.right - m.clipRight);
      // 拼音框须可见、整体在裁切边界内；行首对照用例还须留在原位（不该左移）
      const problems = [];
      if (!m.active || m.w <= 0) problems.push('拼音框不可见');
      if (clipped > 0.5) problems.push(`右缘超出终端 ${clipped.toFixed(1)}px（被裁）`);
      if (m.left < m.clipLeft - 0.5) problems.push('左缘越出终端');
      if (c.col === 0 && m.left - m.screenLeft > 1) problems.push(`不该左移却移到了 ${m.left - m.screenLeft}px`);
      if (problems.length) failed++;
      console.log(`  ${problems.length ? 'FAIL' : 'ok  '} ${m.text.padEnd(9)} 框=[${m.left.toFixed(1)}, ${m.right.toFixed(1)}] 裁切边界=${m.clipRight.toFixed(1)}${problems.length ? '  ← ' + problems.join('；') : ''}`);
    }
    if (shotBase) fs.writeFileSync(`${shotBase}-${c.col}.png`, (await win.webContents.capturePage()).toPNG());
    await win.webContents.executeJavaScript('window.__end()');
  }
  console.log(failed ? `\nFAILED: ${failed} 步不达标（被测版本：${process.env.XTW_REF || '工作区'}）` : '\nPASSED');
  app.exit(failed ? 1 : 0);
}).catch((e) => { console.error(e); app.exit(2); });
