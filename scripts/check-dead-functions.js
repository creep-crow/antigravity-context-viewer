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
const JS_COMMENT_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const HTML_COMMENT_EXTS = new Set(['.html', '.htm']);
const NON_PRIVATE_FN_PREV_TOKENS = new Set([
  'export',
  'default',
  '=',
  ',',
  ':',
  '?',
  '(',
  '[',
  '+',
  '-',
  '!',
  '~',
  '*',
  '/',
  '%',
  '&',
  '|',
  '^',
  '<',
  '>',
  '.',
  'return',
  'throw',
  'yield',
  'await',
  'typeof',
  'void',
  'delete',
  'new',
  'in',
  'instanceof',
  'of',
  'case'
]);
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

function forEachIdentifier(text, callback) {
  const len = text.length;
  let i = 0;
  while (i < len) {
    const ch = text[i];
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(text[i])) i += 1;
      callback(text.slice(start, i));
    } else if (ch >= '0' && ch <= '9') {
      i += 1;
      while (i < len && isIdentPart(text[i])) i += 1;
    } else {
      i += 1;
    }
  }
}

function stripJsComments(source) {
  const len = source.length;
  const out = [];
  let sliceStart = 0;
  let i = 0;
  let braceDepth = 0;
  let prevToken = '';
  const templateBraceStack = [];

  function flushUpTo(pos) {
    if (pos > sliceStart) {
      out.push(source.slice(sliceStart, pos));
    }
  }

  function scanTemplateChunk() {
    while (i < len) {
      const c = source[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '`') {
        i += 1;
        prevToken = 'TEMPLATE';
        return;
      }
      if (c === '$' && source[i + 1] === '{') {
        templateBraceStack.push(braceDepth);
        braceDepth += 1;
        prevToken = '{';
        i += 2;
        return;
      }
      i += 1;
    }
    prevToken = 'TEMPLATE';
  }

  while (i < len) {
    const ch = source[i];
    if (ch === '\n' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f') {
      i += 1;
      continue;
    }

    if (ch === '/' && source[i + 1] === '/') {
      flushUpTo(i);
      const commentStart = i;
      while (i < len && source[i] !== '\n') i += 1;
      out.push(' '.repeat(i - commentStart));
      sliceStart = i;
      continue;
    }

    if (ch === '/' && source[i + 1] === '*') {
      flushUpTo(i);
      const commentStart = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        i += 1;
      }
      if (i < len) i += 2;
      out.push(source.slice(commentStart, i).replace(/[^\n]/g, ' '));
      sliceStart = i;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        i += 1;
      }
      if (i < len) i += 1;
      prevToken = 'STRING';
      continue;
    }

    if (ch === '`') {
      i += 1;
      scanTemplateChunk();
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
        prevToken = 'REGEX';
        continue;
      }
    }

    if (ch === '{') {
      braceDepth += 1;
      prevToken = '{';
      i += 1;
      continue;
    }

    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      if (
        templateBraceStack.length > 0 &&
        braceDepth === templateBraceStack[templateBraceStack.length - 1]
      ) {
        templateBraceStack.pop();
        scanTemplateChunk();
      } else {
        prevToken = '}';
      }
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i])) i += 1;
      prevToken = source.slice(start, i);
      continue;
    }

    prevToken = ch;
    i += 1;
  }

  flushUpTo(len);
  return out.join('');
}

