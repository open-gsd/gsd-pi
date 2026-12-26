// gsd-pi + scripts/run-package-tests.cjs — run `node --test` across every linkable workspace package
'use strict'

const { spawnSync } = require('child_process')
const { existsSync, readdirSync } = require('fs')
const { join, relative } = require('path')
const { getLinkablePackages, REPO_ROOT } = require('./lib/workspace-manifest.cjs')

const DEFAULT_PACKAGE_TEST_TIMEOUT_MS = parsePositiveInt(process.env.PACKAGE_TEST_TIMEOUT_MS, 180_000)
const NATIVE_PACKAGE_TEST_TIMEOUT_MS = parsePositiveInt(process.env.NATIVE_PACKAGE_TEST_TIMEOUT_MS, 600_000)
const PACKAGE_TEST_CONCURRENCY = parsePositiveInt(process.env.PACKAGE_TEST_CONCURRENCY, 0) || true
const ALLOWED_PACKAGES_WITHOUT_COMPILED_TESTS = new Set([
	'@gsd/pi-agent-core', '@gsd/pi-codemode', '@gsd/pi-mcp', '@gsd/pi-schema', '@gsd/pi-telemetry', '@gsd/pi-tui',
])

function parsePositiveInt(value, fallback) {
	const parsed = Number.parseInt(value ?? '', 10)
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function getPnpmCommand() {
	return process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
}

function findTestFiles(dir) {
	const out = []
	if (!existsSync(dir)) return out
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name)
		if (entry.isDirectory()) {
			if (entry.name === 'node_modules') continue
			out.push(...findTestFiles(full))
		} else if (entry.isFile()) {
			if (/\.test\.(c|m)?js$/.test(entry.name)) out.push(full)
		}
	}
	return out
}

function selectPackageTestFiles(distTestPkg, pkgDist) {
	const fromCompiledSrc = findTestFiles(join(distTestPkg, 'src'))
	if (fromCompiledSrc.length > 0) return fromCompiledSrc
	if (existsSync(distTestPkg)) return []
	// Fall back to package-local build outputs when test:compile does not cover a package yet.
	return findTestFiles(pkgDist)
}

function findDistTestFiles(pkgDir) {
	const distTestPkg = join(REPO_ROOT, 'dist-test', 'packages', relative(join(REPO_ROOT, 'packages'), pkgDir))
	return selectPackageTestFiles(distTestPkg, join(pkgDir, 'dist'))
}

function commandExists(command, args = ['--version']) {
	const result = spawnSync(command, args, { stdio: 'ignore' })
	return result.status === 0 || result.status === 1
}

function hasNativeAddon() {
	const platformTag = `${process.platform}-${process.arch}`
	return (
		existsSync(join(REPO_ROOT, 'native', 'addon', `gsd_engine.${platformTag}.node`)) ||
		existsSync(join(REPO_ROOT, 'native', 'addon', 'gsd_engine.dev.node'))
	)
}

function findNativeTestFiles(pkgDir) {
	return findTestFiles(join(pkgDir, 'src', '__tests__')).sort()
}

function runBuildStep(command, args, cwd = REPO_ROOT, label = command, timeoutMs = NATIVE_PACKAGE_TEST_TIMEOUT_MS, io = process) {
	const result = spawnSync(command, args, {
		cwd,
		encoding: 'utf8',
		maxBuffer: 50 * 1024 * 1024,
		shell: process.platform === 'win32',
		timeout: timeoutMs,
	})
	if (result.stdout) io.stdout.write(result.stdout)
	if (result.stderr) io.stderr.write(result.stderr)
	if (result.error) io.stderr.write(`Failed to run ${label}: ${result.error.message}\n`)
	if (result.signal) io.stderr.write(`${label} terminated by signal ${result.signal}.\n`)
	if (result.error?.code === 'ETIMEDOUT') io.stderr.write(`${label} timed out after ${timeoutMs}ms.\n`)
	if (result.error || result.signal) return 1
	return result.status ?? 1
}

async function runPackageTestFiles(files, label, options = {}) {
	const out = options.output ?? process.stdout
	const errOut = options.errorOutput ?? process.stderr
	if (!files.length) {
		errOut.write(`${label}: No test files to run.\n`)
		return 1
	}
	const { runTestFiles } = await import('./run-unit-shard.mjs')
	try {
		const { ok, summary } = await runTestFiles(files, {
			cwd: options.cwd ?? REPO_ROOT,
			label,
			timeout: options.timeoutMs ?? DEFAULT_PACKAGE_TEST_TIMEOUT_MS,
			concurrency: options.concurrency ?? PACKAGE_TEST_CONCURRENCY,
			output: out,
			Reporter: options.Reporter,
		})
		const c = summary.counts
		out.write(`${label}: ${c.tests} tests, ${c.suites} suites, ${c.passed} passed, ${c.failed} failed, ${c.cancelled} cancelled, ${c.skipped} skipped (${Math.round(summary.duration_ms)} ms)\n`)
		return ok ? 0 : 1
	} catch (err) {
		errOut.write(`${err.message}\n`)
		return 1
	}
}

