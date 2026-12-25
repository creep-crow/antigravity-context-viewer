'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const resolveRepoSource = (rel) => {
  const candidates = [
    path.join(root, rel),
    path.join(root, 'lib', rel),
    path.join(root, 'docs', 'readme', rel),
    path.join(root, 'scripts', 'installers', rel)
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
};
const {
  INSTALL_ADDITIONS: required,
  RESTORE_ADDITIONS: restoreAdditions,
  LIVE_RUNTIME_FILES: liveRuntime,
  NATIVE_PLUGIN_FILES: nativePluginFiles,
  COMMON_FILES: common,
  VSCODE_RUNTIME_FILES: vscodeRuntimeFiles
} = require(resolveRepoSource('runtime-manifest.js'));

const manifestEntries = [
  ['INSTALL_ADDITIONS', required],
  ['RESTORE_ADDITIONS', restoreAdditions],
  ['LIVE_RUNTIME_FILES', liveRuntime],
  ['NATIVE_PLUGIN_FILES', nativePluginFiles],
  ['COMMON_FILES', common],
  ['VSCODE_RUNTIME_FILES', vscodeRuntimeFiles]
];
for (const [name, list] of manifestEntries) {
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`Invalid or empty manifest array: ${name}`);
  }
  if (new Set(list).size !== list.length) {
    throw new Error(`Duplicate entries detected in ${name}`);
  }
}

const commonSet = new Set(common);
const liveRuntimeSet = new Set(liveRuntime);
const nativePluginSet = new Set(nativePluginFiles);
const restoreSet = new Set(restoreAdditions);
const vscodeRuntimeSet = new Set(vscodeRuntimeFiles);

