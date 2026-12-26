'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_DECL_DIRS = ['lib', 'src/renderer'];
const DEFAULT_REF_ROOTS = ['lib', 'src', 'tests', 'scripts', 'sidecars', 'ide', 'cli.js'];
const DEFAULT_IGNORED_FILES = new Set(['lib/meter-renderer.js']);
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'backups',
  '.local',
  'releases',
  'target',
  'out'
]);
const DECL_EXTS = new Set(['.js', '.mjs', '.cjs']);
const REF_EXTS = new Set(['.js', '.mjs', '.cjs', '.html', '.htm', '.ts', '.tsx', '.jsx', '.json']);
const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await'
]);

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function walkFiles(rootDir, relTarget, exts, ignoredFiles, out = []) {
  const fullPath = path.join(rootDir, relTarget);
  if (!fs.existsSync(fullPath)) return out;
  const st = fs.statSync(fullPath);
  const normalized = relTarget.replace(/\\/g, '/');
  if (st.isFile()) {
    if (!ignoredFiles.has(normalized) && exts.has(path.extname(normalized).toLowerCase())) {
      out.push(normalized);
    }
    return out;
  }
  if (!st.isDirectory()) return out;
  const entries = fs.readdirSync(fullPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const childRel = path.posix.join(normalized, entry.name);
    walkFiles(rootDir, childRel, exts, ignoredFiles, out);
  }
  return out;
}

function findTopLevelFunctions(source) {
  const decls = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let braceDepth = 0;
  let parenDepth = 0;
  let prevToken = '';
  let prevPrevToken = '';
  let pendingFn = null;

  while (i < len) {
    const ch = source[i];
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f') {
      i += 1;
      continue;
    }

    if (ch === '/' && source[i + 1] === '/') {
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i += 1;
      prevPrevToken = prevToken;
      prevToken = 'STRING';
      continue;
    }

    if (ch === '`') {
      i += 1;
      let exprDepth = 0;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (c === '\n') {
          line += 1;
          i += 1;
          continue;
        }
        if (exprDepth === 0 && c === '`') {
          i += 1;
          break;
        }
        if (c === '$' && source[i + 1] === '{') {
          exprDepth += 1;
          i += 2;
          continue;
        }
        if (exprDepth > 0 && c === '{') {
          exprDepth += 1;
          i += 1;
          continue;
        }
        if (exprDepth > 0 && c === '}') {
          exprDepth -= 1;
          i += 1;
          continue;
        }
        i += 1;
      }
      prevPrevToken = prevToken;
      prevToken = 'TEMPLATE';
      continue;
    }

    if (ch === '/' && source[i + 1] !== '/' && source[i + 1] !== '*') {
      const canStartRegex =
        !prevToken ||
        /^[(\[{,;=!&|?:+\-~*%^<>]$/.test(prevToken) ||
        REGEX_PREV_KEYWORDS.has(prevToken);
      if (canStartRegex) {
        i += 1;
        let inClass = false;
        while (i < len && source[i] !== '\n') {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === '[') {
            inClass = true;
          } else if (source[i] === ']') {
            inClass = false;
          } else if (source[i] === '/' && !inClass) {
            i += 1;
            break;
          }
          i += 1;
        }
        while (i < len && /[a-z]/i.test(source[i])) i += 1;
        prevPrevToken = prevToken;
        prevToken = 'REGEX';
        continue;
      }
    }

    if (ch === '{') {
      if (braceDepth === 0 && parenDepth === 0 && pendingFn && pendingFn.bodyStart === -1) {
        pendingFn.bodyStart = i;
      }
      braceDepth += 1;
      prevPrevToken = prevToken;
      prevToken = '{';
      i += 1;
      continue;
    }

    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0 && pendingFn && pendingFn.bodyStart !== -1) {
        pendingFn.bodyEnd = i + 1;
        decls.push(pendingFn);
        pendingFn = null;
      }
      prevPrevToken = prevToken;
      prevToken = '}';
      i += 1;
      continue;
    }

    if (ch === '(') {
      parenDepth += 1;
      prevPrevToken = prevToken;
      prevToken = '(';
      i += 1;
      continue;
    }

    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      prevPrevToken = prevToken;
      prevToken = ')';
      i += 1;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      const startLine = line;
      while (i < len && isIdentPart(source[i])) i += 1;
      const word = source.slice(start, i);
      if (
        braceDepth === 0 &&
        parenDepth === 0 &&
        (prevToken === 'function' || (prevToken === '*' && prevPrevToken === 'function'))
      ) {
        pendingFn = { name: word, line: startLine, bodyStart: -1, bodyEnd: -1 };
      }
      prevPrevToken = prevToken;
      prevToken = word;
      continue;
    }

    prevPrevToken = prevToken;
    prevToken = ch;
    i += 1;
  }

  return decls;
}

