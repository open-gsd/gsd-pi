// gsd-pi + scripts/run-package-tests.cjs — run `node --test` across every linkable workspace package
'use strict'

const { spawnSync } = require('child_process')
const { existsSync, readdirSync } = require('fs')
const { join, relative } = require('path')
const { getLinkablePackages, REPO_ROOT } = require('./lib/workspace-manifest.cjs')

const DEFAULT_PACKAGE_TEST_TIMEOUT_MS = parsePositiveInt(process.env.PACKAGE_TEST_TIMEOUT_MS, 180_000)
const NATIVE_PACKAGE_TEST_TIMEOUT_MS = parsePositiveInt(process.env.NATIVE_PACKAGE_TEST_TIMEOUT_MS, 600_000)
const PACKAGE_TEST_CONCURRENCY = parsePositiveInt(process.env.PACKAGE_TEST_CONCURRENCY, 0) || true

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

function hasCompleteTestSummary(output) {
	if (!output) return false
	const text = output.replace(/\r\n/g, '\n')
	if (/(✖ failing tests:|^not ok\b|^[ℹ#] fail\s+[1-9]\d*|^[ℹ#] cancelled\s+[1-9]\d*)/m.test(text)) return false
	const read = (key) => {
		const m = [...text.matchAll(new RegExp(`^[ℹ#] ${key}\\s+(\\d+(?:\\.\\d+)?)$`, 'gm'))]
		return m.length ? Number(m.at(-1)[1]) : null
	}
	const [tests, pass, fail, cancelled, duration] = ['tests', 'pass', 'fail', 'cancelled', 'duration_ms'].map(read)
	return tests > 0 && pass !== null && pass <= tests && fail === 0 && cancelled === 0 && duration !== null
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

function runPackageScript(command, args, cwd = REPO_ROOT, label = command, timeoutMs = DEFAULT_PACKAGE_TEST_TIMEOUT_MS, io = process) {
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
	if ((result.status ?? 1) !== 0) return result.status ?? 1
	if (!hasCompleteTestSummary(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)) {
		io.stderr.write(`${label}: Missing or incomplete test summary.\n`)
		return 1
	}
	return 0
}

async function main(argv = process.argv.slice(2)) {
	let packages = getLinkablePackages()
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
				count: canRunNative ? 'package-script' : 'skipped',
			})
			continue
		}

		const files = findDistTestFiles(pkg.path)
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
			process.stderr.write(`\nRunning ${pkg.packageName} package tests via workspace script...\n`)
			if (
				runPackageScript(
					getPnpmCommand(),
					['--filter', pkg.packageName, 'run', 'test'],
					REPO_ROOT,
					pkg.packageName,
					NATIVE_PACKAGE_TEST_TIMEOUT_MS
				) !== 0
			) {
				failureCount += 1
			}
			continue
		}

		const files = findDistTestFiles(pkg.path)
		if (files.length === 0) {
			process.stderr.write(`Skipping ${pkg.packageName}: no compiled test files found.\n`)
			continue
		}

		process.stderr.write(`\nRunning ${pkg.packageName} package tests...\n`)
		if ((await runPackageTestFiles(files, pkg.packageName)) !== 0) {
			failureCount += 1
		}
	}

	return failureCount === 0 ? 0 : 1
}

if (require.main === module) {
	main().then(
		(code) => {
			process.exitCode = code
		},
		(err) => {
			process.stderr.write(`${err?.stack ?? err}\n`)
			process.exitCode = 1
		}
	)
}

module.exports = {
	findTestFiles,
	selectPackageTestFiles,
	findDistTestFiles,
	hasCompleteTestSummary,
	runPackageTestFiles,
	runPackageScript,
	main,
}