function stripCommentsForRef(relPath, source) {
  const ext = path.extname(relPath).toLowerCase();
  if (JS_COMMENT_EXTS.has(ext)) {
    return stripJsComments(source);
  }
  if (HTML_COMMENT_EXTS.has(ext)) {
    return source.replace(/<!--[\s\S]*?-->/g, (match) => match.replace(/[^\n]/g, ' '));
  }
  return source;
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
  let bracketDepth = 0;
  let prevToken = '';
  let prevTokenLine = 0;
  let prevPrevToken = '';
  let expectingFnDeclName = false;
  let pendingFn = null;
  const templateBraceStack = [];

  function scanTemplateChunk() {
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
      if (c === '`') {
        i += 1;
        prevPrevToken = prevToken;
        prevToken = 'TEMPLATE';
        prevTokenLine = line;
        return;
      }
      if (c === '$' && source[i + 1] === '{') {
        templateBraceStack.push(braceDepth);
        braceDepth += 1;
        prevPrevToken = prevToken;
        prevToken = '{';
        prevTokenLine = line;
        i += 2;
        return;
      }
      i += 1;
    }
    prevPrevToken = prevToken;
    prevToken = 'TEMPLATE';
    prevTokenLine = line;
  }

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
      if (i < len) i += 2;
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
      if (i < len) i += 1;
      expectingFnDeclName = false;
      prevPrevToken = prevToken;
      prevToken = 'STRING';
      prevTokenLine = line;
      continue;
    }

    if (ch === '`') {
      i += 1;
      expectingFnDeclName = false;
      scanTemplateChunk();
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
        expectingFnDeclName = false;
        prevPrevToken = prevToken;
        prevToken = 'REGEX';
        prevTokenLine = line;
        continue;
      }
    }

    if (ch === '{') {
      if (
        braceDepth === 0 &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        pendingFn &&
        pendingFn.bodyStart === -1
      ) {
        pendingFn.bodyStart = i;
      }
      braceDepth += 1;
      expectingFnDeclName = false;
      prevPrevToken = prevToken;
      prevToken = '{';
      prevTokenLine = line;
      i += 1;
      continue;
    }

    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      expectingFnDeclName = false;
      if (
        templateBraceStack.length > 0 &&
        braceDepth === templateBraceStack[templateBraceStack.length - 1]
      ) {
        templateBraceStack.pop();
        scanTemplateChunk();
      } else {
        if (braceDepth === 0 && pendingFn && pendingFn.bodyStart !== -1) {
          pendingFn.bodyEnd = i;
          decls.push(pendingFn);
          pendingFn = null;
        }
        prevPrevToken = prevToken;
        prevToken = '}';
        prevTokenLine = line;
      }
      continue;
    }

    if (ch === '(') {
      parenDepth += 1;
      expectingFnDeclName = false;
      prevPrevToken = prevToken;
      prevToken = '(';
      prevTokenLine = line;
      i += 1;
      continue;
    }

    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      expectingFnDeclName = false;
      prevPrevToken = prevToken;
      prevToken = ')';
      prevTokenLine = line;
      i += 1;
      continue;
    }

    if (ch === '[') {
      bracketDepth += 1;
      expectingFnDeclName = false;
      prevPrevToken = prevToken;
      prevToken = '[';
      prevTokenLine = line;
      i += 1;
      continue;
    }

    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      expectingFnDeclName = false;
      prevPrevToken = prevToken;
      prevToken = ']';
      prevTokenLine = line;
      i += 1;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      const startLine = line;
      while (i < len && isIdentPart(source[i])) i += 1;
      const word = source.slice(start, i);
      if (expectingFnDeclName) {
        pendingFn = { name: word, line: startLine, bodyStart: -1, bodyEnd: -1 };
        expectingFnDeclName = false;
      } else if (
        word === 'function' &&
        braceDepth === 0 &&
        parenDepth === 0 &&
        bracketDepth === 0
      ) {
        const leadingToken =
          prevToken === 'async' && prevTokenLine === startLine ? prevPrevToken : prevToken;
        if (!NON_PRIVATE_FN_PREV_TOKENS.has(leadingToken)) {
          expectingFnDeclName = true;
        }
      }
      prevPrevToken = prevToken;
      prevToken = word;
      prevTokenLine = startLine;
      continue;
    }

    if (ch === ';' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (pendingFn && pendingFn.bodyStart === -1) {
        pendingFn = null;
      }
    }

    if (ch !== '*') {
      expectingFnDeclName = false;
    }

    prevPrevToken = prevToken;
    prevToken = ch;
    prevTokenLine = line;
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
  const strippedSources = new Map();
  for (const rel of refFileSet) {
    const raw = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    fileSources.set(rel, raw);
    strippedSources.set(rel, stripCommentsForRef(rel, raw));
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

  for (const stripped of strippedSources.values()) {
    forEachIdentifier(stripped, (token) => {
      if (totalCounts.has(token)) {
        totalCounts.set(token, totalCounts.get(token) + 1);
      }
    });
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
          const body = strippedSources.get(decl.file).slice(decl.bodyStart, decl.bodyEnd);
          forEachIdentifier(body, (token) => {
            if (totalCounts.has(token)) {
              totalCounts.set(token, totalCounts.get(token) - 1);
            }
          });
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
