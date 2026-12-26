'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Read the actual deployment lists without running installers or packaging scripts.
function list(file, name) {
  const source = fs.readFileSync(path.join(__dirname, '../..', file), 'utf8');
  const start = source.indexOf('const ' + name + ' = [');
  const end = source.indexOf('];', start);
  if (start < 0 || end < 0) throw new Error('Missing ' + name + ' in ' + file);
  return Array.from(source.slice(start, end).matchAll(/'([^']+)'/g), match => match[1]);
}

const install = list('lib/install.js', 'additions');
const vscode = list('scripts/build-vscode.js', 'VSCODE_RUNTIME_FILES');
module.exports = {
  CORE_SHARED_RUNTIME_FILES: install.filter(file => vscode.includes(file)),
  CORE_DESKTOP_INSTALL_FILES: install.filter(file => !vscode.includes(file)),
  INSTALL_ADDITIONS: install,
  RESTORE_ADDITIONS: list('lib/restore.js', 'additions'),
  LIVE_RUNTIME_FILES: list('lib/meter-collector.js', 'LIVE_RUNTIME_FILES'),
  NATIVE_PLUGIN_FILES: list('lib/native-plugin-installer.js', 'NATIVE_PLUGIN_FILES'),
  COMMON_FILES: list('scripts/package-release.js', 'COMMON_FILES'),
  VSCODE_RUNTIME_FILES: vscode
};
