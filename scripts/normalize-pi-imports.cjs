#!/usr/bin/env node
/**
 * normalize-pi-imports.cjs — rewrite upstream v0.75.5 imports for GSD tsc (Node16 + @gsd/*).
 */
'use strict'

const { readFileSync, writeFileSync, readdirSync, existsSync } = require('fs')
const { join } = require('path')
const ts = require('typescript')

const ROOT = join(__dirname, '..')
const PACKAGES = ['pi-agent-core', 'pi-ai', 'pi-tui', 'pi-coding-agent', 'pi-schema', 'pi-telemetry', 'pi-mcp', 'pi-codemode']

function walk(dir, fn) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, fn)
    else if (e.name.endsWith('.ts')) fn(p)
  }
}

// Each module name in the code: static, side-effect, dynamic and type imports, exports and module
// declarations. Text in strings and comments is none. Positions are without the quotes.
function moduleNames(content) {
  const source = ts.createSourceFile('pi.ts', content, ts.ScriptTarget.Latest)
  const found = []
  const visit = (node) => {
    let name
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) name = node.moduleSpecifier
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) name = node.arguments[0]
    else if (ts.isImportTypeNode(node)) name = node.argument.literal
    else if (ts.isExternalModuleReference(node)) name = node.expression
    else if (ts.isModuleDeclaration(node)) name = node.name
    while (name && ts.isParenthesizedExpression(name)) name = name.expression
    if (name && ts.isStringLiteralLike(name)) {
      const start = name.getStart(source) + 1
      const end = name.end - 1
      found.push({ name: name.text, start, end, sideEffect: ts.isImportDeclaration(node) && !node.importClause })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function rewriteModuleNames(content, rewrite) {
  let result = ''
  let last = 0
  for (const entry of moduleNames(content).sort((a, b) => a.start - b.start)) {
    const next = rewrite(entry.name, entry)
    if (next === entry.name) continue
    result += content.slice(last, entry.start) + next.replace(/[\\'"`]/g, '\\$&')
    last = entry.end
  }
  return result + content.slice(last)
}

// GSD's package names, also in comments and messages.
function renamePackages(content) {
  let c = content
  c = c.replaceAll('@earendil-works/pi-agent-core', '@gsd/pi-agent-core')
  c = c.replaceAll('@earendil-works/pi-ai', '@gsd/pi-ai')
  c = c.replaceAll('@earendil-works/pi-tui', '@gsd/pi-tui')
  c = c.replaceAll('@earendil-works/pi-coding-agent', '@gsd/pi-coding-agent')
  c = c.replaceAll('@earendil-works/pi-schema', '@gsd/pi-schema')
  c = c.replaceAll('@earendil-works/pi-telemetry', '@gsd/pi-telemetry')
  c = c.replaceAll('@earendil-works/pi-mcp', '@gsd/pi-mcp')
  c = c.replaceAll('@earendil-works/pi-codemode', '@gsd/pi-codemode')
  c = c.replaceAll('@mariozechner/pi-agent-core', '@gsd/pi-agent-core')
  c = c.replaceAll('@mariozechner/pi-ai', '@gsd/pi-ai')
  c = c.replaceAll('@mariozechner/pi-tui', '@gsd/pi-tui')
  c = c.replaceAll('@mariozechner/pi-coding-agent', '@gsd/pi-coding-agent')
  c = c.replaceAll('@mariozechner/pi-schema', '@gsd/pi-schema')
  c = c.replaceAll('@mariozechner/pi-telemetry', '@gsd/pi-telemetry')
  c = c.replaceAll('@mariozechner/pi-mcp', '@gsd/pi-mcp')
  c = c.replaceAll('@mariozechner/pi-codemode', '@gsd/pi-codemode')
  return c
}

// For src/: change module names only.
function normalizeSource(content) {
  return rewriteModuleNames(renamePackages(content), (name, { sideEffect }) => {
    // Upstream v0.75.5 uses the unscoped `typebox` package; keep as-is.
    if (name === 'jiti/static') return '@mariozechner/jiti'
    // Node16: relative imports use .js, not .ts. The engine keeps .ts in side-effect imports, which tsc rewrites.
    if (sideEffect || !/^\.{1,2}\//.test(name)) return name
    return name.replace(/\.ts$/, '.js')
  })
}

// For test/: the engine's tests also have the .js form in the source text that they write to files.
function normalizeTest(content) {
  let c = renamePackages(content)
  c = c.replace(/from "jiti\/static"/g, 'from "@mariozechner/jiti"')
  c = c.replace(/from 'jiti\/static'/g, "from '@mariozechner/jiti'")
  c = c.replace(/from "(\.{1,2}\/[^"]+)\.ts"/g, 'from "$1.js"')
  c = c.replace(/from '(\.{1,2}\/[^']+)\.ts'/g, "from '$1.js'")
  c = c.replace(/import\("(\.{1,2}\/[^"]+)\.ts"\)/g, 'import("$1.js")')
  c = c.replace(/declare module "(\.{1,2}\/[^"]+)\.ts"/g, 'declare module "$1.js"')
  return c
}

function main() {
  let changed = 0
  for (const pkg of PACKAGES) {
    for (const sub of ['src', 'test']) {
      const src = join(ROOT, 'packages', pkg, sub)
      if (!existsSync(src)) continue
      walk(src, (file) => {
        const orig = readFileSync(file, 'utf8')
        const next = sub === 'src' ? normalizeSource(orig) : normalizeTest(orig)
        if (next !== orig) {
          writeFileSync(file, next)
          changed++
        }
      })
    }
  }

  process.stderr.write(`normalize-pi-imports: updated ${changed} files\n`)
}

module.exports = { moduleNames, normalizeSource, normalizeTest, rewriteModuleNames }

if (require.main === module) main()
