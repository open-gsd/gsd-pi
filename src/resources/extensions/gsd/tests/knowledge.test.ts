/**
 * Unit tests for KNOWLEDGE.md integration.
 *
 * Tests:
 * - KNOWLEDGE is registered in GSD_ROOT_FILES
 * - resolveGsdRootFile resolves KNOWLEDGE paths correctly
 * - inlineGsdRootFile works with the KNOWLEDGE key
 * - before_agent_start hook includes/omits knowledge block appropriately
 * - loadKnowledgeBlock merges global and project knowledge correctly
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GSD_ROOT_FILES, resolveGsdRootFile } from '../paths.ts';
import { KNOWLEDGE_DEFAULT_INTRO, cleanKnowledgeText, extractIntroAndRules, fitRules, hasKnowledgeText, knowledgeCharLimit, parseKnowledgeRows } from '../knowledge-parser.ts';
import { readKnowledgeMarkdown } from '../knowledge-projection.ts';
import { inlineGsdRootFile, inlineKnowledgeBudgeted } from '../auto-prompts.ts';
import { loadKnowledgeBlock } from '../bootstrap/system-context.ts';
import { aggregatePriorContext } from '../preparation.ts';
import { _resetLogs, peekLogs } from '../workflow-logger.ts';
import { closeDatabase, openDatabase } from '../gsd-db.ts';
import { createMemory } from '../memory-store.ts';

// ─── KNOWLEDGE is registered in GSD_ROOT_FILES ─────────────────────────────

test('knowledge: KNOWLEDGE key exists in GSD_ROOT_FILES', () => {
  assert.ok('KNOWLEDGE' in GSD_ROOT_FILES, 'GSD_ROOT_FILES should have KNOWLEDGE key');
  assert.strictEqual(GSD_ROOT_FILES.KNOWLEDGE, 'KNOWLEDGE.md');
});

// ─── resolveGsdRootFile resolves KNOWLEDGE.md ───────────────────────────────

test('knowledge: resolveGsdRootFile returns canonical path when KNOWLEDGE.md exists', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  const gsdDir = join(tmp, '.gsd');
  mkdirSync(gsdDir, { recursive: true });
  writeFileSync(join(gsdDir, 'KNOWLEDGE.md'), '# Project Knowledge\n');

  const resolved = resolveGsdRootFile(tmp, 'KNOWLEDGE');
  assert.strictEqual(resolved, join(gsdDir, 'KNOWLEDGE.md'));

  rmSync(tmp, { recursive: true, force: true });
});

test('knowledge: resolveGsdRootFile resolves when legacy knowledge.md exists', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  const gsdDir = join(tmp, '.gsd');
  mkdirSync(gsdDir, { recursive: true });
  writeFileSync(join(gsdDir, 'knowledge.md'), '# Project Knowledge\n');

  const resolved = resolveGsdRootFile(tmp, 'KNOWLEDGE');
  // On case-insensitive filesystems (macOS), canonical path matches;
  // on case-sensitive (Linux), legacy path matches. Either is valid.
  const canonical = join(gsdDir, 'KNOWLEDGE.md');
  const legacy = join(gsdDir, 'knowledge.md');
  assert.ok(
    resolved === canonical || resolved === legacy,
    `resolved path should be canonical or legacy, got: ${resolved}`,
  );

  rmSync(tmp, { recursive: true, force: true });
});

test('knowledge: resolveGsdRootFile returns canonical path when file does not exist', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  const gsdDir = join(tmp, '.gsd');
  mkdirSync(gsdDir, { recursive: true });

  const resolved = resolveGsdRootFile(tmp, 'KNOWLEDGE');
  assert.strictEqual(resolved, join(gsdDir, 'KNOWLEDGE.md'));

  rmSync(tmp, { recursive: true, force: true });
});

// ─── inlineGsdRootFile works with knowledge.md ─────────────────────────────

test('knowledge: inlineGsdRootFile returns content when KNOWLEDGE.md exists', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gsd-knowledge-'));
  const gsdDir = join(tmp, '.gsd');
  mkdirSync(gsdDir, { recursive: true });
  writeFileSync(join(gsdDir, 'KNOWLEDGE.md'), '# Project Knowledge\n\n## Rules\n\nK001: Use real DB');

  const result = await inlineGsdRootFile(tmp, 'knowledge.md', 'Project Knowledge');
  assert.ok(result !== null, 'should return content');
  assert.ok(result!.includes('Project Knowledge'), 'should include label');
  assert.ok(result!.includes('K001'), 'should include knowledge content');

  rmSync(tmp, { recursive: true, force: true });
});

test('knowledge: inlineGsdRootFile returns null when KNOWLEDGE.md does not exist', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gsd-knowledge-'));
  const gsdDir = join(tmp, '.gsd');
  mkdirSync(gsdDir, { recursive: true });

  const result = await inlineGsdRootFile(tmp, 'knowledge.md', 'Project Knowledge');
  assert.strictEqual(result, null, 'should return null when file does not exist');

  rmSync(tmp, { recursive: true, force: true });
});

// ─── loadKnowledgeBlock — global + project merge ────────────────────────────

test('loadKnowledgeBlock: returns empty block when neither file exists', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-kb-')));
  const gsdHome = join(tmp, 'home');
  const cwd = join(tmp, 'project');
  mkdirSync(join(cwd, '.gsd'), { recursive: true });
  openDatabase(join(cwd, '.gsd', 'gsd.db'));
  mkdirSync(join(gsdHome, 'agent'), { recursive: true });

  const result = loadKnowledgeBlock(gsdHome, cwd);
  assert.strictEqual(result.block, '');
  assert.strictEqual(result.globalSizeKb, 0);

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('loadKnowledgeBlock: uses project knowledge alone when no global file', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-kb-')));
  const gsdHome = join(tmp, 'home');
  const cwd = join(tmp, 'project');
  mkdirSync(join(cwd, '.gsd'), { recursive: true });
  openDatabase(join(cwd, '.gsd', 'gsd.db'));
  mkdirSync(join(gsdHome, 'agent'), { recursive: true });
  writeFileSync(join(cwd, '.gsd', 'KNOWLEDGE.md'), 'K001: Use real DB');

  const result = loadKnowledgeBlock(gsdHome, cwd);
  assert.ok(result.block.includes('[KNOWLEDGE — Rules from KNOWLEDGE.md'));
  assert.ok(result.block.includes('## Project Knowledge'));
  assert.ok(result.block.includes('K001: Use real DB'));
  assert.ok(!result.block.includes('## Global Knowledge'));
  assert.strictEqual(result.globalSizeKb, 0);

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('loadKnowledgeBlock: uses global knowledge alone when no project file', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-kb-')));
  const gsdHome = join(tmp, 'home');
  const cwd = join(tmp, 'project');
  mkdirSync(join(cwd, '.gsd'), { recursive: true });
  openDatabase(join(cwd, '.gsd', 'gsd.db'));
  mkdirSync(join(gsdHome, 'agent'), { recursive: true });
  writeFileSync(join(gsdHome, 'agent', 'KNOWLEDGE.md'), 'G001: Respond in English');

  const result = loadKnowledgeBlock(gsdHome, cwd);
  assert.ok(result.block.includes('[KNOWLEDGE — Rules from KNOWLEDGE.md'));
  assert.ok(result.block.includes('## Global Knowledge'));
  assert.ok(result.block.includes('G001: Respond in English'));
  assert.ok(!result.block.includes('## Project Knowledge'));
  assert.ok(result.globalSizeKb > 0);

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('loadKnowledgeBlock: merges global before project when both exist', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-kb-')));
  const gsdHome = join(tmp, 'home');
  const cwd = join(tmp, 'project');
  mkdirSync(join(cwd, '.gsd'), { recursive: true });
  openDatabase(join(cwd, '.gsd', 'gsd.db'));
  mkdirSync(join(gsdHome, 'agent'), { recursive: true });
  writeFileSync(join(gsdHome, 'agent', 'KNOWLEDGE.md'), 'G001: Global rule');
  writeFileSync(join(cwd, '.gsd', 'KNOWLEDGE.md'), 'K001: Project rule');

  const result = loadKnowledgeBlock(gsdHome, cwd);
  assert.ok(result.block.includes('## Global Knowledge'));
  assert.ok(result.block.includes('## Project Knowledge'));
  assert.ok(result.block.includes('G001: Global rule'));
  assert.ok(result.block.includes('K001: Project rule'));
  // Global section appears before project section
  assert.ok(result.block.indexOf('## Global Knowledge') < result.block.indexOf('## Project Knowledge'));

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('loadKnowledgeBlock: strips patterns and lessons from project knowledge', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-kb-strip-')));
  const gsdHome = join(tmp, 'home');
  const cwd = join(tmp, 'project');
  mkdirSync(join(cwd, '.gsd'), { recursive: true });
  openDatabase(join(cwd, '.gsd', 'gsd.db'));
  mkdirSync(join(gsdHome, 'agent'), { recursive: true });
  writeFileSync(
    join(cwd, '.gsd', 'KNOWLEDGE.md'),
    [
      '# Project Knowledge',
      '',
      'Intro note that should stay with manual rules.',
      '',
      '## Rules',
      '',
      '| ID | Rule | Notes |',
      '|---|---|---|',
      '| K001 | Use real DB | - |',
      '',
      '## Patterns',
      '',
      '| ID | Pattern | Where | Notes |',
      '|---|---|---|---|',
      '| P001 | Prefer async | server | - |',
      '',
      '## Lessons Learned',
      '',
      '| ID | What Happened | Root Cause | Fix | Scope |',
      '|---|---|---|---|---|',
      '| L001 | Missed cache | N/A | Add TTL | project |',
    ].join('\n'),
  );
  // The database holds P001 and L001, so they reach the LLM via the memory block.
  createMemory({ category: 'pattern', content: 'Prefer async', scope: 'project', structuredFields: { sourceKnowledgeId: 'P001', pattern: 'Prefer async' } });
  createMemory({ category: 'gotcha', content: 'Missed cache', scope: 'project', structuredFields: { sourceKnowledgeId: 'L001', whatHappened: 'Missed cache' } });

  const result = loadKnowledgeBlock(gsdHome, cwd);
  assert.ok(result.block.includes('[KNOWLEDGE — Rules from KNOWLEDGE.md'));
  assert.ok(result.block.includes('Intro note that should stay with manual rules.'));
  assert.ok(result.block.includes('K001'), 'rules entry should be present');
  assert.ok(!result.block.includes('P001'), 'patterns should be stripped and injected via memories');
  assert.ok(!result.block.includes('L001'), 'lessons should be stripped and injected via memories');
  assert.ok(!result.block.includes('## Patterns'), 'Patterns heading should not appear');
  assert.ok(!result.block.includes('## Lessons Learned'), 'Lessons heading should not appear');

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('loadKnowledgeBlock: reports globalSizeKb above 4KB threshold', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-kb-')));
  const gsdHome = join(tmp, 'home');
  const cwd = join(tmp, 'project');
  mkdirSync(join(cwd, '.gsd'), { recursive: true });
  openDatabase(join(cwd, '.gsd', 'gsd.db'));
  mkdirSync(join(gsdHome, 'agent'), { recursive: true });
  // Write > 4KB of content
  writeFileSync(join(gsdHome, 'agent', 'KNOWLEDGE.md'), 'x'.repeat(5000));

  const result = loadKnowledgeBlock(gsdHome, cwd);
  assert.ok(result.globalSizeKb > 4, `expected > 4KB, got ${result.globalSizeKb}`);

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('loadKnowledgeBlock: caps repeated system prompt knowledge by default with source path', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-kb-')));
  const gsdHome = join(tmp, 'home');
  const cwd = join(tmp, 'project');
  mkdirSync(join(cwd, '.gsd'), { recursive: true });
  openDatabase(join(cwd, '.gsd', 'gsd.db'));
  mkdirSync(join(gsdHome, 'agent'), { recursive: true });
  writeFileSync(join(cwd, '.gsd', 'KNOWLEDGE.md'), `K001: ${'large project knowledge '.repeat(1200)}`);

  const original = process.env.PI_GSD_KNOWLEDGE_MAX_CHARS;
  delete process.env.PI_GSD_KNOWLEDGE_MAX_CHARS;
  try {
    const result = loadKnowledgeBlock(gsdHome, cwd);
    assert.ok(result.block.includes('Source: `'));
    assert.ok(result.block.length <= 12_500, `knowledge block ${result.block.length} should stay near default cap`);
    assert.ok(result.block.includes('[Knowledge Truncated]'));
  } finally {
    if (original === undefined) delete process.env.PI_GSD_KNOWLEDGE_MAX_CHARS;
    else process.env.PI_GSD_KNOWLEDGE_MAX_CHARS = original;
    closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── inlineKnowledgeBudgeted — issue #4719 ─────────────────────────────────
// Milestone-phase prompts must not inject the full KNOWLEDGE.md. The budgeted
// helper scopes by milestone-level keywords and caps the injected size.

test('inlineKnowledgeBudgeted: returns scoped H3 entries for single-H2 file', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  const gsdDir = join(tmp, '.gsd');
  mkdirSync(gsdDir, { recursive: true });
  openDatabase(join(gsdDir, 'gsd.db'));

  const content = `# Project Knowledge

## Patterns

### Database: prepared statements
Always use prepared statements with SQLite.

### API: versioned paths
Use /v1/resource style versioning.

### Testing: node:test
Prefer node:test over external frameworks.
`;
  writeFileSync(join(gsdDir, 'KNOWLEDGE.md'), content);

  const result = await inlineKnowledgeBudgeted(tmp, ['database']);
  assert.ok(result !== null, 'should return content');
  assert.ok(result!.includes('Database: prepared statements'), 'includes matching H3');
  assert.ok(!result!.includes('API: versioned paths'), 'excludes non-matching H3');

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('inlineKnowledgeBudgeted: caps payload below budget for large files', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  const gsdDir = join(tmp, '.gsd');
  mkdirSync(gsdDir, { recursive: true });
  openDatabase(join(gsdDir, 'gsd.db'));

  // Build a 200KB KNOWLEDGE with 500 H3 entries all matching 'shared'
  const entries = Array.from({ length: 500 }, (_, i) =>
    `### Entry ${i}: shared topic\n${'filler text '.repeat(30)}\n`,
  ).join('\n');
  const content = `# Project Knowledge\n\n## Patterns\n\n${entries}`;
  writeFileSync(join(gsdDir, 'KNOWLEDGE.md'), content);

  const BUDGET_CHARS = 30_000;
  const result = await inlineKnowledgeBudgeted(tmp, ['shared'], { maxChars: BUDGET_CHARS });
  assert.ok(result !== null, 'should return content');
  // Allow some overhead for header formatting, but must stay close to budget
  assert.ok(
    result!.length <= BUDGET_CHARS + 500,
    `payload ${result!.length} chars should be <= budget ${BUDGET_CHARS} (+overhead)`,
  );
  // Far smaller than the raw file
  assert.ok(
    result!.length < content.length / 4,
    `payload should be much smaller than full content (${content.length} chars)`,
  );
  assert.match(
    result!,
    /\[\.\.\.truncated \d+ chars; rerun with narrower scope if needed\]/,
    'should include truncation note when budget is exceeded',
  );

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('inlineKnowledgeBudgeted: default budget keeps auto prompt knowledge compact', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  const gsdDir = join(tmp, '.gsd');
  mkdirSync(gsdDir, { recursive: true });
  openDatabase(join(gsdDir, 'gsd.db'));

  const entries = Array.from({ length: 300 }, (_, i) =>
    `### Entry ${i}: shared topic\n${'default budget filler '.repeat(25)}\n`,
  ).join('\n');
  writeFileSync(join(gsdDir, 'KNOWLEDGE.md'), `# Project Knowledge\n\n## Patterns\n\n${entries}`);

  const result = await inlineKnowledgeBudgeted(tmp, ['shared']);
  assert.ok(result !== null, 'should return content');
  assert.ok(
    result!.length <= 12_500,
    `default payload ${result!.length} chars should stay near the 12k budget`,
  );
  assert.match(
    result!,
    /\[\.\.\.truncated \d+ chars; rerun with narrower scope if needed\]/,
    'should include truncation note when default budget is exceeded',
  );

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('inlineKnowledgeBudgeted: returns null when no KNOWLEDGE.md exists', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  const gsdDir = join(tmp, '.gsd');
  mkdirSync(gsdDir, { recursive: true });
  openDatabase(join(gsdDir, 'gsd.db'));

  const result = await inlineKnowledgeBudgeted(tmp, ['database']);
  assert.strictEqual(result, null);

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('inlineKnowledgeBudgeted: returns null when no entries match', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  const gsdDir = join(tmp, '.gsd');
  mkdirSync(gsdDir, { recursive: true });
  openDatabase(join(gsdDir, 'gsd.db'));
  writeFileSync(
    join(gsdDir, 'KNOWLEDGE.md'),
    '# Project Knowledge\n\n## Patterns\n\n### Database\nuse it\n',
  );

  const result = await inlineKnowledgeBudgeted(tmp, ['nonexistent']);
  assert.strictEqual(result, null);

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

// ─── Project knowledge is read from the database, not the file ───────────────

test('loadKnowledgeBlock: project Rules come from the database when the file is stale', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-kb-')));
  const gsdHome = join(tmp, 'home');
  const cwd = join(tmp, 'project');
  mkdirSync(join(cwd, '.gsd'), { recursive: true });
  mkdirSync(join(gsdHome, 'agent'), { recursive: true });
  openDatabase(join(cwd, '.gsd', 'gsd.db'));
  createMemory({
    category: 'rule',
    content: 'Rule from the database',
    scope: 'project',
    structuredFields: { sourceKnowledgeId: 'K001', rule: 'Rule from the database' },
  });
  writeFileSync(
    join(cwd, '.gsd', 'KNOWLEDGE.md'),
    '# Project Knowledge\n\n## Rules\n\n| # | Scope | Rule | Why | Added |\n|---|-------|------|-----|-------|\n| K001 | project | Stale file text | — | — |\n',
  );

  const result = loadKnowledgeBlock(gsdHome, cwd);
  assert.ok(result.block.includes('Rule from the database'));
  assert.ok(!result.block.includes('Stale file text'));

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('loadKnowledgeBlock: with no database the block says Project Knowledge is unavailable and a warning is logged', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-kb-')));
  const gsdHome = join(tmp, 'home');
  const cwd = join(tmp, 'project');
  mkdirSync(join(cwd, '.gsd'), { recursive: true });
  mkdirSync(join(gsdHome, 'agent'), { recursive: true });
  writeFileSync(join(cwd, '.gsd', 'KNOWLEDGE.md'), 'K001: Use real DB');
  _resetLogs();

  const { block } = loadKnowledgeBlock(gsdHome, cwd);

  assert.match(block, /## Project Knowledge/);
  assert.match(block, /Project Knowledge unavailable: workflow DB is unavailable/);
  assert.ok(!block.includes('K001: Use real DB'), 'the file is not a fallback');
  assert.ok(
    peekLogs().some((entry) => entry.severity === 'warn' && /project knowledge read failed: workflow DB is unavailable/.test(entry.message)),
  );

  _resetLogs();
  rmSync(tmp, { recursive: true, force: true });
});

test('aggregatePriorContext: with no database the knowledge section says Project Knowledge is unavailable and a warning is logged', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-kb-')));
  mkdirSync(join(tmp, '.gsd'), { recursive: true });
  writeFileSync(join(tmp, '.gsd', 'KNOWLEDGE.md'), 'K001: Use real DB');
  _resetLogs();

  const brief = await aggregatePriorContext(tmp);

  assert.match(brief.knowledge, /Project Knowledge unavailable: workflow DB is unavailable/);
  assert.ok(!brief.knowledge.includes('K001: Use real DB'), 'the file is not a fallback');
  assert.ok(
    peekLogs().some((entry) => entry.severity === 'warn' && /project knowledge not read: workflow DB is unavailable/.test(entry.message)),
  );

  _resetLogs();
  rmSync(tmp, { recursive: true, force: true });
});

test('inlineKnowledgeBudgeted: reads the database when the file is stale', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  const gsdDir = join(tmp, '.gsd');
  mkdirSync(gsdDir, { recursive: true });
  openDatabase(join(gsdDir, 'gsd.db'));
  createMemory({
    category: 'pattern',
    content: 'Database pattern from a row',
    scope: 'project',
    structuredFields: { sourceKnowledgeId: 'P001', pattern: 'Database pattern from a row' },
  });
  writeFileSync(join(gsdDir, 'KNOWLEDGE.md'), '# Project Knowledge\n\n## Patterns\n\n| # | Pattern | Where | Notes |\n|---|---------|-------|-------|\n| P001 | Stale database text | — | — |\n');

  const result = await inlineKnowledgeBudgeted(tmp, ['database']);
  assert.ok(result!.includes('Database pattern from a row'));
  assert.ok(!result!.includes('Stale database text'));

  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
});

test('inlineKnowledgeBudgeted: cuts at a line end and leaves the Rules section to the rules block', async (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  mkdirSync(join(tmp, '.gsd'), { recursive: true });
  openDatabase(join(tmp, '.gsd', 'gsd.db'));
  t.after(() => {
    closeDatabase();
    rmSync(tmp, { recursive: true, force: true });
  });
  createMemory({
    category: 'rule',
    content: 'Database rule',
    scope: 'project',
    structuredFields: { sourceKnowledgeId: 'K001', rule: 'Database rule' },
  });
  for (let n = 1; n <= 20; n++) {
    const pattern = `Database pattern ${n} with some more words`;
    createMemory({ category: 'pattern', content: pattern, scope: 'project', structuredFields: { sourceKnowledgeId: `P${String(n).padStart(3, '0')}`, pattern } });
  }

  const result = (await inlineKnowledgeBudgeted(tmp, ['database'], { maxChars: 600 }))!;

  const rows = result.split('\n').filter((line) => /^\| P\d+/.test(line));
  assert.ok(rows.length > 2);
  for (const row of rows) assert.match(row, /^\| P\d+ \| Database pattern \d+ with some more words \| — \| — \|$/);
  assert.match(result, /\[\.\.\.truncated \d+ chars/);
  assert.ok(!result.includes('K001'));
});

// ─── fitRules — issue #3300 ─────────────────────────────────────────────────

const RULES_HEAD = '## Rules\n\n| # | Scope | Rule | Why | Added |\n|---|-------|------|-----|-------|';

test('fitRules: content that fits exactly, or has no limit, is returned unchanged', () => {
  const content = `# Project Knowledge\n\n${RULES_HEAD}\n| K001 | project | one | — | — |\n${'| K002 | project | two | — | — |\n'.repeat(30)}`;
  assert.deepEqual(fitRules(content, content.length), { text: content, total: 31, omitted: [] });
  assert.deepEqual(fitRules(content, null), { text: content, total: 31, omitted: [] });
  assert.notEqual(fitRules(content, content.length - 1).text, content);
});

test('fitRules: a rule longer than the limit is left out and named, the others stay whole', () => {
  const escaped = '| K001 | project | use a \\| b, not a or b | — | — |';
  const long = `| K002 | project | ${'long '.repeat(400)}| — | — |`;
  const last = '| K003 | project | three | — | — |';
  const { text, total, omitted } = fitRules([RULES_HEAD, escaped, long, last].join('\n'), 1_000);
  assert.equal(total, 3);
  assert.deepEqual(omitted, ['K002']);
  assert.deepEqual(text.split('\n').filter((line) => /^\| K/.test(line)), [escaped, last]);
  assert.match(text, /\[Knowledge Truncated\]\n1 of 3 rules are not shown: K002\.\n/);
  assert.ok(text.length <= 1_000);
});

test('fitRules: rules come before other text, newest id first, at most 20 missing ids are named', () => {
  const row = (id: string) => `| ${id} | project | ${'x'.repeat(80)} | — | — |`;
  const ids = [...Array.from({ length: 60 }, (_, i) => `K${950 + i}`), 'MEM007'].sort();
  const content = `Intro ${'text '.repeat(100)}\n\n${RULES_HEAD}\n${ids.map(row).join('\n')}\n\nA note`;
  const { text, omitted } = fitRules(content, 1_500);
  // K1009 is newer than K999, although it sorts before it as text.
  const shown = text.split('\n').filter((line) => line.startsWith('| K') || line.startsWith('| MEM'));
  assert.ok(shown.includes(row('MEM007')));
  assert.ok(shown.includes(row('K1009')));
  assert.ok(!shown.includes(row('K999')));
  assert.equal(shown.length + omitted.length, 61);
  assert.ok(!text.includes('Intro'));
  assert.match(text, /Read the source path above if you need the rest\.$/);
  assert.match(text, new RegExp(`${omitted.length} of 61 rules are not shown: (K\\d+, ){20}and ${omitted.length - 20} more\\.`));
  assert.ok(text.length <= 1_500);
});

test('fitRules: the text never exceeds the limit, also when the missing ids are very long', () => {
  const ids = Array.from({ length: 20 }, (_, i) => `K${'9'.repeat(150)}${i}`);
  const content = [RULES_HEAD, ...ids.map((id) => `| ${id} | project | ${'x'.repeat(900)} | — | — |`), 'A note'].join('\n');
  for (const limit of [0, 20, 100, 200, 500, 1_000, 3_000, 12_000]) {
    const { text, omitted } = fitRules(content, limit);
    assert.ok(text.length <= limit, `${text.length} characters for a limit of ${limit}`);
    assert.ok(omitted.length > 0);
    if (limit >= 200) assert.ok(text.includes(`${omitted.length} of 20 rules are not shown`), `limit ${limit}`);
  }
});

test('fitRules: the order of the ids does not depend on the language of the computer', (t) => {
  t.mock.method(String.prototype, 'localeCompare', () => { throw new Error('uses the language of the computer'); });
  const row = (id: string) => `| ${id} | project | ${'x'.repeat(300)} | — | — |`;
  const { omitted } = fitRules([RULES_HEAD, ...['K0100', 'K099', 'K1000', 'K9', 'MEM002', 'MEM010'].map(row)].join('\n'), 1_000);
  assert.deepEqual(omitted, ['K1000', 'K0100', 'K099', 'K9']);
});

/** True when a Markdown reader still is in a code fence after the text. */
function endsInFence(text: string): boolean {
  return (text.match(/^\s*```/gm) ?? []).length % 2 === 1;
}

test('fitRules: a cut never leaves a code fence open', () => {
  const fence = ['```sh', '## Step', ...Array.from({ length: 30 }, (_, i) => `echo step ${i}`), '```'].join('\n');
  const rule = '| K001 | project | one | — | — |';
  const content = [`# Project Knowledge`, '', fence, '', RULES_HEAD, rule, '', 'text '.repeat(100)].join('\n');
  for (let limit = 250; limit < content.length; limit += 10) {
    const { text } = fitRules(content, limit);
    assert.ok(text.length <= limit, `limit ${limit}`);
    assert.ok(text.includes(`\n${rule}\n`), `limit ${limit}`);
    assert.equal(endsInFence(text.slice(0, text.indexOf('## Rules'))), false, `limit ${limit}`);
  }
});

test('fitRules: a rule in a code fence is shown whole or named', () => {
  const rows = Array.from({ length: 60 }, (_, i) => `| K${100 + i} | project | ${'x'.repeat(80)} | — | — |`);
  const [head, ...table] = RULES_HEAD.split('\n\n');
  for (const content of [
    `${head}\n\n\`\`\`\n${table}\n${rows.join('\n')}\n\`\`\`\n`,
    `${head}\n\n\`\`\`\n## Step\n${table}\n${rows.join('\n')}`,
  ]) {
    const { text, total, omitted } = fitRules(content, 2_000);
    const shown = text.split('\n').filter((line) => line.startsWith('| K'));
    assert.equal(total, 60);
    assert.deepEqual(shown, rows.slice(-shown.length));
    assert.ok(shown.length > 10);
    assert.equal(omitted.length, 60 - shown.length);
    assert.ok(text.includes(`${omitted.length} of 60 rules are not shown: ${omitted[0]}, `));
    assert.equal(endsInFence(text), false);
    assert.ok(text.length <= 2_000);
  }
});

// ─── code fences and line ends in KNOWLEDGE.md ──────────────────────────────

test('in a code fence only a known heading at the start of a line starts a section', () => {
  const row = (id: string) => `| ${id} | project | one | — | — |`;
  const rules = `${RULES_HEAD}\n${row('K001')}\n\n~~~\n## Notes\n  ## Patterns\n${row('K002')}\n~~~\n${row('K003')}`;
  assert.equal(extractIntroAndRules(`Intro\n\n${rules}\n\n## Notes\n${row('K004')}`), `Intro\n\n${rules}\n`);
  assert.deepEqual(parseKnowledgeRows(`${rules}\n\n## Notes\n${row('K004')}`).map((r) => r.id), ['K001', 'K002', 'K003']);
  // The fence of the intro is open, or pairs with one that comes later: the rules are not code.
  for (const later of ['', '\n\n## Patterns\n\n```\ncode\n```', '\n\n## Lessons Learned\n\n```']) {
    const content = `Intro\n\n\`\`\`\nmake\n\n${rules}${later}`;
    assert.equal(extractIntroAndRules(content), `Intro\n\n\`\`\`\nmake\n\n${rules}\n`);
    assert.deepEqual(parseKnowledgeRows(content).map((r) => r.id), ['K001', 'K002', 'K003']);
  }
});

test('cleanKnowledgeText: a code fence is closed before a known heading and at the end', () => {
  const rules = `${RULES_HEAD}\n| K001 | project | one | — | — |`;
  assert.equal(cleanKnowledgeText(`Intro\n\n\`\`\`sh\nmake\n${rules}`), `Intro\n\n\`\`\`sh\nmake\n\`\`\`\n${rules}`);
  for (const later of ['```\ncode\n```', '```ts\ncode\n```']) {
    assert.equal(cleanKnowledgeText(`Intro\n\n\`\`\`\nmake\n${rules}\n\n${later}`), `Intro\n\n\`\`\`\nmake\n\`\`\`\n${rules}\n\n${later}`);
  }
  assert.equal(cleanKnowledgeText('- step\n\n  ~~~~sh\n  make'), '- step\n\n  ~~~~sh\n  make\n  ~~~~');
  const closed = '````md\n```ts\ncode\n## Step\n```\n````\n\nUse ```x``` here.';
  assert.equal(cleanKnowledgeText(closed), closed);
  assert.equal(cleanKnowledgeText('one\r\ntwo\rthree'), 'one\ntwo\nthree');
});

test('hasKnowledgeText: the default intro with CRLF line ends is no knowledge', () => {
  const empty = `${KNOWLEDGE_DEFAULT_INTRO}\n\n${RULES_HEAD}\n`.replace(/\n/g, '\r\n');
  assert.equal(hasKnowledgeText(empty), false);
  assert.equal(hasKnowledgeText(`${empty}A note\r\n`), true);
});

test('100,000 lines of KNOWLEDGE.md are read in less than 200 ms', (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  mkdirSync(join(tmp, '.gsd'), { recursive: true });
  openDatabase(join(tmp, '.gsd', 'gsd.db'));
  t.after(() => {
    closeDatabase();
    rmSync(tmp, { recursive: true, force: true });
  });
  for (const piece of ['```sh\nmake\n## Step\n\n', '```\n## Rules\n~~~\n## Patterns\n']) {
    writeFileSync(join(tmp, '.gsd', 'KNOWLEDGE.md'), `Notes\n\n${piece.repeat(25_000)}`);
    // The best of three runs: another process on the computer can slow down one of them.
    const times = [1, 2, 3].map(() => {
      const start = performance.now();
      const rules = extractIntroAndRules(readKnowledgeMarkdown(tmp));
      assert.equal(hasKnowledgeText(rules), true);
      assert.ok(fitRules(rules, 12_000).text.length <= 12_000);
      return performance.now() - start;
    });
    assert.ok(Math.min(...times) < 200, `${JSON.stringify(piece)}: ${times.map(Math.round).join(', ')} ms`);
  }
});

test('inlineKnowledgeBudgeted: a cut inside a code fence closes the fence', async (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-knowledge-')));
  mkdirSync(join(tmp, '.gsd'), { recursive: true });
  openDatabase(join(tmp, '.gsd', 'gsd.db'));
  t.after(() => {
    closeDatabase();
    rmSync(tmp, { recursive: true, force: true });
  });
  writeFileSync(join(tmp, '.gsd', 'KNOWLEDGE.md'), `## Database notes\n\n\`\`\`sql\n${'SELECT 1;\n'.repeat(80)}\`\`\`\n`);

  const result = (await inlineKnowledgeBudgeted(tmp, ['database'], { maxChars: 300 }))!;

  assert.match(result, /SELECT 1;\n```\n\n\[\.\.\.truncated/);
});

test('knowledgeCharLimit: default 12,000, "0" is no limit, a value under 1,000 is ignored', (t) => {
  const original = process.env.PI_GSD_KNOWLEDGE_MAX_CHARS;
  t.after(() => {
    if (original === undefined) delete process.env.PI_GSD_KNOWLEDGE_MAX_CHARS;
    else process.env.PI_GSD_KNOWLEDGE_MAX_CHARS = original;
  });
  delete process.env.PI_GSD_KNOWLEDGE_MAX_CHARS;
  assert.equal(knowledgeCharLimit(), 12_000);
  for (const [value, expected] of [['0', null], ['500', 12_000], ['abc', 12_000], ['5000', 5_000]] as const) {
    process.env.PI_GSD_KNOWLEDGE_MAX_CHARS = value;
    assert.equal(knowledgeCharLimit(), expected);
  }
});
