const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { createServer, get } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const browserPath = process.env.PUKA_BROWSER_PATH;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const readJson = port => new Promise((resolve, reject) => {
  get({ hostname: '127.0.0.1', port, path: '/json/list' }, response => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', chunk => { body += chunk; });
    response.on('end', () => {
      try { resolve(JSON.parse(body)); }
      catch (error) { reject(error); }
    });
  }).on('error', reject);
});
const projectFiles = new Map([
  ['/index.html', ['index.html', 'text/html']], ['/styles.css', ['styles.css', 'text/css']],
  ['/theme.js', ['theme.js', 'text/javascript']], ['/game-engine.js', ['game-engine.js', 'text/javascript']],
  ['/position-codec.js', ['position-codec.js', 'text/javascript']], ['/simulation-search.js', ['simulation-search.js', 'text/javascript']],
  ['/simulation-ui.js', ['simulation-ui.js', 'text/javascript']], ['/simulation-worker.js', ['simulation-worker.js', 'text/javascript']],
  ['/gpu-evaluator.js', ['gpu-evaluator.js', 'text/javascript']], ['/gpu-bfs.js', ['gpu-bfs.js', 'text/javascript']],
  ['/gpu-search.js', ['gpu-search.js', 'text/javascript']], ['/app.js', ['app.js', 'text/javascript']],
  ['/presets/normal.json', ['presets', 'normal.json', 'application/json']],
  ['/presets/challenge.json', ['presets', 'challenge.json', 'application/json']]
]);

