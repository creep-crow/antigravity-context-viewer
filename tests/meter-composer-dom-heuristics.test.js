'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const heuristics = require(path.join(ROOT, 'src', 'renderer', 'composer-dom-heuristics.js'));
const { buildRenderer, IDE_EXCLUDED_RENDERER_MODULES } = require(
  path.join(ROOT, 'scripts', 'build-renderer.js')
);

const COMPOSER_DRAFTS_TOOLBAR_CHROME_OPTIONS = Object.freeze({
  buttonSelector: 'button, [role="button"]',
  checkTestIdAndAria: false,
  mainComposerChromeRe: /\b(?:claude|gemini|gpt|opus|sonnet|haiku|flash|planning|fast|auto)\b/i
});

const COMPOSER_DRAFTS_TOOL_CARD_OPTIONS = Object.freeze({
  excludeSideQuestionTab: true,
  toolCardTestIdRe:
    /(?:ask[-_]?question|question[-_]?card|multi[-_]?choice|choice[-_]?card|poll|quiz|approval|permission|tool[-_]?card|tool[-_]?call|tool[-_]?use|mcp[-_]?tool)/i,
  extraStopTestIds: Object.freeze(['agent-input-box']),
  extraStopClasses: Object.freeze(['surface-composer']),
  requireParentElement: true,
  checkActionButtons: false,
  toolbarChromeOptions: COMPOSER_DRAFTS_TOOLBAR_CHROME_OPTIONS
});

function createMockNode({
  tagName = 'DIV',
  attrs = {},
  className = '',
  textContent = '',
  children = [],
  parentElement = null,
  ownerDocument = null
} = {}) {
  const node = {
    nodeType: 1,
    tagName,
    className,
    textContent,
    children: [],
    parentElement,
    ownerDocument,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    querySelectorAll(selector) {
      const results = [];
      const parts = selector
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const visit = (el) => {
        for (const child of el.children) {
          if (parts.some((p) => matchesSimpleSelector(child, p))) {
            results.push(child);
          }
          visit(child);
        }
      };
      visit(this);
      return results;
    },
    querySelector(selector) {
      const all = this.querySelectorAll(selector);
      return all.length > 0 ? all[0] : null;
    }
  };
  for (const child of children) {
    child.parentElement = node;
    if (ownerDocument && !child.ownerDocument) {
      setOwnerDocRecursive(child, ownerDocument);
    }
    node.children.push(child);
  }
  return node;
}

function setOwnerDocRecursive(node, doc) {
  node.ownerDocument = doc;
  for (const child of node.children || []) {
    setOwnerDocRecursive(child, doc);
  }
}

function matchesSimpleSelector(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  const tag = String(el.tagName || '').toLowerCase();
  if (selector === 'button' || selector === 'span' || selector === 'div') {
    return tag === selector;
  }
  const inputTypeMatch = /^input\[type="([^"]+)"\]$/i.exec(selector);
  if (inputTypeMatch) {
    return (
      tag === 'input' &&
      String(el.getAttribute('type') || '').toLowerCase() === inputTypeMatch[1].toLowerCase()
    );
  }
  const attrValMatch = /^\[([^=\]]+)="([^"]+)"\]$/.exec(selector);
  if (attrValMatch) {
    return el.getAttribute(attrValMatch[1]) === attrValMatch[2];
  }
  const attrPresenceMatch = /^\[([^=\]]+)\]$/.exec(selector);
  if (attrPresenceMatch) {
    return el.getAttribute(attrPresenceMatch[1]) !== null;
  }
  return false;
}

function createMockDoc(rootChildren = []) {
  const doc = { body: null, documentElement: null };
  const html = createMockNode({ tagName: 'HTML', ownerDocument: doc });
  const body = createMockNode({
    tagName: 'BODY',
    parentElement: html,
    ownerDocument: doc,
    children: rootChildren
  });
  html.children.push(body);
  doc.documentElement = html;
  doc.body = body;
  setOwnerDocRecursive(body, doc);
  return doc;
}

test('1. composer-dom-heuristics.js exposes frozen UMD/CJS API on globalThis.__AGComposerDomHeuristics', () => {
  assert.equal(Object.isFrozen(heuristics), true);
  assert.equal(globalThis.__AGComposerDomHeuristics, heuristics);
  assert.equal(typeof heuristics.hasMainComposerToolbarChrome, 'function');
  assert.equal(typeof heuristics.isInlineConversationToolCardInput, 'function');
  assert.ok(heuristics.DEFAULT_TOOL_CARD_TESTID_RE instanceof RegExp);
  assert.ok(heuristics.DEFAULT_TOOL_CARD_ACTION_BTN_RE instanceof RegExp);
  assert.ok(heuristics.DEFAULT_MAIN_COMPOSER_CHROME_RE instanceof RegExp);
});

