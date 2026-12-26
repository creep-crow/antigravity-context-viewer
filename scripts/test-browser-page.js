'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// Chrome chooses a free port and writes it into this launch's private profile.
// Never attach to a coincidental page in another test process.
async function waitForBrowserPage(proc, userDataDir, url, deadline) {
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
  try {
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
      if (page) return page.webSocketDebuggerUrl;
      await delay(100);
    }
    throw new Error('Timed out waiting for Chromium CDP');
  } catch (err) {
    throw new Error(err.message + '\nChromium stderr: ' + stderr, { cause: err });
  }
}

// A virtual Mac display may only tick at 30 Hz. Let frame-budget tests measure
// Chromium work without the display's vsync cap. Do not change the page clock.
const frameTestFlags =
  process.platform === 'darwin' && process.env.GITHUB_ACTIONS === 'true'
    ? [
        '--disable-frame-rate-limit',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding'
      ]
    : [];

module.exports = { waitForBrowserPage, frameTestFlags };