function findDeadPrivateFunctions(rootDir = DEFAULT_ROOT, options = {}) {
  const declDirs = options.declDirs || DEFAULT_DECL_DIRS;
  const refRoots = options.refRoots || DEFAULT_REF_ROOTS;
  const ignoredFiles = new Set(options.ignoredFiles || DEFAULT_IGNORED_FILES);

  const declFiles = [];
  for (const dir of declDirs) {
    walkFiles(rootDir, dir, DECL_EXTS, ignoredFiles, declFiles);
  }

  const refFileSet = new Set();
  for (const target of refRoots) {
    for (const rel of walkFiles(rootDir, target, REF_EXTS, ignoredFiles)) {
      refFileSet.add(rel);
    }
  }
  for (const rel of declFiles) {
    refFileSet.add(rel);
  }

  const fileSources = new Map();
  for (const rel of refFileSet) {
    fileSources.set(rel, fs.readFileSync(path.join(rootDir, rel), 'utf8'));
  }

  const allDecls = [];
  for (const rel of declFiles) {
    const src = fileSources.get(rel);
    for (const decl of findTopLevelFunctions(src)) {
      allDecls.push({ file: rel, ...decl });
    }
  }

  const totalCounts = new Map();
  const declCountByName = new Map();
  for (const decl of allDecls) {
    if (!totalCounts.has(decl.name)) totalCounts.set(decl.name, 0);
    declCountByName.set(decl.name, (declCountByName.get(decl.name) || 0) + 1);
  }

  for (const src of fileSources.values()) {
    const matches = src.match(/\b[A-Za-z_$][A-Za-z0-9_$]*\b/g);
    if (!matches) continue;
    for (const token of matches) {
      if (totalCounts.has(token)) {
        totalCounts.set(token, totalCounts.get(token) + 1);
      }
    }
  }

  const dead = [];
  const deadKeys = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const decl of allDecls) {
      const key = `${decl.file}:${decl.line}:${decl.name}`;
      if (deadKeys.has(key)) continue;
      if (totalCounts.get(decl.name) <= declCountByName.get(decl.name)) {
        deadKeys.add(key);
        dead.push({ file: decl.file, line: decl.line, name: decl.name });
        changed = true;
        if (decl.bodyStart >= 0 && decl.bodyEnd > decl.bodyStart) {
          const body = fileSources.get(decl.file).slice(decl.bodyStart, decl.bodyEnd);
          const bodyMatches = body.match(/\b[A-Za-z_$][A-Za-z0-9_$]*\b/g);
          if (bodyMatches) {
            for (const token of bodyMatches) {
              if (totalCounts.has(token)) {
                totalCounts.set(token, totalCounts.get(token) - 1);
              }
            }
          }
        }
      }
    }
  }

  dead.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return {
    dead,
    scannedDeclFiles: declFiles.length,
    scannedRefFiles: refFileSet.size,
    totalDeclarations: allDecls.length
  };
}

function main() {
  const result = findDeadPrivateFunctions(DEFAULT_ROOT);
  if (result.dead.length > 0) {
    console.error(
      `Found ${result.dead.length} unreferenced private function(s) across ${result.scannedDeclFiles} scanned module(s):`
    );
    for (const item of result.dead) {
      console.error(`  ${item.file}:${item.line} ${item.name}`);
    }
    process.exit(1);
  }
  console.log(
    `Dead-function check passed: 0 unreferenced private functions across ${result.totalDeclarations} declarations (${result.scannedDeclFiles} modules, ${result.scannedRefFiles} reference files).`
  );
}

if (require.main === module) {
  main();
}

module.exports = {
  findTopLevelFunctions,
  findDeadPrivateFunctions
};
