/**
 * Tests for TTSR rule loader: frontmatter parsing, directory scanning,
 * and project-overrides-global merge logic.
 */

import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import fs, { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

import { questionText } from '../project-trust-prompt.ts'
import { projectNotice, skippedProjectFiles } from '../resources/shared/project-notice.ts'
import { decideProjectTrust } from '../resources/shared/project-trust.ts'
import { protectedProjectFiles } from '../resources/shared/project-trust-files.ts'
import { loadRules } from '../resources/extensions/ttsr/index.js'

// ─── Helpers ─────────────────────────────────────────────────────────────────

const answers = ['no answer', 'a no', 'a yes for commands only', 'a yes for files'] as const

function makeTmpProject(answer: typeof answers[number] = 'a yes for files') {
	const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ttsr-loader-test-')))
	const cwd = join(base, 'project')
	const previous = process.env.GSD_HOME
	const home = join(base, 'home')
	process.env.GSD_HOME = join(home, '.gsd')
	const cleanup = () => {
		if (previous === undefined) delete process.env.GSD_HOME
		else process.env.GSD_HOME = previous
		rmSync(base, { recursive: true, force: true })
	}
	mkdirSync(join(cwd, '.gsd'), { recursive: true })
	const agentDir = join(process.env.GSD_HOME, 'agent')
	const flag = {
		'no answer': undefined,
		'a no': false,
		'a yes for commands only': { approveFor: `commands:${cwd}` },
		'a yes for files': true,
	}[answer]
	const trust = decideProjectTrust({ folder: cwd, agentDir, flag })
	return { cwd, home, trust, cleanup, globalDir: join(agentDir, 'rules'), projectDir: join(cwd, '.gsd', 'rules') }
}

function writeRule(dir: string, name: string, frontmatter: string, body: string): void {
	mkdirSync(dir, { recursive: true })
	writeFileSync(join(dir, `${name}.md`), `---\n${frontmatter}\n---\n${body}`)
}

for (const answer of answers) {
	test(`project rules and a user rule of the same name with ${answer}`, (t) => {
		const { cwd, globalDir, projectDir, cleanup } = makeTmpProject(answer)
		t.after(cleanup)
		writeRule(globalDir, 'personal', 'condition:\n  - "gamma"', 'Personal rule')
		writeRule(globalDir, 'shared', 'condition:\n  - "alpha"', 'User rule')
		writeRule(projectDir, 'shared', 'condition:\n  - "alpha"', 'Project rule')
		writeRule(projectDir, 'local', 'condition:\n  - "beta"', 'Project only')

		const rules = loadRules(cwd)
		assert.deepEqual(rules.map(rule => rule.content).sort(),
			answer === 'a yes for files' ? ['Personal rule', 'Project only', 'Project rule'] : ['Personal rule', 'User rule'])
	})
}

test('the start question, notice and /trust name project rules', async (t) => {
	const { cwd, projectDir, trust, cleanup } = makeTmpProject('no answer')
	t.after(cleanup)
	writeRule(projectDir, 'local', 'condition:\n  - "beta"', 'Project only')
	const { describeTrust } = await import('../resources/extensions/gsd/commands-trust.ts')
	assert.ok(questionText(protectedProjectFiles(cwd)).includes('.gsd/rules'), 'the question names .gsd/rules')
	assert.ok(projectNotice(skippedProjectFiles(cwd))?.includes('.gsd/rules'), 'the notice names .gsd/rules')
	assert.ok(describeTrust(cwd, trust).includes('.gsd/rules'), '/trust names .gsd/rules')
})

test('a project without a yes has no rule directory scan', (t) => {
	const { cwd, projectDir, cleanup } = makeTmpProject('a no')
	t.after(cleanup)
	writeRule(projectDir, 'local', 'condition:\n  - "beta"', 'Project only')
	const scan = t.mock.method(fs, 'readdirSync')
	syncBuiltinESMExports()
	t.after(() => {
		scan.mock.restore()
		syncBuiltinESMExports()
	})
	loadRules(cwd)
	assert.equal(scan.mock.calls.some(call => call.arguments[0] === projectDir), false, 'leave project rules unread')
})

function homeWithRule(t: TestContext): string {
	const { home, globalDir, cleanup } = makeTmpProject()
	t.after(cleanup)
	const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
	process.env.HOME = process.env.USERPROFILE = home
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	})
	writeRule(globalDir, 'shared', 'condition:\n  - "alpha"', 'User rule')
	return home
}

test('a project below home needs its own yes for rules', (t) => {
	const home = homeWithRule(t)
	const folder = join(home, 'work', 'app')
	writeRule(join(folder, '.gsd', 'rules'), 'shared', 'condition:\n  - "alpha"', 'Project rule')
	decideProjectTrust({ folder, agentDir: join(home, '.gsd', 'agent') })
	assert.deepEqual(loadRules(folder).map(rule => rule.content), ['User rule'])
	assert.ok(questionText(protectedProjectFiles(folder)).includes('.gsd/rules'))
	assert.ok(projectNotice(skippedProjectFiles(folder))?.includes('.gsd/rules'))
})

