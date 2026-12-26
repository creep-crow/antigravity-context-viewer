'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

// The hosted Intel macOS pool has different frame scheduling and CPU latency.
// Only elapsed time is advisory there. Always enforce the other assertions.
function checkUiTiming(withinBudget, message) {
  if (withinBudget) return;
  if (
    process.platform !== 'darwin' ||
    process.arch !== 'x64' ||
    process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.ACV_UI_TIMING !== 'report' ||
    !process.env.GITHUB_STEP_SUMMARY
  ) {
    assert.fail(message);
  }
  const text = 'UI timing on hosted Intel macOS — ' + message;
  console.warn(text);
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '- ' + text + '\n');
}

module.exports = { checkUiTiming };