async function runNativePackageTests(pkg, options = {}) {
	const build = options.runBuildStep ?? runBuildStep
	const runFiles = options.runPackageTestFiles ?? runPackageTestFiles
	const findFiles = options.findNativeTestFiles ?? findNativeTestFiles
	const pnpm = getPnpmCommand()
	const buildSteps = [['--filter', pkg.packageName, 'run', 'build']]
	if ((options.hasCargo ?? commandExists('cargo')) || !(options.hasAddon ?? hasNativeAddon())) {
		buildSteps.push(['--filter', pkg.packageName, 'run', 'build:native:dev'])
	}
	for (const args of buildSteps) {
		if (build(pnpm, args, REPO_ROOT, `${pkg.packageName} ${args.at(-1)}`, NATIVE_PACKAGE_TEST_TIMEOUT_MS) !== 0) return 1
	}
	return runFiles(findFiles(pkg.path), pkg.packageName, { timeoutMs: NATIVE_PACKAGE_TEST_TIMEOUT_MS, ...options })
}

async function main(argv = process.argv.slice(2), options = {}) {
	const findFiles = options.findDistTestFiles ?? findDistTestFiles
	const runFiles = options.runPackageTestFiles ?? runPackageTestFiles
	const runNative = options.runNativePackageTests ?? runNativePackageTests
	let packages = options.packages ?? getLinkablePackages()
	if (argv.length > 0) {
		const wanted = new Set(argv)
		packages = packages.filter((pkg) => wanted.has(pkg.packageName) || wanted.has(pkg.name) || wanted.has(pkg.dir))
		const found = new Set(packages.flatMap((pkg) => [pkg.packageName, pkg.name, pkg.dir]))
		const unknown = argv.filter((name) => !found.has(name))
		if (unknown.length > 0) {
			process.stderr.write(`Unknown package filter: ${unknown.join(', ')}\n`)
			return 1
		}
	}
	const summary = []
	for (const pkg of packages) {
		if (pkg.packageName === '@gsd/native') {
			if (process.env.GSD_SKIP_NATIVE_PACKAGE_TESTS === '1') {
				summary.push({
					pkg: pkg.packageName,
					dir: pkg.dir,
					count: 'skipped by GSD_SKIP_NATIVE_PACKAGE_TESTS',
				})
				continue
			}
			const canRunNative = hasNativeAddon() || commandExists('cargo')
			summary.push({
				pkg: pkg.packageName,
				dir: pkg.dir,
				count: canRunNative ? findNativeTestFiles(pkg.path).length : 'skipped',
			})
			continue
		}

		const files = findFiles(pkg.path)
		summary.push({ pkg: pkg.packageName, dir: pkg.dir, count: files.length })
	}

	process.stderr.write('Workspace package tests:\n')
	for (const row of summary) {
		if (typeof row.count === 'number') {
			process.stderr.write(`  ${row.pkg} (${row.dir}): ${row.count} file${row.count === 1 ? '' : 's'}\n`)
			continue
		}
		process.stderr.write(`  ${row.pkg} (${row.dir}): ${row.count}\n`)
	}

	let failureCount = 0

	for (const pkg of packages) {
		if (pkg.packageName === '@gsd/native') {
			if (process.env.GSD_SKIP_NATIVE_PACKAGE_TESTS === '1') {
				process.stderr.write(`Skipping ${pkg.packageName}: GSD_SKIP_NATIVE_PACKAGE_TESTS=1.\n`)
				continue
			}
			if (!hasNativeAddon() && !commandExists('cargo')) {
				process.stderr.write(
					`Skipping ${pkg.packageName}: no native addon present and \`cargo\` is unavailable in this environment.\n`
				)
				continue
			}
			process.stderr.write(`\nRunning ${pkg.packageName} package tests...\n`)
			if ((await runNative(pkg)) !== 0) {
				failureCount += 1
			}
			continue
		}

		const files = findFiles(pkg.path)
		if (files.length === 0) {
			if (ALLOWED_PACKAGES_WITHOUT_COMPILED_TESTS.has(pkg.packageName)) {
				process.stderr.write(`Skipping ${pkg.packageName}: no compiled test files expected.\n`)
				continue
			}
			process.stderr.write(`${pkg.packageName}: no compiled test files found.\n`)
			failureCount += 1
			continue
		}

		process.stderr.write(`\nRunning ${pkg.packageName} package tests...\n`)
		if ((await runFiles(files, pkg.packageName)) !== 0) {
			failureCount += 1
		}
	}

	return failureCount === 0 ? 0 : 1
}

if (require.main === module) {
	main().then(
		(code) => { process.exitCode = code },
		(err) => { process.stderr.write(`${err?.stack ?? err}\n`); process.exitCode = 1 }
	)
}

module.exports = {
	ALLOWED_PACKAGES_WITHOUT_COMPILED_TESTS,
	findTestFiles,
	selectPackageTestFiles,
	findDistTestFiles,
	findNativeTestFiles,
	runBuildStep,
	runPackageTestFiles,
	runNativePackageTests,
	main,
}