test('a start in the home folder loads its own rules without a question or notice', (t) => {
	const home = homeWithRule(t)
	writeRule(join(home, '.gsd', 'rules'), 'shared', 'condition:\n  - "alpha"', 'Home rule')
	const trust = decideProjectTrust({ folder: home, agentDir: join(home, '.gsd', 'agent'), flag: true })
	assert.equal(trust.source, 'none')
	assert.deepEqual(protectedProjectFiles(home), [])
	assert.equal(skippedProjectFiles(home), undefined)
	assert.deepEqual(loadRules(home).map(rule => rule.content), ['Home rule'])
})

test('a subfolder that becomes a project needs its own yes for rules', (t) => {
	const { cwd, globalDir, cleanup } = makeTmpProject()
	t.after(cleanup)
	execFileSync('git', ['init', '-q'], { cwd })
	const app = join(cwd, 'app')
	mkdirSync(app)
	const trust = decideProjectTrust({ folder: app, agentDir: dirname(globalDir), flag: true })
	assert.equal(trust.root, cwd)
	assert.equal(trust.trusted, true)
	writeRule(globalDir, 'shared', 'condition:\n  - "alpha"', 'User rule')
	writeRule(join(app, '.gsd', 'rules'), 'shared', 'condition:\n  - "alpha"', 'App rule')
	assert.deepEqual(loadRules(app).map(rule => rule.content), ['User rule'])
})

// ═══════════════════════════════════════════════════════════════════════════
// Project-local rule loading
// ═══════════════════════════════════════════════════════════════════════════

test('loads rule from project .gsd/rules/', (t) => {
	const { cwd, projectDir, cleanup } = makeTmpProject()
 t.after(() => { cleanup() });

		writeRule(projectDir, 'no-console', 'condition:\n  - "console\\.log"', 'Do not use console.log.')
		const rules = loadRules(cwd)
		const projectRule = rules.find(r => r.name === 'no-console')
		assert.ok(projectRule)
		assert.deepEqual(projectRule.condition, ['console\\.log'])
		assert.equal(projectRule.content, 'Do not use console.log.')
})

test('parses scope and globs from frontmatter', (t) => {
	const { cwd, projectDir, cleanup } = makeTmpProject()
 t.after(() => { cleanup() });

		writeRule(
			projectDir,
			'scoped-rule',
			'condition:\n  - "TODO"\nscope:\n  - "tool:edit"\n  - "text"\nglobs:\n  - "*.ts"',
			'No TODOs allowed.',
		)
		const rules = loadRules(cwd)
		const rule = rules.find(r => r.name === 'scoped-rule')
		assert.ok(rule)
		assert.deepEqual(rule.scope, ['tool:edit', 'text'])
		assert.deepEqual(rule.globs, ['*.ts'])
})

test('skips files without valid frontmatter', (t) => {
	const { cwd, projectDir, cleanup } = makeTmpProject()
 t.after(() => { cleanup() });

		mkdirSync(projectDir, { recursive: true })
		writeFileSync(join(projectDir, 'broken.md'), 'No frontmatter here.')
		const rules = loadRules(cwd)
		assert.equal(rules.filter(r => r.name === 'broken').length, 0)
})

test('skips rules with no condition', (t) => {
	const { cwd, projectDir, cleanup } = makeTmpProject()
 t.after(() => { cleanup() });

		writeRule(projectDir, 'no-condition', 'scope:\n  - "text"', 'Missing condition field.')
		const rules = loadRules(cwd)
		assert.equal(rules.filter(r => r.name === 'no-condition').length, 0)
})

test('returns empty array when .gsd/rules/ does not exist', (t) => {
	const { cwd, cleanup } = makeTmpProject()
 t.after(() => { cleanup() });

	assert.deepEqual(loadRules(cwd), [])
})

test('loads multiple rules from same directory', (t) => {
	const { cwd, projectDir, cleanup } = makeTmpProject()
 t.after(() => { cleanup() });

		writeRule(projectDir, 'rule-a', 'condition:\n  - "alpha"', 'Alpha rule.')
		writeRule(projectDir, 'rule-b', 'condition:\n  - "beta"', 'Beta rule.')
		const rules = loadRules(cwd)
		const names = rules.map(r => r.name)
		assert.ok(names.includes('rule-a'))
		assert.ok(names.includes('rule-b'))
})

test('handles quoted values in frontmatter', (t) => {
	const { cwd, projectDir, cleanup } = makeTmpProject()
 t.after(() => { cleanup() });

		writeRule(projectDir, 'quoted', 'condition:\n  - "console\\.log"\n  - \'debugger\'', 'Quoted values.')
		const rules = loadRules(cwd)
		const rule = rules.find(r => r.name === 'quoted')
		assert.ok(rule)
		assert.deepEqual(rule.condition, ['console\\.log', 'debugger'])
})
