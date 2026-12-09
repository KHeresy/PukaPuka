const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const browserPath = process.env.PUKA_BROWSER_PATH;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('simulation settings persist and storage failures remain usable', { skip: !browserPath, timeout: 30000 }, async () => {
  assert.ok(existsSync(browserPath), 'PUKA_BROWSER_PATH must point to a Chromium browser');
  assert.equal(typeof WebSocket, 'function', 'Node.js must provide WebSocket');
  const profile = mkdtempSync(join(tmpdir(), 'pukapuka-settings-test-'));
  const browser = spawn(browserPath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, pathToFileURL(join(__dirname, '..', 'index.html')).href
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
    const pending = new Map(), exceptions = [];
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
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
    async function reloadPage() {
      const loaded = new Promise(resolve => {
        const listener = event => {
          if (JSON.parse(event.data).method !== 'Page.loadEventFired') return;
          socket.removeEventListener('message', listener);
          resolve();
        };
        socket.addEventListener('message', listener);
      });
      await send('Page.reload');
      await loaded;
    }
    async function waitForSimulation() {
      for (let i = 0; i < 200; i++) {
        const status = await evaluate("document.getElementById('simulation-status').textContent");
        if (/模擬完成/.test(status)) return status;
        if (/模擬失敗/.test(status)) throw new Error(status);
        await pause(50);
      }
      throw new Error('Simulation did not finish');
    }
    await send('Runtime.enable');
    await send('Page.enable');
    for (let i = 0; i < 100 && !await evaluate("document.readyState === 'complete' && !!window.PukaGame"); i++) await pause(100);
    assert.equal(await evaluate("document.querySelector('h1 .version').textContent"), 'v0.2.0');
    const defaultPosition = await evaluate("document.getElementById('current-position').value");
    await evaluate(`(() => {
      document.getElementById('cell-1-1').click();
      document.getElementById('cell-1-2').click();
      for (const [id, value] of [['simulation-depth', '2'], ['simulation-nodes', '0.001'], ['simulation-gpu-memory', '128']]) {
        const input = document.getElementById(id);
        input.value = value;
        input.dispatchEvent(new Event('change'));
      }
      const gpu = document.getElementById('simulation-gpu');
      gpu.checked = true;
      gpu.dispatchEvent(new Event('change'));
      document.getElementById('simulation-live').click();
    })()`);
    assert.notEqual(await evaluate("document.getElementById('current-position').value"), defaultPosition);
    await reloadPage();
    assert.deepEqual(await evaluate(`(() => ({
      live: document.getElementById('simulation-live').checked,
      backend: document.getElementById('simulation-gpu').checked ? 'gpu' : 'cpu',
      depth: document.getElementById('simulation-depth').value,
      maxNodes: document.getElementById('simulation-nodes').value,
      gpuMemory: document.getElementById('simulation-gpu-memory').value,
      gpuDisabled: document.getElementById('simulation-gpu-memory').disabled,
      gpuMemoryHidden: document.getElementById('simulation-gpu-memory-field').hidden
    }))()`), { live: true, backend: 'gpu', depth: '2', maxNodes: '0.001', gpuMemory: '128', gpuDisabled: false, gpuMemoryHidden: false });
    assert.equal(await evaluate("document.getElementById('simulation-run').hidden"), true, 'Manual simulation is hidden while live simulation is enabled');
    assert.match(await waitForSimulation(), /已完成 2 步/, 'Restored live mode starts a new search');
    assert.equal(await evaluate("document.getElementById('current-position').value"), defaultPosition, 'Reload does not restore the previous game');

    await evaluate(`(() => {
      const nodes = document.getElementById('simulation-nodes');
      nodes.value = '0'; nodes.dispatchEvent(new Event('input')); nodes.dispatchEvent(new Event('change'));
      document.getElementById('simulation-live').click();
    })()`);
    await reloadPage();
    assert.equal(await evaluate("document.getElementById('simulation-nodes').value"), '0.001', 'Invalid input does not overwrite the last valid value');
    assert.equal(await evaluate("document.getElementById('simulation-live').checked"), false);
    assert.equal(await evaluate("document.getElementById('simulation-run').hidden"), false, 'Manual simulation returns when live simulation is disabled');

    await evaluate(`localStorage.setItem('pukapuka.simulation-settings.v1', JSON.stringify({ live: false, backend: 'invalid', depth: '51', maxNodes: -1, gpuMemory: 128 }))`);
    await reloadPage();
    assert.deepEqual(await evaluate(`['simulation-depth', 'simulation-nodes', 'simulation-gpu-memory'].map(id => document.getElementById(id).value)`), ['3', '0.03', '128']);
    assert.equal(await evaluate("document.getElementById('simulation-gpu').checked"), false);
    assert.match(await evaluate("document.getElementById('simulation-storage-warning').textContent"), /無效/);
    assert.equal(await evaluate("document.getElementById('simulation-storage-warning').hidden"), false);
    await evaluate("localStorage.setItem('pukapuka.simulation-settings.v1', '{')");
    await reloadPage();
    assert.match(await evaluate("document.getElementById('simulation-storage-warning').textContent"), /格式不正確/);

    const blocked = await send('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } });` });
    await reloadPage();
    assert.match(await evaluate("document.getElementById('simulation-storage-warning').textContent"), /無法讀取/);
    await evaluate("document.getElementById('simulation-depth').value = '1'; document.getElementById('simulation-depth').dispatchEvent(new Event('change'))");
    assert.match(await evaluate("document.getElementById('simulation-storage-warning').textContent"), /無法儲存/);
    await evaluate("document.getElementById('simulation-run').click()");
    await waitForSimulation();
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: blocked.identifier });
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
  }
});