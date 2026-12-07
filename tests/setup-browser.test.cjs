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
    async function center(selector) {
      return evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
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
    await click('#setup');
    assert.equal(await evaluate("document.querySelectorAll('.setup-piece:not([hidden])').length"), 14);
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
    await click('#cell-0-0');
    assert.match(await label('#cell-0-0'), /左方鯨魚/);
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
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true);
    await touchDrag(await center('#setup-right-leader-1'), await center('#cell-1-3'));
    assert.match(await label('#cell-1-3'), /右方隊長/);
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