test('2. hasMainComposerToolbarChrome default mode detects send/model/mode buttons and swallows errors', () => {
  assert.equal(heuristics.hasMainComposerToolbarChrome(null), false);
  assert.equal(heuristics.hasMainComposerToolbarChrome({}), false);
  assert.equal(
    heuristics.hasMainComposerToolbarChrome({
      querySelectorAll() {
        throw new Error('boom');
      }
    }),
    false
  );

  const withSendTestId = createMockNode({
    children: [createMockNode({ tagName: 'BUTTON', attrs: { 'data-testid': 'send-button' } })]
  });
  assert.equal(heuristics.hasMainComposerToolbarChrome(withSendTestId), true);

  const withModelTestId = createMockNode({
    children: [
      createMockNode({ tagName: 'BUTTON', attrs: { 'data-testid': 'composer-model-picker' } })
    ]
  });
  assert.equal(heuristics.hasMainComposerToolbarChrome(withModelTestId), true);

  const withModeSelectorTestId = createMockNode({
    children: [createMockNode({ tagName: 'BUTTON', attrs: { 'data-testid': 'mode-selector-btn' } })]
  });
  assert.equal(heuristics.hasMainComposerToolbarChrome(withModeSelectorTestId), true);

  for (const label of ['Send message', '发送消息', '發送']) {
    const withAria = createMockNode({
      children: [createMockNode({ tagName: 'BUTTON', attrs: { 'aria-label': label } })]
    });
    assert.equal(heuristics.hasMainComposerToolbarChrome(withAria), true, `aria-label=${label}`);
  }

  const oneHit = createMockNode({
    children: [createMockNode({ tagName: 'BUTTON', textContent: 'Gemini 2.5 Pro' })]
  });
  assert.equal(heuristics.hasMainComposerToolbarChrome(oneHit), false);

  const twoHits = createMockNode({
    children: [
      createMockNode({ tagName: 'BUTTON', textContent: 'Orchestrator' }),
      createMockNode({ tagName: 'BUTTON', textContent: 'Planning' })
    ]
  });
  assert.equal(heuristics.hasMainComposerToolbarChrome(twoHits), true);

  const roleButtonOnly = createMockNode({
    children: [
      createMockNode({ tagName: 'DIV', attrs: { role: 'button' }, textContent: 'Claude' }),
      createMockNode({ tagName: 'DIV', attrs: { role: 'button' }, textContent: 'Fast' })
    ]
  });
  assert.equal(heuristics.hasMainComposerToolbarChrome(roleButtonOnly), false);
});

test('3. hasMainComposerToolbarChrome composer-drafts mode honors [role="button"], checkTestIdAndAria: false, and custom regex', () => {
  const sendOnly = createMockNode({
    children: [
      createMockNode({
        tagName: 'BUTTON',
        attrs: { 'data-testid': 'send-button', 'aria-label': 'Send' },
        textContent: 'Go'
      })
    ]
  });
  assert.equal(
    heuristics.hasMainComposerToolbarChrome(sendOnly, COMPOSER_DRAFTS_TOOLBAR_CHROME_OPTIONS),
    false
  );

  const roleButtons = createMockNode({
    children: [
      createMockNode({ tagName: 'DIV', attrs: { role: 'button' }, textContent: 'Opus 4' }),
      createMockNode({ tagName: 'DIV', attrs: { role: 'button' }, textContent: 'Flash' })
    ]
  });
  assert.equal(
    heuristics.hasMainComposerToolbarChrome(roleButtons, COMPOSER_DRAFTS_TOOLBAR_CHROME_OPTIONS),
    true
  );

  const orchestratorAndSonnet = createMockNode({
    children: [
      createMockNode({ tagName: 'BUTTON', textContent: 'Orchestrator' }),
      createMockNode({ tagName: 'BUTTON', textContent: 'Sonnet' })
    ]
  });
  assert.equal(
    heuristics.hasMainComposerToolbarChrome(
      orchestratorAndSonnet,
      COMPOSER_DRAFTS_TOOLBAR_CHROME_OPTIONS
    ),
    false
  );
});