test('custom setup works with clicks, keyboard, mouse and touch', { skip: !browserPath, timeout: 30000 }, async () => {
  assert.ok(existsSync(browserPath), 'PUKA_BROWSER_PATH must point to a Chromium browser');
  assert.equal(typeof WebSocket, 'function', 'Node.js must provide WebSocket');
  const profile = mkdtempSync(join(tmpdir(), 'pukapuka-browser-test-'));
  const projectRoot = join(__dirname, '..');
  const server = createServer((request, response) => {
    const file = projectFiles.get(new URL(request.url, 'http://localhost').pathname);
    if (!file) { response.writeHead(404).end(); return; }
    try {
      const contents = readFileSync(join(projectRoot, ...file.slice(0, -1)));
      response.writeHead(200, { 'Content-Type': `${file.at(-1)}; charset=utf-8`, 'Cache-Control': 'no-store' });
      response.end(contents);
    } catch (error) {
      response.writeHead(500).end(error.message);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/index.html`;
  const browser = spawn(browserPath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, url
  ], { stdio: 'ignore' });
  const exited = new Promise(resolve => browser.once('exit', resolve));
  let spawnError, socket, executionError;
  browser.once('error', error => { spawnError = error; });
  try {
    const portFile = join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i++) {
      if (spawnError) throw spawnError;
      if (browser.exitCode !== null && browser.exitCode !== 0) throw new Error(`Browser exited: ${browser.exitCode}`);
      await pause(100);
    }
    assert.ok(existsSync(portFile), 'Browser debugging port did not become available');
    const port = readFileSync(portFile, 'utf8').split('\n')[0];
    let page;
    for (let i = 0; i < 100 && !page; i++) {
      const targets = await readJson(port);
      page = targets.find(target => target.type === 'page' && target.url === url);
      if (!page) await pause(100);
    }
    assert.ok(page, 'Game page did not open');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let id = 0;
    const pending = new Map();
    const exceptions = [];
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
      if (!message.id) return;
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    });
    function send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const requestId = ++id;
        pending.set(requestId, { resolve, reject });
        socket.send(JSON.stringify({ id: requestId, method, params }));
      });
    }
    async function evaluate(expression) {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    }
    const click = async selector => {
      if (selector === '#setup') await evaluate("if (!document.querySelector('#new-game-dialog').open) document.querySelector('#new-game-open').click()");
      return evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    };
    const label = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).getAttribute('aria-label')`);
    const count = (side, type) => evaluate(`document.querySelectorAll('#setup-${side} .setup-piece[data-type="${type}"]:not([hidden])').length`);
    function contrast(first, second) {
      const luminance = color => {
        const channels = color.match(/\d+/g).slice(0, 3).map(value => {
          const channel = Number(value) / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
      };
      const levels = [luminance(first), luminance(second)].sort((a, b) => b - a);
      return (levels[0] + 0.05) / (levels[1] + 0.05);
    }
    async function assertGreenTarget(selector, text) {
      const style = await evaluate(`(() => {
        const cell = document.querySelector(${JSON.stringify(selector)});
        const base = getComputedStyle(cell), marker = getComputedStyle(cell, '::after');
        return { background: base.backgroundColor, border: base.borderTopColor, borderStyle: base.borderTopStyle, text: marker.color, content: marker.content };
      })()`);
      const [red, green, blue] = style.background.match(/\d+/g).map(Number);
      assert.ok(green > red && green > blue, `${selector} has a green background`);
      assert.equal(style.borderStyle, 'dashed');
      assert.equal(style.content, text ? `"${text}"` : 'none');
      if (text) assert.ok(contrast(style.text, style.background) >= 4.5, `${selector} marker contrast`);
      assert.ok(contrast(style.border, style.background) >= 3, `${selector} border contrast`);
    }
    const markPaths = {
      '左上': 'M 4 16 L 16 4', '上': 'M 40 4 L 60 4', '右上': 'M 84 4 L 96 16',
      '左': 'M 4 40 L 4 60', '右': 'M 96 40 L 96 60',
      '左下': 'M 4 84 L 16 96', '下': 'M 40 96 L 60 96', '右下': 'M 84 96 L 96 84'
    };
    async function assertDirections(selector, directions) {
      const marks = await evaluate(`(() => {
        const cell = document.querySelector(${JSON.stringify(selector)}), svg = cell.querySelector('.direction-marks');
        if (!svg) return null;
        const line = svg.querySelector('.direction-line');
        return { d: line.getAttribute('d'), pathCount: svg.querySelectorAll('path').length, hidden: svg.getAttribute('aria-hidden'),
          pointerEvents: getComputedStyle(svg).pointerEvents, lineColor: getComputedStyle(line).stroke,
          background: getComputedStyle(cell).backgroundColor, panel: getComputedStyle(document.querySelector('.board-panel')).backgroundColor };
      })()`);
      assert.ok(marks, `${selector} has direction lines`);
      assert.equal(marks.d, directions.map(direction => markPaths[direction]).join(' '));
      assert.equal(marks.pathCount, 1, `${selector} direction lines have no outline`);
      assert.equal(marks.hidden, 'true');
      assert.equal(marks.pointerEvents, 'none');
      const [r, g, b, alpha = 1] = marks.background.match(/[\d.]+/g).map(Number);
      const panel = marks.panel.match(/\d+/g).map(Number);
      const background = `rgb(${[r, g, b].map((value, i) => Math.round(value * alpha + panel[i] * (1 - alpha))).join(', ')})`;
      const ratio = contrast(marks.lineColor, background);
      assert.ok(ratio >= 3, `${selector} direction lines contrast with the cell: ${ratio.toFixed(2)}:1`);
      assert.match(await label(selector), new RegExp(`移動方向：${directions.join('、')}`));
    }
    async function center(selector) {
      return evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    }
    async function assertPieceBorders(left, right) {
      const borders = await evaluate(`(${JSON.stringify([left, right])}).map(selector => {
        const symbol = document.querySelector(selector), style = getComputedStyle(symbol), rect = symbol.getBoundingClientRect();
        return { width: style.borderTopWidth, color: style.borderTopColor, radius: style.borderTopLeftRadius, shape: rect.width / rect.height };
      })`);
      for (const border of borders) {
        assert.equal(border.width, '4px');
        assert.equal(border.radius, '50%');
        assert.equal(border.shape, 1);
      }
      assert.notEqual(borders[0].color, borders[1].color);
    }
    async function mouseDrag(from, to) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...from });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...to, button: 'left', buttons: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', buttons: 0, clickCount: 1 });
    }
    async function touchDrag(from, to) {
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...from, id: 1 }] });
      await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...to, id: 1 }] });
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });
    for (let i = 0; i < 100 && !await evaluate("document.readyState === 'complete' && !!document.querySelector('#setup') && !!window.PukaGame"); i++) await pause(100);
    assert.equal(await evaluate("document.readyState === 'complete' && !!document.querySelector('#setup') && !!window.PukaGame"), true, 'Game page finished loading');
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#board')).display"), 'grid', 'External stylesheet loaded');
    assert.ok(['light', 'dark'].includes(await evaluate("document.documentElement.getAttribute('data-theme')")), 'External theme script loaded');
    await evaluate('window.confirm = () => true');
    const movableCells = () => evaluate("Array.from(document.querySelectorAll('#board .movable'), cell => cell.id)");
    const defaultPosition = 'PUKA1-02804169037000000000000001000000';
    assert.equal(await evaluate("document.querySelector('#current-position').value"), defaultPosition, 'Page opens with the requested position');
    const simulationStatus = () => evaluate("document.querySelector('#simulation-status').textContent");
    const waitForSimulation = async pattern => {
      for (let i = 0; i < 200; i++) {
        const text = await simulationStatus();
        if (pattern.test(text)) return text;
        if (/模擬失敗/.test(text)) throw new Error(text);
        await pause(50);
      }
      throw new Error(`Simulation did not finish: ${await simulationStatus()}`);
    };
    assert.equal(await evaluate("document.querySelector('.board-simulation-controls').firstElementChild.id"), 'simulation-settings-open');
    await evaluate("document.querySelector('#simulation-settings-open').focus()");
    await click('#simulation-settings-open');
    assert.equal(await evaluate("document.querySelector('#simulation-settings-dialog').matches(':modal')"), true, 'Gear opens a native modal dialog');
    assert.equal(await evaluate("document.querySelectorAll('#simulation-settings-dialog .simulation-setting-row')[0].contains(document.querySelector('#simulation-depth')) && document.querySelectorAll('#simulation-settings-dialog .simulation-setting-row')[0].contains(document.querySelector('#simulation-nodes'))"), true, 'Depth and node limit share the first row');
    assert.equal(await evaluate("document.querySelectorAll('#simulation-settings-dialog .simulation-setting-row')[1].contains(document.querySelector('#simulation-gpu'))"), true, 'GPU toggle is in the second row');
    assert.equal(await evaluate("document.querySelector('#simulation-nodes').value"), '0.03', '30,000 nodes are represented as 0.03 M');
    assert.equal(await evaluate("document.querySelector('#simulation-gpu-memory-field').hidden && document.querySelector('#simulation-gpu-memory').disabled"), true, 'GPU memory is hidden and disabled by default');
    await click('#simulation-gpu');
    assert.equal(await evaluate("!document.querySelector('#simulation-gpu-memory-field').hidden && !document.querySelector('#simulation-gpu-memory').disabled"), true, 'GPU memory appears when GPU is selected');
    await click('#simulation-gpu');
    assert.equal(await evaluate("document.querySelector('#simulation-gpu-memory-field').hidden && document.querySelector('#simulation-gpu-memory').disabled"), true, 'GPU memory is hidden and disabled when CPU is selected');
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    assert.equal(await evaluate("document.querySelector('#simulation-settings-dialog').open"), false, 'Escape closes the native dialog');
    assert.equal(await evaluate("document.activeElement.id"), 'simulation-settings-open', 'Closing restores focus to the gear button');
    await click('#simulation-settings-open');
    assert.equal(await evaluate("document.querySelector('#simulation-help-panel').open"), false, 'Simulation help starts collapsed');
    for (const id of ['simulation-node-help', 'simulation-gpu-memory-help', 'simulation-backend-help', 'simulation-help']) {
      assert.equal(await evaluate(`document.getElementById(${JSON.stringify(id)}).checkVisibility()`), false, `${id} is hidden initially`);
    }
    assert.equal(await evaluate("document.querySelector('#simulation-help-panel summary').getAttribute('aria-label')"), '棋步模擬設定說明');
    assert.equal(await evaluate("document.querySelector('#simulation-help-panel summary').textContent"), '?');
    assert.equal(await evaluate("document.querySelector('#simulation-nodes').getAttribute('aria-describedby')"), 'simulation-node-help');
    await click('#simulation-help-panel summary');
    assert.equal(await evaluate("document.querySelector('#simulation-help-panel').open"), true, 'Help opens by click');
    for (const id of ['simulation-node-help', 'simulation-gpu-memory-help', 'simulation-backend-help', 'simulation-help']) {
      assert.equal(await evaluate(`document.getElementById(${JSON.stringify(id)}).checkVisibility()`), true, `${id} is visible when expanded`);
    }
    await evaluate("document.querySelector('#simulation-help-panel summary').focus()");
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    assert.equal(await evaluate("document.querySelector('#simulation-help-panel').open"), false, 'Help closes by keyboard');
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    assert.equal(await evaluate("document.querySelector('#simulation-help-panel').open"), true, 'Help opens by space');
    await click('#simulation-help-panel summary');
    assert.equal(await evaluate("document.querySelector('#simulation-help-panel').open"), false, 'Help closes by click');
    await click('#simulation-settings-close');
    assert.equal(await evaluate("document.querySelector('#simulation-live').closest('.board-simulation-controls') !== null && document.querySelector('#simulation-run').closest('.board-simulation-controls') !== null"), true, 'Simulation controls are in the board header');
    assert.equal(await evaluate("document.querySelector('#simulation-live').getClientRects().length > 0 && document.querySelector('#simulation-run').getClientRects().length > 0"), true, 'Simulation controls stay visible before a search');
    assert.equal(await evaluate("document.querySelector('#simulation-status').getClientRects().length > 0"), true, 'Search status remains visible');
    assert.equal(await evaluate("document.querySelector('#simulation-live').checked"), false);
    assert.equal(await evaluate("document.querySelector('#simulation-gpu').checked"), false);
    await evaluate("document.querySelector('#simulation-gpu').checked = true; document.querySelector('#simulation-gpu').dispatchEvent(new Event('change')); document.querySelector('#simulation-depth').value = '1'; document.querySelector('#simulation-depth').dispatchEvent(new Event('change'))");
    await click('#simulation-run');
    assert.match(await waitForSimulation(/模擬完成/), /GPU.*CPU/, 'File URLs explicitly fall back to CPU when a GPU worker cannot be created');
    assert.ok(await evaluate("document.querySelectorAll('#simulation-results li').length") > 0);
    assert.equal(await evaluate("document.querySelectorAll('#simulation-results .best-move-star').length"), 1);
    assert.equal(await evaluate("document.querySelector('#simulation-results li:first-child .best-move-star')?.textContent"), '★');
    assert.match(await evaluate("document.querySelector('#board-simulation-text').textContent"), /^完成 1 步 · 最佳 [+-]?\d+ 分$/);
    assert.equal(await evaluate("document.querySelector('#board-simulation-progress').hidden"), true);
    await evaluate("document.querySelector('#simulation-gpu').checked = false; document.querySelector('#simulation-gpu').dispatchEvent(new Event('change')); document.querySelector('#simulation-depth').value = '3'; document.querySelector('#simulation-depth').dispatchEvent(new Event('change'))");
    assert.equal(await evaluate("document.querySelectorAll('#simulation-results li').length"), 0, 'Changing backend clears old scores');
    assert.deepEqual(await evaluate("Array.from(document.querySelector('#simulation-depth').options, option => Number(option.value))"), Array.from({ length: 50 }, (_, index) => index + 1));
    assert.equal(await evaluate("document.querySelector('#simulation-depth').value"), '3');
    assert.equal(await evaluate("document.querySelector('#simulation-nodes').value"), '0.03');
    assert.equal(await evaluate("document.querySelector('#simulation-time').hidden"), true);
    await evaluate("document.querySelector('#simulation-depth').value = '50'; document.querySelector('#simulation-depth').dispatchEvent(new Event('change'))");
    await click('#simulation-run');
    assert.match(await waitForSimulation(/已達 30000 個節點上限/), /已完成 \d+ 步/, 'A real 50-ply request reports the last completed depth at the node limit');
    assert.ok(await evaluate("document.querySelectorAll('#simulation-results li').length") > 0);
    assert.match(await evaluate("document.querySelector('#board-simulation-text').textContent"), /^停止 [1-9]\d* 步 · 最佳 [+-]?\d+ 分$/);
    assert.equal(await evaluate(`(() => {
      const controls = document.querySelector('.board-simulation-controls').getBoundingClientRect();
      const summary = document.querySelector('#board-simulation').getBoundingClientRect();
      const board = document.querySelector('.board-panel'), rect = board.getBoundingClientRect(), style = getComputedStyle(board);
      return controls.left < summary.left && Math.abs(summary.right - (rect.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight))) < 1;
    })()`), true, 'Simulation controls stay left while results align to the right');
    assert.match(await evaluate("document.querySelector('#simulation-time').textContent"), /^搜尋時間：\d+\.\d{2} 秒$/);
    await evaluate("document.querySelector('#simulation-nodes').value = '0.04'; document.querySelector('#simulation-nodes').dispatchEvent(new Event('change'))");
    await click('#simulation-run');
    assert.match(await waitForSimulation(/已達 40000 個節點上限/), /搜尋 40000 個節點/, 'A budget above the former limit is honored');
    await evaluate("document.querySelector('#simulation-nodes').value = '0.0001'; document.querySelector('#simulation-nodes').dispatchEvent(new Event('change'))");
    assert.equal(await evaluate("document.querySelector('#simulation-time').hidden"), true, 'Changing the node limit clears the previous timer');
    await click('#simulation-run');
    assert.match(await waitForSimulation(/已達 100 個節點上限/), /搜尋 100 個節點/);
    const elapsed = await evaluate("document.querySelector('#simulation-time').textContent");
    await pause(350);
    assert.equal(await evaluate("document.querySelector('#simulation-time').textContent"), elapsed, 'Elapsed time stops when the search finishes');
    await evaluate("document.querySelector('#simulation-nodes').value = '0.000001'; document.querySelector('#simulation-nodes').dispatchEvent(new Event('change'))");
    await click('#simulation-run');
    assert.match(await waitForSimulation(/已達 1 個節點上限/), /搜尋 1 個節點/, 'Node count is shown even without a completed depth');
    assert.equal(await evaluate("document.querySelectorAll('#simulation-results li').length"), 0);
    assert.equal(await evaluate("document.querySelector('#board-simulation-text').textContent"), '停止 0 步 · 無完整結果');
    for (const invalid of ['', '0', '-1', '0.0000015', '9007199254.740992']) {
      await evaluate(`document.querySelector('#simulation-nodes').value = ${JSON.stringify(invalid)}; document.querySelector('#simulation-nodes').dispatchEvent(new Event('change'))`);
      await click('#simulation-run');
      assert.match(await simulationStatus(), /節點上限必須為/);
      assert.equal(await evaluate("document.querySelector('#simulation-nodes').getAttribute('aria-invalid')"), 'true');
      assert.equal(await evaluate("document.querySelector('#simulation-settings-dialog').open"), true, 'Invalid settings reopen the dialog');
      assert.equal(await evaluate("document.querySelector('#simulation-nodes').getAttribute('aria-describedby')"), 'simulation-node-help simulation-settings-error');
      assert.equal(await evaluate("document.querySelector('#simulation-settings-error').hidden"), false, 'Invalid settings errors are announced inside the modal');
      assert.equal(await evaluate('document.activeElement.id'), 'simulation-nodes');
      assert.equal(await evaluate("document.querySelector('#simulation-time').hidden"), true);
    }
    await evaluate("document.querySelector('#simulation-nodes').value = '0.03'; document.querySelector('#simulation-nodes').dispatchEvent(new Event('input')); document.querySelector('#simulation-nodes').dispatchEvent(new Event('change'))");
    assert.equal(await evaluate("document.querySelector('#simulation-nodes').getAttribute('aria-invalid')"), 'false');
    assert.equal(await evaluate("document.querySelector('#simulation-settings-error').hidden"), true, 'Correcting the value clears the validation error');
    await click('#simulation-settings-close');
    await evaluate("document.querySelector('#simulation-depth').value = '2'; document.querySelector('#simulation-depth').dispatchEvent(new Event('change'))");
    await click('#simulation-run');
    await waitForSimulation(/已完成 2 步.*模擬完成/);
    assert.equal(await evaluate("document.querySelectorAll('#simulation-results li').length"), await evaluate('PukaSearch.actions(PukaGame.createGame(3)).length'));
    const expectedScores = await evaluate(`(() => {
      const iterator = PukaSearch.search(PukaGame.createGame(3), 2);
      let step; do { step = iterator.next(); } while (!step.done);
      return step.value.scores;
    })()`);
    const bestAction = expectedScores[0].action;
    const bestName = bestAction.kind === 'move'
      ? `#cell-${bestAction.fromRow}-${bestAction.fromCol}`
      : `#reserve-left-${bestAction.index}`;
    assert.equal(await evaluate(`document.querySelector('${bestName} .best-move-star')?.textContent`), '★');
    const formatScore = score => `${score > 0 ? '+' : ''}${score}`;
    const pieceActions = expectedScores.filter(({ action }) => action.kind === 'move' && action.fromRow === 1 && action.fromCol === 1);
    assert.equal(await evaluate("document.querySelector('#cell-1-1 .simulation-score').textContent"), formatScore(Math.max(...pieceActions.map(item => item.score))));
    assert.match(await label('#cell-1-1'), /最佳行動分數/);
    const originalResults = await evaluate("document.querySelector('#simulation-results').textContent");
    await click('#cell-1-0');
    assert.equal(await evaluate("document.querySelector('#simulation-results').textContent"), originalResults, 'Selection alone does not invalidate results');
    await click('#cell-1-1');
    for (const { action, score } of pieceActions) {
      const selector = `#cell-${action.row}-${action.col}`;
      assert.equal(await evaluate(`document.querySelector('${selector} .simulation-score').textContent`), formatScore(score));
      assert.match(await label(selector), /此行動分數/);
    }
    const bestPieceScore = Math.max(...pieceActions.map(item => item.score));
    const bestPieceActions = pieceActions.filter(item => item.score === bestPieceScore);
    for (const { action } of bestPieceActions) {
      const target = `#cell-${action.row}-${action.col}`;
      assert.equal(await evaluate(`document.querySelector('${target} .best-move-target-star')?.textContent`), '★');
      assert.match(await label(target), /最高分目的地/);
    }
    assert.equal(await evaluate("document.querySelectorAll('.best-move-target-star').length"), bestPieceActions.length);
    assert.equal(await evaluate("document.querySelector('#cell-1-0 .simulation-score')"), null, 'Other pieces do not show best scores while selecting a destination');
    await click('#cell-1-2');
    assert.equal(await evaluate("document.querySelectorAll('#simulation-results li').length"), 0, 'Move invalidates manual results');
    assert.equal(await evaluate("document.querySelectorAll('.simulation-score').length"), 0);
    await click('#undo');
    await click('#simulation-live');
    await waitForSimulation(/已完成 2 步.*模擬完成/);
    await evaluate("document.querySelector('#simulation-depth').value = '50'; document.querySelector('#simulation-nodes').value = '0.0001'; document.querySelector('#simulation-nodes').dispatchEvent(new Event('change'))");
    assert.match(await waitForSimulation(/已達 100 個節點上限/), /搜尋 100 個節點/, 'Changing the budget restarts live simulation');
    await evaluate("document.querySelector('#simulation-nodes').value = '0'; document.querySelector('#simulation-nodes').dispatchEvent(new Event('change'))");
    assert.match(await simulationStatus(), /節點上限必須為/);
    assert.equal(await evaluate("document.querySelectorAll('#simulation-results li').length"), 0, 'An invalid live budget clears old scores');
    await evaluate("document.querySelector('#simulation-nodes').value = '0.03'; document.querySelector('#simulation-depth').value = '2'; document.querySelector('#simulation-nodes').dispatchEvent(new Event('change'))");
    await waitForSimulation(/已完成 2 步.*模擬完成/);
    await evaluate("document.querySelector('#simulation-depth').value = '1'; document.querySelector('#simulation-depth').dispatchEvent(new Event('change'))");
    await waitForSimulation(/已完成 1 步.*模擬完成/);
    await click('#cell-1-1');
    await click('#cell-1-2');
    await waitForSimulation(/已完成 1 步.*模擬完成/);
    assert.equal(await evaluate("document.querySelector('#status').textContent"), '右方的回合');
    await click('#simulation-live');
    assert.match(await simulationStatus(), /已關閉/);
    assert.equal(await evaluate("document.querySelectorAll('.simulation-score').length"), 0, 'Disabling live simulation clears scores');
    await click('#undo');
    await evaluate(`window.originalWorker = window.Worker;
      window.Worker = class { postMessage() { window.staleWorker = this; } terminate() {} }`);
    await click('#simulation-run');
    assert.equal(await evaluate("document.querySelector('#board-simulation').hidden"), false);
    assert.equal(await evaluate("document.querySelector('#board-simulation-progress').hidden"), false);
    assert.equal(await evaluate("document.querySelector('#board-simulation-text').textContent"), '已完成 0/1 步');
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 800, deviceScaleFactor: 1, mobile: true });
    const headingBounds = await evaluate(`(() => {
      const bounds = element => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right }; };
      return { controls: bounds(document.querySelector('.board-simulation-controls')),
        summary: bounds(document.querySelector('#board-simulation')), board: bounds(document.querySelector('.board-panel')),
        documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth };
    })()`);
    assert.ok(headingBounds.controls.left >= headingBounds.board.left && headingBounds.controls.right <= headingBounds.board.right
      && headingBounds.summary.left >= headingBounds.board.left && headingBounds.summary.right <= headingBounds.board.right,
    'Simulation controls and status fit the board on a narrow viewport');
    assert.ok(headingBounds.documentWidth <= headingBounds.viewportWidth, 'Indicator does not cause horizontal overflow');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#board-simulation-progress')).animationDuration"), '6s');
    await send('Emulation.setEmulatedMedia', { features: [] });
    const runningTime = await evaluate("document.querySelector('#simulation-time').textContent");
    await pause(350);
    assert.notEqual(await evaluate("document.querySelector('#simulation-time').textContent"), runningTime, 'Elapsed time updates during a search');
    await evaluate("document.querySelector('#cell-1-1').focus(); window.staleWorker.onmessage({ data: { status: 'progress', depth: 1, nodes: 1, scores: [{ action: { kind: 'move', piece: 'turtle', fromRow: 1, fromCol: 1, row: 1, col: 2 }, score: -99999 }] } })");
    assert.equal(await evaluate("document.querySelector('#board-simulation-text').textContent"), '已完成 1/1 步');
    assert.equal(await evaluate('document.activeElement.id'), 'cell-1-1', 'Publishing scores preserves keyboard focus');
    assert.equal(await evaluate("document.querySelector('#cell-1-1 .simulation-score').textContent"), '-99999');
    await evaluate("window.staleWorker.onmessage({ data: { status: 'backend', reset: true, message: '改用 CPU' } })");
    assert.equal(await evaluate("document.querySelector('#board-simulation-text').textContent"), '已完成 0/1 步', 'GPU fallback resets displayed depth');
    assert.equal(await evaluate("document.querySelectorAll('.simulation-score').length"), 0);
    await evaluate("window.staleWorker.onmessage({ data: { status: 'error', message: 'test error' } })");
    assert.equal(await evaluate("document.querySelector('#board-simulation-text').textContent"), '模擬失敗');
    assert.equal(await evaluate("document.querySelector('#board-simulation-progress').hidden"), true);
    await evaluate("document.querySelector('#simulation-depth').value = '2'; document.querySelector('#simulation-depth').dispatchEvent(new Event('change'))");
    assert.equal(await evaluate("document.querySelectorAll('.simulation-score').length"), 0, 'Changing depth clears old scores');
    assert.equal(await evaluate("document.querySelector('#simulation-time').hidden"), true, 'Cancellation clears elapsed time');
    assert.equal(await evaluate("document.querySelector('#board-simulation').hidden"), true, 'Cancellation clears board summary');
    await evaluate("document.querySelector('#simulation-depth').value = '1'; document.querySelector('#simulation-depth').dispatchEvent(new Event('change'))");
    await click('#simulation-run');
    await evaluate("window.staleWorker.onmessage({ data: { status: 'progress', depth: 1, nodes: 1, scores: [{ action: { kind: 'move', piece: 'turtle', fromRow: 1, fromCol: 1, row: 1, col: 2 }, score: -99999 }] } })");
    await click('#cell-1-1');
    await click('#cell-1-2');
    await evaluate("window.staleWorker.onmessage({ data: { status: 'complete', depth: 1, nodes: 1, scores: [{ action: { kind: 'move', piece: 'turtle', fromRow: 1, fromCol: 1, row: 1, col: 2 }, score: 99999 }] } })");
    assert.doesNotMatch(await simulationStatus(), /模擬完成/, 'Cancelled worker cannot publish stale results');
    assert.equal(await evaluate("document.querySelectorAll('.simulation-score').length"), 0);
    assert.equal(await evaluate("document.querySelector('#board-simulation').hidden"), true, 'Stale results cannot restore the board summary');
    await click('#undo');
    await evaluate("window.Worker = class { constructor() { throw new Error('unavailable'); } }");
    await evaluate("document.querySelector('#simulation-depth').value = '50'; document.querySelector('#simulation-nodes').value = '0.0001'; document.querySelector('#simulation-nodes').dispatchEvent(new Event('change'))");
    await click('#simulation-run');
    assert.match(await waitForSimulation(/已達 100 個節點上限/), /主執行緒分段.*搜尋 100 個節點/);
    assert.equal(await evaluate("document.querySelector('#simulation-time').hidden"), false);
    await evaluate("document.querySelector('#simulation-depth').value = '1'; document.querySelector('#simulation-nodes').value = '0.03'; document.querySelector('#simulation-nodes').dispatchEvent(new Event('change'))");
    await click('#simulation-run');
    assert.match(await waitForSimulation(/已完成 1 步.*模擬完成/), /主執行緒分段/);
    await evaluate('window.Worker = window.originalWorker');
    await click('#simulation-live');
    await click('#setup');
    assert.match(await simulationStatus(), /開局設定期間無法模擬/);
    assert.equal(await evaluate("document.querySelectorAll('#simulation-results li').length"), 0);
    assert.equal(await evaluate("document.querySelectorAll('.simulation-score').length"), 0, 'Editing clears scores');
    await click('#simulation-live');
    await click('#restart');
    assert.deepEqual(await movableCells(), ['cell-1-0', 'cell-1-1', 'cell-2-0']);
    assert.match(await label('#cell-2-0'), /可移動/);
    assert.doesNotMatch(await label('#cell-0-3'), /可移動/);
    assert.equal(await evaluate("document.querySelector('#board').innerText.includes('可移動')"), false);
    await assertDirections('#cell-0-0', ['左上', '右上', '左下', '右下']);
    await assertDirections('#cell-0-3', ['上', '左', '右', '下']);
    await assertDirections('#cell-1-0', ['左上', '上', '右上', '左', '右', '左下', '下', '右下']);
    await assertDirections('#cell-2-0', ['上', '左', '右', '下']);
    await assertDirections('#cell-2-3', ['左上', '右上', '左下', '右下']);
    assert.equal(await evaluate("document.querySelector('#cell-0-1 .direction-marks') === null"), true);
    for (const theme of ['light', 'dark']) {
      await evaluate(`document.documentElement.setAttribute('data-theme', '${theme}')`);
      const colors = await evaluate(`(() => {
        const cell = document.querySelector('#cell-2-0');
        const style = getComputedStyle(cell);
        return { background: style.backgroundColor, border: style.borderTopColor, borderStyle: style.borderTopStyle,
          name: getComputedStyle(cell.querySelector('.piece-name')).color, enemy: getComputedStyle(document.querySelector('#cell-0-3')).backgroundColor };
      })()`);
      const [red, green, blue] = colors.background.match(/\d+/g).map(Number);
      assert.ok(green > red && green > blue, `${theme} theme uses green for movable pieces`);
      assert.notEqual(colors.background, colors.enemy);
      assert.equal(colors.borderStyle, 'double');
      assert.ok(contrast(colors.border, colors.background) >= 3);
      assert.ok(contrast(colors.name, colors.background) >= 4.5);
      assert.equal(await evaluate("document.querySelectorAll('.cell .owner').length"), 0);
      await assertDirections('#cell-0-0', ['左上', '右上', '左下', '右下']);
      await assertDirections('#cell-0-3', ['上', '左', '右', '下']);
      await assertDirections('#cell-1-0', ['左上', '上', '右上', '左', '右', '左下', '下', '右下']);
      await assertDirections('#cell-2-0', ['上', '左', '右', '下']);
      await assertPieceBorders('#cell-0-0 .symbol', '#cell-0-3 .symbol');
    }
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
    await assertDirections('#cell-0-0', ['左上', '右上', '左下', '右下']);
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#cell-2-0')).borderTopStyle"), 'double');
    await send('Emulation.setEmulatedMedia', { features: [] });
    await click('#cell-2-0');
    assert.equal(await evaluate("document.querySelector('#cell-2-0').classList.contains('selected')"), true);
    await assertDirections('#cell-2-0', ['上', '左', '右', '下']);
    assert.equal(await evaluate("document.querySelector('#cell-2-1').classList.contains('target')"), true);
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#cell-2-1')).borderTopStyle"), 'dashed');
    await send('Emulation.setEmulatedMedia', { features: [] });
    for (const theme of ['light', 'dark']) {
      await evaluate(`document.documentElement.setAttribute('data-theme', '${theme}')`);
      await assertGreenTarget('#cell-2-1');
      assert.match(await label('#cell-2-1'), /可行動/);
      assert.equal(await evaluate("document.querySelector('#board').innerText.includes('可移動')"), false);
      const selected = await evaluate(`(() => {
        const cell = document.querySelector('#cell-2-0'), style = getComputedStyle(cell);
        return { background: style.backgroundColor, panel: getComputedStyle(document.querySelector('.board-panel')).backgroundColor,
          outline: style.outlineColor, outlineStyle: style.outlineStyle,
          name: getComputedStyle(cell.querySelector('.piece-name')).color,
          target: getComputedStyle(document.querySelector('#cell-2-1')).backgroundColor,
          movable: getComputedStyle(document.querySelector('#cell-1-0')).backgroundColor };
      })()`);
      const [r, g, b, alpha = 1] = selected.background.match(/[\d.]+/g).map(Number);
      const panel = selected.panel.match(/\d+/g).map(Number);
      const background = `rgb(${[r, g, b].map((value, i) => Math.round(value * alpha + panel[i] * (1 - alpha))).join(', ')})`;
      assert.notEqual(background, selected.target, `${theme} selected piece remains distinct`);
      assert.equal(selected.movable, selected.target, `${theme} movable pieces and targets share a green background`);
      assert.equal(selected.outlineStyle, 'solid');
      assert.ok(contrast(selected.outline, background) >= 3);
      assert.ok(contrast(selected.name, background) >= 4.5);
      await assertDirections('#cell-2-0', ['上', '左', '右', '下']);
    }
    await click('#cell-2-1');
    assert.deepEqual(await movableCells(), ['cell-0-3', 'cell-1-2', 'cell-1-3']);
    await click('#undo');
    assert.deepEqual(await movableCells(), ['cell-1-0', 'cell-1-1', 'cell-2-0']);
    await click('#cell-2-0');
    await click('#cell-2-1');
    await click('#restart');
    assert.equal(await evaluate("document.querySelector('#current-position').value"), defaultPosition, 'Restart restores the requested position');
    assert.equal(await evaluate("document.querySelector('#undo').disabled"), true);
    await click('#setup');
    await click('#setup-left-turtle-1');
    await click('#cell-0-0');
    await click('#setup-left-whale-1');
    await click('#cell-0-1');
    await click('#setup-left-leader-1');
    await click('#cell-1-0');
    await click('#setup-right-leader-1');
    await click('#cell-1-1');
    assert.deepEqual(await movableCells(), [], 'Setup does not highlight movable pieces');
    await click('#start-setup');
    assert.deepEqual(await movableCells(), ['cell-0-1', 'cell-1-0'], 'A blocked friendly piece is not highlighted');
    assert.doesNotMatch(await label('#cell-0-0'), /可移動/);
    await assertDirections('#cell-0-0', ['右']);
    await click('#simulation-run');
    await waitForSimulation(/已完成 1 步.*模擬完成/);
    await click('#cell-1-0');
    assert.equal(await evaluate("document.querySelector('#cell-1-1').classList.contains('target')"), true);
    assert.equal(await evaluate("document.querySelector('#cell-1-1 .simulation-score').textContent"), '+99999', 'Capture target shows its winning score');
    assert.match(await label('#cell-1-1'), /右方隊長.*此行動分數，最高分目的地 \+99999 分/);
    await assertGreenTarget('#cell-1-1');
    await assertDirections('#cell-1-1', ['左上', '上', '右上', '左', '右', '左下', '下', '右下']);
    const captureColors = await evaluate("({ background: getComputedStyle(document.querySelector('#cell-1-1')).backgroundColor, name: getComputedStyle(document.querySelector('#cell-1-1 .piece-name')).color })");
    assert.ok(contrast(captureColors.name, captureColors.background) >= 4.5);
    await click('#cell-1-1');
    assert.deepEqual(await movableCells(), [], 'Finished games do not highlight movable pieces');
    assert.equal(await evaluate("document.querySelectorAll('.simulation-score').length"), 0, 'Finished games clear scores');
    await click('#undo');
    assert.deepEqual(await movableCells(), ['cell-0-1', 'cell-1-0']);
    await click('#setup');
    assert.equal(await evaluate("document.querySelectorAll('.setup-piece:not([hidden])').length"), 14);
    await assertPieceBorders('#setup-left-leader-1 .symbol', '#setup-right-leader-1 .symbol');
    assert.equal(await evaluate("document.querySelectorAll('.setup-piece[data-type=gold]').length"), 0);
    for (const side of ['left', 'right']) for (const type of ['whale', 'dolphin', 'turtle']) assert.equal(await count(side, type), 2);
    assert.equal(await evaluate("document.querySelector('#setup-tools select') === null"), true);
    assert.match(await label('#cell-1-0'), /空浮台/);
    await click('#start-setup');
    assert.match(await evaluate("document.querySelector('#status').textContent"), /各須有一名隊長/);
    await click('#setup-left-leader-1');
    assert.equal(await evaluate("document.querySelector('#setup-left-leader-1').getAttribute('aria-pressed')"), 'true');
    await click('#reserve-target-left');
    assert.match(await evaluate("document.querySelector('#status').textContent"), /隊長不能放入夥伴區/);
    await click('#cell-1-0');
    assert.match(await label('#cell-1-0'), /左方隊長/);
    assert.equal(await count('left', 'leader'), 0);
    assert.equal(await count('right', 'leader'), 1);
    await mouseDrag(await center('#setup-right-leader-1'), await center('#cell-1-3'));
    assert.match(await label('#cell-1-3'), /右方隊長/);
    await click('#setup-left-whale-1');
    await click('#cell-0-0');
    assert.equal(await count('left', 'whale'), 1);
    assert.equal(await count('right', 'whale'), 1);
    await click('#cell-0-0');
    await click('#cell-0-1');
    assert.match(await label('#cell-0-0'), /空浮台/);
    assert.match(await label('#cell-0-1'), /左方鯨魚/);
    await mouseDrag(await center('#cell-0-1'), await center('#cell-0-0'));
    assert.match(await label('#cell-0-1'), /空浮台/);
    assert.match(await label('#cell-0-0'), /左方鯨魚/);
    await click('#setup-left-whale-1');
    await click('#reserve-target-left');
    assert.match(await label('#reserve-left-0'), /鯨魚/);
    assert.equal(await count('left', 'whale'), 0);
    assert.equal(await count('right', 'whale'), 0);
    await mouseDrag(await center('#cell-0-0'), await center('#reserve-target-right'));
    assert.match(await label('#reserve-right-0'), /鯨魚/);
    assert.match(await label('#cell-0-0'), /空浮台/);
    assert.equal(await count('left', 'whale'), 0);
    await mouseDrag(await center('#reserve-left-0'), await center('#setup-title'));
    assert.equal(await count('left', 'whale'), 1);
    assert.equal(await count('right', 'whale'), 1);
    await click('#reserve-right-0');
    await click('#cell-0-0');
    assert.match(await label('#cell-0-0'), /右方鯨魚/);
    await click('#cell-0-0');
    await click('#return-piece');
    assert.equal(await count('left', 'whale'), 2);
    assert.equal(await count('right', 'whale'), 2);
    await click('#setup-left-whale-1');
    await click('#cell-0-0');
    await click('#setup-right-dolphin-1');
    await click('#cell-0-0');
    assert.match(await label('#cell-0-0'), /右方海豚/);
    await assertDirections('#cell-0-0', ['上', '左', '右', '下']);
    assert.equal(await count('left', 'whale'), 2);
    assert.equal(await count('right', 'dolphin'), 1);
    await mouseDrag(await center('#cell-0-0'), await center('#setup-title'));
    assert.equal(await count('left', 'dolphin'), 2);
    for (const type of ['whale', 'dolphin', 'turtle']) {
      await click(`#setup-left-${type}-1`);
      await click('#cell-2-0');
      assert.equal(await count('right', type), 1);
      await click(`#setup-right-${type}-1`);
      await click('#reserve-target-right');
      assert.equal(await count('left', type), 0);
      assert.equal(await count('right', type), 0);
      await click('#erase-cell');
      await click('#cell-2-0');
      assert.equal(await count('left', type), 1);
    }
    await click('#clear-board');
    assert.match(await label('#reserve-right-0'), /鯨魚/);
    assert.equal(await count('left', 'whale'), 1);
    await click('#setup-left-leader-1');
    await click('#cell-1-0');
    await click('#setup-right-leader-1');
    await click('#cell-1-3');
    await click('#setup-left-whale-1');
    await click('#reserve-target-left');
    await mouseDrag(await center('#setup-left-dolphin-1'), { x: 5, y: 5 });
    assert.match(await evaluate("document.querySelector('#status').textContent"), /請將棋子拖曳/);
    assert.equal(await evaluate("document.querySelector('.drag-preview') === null"), true);
    await click('#start-setup');
    assert.equal(await evaluate("document.querySelector('#setup-tools').hidden"), true);
    assert.match(await evaluate("document.querySelector('#status').textContent"), /左方的回合/);
    assert.match(await label('#reserve-right-0'), /鯨魚/);
    assert.match(await label('#reserve-right-1'), /海豚/);
    assert.match(await label('#reserve-right-2'), /烏龜/);
    await click('#simulation-run');
    await waitForSimulation(/已完成 1 步.*模擬完成/);
    assert.match(await label('#reserve-left-0'), /最佳行動分數/);
    await click('#reserve-left-0');
    assert.match(await label('#cell-0-0'), /此行動分數/);
    for (const theme of ['light', 'dark']) {
      await evaluate(`document.documentElement.setAttribute('data-theme', '${theme}')`);
      await assertGreenTarget('#cell-0-0', '可配置');
    }
    await click('#cell-0-0');
    assert.match(await label('#cell-0-0'), /左方鯨魚/);
    await assertDirections('#cell-0-0', ['左上', '右上', '左下', '右下']);
    await click('#undo');
    assert.match(await label('#reserve-left-0'), /鯨魚/);
    assert.match(await label('#cell-0-0'), /空浮台/);
    await click('#setup');
    await evaluate("document.querySelector('#setup-left-leader-1').focus()");
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    assert.equal(await evaluate("document.querySelector('#setup-left-leader-1').getAttribute('aria-pressed')"), 'true');
    await evaluate("document.querySelector('#cell-1-0').focus()");
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    assert.match(await label('#cell-1-0'), /左方隊長/);
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 1400, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await assertPieceBorders('#setup-left-whale-1 .symbol', '#setup-right-leader-1 .symbol');
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true);
    await touchDrag(await center('#setup-right-leader-1'), await center('#cell-1-3'));
    assert.match(await label('#cell-1-3'), /右方隊長/);
    await assertDirections('#cell-1-3', ['左上', '上', '右上', '左', '右', '左下', '下', '右下']);
    const touchSource = await center('#cell-1-3'), touchTarget = await center('#cell-2-3');
    assert.equal(await evaluate(`document.elementFromPoint(${touchSource.x}, ${touchSource.y})?.closest('.cell')?.id`), 'cell-1-3');
    assert.equal(await evaluate(`document.elementFromPoint(${touchTarget.x}, ${touchTarget.y})?.closest('.cell')?.id`), 'cell-2-3');
    await touchDrag(touchSource, touchTarget);
    assert.match(await label('#cell-1-3'), /空浮台/);
    assert.match(await label('#cell-2-3'), /右方隊長/);
    await click('#clear-board');
    assert.match(await label('#cell-1-0'), /空浮台/);
    assert.match(await label('#cell-2-3'), /空浮台/);
    assert.equal(await count('right', 'leader'), 1);
    await evaluate("document.querySelector('#size').value = '4'");
    await click('#setup');
    assert.equal(await evaluate("document.querySelectorAll('#board .cell').length"), 16);
    await click('#setup-left-leader-1');
    await click('#cell-3-0');
    await click('#cell-3-0');
    await click('#cell-0-0');
    assert.match(await label('#cell-3-0'), /空浮台/);
    assert.match(await label('#cell-0-0'), /左方隊長/);
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 600, deviceScaleFactor: 1, mobile: true });
    await evaluate("document.querySelector('#setup-right-leader-1').scrollIntoView({ block: 'center' })");
    const from = await center('#setup-right-leader-1');
    const scrollBefore = await evaluate('window.scrollY');
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...from, id: 2 }] });
    await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x, y: 590, id: 2 }] });
    await pause(500);
    assert.ok(await evaluate('window.scrollY') > scrollBefore, 'dragging near the viewport edge scrolls the page');
    await send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    assert.equal(await evaluate("document.querySelector('.drag-preview') === null"), true);
    assert.equal(await count('right', 'leader'), 1);
    await evaluate("document.querySelector('#size').value = '3'");
    await click('#setup');
    for (const [piece, cell] of [['left-leader', '0-0'], ['right-leader', '0-3'], ['left-turtle', '1-2'], ['right-turtle', '2-1']]) {
      await click(`#setup-${piece}-1`);
      await click(`#cell-${cell}`);
    }
    await assertDirections('#cell-1-2', ['右']);
    await assertDirections('#cell-2-1', ['左']);
    await click('#start-setup');
    const customStartingPosition = await evaluate("document.querySelector('#current-position').value");
    await click('#cell-1-2');
    await click('#cell-1-3');
    await assertDirections('#cell-1-3', ['上', '右上', '左', '右', '下', '右下']);
    await click('#cell-2-1');
    await click('#cell-2-0');
    await assertDirections('#cell-2-0', ['左上', '上', '左', '右', '左下', '下']);
    await click('#undo');
    await assertDirections('#cell-2-1', ['左']);
    await click('#undo');
    await assertDirections('#cell-1-2', ['右']);
    await click('#cell-1-2');
    await click('#cell-1-3');
    await click('#restart');
    assert.equal(await evaluate("document.querySelector('#current-position').value"), customStartingPosition, 'Restart restores the completed custom setup');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });
    const positionText = () => evaluate("document.querySelector('#current-position').value");
    const pastePosition = text => evaluate(`(() => { if (!document.querySelector('#new-game-dialog').open) document.querySelector('#new-game-open').click(); const input = document.querySelector('#position-input'); input.value = ${JSON.stringify(text)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const savedPosition = await positionText();
    assert.match(savedPosition, /^PUKA1-[0-9a-f]{32}$/);
    assert.deepEqual(await evaluate("Array.from(document.querySelector('.controls').children, el => el.id)"), ['new-game-open', 'restart', 'position-panel', 'undo'], 'Header controls appear in the requested order');
    assert.equal(await evaluate("document.querySelector('#position-format-help').closest('.guide').querySelector('summary').textContent"), '模擬、操作方式與規則', 'Encoding instructions live in the guide');
    const desktopPositionLayout = await evaluate("(() => { const header = document.querySelector('header').getBoundingClientRect(); const tools = document.querySelector('.header-tools').getBoundingClientRect(); const status = document.querySelector('.status').getBoundingClientRect(); const boxes = [...document.querySelector('.controls').children].map(el => el.getBoundingClientRect()); return { rightGap: header.right - tools.right, rowGap: Math.max(...boxes.map(box => box.top)) - Math.min(...boxes.map(box => box.top)), statusGap: status.top - tools.bottom }; })()");
    assert.ok(desktopPositionLayout.rightGap >= 0 && desktopPositionLayout.rightGap < 2, 'Position encoding and controls are aligned to the upper-right');
    assert.ok(desktopPositionLayout.rowGap < 2, 'Header controls share one row');
    assert.ok(desktopPositionLayout.statusGap >= 7 && desktopPositionLayout.statusGap <= 9, 'Header controls have a small gap above the status panel');
    await click('#position-panel summary');
    assert.equal(await evaluate("document.querySelector('#current-position').checkVisibility() && document.querySelector('#current-position').readOnly"), true);
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('.position-actions button'), el => el.textContent)"), ['複製', '以這個局面開始']);
    await evaluate("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedPosition = text; } } })");
    await click('#copy-position');
    await pause(50);
    assert.equal(await evaluate('window.copiedPosition'), savedPosition, 'Copy writes the displayed code');
    await evaluate("navigator.clipboard.writeText = async () => { throw new Error('denied'); }");
    await click('#copy-position');
    await pause(50);
    assert.match(await evaluate("document.querySelector('#position-message').textContent"), /複製失敗/);
    assert.equal(await evaluate("document.activeElement.id"), 'current-position', 'Failed copy selects the code for manual copying');
    await evaluate("document.querySelector('#current-position').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    assert.equal(await evaluate("document.querySelector('#position-panel').open"), false, 'Escape closes the position panel');
    assert.equal(await evaluate("document.activeElement.matches('#position-panel summary')"), true);
    await click('#position-panel summary');
    await click('#restart');
    assert.equal(await evaluate("document.querySelector('#position-panel').open"), false, 'Clicking outside closes the position panel');
    await click('#new-game-open');
    assert.equal(await evaluate("document.querySelector('#new-game-dialog').matches(':modal')"), true);
    assert.equal(await evaluate("document.querySelectorAll('#new-game-dialog details').length"), 0, 'New-game choices are always expanded');
    const newGameRows = () => evaluate("Array.from(document.querySelectorAll('#new-game-dialog .new-game-row'), row => { const boxes = Array.from(row.children, el => el.getBoundingClientRect()); const centers = boxes.map(box => box.top + box.height / 2); const bounds = row.getBoundingClientRect(); return { name: row.firstElementChild.textContent, width: bounds.width, widths: boxes.map(box => box.width), visible: Array.from(row.children, el => el.checkVisibility()).every(Boolean), centerGap: Math.max(...centers) - Math.min(...centers), fits: boxes.every(box => box.left >= bounds.left - 1 && box.right <= bounds.right + 1) }; })");
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#new-game-dialog .new-game-row'), row => row.firstElementChild.textContent)"), ['局面代碼', '預設棋面', '自行設定']);
    for (const row of await newGameRows()) assert.ok(row.visible && row.centerGap < 2 && row.fits, 'Each desktop option is visible on one line');
    assert.equal(await evaluate("!document.querySelector('#preset-category').disabled && document.querySelector('#preset-position').disabled"), true, 'Categories are enabled and the dependent selector waits for a category');
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#preset-category option'), option => option.value)"), ['', 'normal', 'challenge']);
    assert.equal(await evaluate("document.querySelector('#preset-message').hidden && document.querySelector('#preset-load').disabled && document.querySelector('#preset-position').getAttribute('aria-busy') === 'false'"), true, 'No preset status message is shown before loading');
    const selectPresetCategory = category => evaluate(`(() => { const select = document.querySelector('#preset-category'); select.value = ${JSON.stringify(category)}; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await selectPresetCategory('normal');
    for (let i = 0; i < 100 && await evaluate("document.querySelector('#preset-position').getAttribute('aria-busy') === 'true'"); i++) await pause(20);
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#preset-position option'), option => [option.value, option.textContent])"), [['', '選擇棋面'], ...Array.from({ length: 15 }, (_, index) => [`normal-${index + 1}`, `Normal ${index + 1}`])], 'Normal presets load from JSON');
    assert.equal(await evaluate("document.querySelector('#preset-message').hidden"), true, 'Loading presets does not show status messages');
    await selectPresetCategory('challenge');
    for (let i = 0; i < 100 && await evaluate("document.querySelector('#preset-position').getAttribute('aria-busy') === 'true'"); i++) await pause(20);
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#preset-position option'), option => [option.value, option.textContent])"), [['', '選擇棋面'], ['standard-4x3', '標準開局（4 × 3）'], ['standard-4x4', '標準開局（4 × 4）']], 'Challenge presets load from JSON');
    await evaluate("(() => { const select = document.querySelector('#preset-position'); select.value = 'standard-4x4'; select.dispatchEvent(new Event('change', { bubbles: true })); })()");
    assert.equal(await evaluate("document.querySelector('#preset-load').disabled"), false, 'Selecting a preset enables the explicit load action');
    await evaluate('window.confirm = () => false');
    await click('#preset-load');
    assert.equal(await evaluate("document.querySelector('#new-game-dialog').open && document.querySelector('#size').value === '3'"), true, 'Canceling a preset leaves the current game unchanged');
    assert.equal(await evaluate("document.querySelector('#preset-message').hidden"), true, 'Canceling a preset does not show a status message');
    await evaluate('window.confirm = () => true');
    await click('#preset-load');
    assert.equal(await evaluate("document.querySelector('#new-game-dialog').open === false && document.querySelector('#size').value === '4' && document.querySelector('#current-position').value === 'PUKA1-02700160038004900080000001000000'"), true, 'Applying a preset starts the selected position');
    await evaluate("(() => { const action = PukaSearch.actions(PukaPosition.fromText(document.querySelector('#current-position').value).game).find(action => action.kind === 'move'); document.querySelector('#cell-' + action.fromRow + '-' + action.fromCol).click(); document.querySelector('#cell-' + action.row + '-' + action.col).click(); })()");
    await click('#restart');
    assert.equal(await evaluate("document.querySelector('#current-position').value"), 'PUKA1-02700160038004900080000001000000', 'Restart restores the selected preset');
    await click('#new-game-open');
    await evaluate("(() => { const select = document.querySelector('#preset-position'); select.value = 'standard-4x3'; select.dispatchEvent(new Event('change', { bubbles: true })); })()");
    await click('#preset-load');
    assert.equal(await evaluate("document.querySelector('#size').value === '3' && document.querySelector('#current-position').value === 'PUKA1-02804169037000000000000001000000'"), true, 'The 4 × 3 preset can also be applied');
    await click('#new-game-open');
    await selectPresetCategory('challenge');
    for (let i = 0; i < 100 && await evaluate("document.querySelector('#preset-position').getAttribute('aria-busy') === 'true'"); i++) await pause(20);
    assert.equal(await evaluate("!document.querySelector('#preset-position').disabled && document.querySelector('#preset-position').options.length === 3 && document.querySelector('#preset-message').hidden"), true, 'Loading a category with positions does not show a status message');
    await evaluate("window.originalPresetFetch = window.fetch; window.fetch = () => Promise.reject(new Error('network unavailable'))");
    await selectPresetCategory('normal');
    for (let i = 0; i < 100 && await evaluate("document.querySelector('#preset-position').getAttribute('aria-busy') === 'true'"); i++) await pause(20);
    assert.equal(await evaluate("!document.querySelector('#preset-message').hidden && document.querySelector('#preset-message').textContent === '無法載入棋面：network unavailable'"), true, 'Loading errors remain visible');
    await evaluate('window.fetch = window.originalPresetFetch');
    await selectPresetCategory('normal');
    for (let i = 0; i < 100 && await evaluate("document.querySelector('#preset-position').getAttribute('aria-busy') === 'true'"); i++) await pause(20);
    assert.equal(await evaluate("document.querySelector('#size').checkVisibility()"), true);
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#size option'), el => el.textContent)"), ['4 × 3', '4 × 4']);
    await click('#new-game-close');
    await pastePosition(savedPosition);
    await click('#load-position');
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 800, deviceScaleFactor: 1, mobile: true });
    await click('#position-panel summary');
    const mobilePositionLayout = await evaluate("(() => { const panel = document.querySelector('.position-content').getBoundingClientRect(); const tools = document.querySelector('.header-tools').getBoundingClientRect(); const status = document.querySelector('.status').getBoundingClientRect(); const boxes = [...document.querySelector('.controls').children].map(el => el.getBoundingClientRect()); return { left: panel.left, right: panel.right, viewportWidth: innerWidth, documentWidth: document.documentElement.scrollWidth, rowGap: Math.max(...boxes.map(box => box.top)) - Math.min(...boxes.map(box => box.top)), statusGap: status.top - tools.bottom }; })()");
    assert.ok(mobilePositionLayout.left >= 0 && mobilePositionLayout.right <= mobilePositionLayout.viewportWidth, 'Position encoding fits on a narrow viewport');
    assert.ok(mobilePositionLayout.documentWidth <= mobilePositionLayout.viewportWidth, 'Narrow viewport has no horizontal page overflow');
    assert.ok(mobilePositionLayout.rowGap < 2, 'Header controls stay on one row on mobile');
    assert.ok(mobilePositionLayout.statusGap >= 7 && mobilePositionLayout.statusGap <= 9, 'Mobile controls have a small gap above the status panel');
    await click('#position-panel summary');
    await click('#new-game-open');
    for (const row of await newGameRows()) assert.ok(row.visible && row.centerGap < 2 && row.fits, `Each mobile option is visible on one line: ${JSON.stringify(row)}`);
    await click('#new-game-close');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });
    await click('#cell-1-2');
    await click('#cell-1-3');
    const promotedPosition = await positionText();
    assert.notEqual(promotedPosition, savedPosition, 'Encoding updates after a move');
    await click('#position-panel summary');
    await evaluate('window.confirm = () => false');
    await click('#start-current-position');
    assert.equal(await positionText(), promotedPosition, 'Cancel preserves the current position');
    assert.equal(await evaluate("document.querySelector('#undo').disabled"), false, 'Cancel preserves history');
    await evaluate('window.confirm = () => true');
    await click('#start-current-position');
    assert.equal(await evaluate("document.querySelector('#position-panel').open"), false);
    assert.equal(await evaluate("document.querySelector('#undo').disabled"), true, 'Starting from this position clears history');
    await evaluate(`(() => { const action = PukaSearch.actions(PukaPosition.fromText(${JSON.stringify(promotedPosition)}).game).find(action => action.kind === 'move'); document.querySelector('#cell-' + action.fromRow + '-' + action.fromCol).click(); document.querySelector('#cell-' + action.row + '-' + action.col).click(); })()`);
    assert.notEqual(await positionText(), promotedPosition);
    await click('#restart');
    assert.equal(await positionText(), promotedPosition, 'Restart restores the current-position starting point');
    await pastePosition(savedPosition);
    await click('#load-position');
    await click('#cell-1-2');
    await click('#cell-1-3');
    await click('#undo');
    assert.equal(await positionText(), savedPosition, 'Encoding updates after undo');
    const statusBeforeInvalidInput = await evaluate("document.querySelector('#status').textContent");
    await pastePosition('PUKA1-invalid');
    await click('#load-position');
    assert.equal(await evaluate("document.querySelector('#status').textContent"), statusBeforeInvalidInput, 'Invalid input does not change the game');
    assert.equal(await evaluate("document.querySelector('#position-input').getAttribute('aria-invalid')"), 'true');
    assert.equal(await evaluate('document.activeElement.id'), 'position-input');
    assert.match(await evaluate("document.querySelector('#position-error').textContent"), /無法載入/);
    assert.equal(await evaluate("document.querySelector('#position-input').value"), 'PUKA1-invalid', 'Invalid input is retained until edited');
    await pastePosition(promotedPosition);
    assert.equal(await evaluate("document.querySelector('#position-error').hidden"), true);
    await evaluate('window.confirm = () => false');
    await click('#load-position');
    assert.equal(await positionText(), savedPosition, 'Cancel leaves the game unchanged');
    await evaluate('window.confirm = () => true');
    await click('#new-game-close');
    await click('#simulation-live');
    await pastePosition(promotedPosition);
    await click('#load-position');
    assert.equal(await positionText(), promotedPosition);
    await waitForSimulation(/已完成 1 步.*模擬完成/);
    assert.equal(await evaluate("document.querySelectorAll('#simulation-results li').length"), await evaluate(`PukaSearch.actions(PukaPosition.fromText(${JSON.stringify(promotedPosition)}).game).length`));
    await click('#simulation-live');
    await assertDirections('#cell-1-3', ['上', '右上', '左', '右', '下', '右下']);
    assert.equal(await evaluate("document.querySelector('#status').textContent"), '右方的回合');
    assert.equal(await evaluate("document.querySelector('#undo').disabled"), true);
    await click('#restart');
    assert.equal(await positionText(), promotedPosition, 'Restart restores the imported starting position');
    await pastePosition(await evaluate('PukaPosition.toText(PukaGame.createGame(4))'));
    await click('#load-position');
    const fourRowPosition = await positionText();
    await pastePosition(fourRowPosition);
    await click('#setup');
    const emptyOpening = await positionText();
    await evaluate(`(() => { const input = document.querySelector('#setup-position-input'); input.value = ${JSON.stringify(fourRowPosition)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await click('#apply-setup-position');
    const importedOpening = await evaluate(`PukaPosition.toText(PukaPosition.asOpening(PukaPosition.fromText(${JSON.stringify(fourRowPosition)}).game).game, { editing: true })`);
    assert.equal(await positionText(), importedOpening, 'Applying a position code converts it to an editable opening');
    assert.equal(await evaluate("document.querySelector('#setup-tools').hidden === false && document.querySelector('#size').value === '4'"), true, 'Applying a code restores setup mode and its board size');
    assert.match(await evaluate("document.querySelector('#status').textContent"), /已套用局面代碼/);
    await evaluate("(() => { const input = document.querySelector('#setup-position-input'); input.value = 'PUKA1-invalid'; input.dispatchEvent(new Event('input', { bubbles: true })); })()");
    await click('#apply-setup-position');
    assert.equal(await positionText(), importedOpening, 'Invalid setup codes leave the board unchanged');
    assert.equal(await evaluate("document.querySelector('#setup-position-input').getAttribute('aria-invalid')"), 'true');
    assert.match(await evaluate("document.querySelector('#setup-position-error').textContent"), /無法套用/);
    await evaluate(`(() => { const input = document.querySelector('#setup-position-input'); input.value = ${JSON.stringify(fourRowPosition)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    assert.equal(await evaluate("document.querySelector('#setup-position-error').hidden && document.querySelector('#setup-position-input').getAttribute('aria-invalid') === 'false'"), true, 'Editing the code clears validation feedback');
    await pastePosition(fourRowPosition);
    await click('#load-position');
    assert.equal(await positionText(), fourRowPosition);
    assert.equal(await evaluate("document.querySelector('#size').value"), '4');
    assert.equal(await evaluate("document.querySelector('#setup-tools').hidden"), true);
    await pastePosition(emptyOpening);
    await click('#load-position');
    assert.equal(await positionText(), emptyOpening);
    assert.equal(await evaluate("document.querySelector('#setup-tools').hidden"), false, 'Partial snapshots restore editor mode');
    await click('#start-setup');
    assert.match(await evaluate("document.querySelector('#status').textContent"), /各須有一名隊長/);
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 600, deviceScaleFactor: 1, mobile: true });
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Encoding fields do not overflow mobile layout');
    assert.equal(await evaluate("(() => { const form = document.querySelector('#setup-position-form').getBoundingClientRect(); return form.left >= 0 && form.right <= innerWidth; })()"), true, 'Setup code form fits a narrow viewport');

    await evaluate("document.querySelector('#size').value = '3'");
    await click('#setup');
    for (const [piece, cell] of [['left-leader', '1-0'], ['right-leader', '1-3']]) {
      await click(`#setup-${piece}-1`);
      await click(`#cell-${cell}`);
    }
    for (let i = 0; i < 2; i++) {
      await click('#setup-left-whale-1');
      await click('#reserve-target-left');
    }
    await click('#start-setup');
    await click('#simulation-run');
    await waitForSimulation(/已完成 1 步.*模擬完成/);
    const dropScores = await evaluate(`(() => {
      const iterator = PukaSearch.search(PukaPosition.fromText(document.querySelector('#current-position').value).game, 1);
      let step; do { step = iterator.next(); } while (!step.done);
      return step.value.scores.filter(item => item.action.kind === 'drop' && item.action.piece === 'whale');
    })()`);
    const bestDrop = formatScore(Math.max(...dropScores.map(item => item.score)));
    for (const index of [0, 1]) {
      assert.equal(await evaluate(`document.querySelector('#reserve-left-${index} .simulation-score').textContent`), bestDrop);
      assert.match(await label(`#reserve-left-${index}`), /最佳行動分數/);
    }
    await click('#reserve-left-1');
    for (const { action, score } of dropScores) {
      assert.equal(await evaluate(`document.querySelector('#cell-${action.row}-${action.col} .simulation-score').textContent`), formatScore(score), 'Duplicate reserve uses the shared piece-type scores');
    }
    const bestDropActions = dropScores.filter(item => item.score === Math.max(...dropScores.map(candidate => candidate.score)));
    for (const { action } of bestDropActions) {
      assert.equal(await evaluate(`document.querySelector('#cell-${action.row}-${action.col} .best-move-target-star')?.textContent`), '★');
    }
    assert.equal(await evaluate("document.querySelectorAll('.best-move-target-star').length"), bestDropActions.length);
    assert.equal(await evaluate("document.querySelector('#reserve-left-0 .simulation-score')"), null);
    await click('#reserve-left-1');
    await evaluate(`window.Worker = class { postMessage(data) { window.scoreWorker = this; window.scoreRequest = data; } terminate() {} }`);
    await evaluate("document.querySelector('#simulation-depth').value = '50'; document.querySelector('#simulation-depth').dispatchEvent(new Event('change'))");
    await click('#simulation-run');
    assert.equal(await evaluate('window.scoreRequest.depth'), 50, 'Selected 50-ply depth is sent to the worker');
    assert.equal(await evaluate('window.scoreRequest.maxNodes'), 30000, 'Selected node budget is sent to the worker');
    await evaluate(`window.scoreWorker.onmessage({ data: { status: 'progress', depth: 1, nodes: 1, scores: [
      { action: { kind: 'move', piece: 'leader', fromRow: 1, fromCol: 0, row: 0, col: 0 }, score: -99999 },
      { action: { kind: 'drop', piece: 'whale', index: 0, row: 0, col: 1 }, score: 99999 }
    ] } })`);
    for (const theme of ['light', 'dark']) {
      await evaluate(`document.documentElement.setAttribute('data-theme', '${theme}')`);
      const badgeStyles = await evaluate(`Array.from(document.querySelectorAll('.simulation-score'), badge => {
        const style = getComputedStyle(badge), box = badge.getBoundingClientRect(), parent = badge.parentElement.getBoundingClientRect();
        return { color: style.color, background: style.backgroundColor, left: box.left - parent.left, right: parent.right - box.right, top: box.top - parent.top, bottom: parent.bottom - box.bottom };
      })`);
      assert.equal(badgeStyles.length, 3);
      for (const badge of badgeStyles) {
        assert.ok(contrast(badge.color, badge.background) >= 4.5, `${theme} score contrast`);
        assert.ok(Math.min(badge.left, badge.right, badge.top, badge.bottom) >= -0.5, `${theme} score stays inside its button`);
      }
      assert.equal(await evaluate(`Array.from(document.querySelectorAll('.cell .simulation-score')).every(badge => {
        const score = badge.getBoundingClientRect();
        return Array.from(badge.parentElement.querySelectorAll('.symbol, .piece-name')).every(element => {
          const other = element.getBoundingClientRect();
          return score.bottom <= other.top || other.bottom <= score.top || score.right <= other.left || other.right <= score.left;
        });
      })`), true, `${theme} score does not cover piece content`);
    }
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
    assert.equal(await evaluate("Array.from(document.querySelectorAll('.simulation-score')).every(badge => badge.checkVisibility())"), true, 'Scores remain visible in forced colors');
    await send('Emulation.setEmulatedMedia', { features: [] });
    await send('Emulation.setDeviceMetricsOverride', { width: 640, height: 1200, deviceScaleFactor: 1, mobile: true });
    await evaluate("document.documentElement.style.fontSize = '200%'");
    assert.equal(await evaluate(`Array.from(document.querySelectorAll('.simulation-score')).every(badge => {
      const score = badge.getBoundingClientRect(), parent = badge.parentElement.getBoundingClientRect();
      return score.left >= parent.left - .5 && score.right <= parent.right + .5 && score.top >= parent.top - .5 && score.bottom <= parent.bottom + .5;
    })`), true, 'Scores fit their buttons at 200% text size');
    await evaluate("document.documentElement.style.fontSize = ''");
    for (const theme of ['light', 'dark']) {
      await evaluate(`document.documentElement.setAttribute('data-theme', '${theme}')`);
      for (const score of [-1000, -999, -998, 0, 998, 999, 1000]) {
        await evaluate(`window.scoreWorker.onmessage({ data: { status: 'progress', depth: 1, nodes: 1, scores: [
          { action: { kind: 'move', piece: 'leader', fromRow: 1, fromCol: 0, row: 0, col: 0 }, score: ${score} }
        ] } })`);
        const styles = await evaluate(`(() => {
          const badge = document.querySelector('#cell-1-0 .simulation-score');
          const listScore = document.querySelector('#simulation-results li .simulation-result-score');
          return [badge, listScore].map(element => ({ text: element.textContent, color: getComputedStyle(element).color,
            background: getComputedStyle(element === badge ? element : document.querySelector('.simulation-panel')).backgroundColor,
            neutral: getComputedStyle(element.parentElement).color }));
        })()`);
        for (const style of styles) {
          assert.equal(style.text, formatScore(score));
          assert.ok(contrast(style.color, style.background) >= 4.5, `${theme} score ${score} contrast`);
          const [red, , blue] = style.color.match(/\d+/g).map(Number);
          if (score < -999) assert.ok(red > blue, `${score} is red`);
          else if (score > 999) assert.ok(blue > red, `${score} is blue`);
          else assert.equal(style.color, style.neutral, `${score} remains neutral`);
        }
        assert.ok((await label('#cell-1-0')).includes(`最佳行動分數 ${formatScore(score)} 分`));
      }
    }
    await evaluate(`window.scoreWorker.onmessage({ data: { status: 'progress', depth: 1, nodes: 1, scores: [
      { action: { kind: 'move', piece: 'leader', fromRow: 1, fromCol: 0, row: 0, col: 0 }, score: -1000 },
      { action: { kind: 'move', piece: 'leader', fromRow: 1, fromCol: 0, row: 0, col: 1 }, score: 1000 },
      { action: { kind: 'drop', piece: 'whale', index: 0, row: 2, col: 0 }, score: -1000 }
    ] } })`);
    assert.equal(await evaluate("document.querySelector('#reserve-left-0 .simulation-score').classList.contains('score-negative')"), true);
    await click('#cell-1-0');
    assert.equal(await evaluate("document.querySelector('#cell-0-0 .simulation-score').classList.contains('score-negative')"), true);
    assert.equal(await evaluate("document.querySelector('#cell-0-1 .simulation-score').classList.contains('score-positive')"), true);
    await click('#reserve-left-1');
    assert.equal(await evaluate("document.querySelector('#cell-2-0 .simulation-score').classList.contains('score-negative')"), true);
    await evaluate('window.Worker = window.originalWorker');
    assert.deepEqual(exceptions, []);
  } catch (error) {
    executionError = error;
    throw error;
  } finally {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ id: 99999, method: 'Browser.close' }));
      await Promise.race([exited, pause(5000)]);
      socket.close();
      await pause(1000);
    }
    if (browser.exitCode === null && !spawnError) browser.kill();
    if (!spawnError) await exited;
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); }
    catch (error) {
      if (!executionError) throw error;
      console.error('Browser profile cleanup failed:', error);
    }
    await new Promise(resolve => server.close(resolve));
  }
});