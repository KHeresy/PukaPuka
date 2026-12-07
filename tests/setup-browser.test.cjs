const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const browserPath = process.env.PUKA_BROWSER_PATH;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('custom setup works with clicks, keyboard, mouse and touch', { skip: !browserPath, timeout: 30000 }, async () => {
  assert.ok(existsSync(browserPath), 'PUKA_BROWSER_PATH must point to a Chromium browser');
  assert.equal(typeof WebSocket, 'function', 'Node.js must provide WebSocket');
  const profile = mkdtempSync(join(tmpdir(), 'pukapuka-browser-test-'));
  const browser = spawn(browserPath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, pathToFileURL(join(__dirname, '..', 'index.html')).href
  ], { stdio: 'ignore' });
  const exited = new Promise(resolve => browser.once('exit', resolve));
  let socket;
  try {
    const portFile = join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i++) {
      if (browser.exitCode !== null) throw new Error(`Browser exited: ${browser.exitCode}`);
      await pause(100);
    }
    assert.ok(existsSync(portFile), 'Browser debugging port did not become available');
    const port = readFileSync(portFile, 'utf8').split('\n')[0];
    let page;
    for (let i = 0; i < 100 && !page; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = targets.find(target => target.type === 'page' && target.url.startsWith('file:'));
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
    const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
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
      assert.ok(contrast(marks.lineColor, background) >= 3, `${selector} direction lines contrast with the cell`);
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
          owner: getComputedStyle(cell.querySelector('.owner')).color,
          name: getComputedStyle(cell.querySelector('.piece-name')).color, enemy: getComputedStyle(document.querySelector('#cell-0-3')).backgroundColor };
      })()`);
      const [red, green, blue] = colors.background.match(/\d+/g).map(Number);
      assert.ok(green > red && green > blue, `${theme} theme uses green for movable pieces`);
      assert.notEqual(colors.background, colors.enemy);
      assert.equal(colors.borderStyle, 'double');
      assert.ok(contrast(colors.border, colors.background) >= 3);
      for (const color of [colors.owner, colors.name]) assert.ok(contrast(color, colors.background) >= 4.5);
      await assertDirections('#cell-0-0', ['左上', '右上', '左下', '右下']);
      await assertDirections('#cell-0-3', ['上', '左', '右', '下']);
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
          owner: getComputedStyle(cell.querySelector('.owner')).color, name: getComputedStyle(cell.querySelector('.piece-name')).color,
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
      for (const color of [selected.owner, selected.name]) assert.ok(contrast(color, background) >= 4.5);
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
    await click('#cell-1-0');
    assert.equal(await evaluate("document.querySelector('#cell-1-1').classList.contains('target')"), true);
    await assertGreenTarget('#cell-1-1');
    await assertDirections('#cell-1-1', ['左上', '上', '右上', '左', '右', '左下', '下', '右下']);
    const captureColors = await evaluate("({ background: getComputedStyle(document.querySelector('#cell-1-1')).backgroundColor, name: getComputedStyle(document.querySelector('#cell-1-1 .piece-name')).color, owner: getComputedStyle(document.querySelector('#cell-1-1 .owner')).color })");
    assert.ok(contrast(captureColors.name, captureColors.background) >= 4.5);
    assert.ok(contrast(captureColors.owner, captureColors.background) >= 4.5);
    await click('#cell-1-1');
    assert.deepEqual(await movableCells(), [], 'Finished games do not highlight movable pieces');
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
    await click('#reserve-left-0');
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
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 1100, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await assertPieceBorders('#setup-left-whale-1 .symbol', '#setup-right-leader-1 .symbol');
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true);
    await touchDrag(await center('#setup-right-leader-1'), await center('#cell-1-3'));
    assert.match(await label('#cell-1-3'), /右方隊長/);
    await assertDirections('#cell-1-3', ['左上', '上', '右上', '左', '右', '左下', '下', '右下']);
    await touchDrag(await center('#cell-1-3'), await center('#cell-2-3'));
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
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });
    const positionText = () => evaluate("document.querySelector('#current-position').value");
    const pastePosition = text => evaluate(`(() => { const input = document.querySelector('#position-input'); input.value = ${JSON.stringify(text)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const savedPosition = await positionText();
    assert.match(savedPosition, /^PUKA1-[0-9a-f]{32}$/);
    assert.equal(await evaluate("document.querySelector('#position-panel').open"), false, 'Position panel starts collapsed');
    assert.equal(await evaluate("document.querySelector('#current-position').checkVisibility()"), false);
    await click('#cell-1-2');
    await click('#cell-1-3');
    const promotedPosition = await positionText();
    assert.notEqual(promotedPosition, savedPosition, 'Encoding updates after a move');
    await click('#undo');
    assert.equal(await positionText(), savedPosition, 'Encoding updates after undo');
    await evaluate("document.querySelector('#position-panel > summary').focus()");
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    assert.equal(await evaluate("document.querySelector('#position-panel').open"), true, 'Position panel opens by keyboard');
    assert.equal(await evaluate("document.querySelector('#current-position').checkVisibility()"), true);
    assert.equal(await evaluate("document.querySelector('#position-import').open"), false, 'Import starts collapsed');
    assert.equal(await evaluate("document.querySelector('#position-input').checkVisibility()"), false);
    await click('#position-import > summary');
    assert.equal(await evaluate("document.querySelector('#position-import').open"), true);
    assert.equal(await evaluate("document.querySelector('#position-input').checkVisibility()"), true);
    await pastePosition('PUKA1-invalid');
    await click('#load-position');
    assert.equal(await positionText(), savedPosition, 'Invalid input does not change the game');
    assert.equal(await evaluate("document.querySelector('#position-input').getAttribute('aria-invalid')"), 'true');
    assert.equal(await evaluate('document.activeElement.id'), 'position-input');
    assert.match(await evaluate("document.querySelector('#position-error').textContent"), /無法載入/);
    await click('#position-import > summary');
    assert.equal(await evaluate("document.querySelector('#position-input').checkVisibility()"), false);
    await click('#position-import > summary');
    assert.equal(await evaluate("document.querySelector('#position-input').value"), 'PUKA1-invalid', 'Collapsing preserves entered text');
    await pastePosition(promotedPosition);
    assert.equal(await evaluate("document.querySelector('#position-error').hidden"), true);
    await evaluate('window.confirm = () => false');
    await click('#load-position');
    assert.equal(await positionText(), savedPosition, 'Cancel leaves the game unchanged');
    await evaluate('window.confirm = () => true');
    await click('#load-position');
    assert.equal(await positionText(), promotedPosition);
    await assertDirections('#cell-1-3', ['上', '右上', '左', '右', '下', '右下']);
    assert.equal(await evaluate("document.querySelector('#status').textContent"), '右方的回合');
    assert.equal(await evaluate("document.querySelector('#undo').disabled"), true);
    await click('#import-opening');
    assert.match(await evaluate("document.querySelector('#position-error').textContent"), /不支援金烏龜/);
    assert.equal(await positionText(), promotedPosition);
    await pastePosition(savedPosition);
    await click('#import-opening');
    assert.equal(await evaluate("document.querySelector('#setup-tools').hidden"), false);
    assert.equal(await count('left', 'turtle'), 0);
    await click('#start-setup');
    assert.equal(await positionText(), savedPosition);
    await evaluate("document.querySelector('#size').value = '4'");
    await click('#restart');
    const fourRowPosition = await positionText();
    await pastePosition(fourRowPosition);
    await click('#setup');
    const emptyOpening = await positionText();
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
    assert.deepEqual(exceptions, []);
  } finally {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ id: 99999, method: 'Browser.close' }));
      await Promise.race([exited, pause(5000)]);
      socket.close();
    }
    if (browser.exitCode === null) browser.kill();
    await exited;
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});