test('4. isInlineConversationToolCardInput preserves side-question-tab-conversation drift via excludeSideQuestionTab', () => {
  const inputInSideQuestion = createMockNode({ tagName: 'TEXTAREA' });
  const sideQuestionWrap = createMockNode({
    attrs: { 'data-testid': 'side-question-tab-conversation' },
    children: [
      inputInSideQuestion,
      createMockNode({ tagName: 'INPUT', attrs: { type: 'radio' } }),
      createMockNode({ tagName: 'INPUT', attrs: { type: 'radio' } })
    ]
  });
  createMockDoc([sideQuestionWrap]);

  // composer-glow.js & main.js pass excludeSideQuestionTab: false
  assert.equal(
    heuristics.isInlineConversationToolCardInput(inputInSideQuestion, {
      excludeSideQuestionTab: false
    }),
    true
  );
  // next-prompt.js, typing-prediction-fx.js, typing-predictor.js, composer-drafts.js pass excludeSideQuestionTab: true
  assert.equal(
    heuristics.isInlineConversationToolCardInput(inputInSideQuestion, {
      excludeSideQuestionTab: true
    }),
    false
  );
  // Default is excludeSideQuestionTab: true
  assert.equal(heuristics.isInlineConversationToolCardInput(inputInSideQuestion), false);
});

test('5. isInlineConversationToolCardInput Pass 1 & Pass 2 heuristics (choices, action buttons, badges, toolbar suppression)', () => {
  assert.equal(heuristics.isInlineConversationToolCardInput(null), false);
  assert.equal(heuristics.isInlineConversationToolCardInput({ nodeType: 3 }), false);

  // Pass 1: message/turn ancestor attributes & testids
  const inAssistantMsg = createMockNode({ tagName: 'DIV' });
  createMockDoc([
    createMockNode({ attrs: { 'data-testid': 'assistant-message' }, children: [inAssistantMsg] })
  ]);
  assert.equal(heuristics.isInlineConversationToolCardInput(inAssistantMsg), true);

  const inTurn = createMockNode({ tagName: 'DIV' });
  createMockDoc([createMockNode({ attrs: { 'data-turn-index': '0' }, children: [inTurn] })]);
  assert.equal(heuristics.isInlineConversationToolCardInput(inTurn), true);

  // Pass 2: action button + numbered leaf badges (>= 2)
  const badgeInput = createMockNode({ tagName: 'TEXTAREA' });
  const badgeCard = createMockNode({
    children: [
      badgeInput,
      createMockNode({ tagName: 'SPAN', textContent: '1' }),
      createMockNode({ tagName: 'SPAN', textContent: '2' }),
      createMockNode({ tagName: 'BUTTON', textContent: 'Submit ↵' })
    ]
  });
  createMockDoc([badgeCard]);
  assert.equal(
    heuristics.isInlineConversationToolCardInput(badgeInput, { excludeSideQuestionTab: true }),
    true
  );
  // composer-drafts.js disables checkActionButtons -> false for badge + action button card without >= 2 choices
  assert.equal(
    heuristics.isInlineConversationToolCardInput(badgeInput, COMPOSER_DRAFTS_TOOL_CARD_OPTIONS),
    false
  );

  // Pass 2 suppressed by main composer toolbar chrome
  const composerInput = createMockNode({ tagName: 'TEXTAREA' });
  const composerBox = createMockNode({
    children: [
      composerInput,
      createMockNode({ tagName: 'INPUT', attrs: { type: 'checkbox' } }),
      createMockNode({ tagName: 'INPUT', attrs: { type: 'checkbox' } }),
      createMockNode({ tagName: 'BUTTON', attrs: { 'data-testid': 'send-button' } })
    ]
  });
  createMockDoc([composerBox]);
  assert.equal(
    heuristics.isInlineConversationToolCardInput(composerInput, { excludeSideQuestionTab: true }),
    false
  );
});

