'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { findBrowserExecutable } = require('./host-settings-browser-fixture');

function createIsolatedTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix + '-'));
}

async function removeDirWithRetry(dir) {
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.readyPromise = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (err) => reject(err), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ''));
        if (msg.method === 'Runtime.exceptionThrown') {
          const det = msg.params?.exceptionDetails || {};
          this.exceptions.push(det.exception?.description || det.text || JSON.stringify(det));
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      } catch {}
    });
  }
  async connect() {
    await this.readyPromise;
  }
  async send(method, params = {}) {
    const id = ++this.seq;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('CDP timeout: ' + method)),
        method === 'Browser.close' ? 1500 : 15000
      );
    });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }
  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    if (res?.exceptionDetails) {
      throw new Error(
        `Page eval error: ${res.exceptionDetails.exception?.description || JSON.stringify(res.exceptionDetails)}`
      );
    }
    return res?.result?.value;
  }
  async pressTabRealKey() {
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9
    });
  }
  async captureBase64(clip = null) {
    const params = { format: 'png' };
    if (clip) {
      params.clip = {
        x: Math.max(0, Math.floor(clip.x)),
        y: Math.max(0, Math.floor(clip.y)),
        width: Math.max(10, Math.ceil(clip.width)),
        height: Math.max(10, Math.ceil(clip.height)),
        scale: 1
      };
    }
    const res = await this.send('Page.captureScreenshot', params);
    return res.data;
  }
  async screenshotViewport(outPath, clip = null) {
    const b64 = await this.captureBase64(clip);
    const buf = Buffer.from(b64, 'base64');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
    return buf.length;
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function launchHeadlessBrowser(url, userDataDir, viewport) {
  const exe = findBrowserExecutable().path;
  if (!exe) throw new Error('Chrome or Edge required for browser tests');
  // Chromium creates SingletonSocket below TMPDIR. Keep the runner's short,
  // isolated temp root separate from each test's unique profile on POSIX.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(http|https|all)_proxy$/i.test(key)) delete env[key];
  }
  const proc = spawn(
    exe,
    [
      '--remote-debugging-port=0',
      '--user-data-dir=' + userDataDir,
      '--headless=new',
      '--no-proxy-server',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-extensions',
      '--window-size=' + viewport.width + ',' + viewport.height,
      url
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], env, windowsHide: true }
  );

  let stderr = '';
  let launchError;
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  proc.once('error', (err) => {
    launchError = err;
  });
  const closed = new Promise((resolve) => proc.once('close', resolve));
  let cdp;
  async function close() {
    if (cdp) {
      try {
        await cdp.send('Browser.close');
      } catch {}
      cdp.close();
    }
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await Promise.race([closed, delay(2500, undefined, { ref: false })]);
  }
  try {
    const deadline = Date.now() + 18000;
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    while (Date.now() < deadline) {
      if (launchError) throw launchError;
      if (proc.exitCode !== null || proc.signalCode !== null) {
        await Promise.race([closed, delay(100)]);
        throw new Error(
          'Chromium exited before CDP was ready: ' + (proc.signalCode ?? proc.exitCode)
        );
      }
      let page;
      try {
        const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
        if (port > 0) {
          const response = await fetch('http://127.0.0.1:' + port + '/json/list', {
            signal: AbortSignal.timeout(1000)
          });
          const pages = await response.json();
          page = pages.find((p) => p.type === 'page' && p.url === url && p.webSocketDebuggerUrl);
        }
      } catch {
        /* Chrome may still be writing the port file or starting CDP. */
      }
      if (page) {
        cdp = new CdpClient(page.webSocketDebuggerUrl);
        await cdp.connect();
        await cdp.send('Runtime.enable');
        await cdp.send('Page.enable');
        await cdp.send('Emulation.setDeviceMetricsOverride', { ...viewport, mobile: false });
        // /json/list can advertise the target URL while the initial blank page is still alive.
        const loaded =
          'location.href === ' + JSON.stringify(url) + ' && document.readyState === "complete"';
        while (!(await cdp.evaluate(loaded).catch(() => false))) {
          if (Date.now() >= deadline) throw new Error('Fixture did not finish loading');
          await delay(50);
        }
        await cdp.evaluate(
          'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))'
        );
        return { cdp, close };
      }
      await delay(100);
    }
    throw new Error('Timed out waiting for Chromium CDP');
  } catch (err) {
    await close();
    throw new Error(err.message + '\nChromium stderr: ' + stderr, { cause: err });
  }
}

module.exports = { createIsolatedTmpDir, removeDirWithRetry, launchHeadlessBrowser };