for (const file of required) {
  if (!commonSet.has(file))
    throw new Error('Missing installer dependency in release manifest. ' + file);
  if (!liveRuntimeSet.has(file))
    throw new Error('Missing installer dependency in LIVE_RUNTIME_FILES. ' + file);
  if (!nativePluginSet.has(file))
    throw new Error('Missing installer dependency in NATIVE_PLUGIN_FILES. ' + file);
  if (!restoreSet.has(file))
    throw new Error('Missing installer dependency in restore additions. ' + file);
}
for (const file of common) {
  if (!fs.existsSync(resolveRepoSource(file))) throw new Error('Missing release source. ' + file);
}
for (const file of liveRuntime) {
  if (!fs.existsSync(resolveRepoSource(file)))
    throw new Error('Missing live runtime source. ' + file);
}
for (const file of nativePluginFiles) {
  if (!fs.existsSync(resolveRepoSource(file)))
    throw new Error('Missing native plugin source. ' + file);
}
for (const file of vscodeRuntimeFiles) {
  if (!fs.existsSync(resolveRepoSource(file)))
    throw new Error('Missing VS Code runtime source. ' + file);
}
function normalizeManifestRelPath(absFilePath) {
  const rel = path.relative(root, absFilePath).replace(/\\/g, '/');
  if (rel.startsWith('lib/')) return rel.slice(4);
  return rel;
}
function resolveLocalDependencyFile(fromFilePath, specifier, isPluginRootRelative) {
  if (!specifier || typeof specifier !== 'string') return null;
  const cleaned = specifier.trim();
  if (!cleaned) return null;
  if (!isPluginRootRelative && !cleaned.startsWith('.')) return null;
  const baseDir = isPluginRootRelative ? root : path.dirname(fromFilePath);
  const candidates = [];
  const rawTargets = isPluginRootRelative
    ? [path.resolve(root, cleaned), path.resolve(root, 'lib', cleaned)]
    : [path.resolve(baseDir, cleaned)];
  for (const target of rawTargets) {
    if (path.extname(target)) {
      candidates.push(target);
    } else {
      candidates.push(target + '.js', target + '.mjs', target + '.cjs', target + '.json');
    }
  }
  for (const cand of candidates) {
    const rel = path.relative(root, cand);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return null;
}
function collectStaticLocalDependencies(entryRelPaths) {
  const queue = [];
  const visited = new Set();
  const discovered = new Map();
  for (const entryRel of entryRelPaths) {
    const full = resolveRepoSource(entryRel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const normalized = path.resolve(full);
      if (!visited.has(normalized)) {
        visited.add(normalized);
        queue.push(normalized);
      }
    }
  }
  while (queue.length > 0) {
    const currentFile = queue.shift();
    let src = '';
    try {
      src = fs.readFileSync(currentFile, 'utf8');
    } catch {
      continue;
    }
    if (!src.trim()) continue;
    const refs = [];
    for (const m of src.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      refs.push({ spec: m[1], pluginRoot: false });
    }
    for (const m of src.matchAll(/\bresolvePluginModule\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      refs.push({ spec: m[1], pluginRoot: true });
    }
    for (const m of src.matchAll(
      /\brequire\s*\(\s*join\s*\(\s*PLUGIN_ROOT\s*,\s*['"]([^'"]+)['"]\s*\)\s*\)/g
    )) {
      refs.push({ spec: m[1], pluginRoot: true });
    }
    for (const m of src.matchAll(/\bimport\s+(?:[^'"\n]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      refs.push({ spec: m[1], pluginRoot: false });
    }
    for (const m of src.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      refs.push({ spec: m[1], pluginRoot: false });
    }
    const fromRel = path.relative(root, currentFile).replace(/\\/g, '/');
    for (const ref of refs) {
      const resolved = resolveLocalDependencyFile(currentFile, ref.spec, ref.pluginRoot);
      if (!resolved) continue;
      const manifestRel = normalizeManifestRelPath(resolved);
      if (!discovered.has(manifestRel)) {
        discovered.set(manifestRel, fromRel);
      }
      if (!visited.has(resolved) && /\.(?:[cm]?js)$/i.test(resolved)) {
        visited.add(resolved);
        queue.push(resolved);
      }
    }
  }
  return discovered;
}
function collectTopLevelStaticDependencies(entryRelPaths) {
  const queue = [];
  const visited = new Set();
  const discovered = new Map();
  for (const entryRel of entryRelPaths) {
    const full = resolveRepoSource(entryRel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const normalized = path.resolve(full);
      if (!visited.has(normalized)) {
        visited.add(normalized);
        queue.push(normalized);
      }
    }
  }
  while (queue.length > 0) {
    const currentFile = queue.shift();
    let src = '';
    try {
      src = fs.readFileSync(currentFile, 'utf8');
    } catch {
      continue;
    }
    if (!src.trim()) continue;
    const fromRel = path.relative(root, currentFile).replace(/\\/g, '/');
    for (const line of src.split(/\r?\n/)) {
      if (/^\s/.test(line)) continue;
      for (const m of line.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        const resolved = resolveLocalDependencyFile(currentFile, m[1], false);
        if (!resolved) continue;
        const manifestRel = normalizeManifestRelPath(resolved);
        if (!discovered.has(manifestRel)) {
          discovered.set(manifestRel, fromRel);
        }
        if (!visited.has(resolved) && /\.(?:[cm]?js)$/i.test(resolved)) {
          visited.add(resolved);
          queue.push(resolved);
        }
      }
    }
  }
  return discovered;
}
const staticGraphEntries = [
  'sidecars/panel/main.mjs',
  'lib/live-host.js',
  'lib/native-plugin-installer.js'
];
const staticDependencies = collectStaticLocalDependencies(staticGraphEntries);
for (const [depRel, importedBy] of staticDependencies.entries()) {
  if (!commonSet.has(depRel)) {
    throw new Error(
      `Missing static runtime dependency in COMMON_FILES: ${depRel} (referenced by ${importedBy})`
    );
  }
  if (!liveRuntimeSet.has(depRel)) {
    throw new Error(
      `Missing static runtime dependency in LIVE_RUNTIME_FILES: ${depRel} (referenced by ${importedBy})`
    );
  }
  if (!nativePluginSet.has(depRel)) {
    throw new Error(
      `Missing static runtime dependency in NATIVE_PLUGIN_FILES: ${depRel} (referenced by ${importedBy})`
    );
  }
}
const vscodeStaticDependencies = collectTopLevelStaticDependencies(['lib/ide-bridge.js']);
for (const [depRel, importedBy] of vscodeStaticDependencies.entries()) {
  if (!vscodeRuntimeSet.has(depRel)) {
    throw new Error(
      `Missing static runtime dependency in VSCODE_RUNTIME_FILES: ${depRel} (referenced by ${importedBy})`
    );
  }
}
const nativeBinJsPath = resolveRepoSource('native-bin.js');
const versionRsPath = path.join(root, 'native', 'acv-native', 'src', 'version.rs');
if (fs.existsSync(nativeBinJsPath) && fs.existsSync(versionRsPath)) {
  const jsProto = fs.readFileSync(nativeBinJsPath, 'utf8').match(/const NATIVE_PROTOCOL = (\d+);/);
  const rsProto = fs
    .readFileSync(versionRsPath, 'utf8')
    .match(/pub const PROTOCOL:\s*u32\s*=\s*(\d+);/);
  if (!jsProto || !rsProto || jsProto[1] !== rsProto[1]) {
    throw new Error(
      'NATIVE_PROTOCOL mismatch between lib/native-bin.js and native/acv-native/src/version.rs'
    );
  }
}
console.log(
  'Release manifest includes all ' +
    required.length +
    ' installer dependencies (verified across release, live, native-plugin, restore and VS Code manifests).'
);
const rootPkgVer = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const pluginJsonVer = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version;
const vscodePkgVer = JSON.parse(
  fs.readFileSync(path.join(root, 'ide', 'vscode', 'package.json'), 'utf8')
).version;
if (rootPkgVer !== pluginJsonVer || rootPkgVer !== vscodePkgVer) {
  throw new Error(
    `Manifest version mismatch: package.json=${rootPkgVer}, plugin.json=${pluginJsonVer}, ide/vscode/package.json=${vscodePkgVer}`
  );
}