test('6. isInlineConversationToolCardInput composer-drafts mode honors stop rules, requireParentElement, and custom testid regex', () => {
  // extraStopTestIds: agent-input-box
  const editorInAgentInput = createMockNode({ tagName: 'DIV' });
  const agentInputBox = createMockNode({
    attrs: { 'data-testid': 'agent-input-box' },
    children: [
      editorInAgentInput,
      createMockNode({ tagName: 'INPUT', attrs: { type: 'radio' } }),
      createMockNode({ tagName: 'INPUT', attrs: { type: 'radio' } })
    ]
  });
  createMockDoc([agentInputBox]);
  assert.equal(
    heuristics.isInlineConversationToolCardInput(
      editorInAgentInput,
      COMPOSER_DRAFTS_TOOL_CARD_OPTIONS
    ),
    false
  );
  assert.equal(
    heuristics.isInlineConversationToolCardInput(editorInAgentInput, {
      excludeSideQuestionTab: true
    }),
    true
  );

  // extraStopClasses: surface-composer
  const editorInSurface = createMockNode({ tagName: 'DIV' });
  const surfaceBox = createMockNode({
    className: 'foo surface-composer bar',
    children: [
      editorInSurface,
      createMockNode({ tagName: 'INPUT', attrs: { type: 'checkbox' } }),
      createMockNode({ tagName: 'INPUT', attrs: { type: 'checkbox' } })
    ]
  });
  createMockDoc([surfaceBox]);
  assert.equal(
    heuristics.isInlineConversationToolCardInput(
      editorInSurface,
      COMPOSER_DRAFTS_TOOL_CARD_OPTIONS
    ),
    false
  );
  assert.equal(
    heuristics.isInlineConversationToolCardInput(editorInSurface, { excludeSideQuestionTab: true }),
    true
  );

  // requireParentElement: detached node with 2 choices
  const detachedCard = createMockNode({
    tagName: 'DIV',
    parentElement: null,
    children: [
      createMockNode({ tagName: 'INPUT', attrs: { type: 'radio' } }),
      createMockNode({ tagName: 'INPUT', attrs: { type: 'radio' } })
    ]
  });
  assert.equal(
    heuristics.isInlineConversationToolCardInput(detachedCard, COMPOSER_DRAFTS_TOOL_CARD_OPTIONS),
    false
  );
  assert.equal(
    heuristics.isInlineConversationToolCardInput(detachedCard, { excludeSideQuestionTab: true }),
    true
  );

  // Custom toolCardTestIdRe: multi-choice matches composer-drafts, not default; bare ask-box matches default, not composer-drafts
  const multiChoiceInput = createMockNode({ tagName: 'TEXTAREA' });
  createMockDoc([
    createMockNode({ attrs: { 'data-testid': 'multi-choice-panel' }, children: [multiChoiceInput] })
  ]);
  assert.equal(
    heuristics.isInlineConversationToolCardInput(
      multiChoiceInput,
      COMPOSER_DRAFTS_TOOL_CARD_OPTIONS
    ),
    true
  );
  assert.equal(
    heuristics.isInlineConversationToolCardInput(multiChoiceInput, {
      excludeSideQuestionTab: true
    }),
    false
  );

  const askBoxInput = createMockNode({ tagName: 'TEXTAREA' });
  createMockDoc([createMockNode({ attrs: { 'data-testid': 'ask-box' }, children: [askBoxInput] })]);
  assert.equal(
    heuristics.isInlineConversationToolCardInput(askBoxInput, { excludeSideQuestionTab: true }),
    true
  );
  assert.equal(
    heuristics.isInlineConversationToolCardInput(askBoxInput, COMPOSER_DRAFTS_TOOL_CARD_OPTIONS),
    false
  );
});

test('7. All six renderer modules delegate to __AGComposerDomHeuristics and desktop/IDE builds bundle it before consumers', () => {
  const consumers = [
    'src/renderer/composer-glow.js',
    'src/renderer/main.js',
    'src/renderer/next-prompt.js',
    'src/renderer/typing-prediction-fx.js',
    'src/renderer/typing-predictor.js',
    'src/renderer/composer-drafts.js'
  ];

  const legacySymbols = [
    'CG_TOOL_CARD_TESTID_RE',
    'MAIN_TOOL_CARD_TESTID_RE',
    'NEXT_PROMPT_TOOL_CARD_TESTID_RE',
    'TFX_TOOL_CARD_TESTID_RE',
    'TP_TOOL_CARD_TESTID_RE',
    'numberedBadges'
  ];

  for (const rel of consumers) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(
      src.includes('__AGComposerDomHeuristics'),
      `${rel} must delegate to __AGComposerDomHeuristics`
    );
    for (const sym of legacySymbols) {
      assert.equal(
        src.includes(sym),
        false,
        `${rel} must not retain duplicated heuristic symbol ${sym}`
      );
    }
  }

  assert.equal(IDE_EXCLUDED_RENDERER_MODULES.has('composer-dom-heuristics.js'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cdh-build-'));
  try {
    const desktopOut = path.join(tmpDir, 'desktop.js');
    const ideOut = path.join(tmpDir, 'ide.js');
    buildRenderer({ target: 'desktop', targetFile: desktopOut });
    buildRenderer({ target: 'ide', targetFile: ideOut });

    for (const [label, filePath] of [
      ['desktop', desktopOut],
      ['ide', ideOut]
    ]) {
      const built = fs.readFileSync(filePath, 'utf8');
      const defIdx = built.indexOf('rootScope.__AGComposerDomHeuristics = api;');
      const useIdx = built.indexOf('getComposerDomHeuristics()?.isInlineConversationToolCardInput');
      assert.ok(defIdx > 0, `${label} build must include __AGComposerDomHeuristics definition`);
      assert.ok(
        useIdx > defIdx,
        `${label} build must define __AGComposerDomHeuristics before consumers`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
