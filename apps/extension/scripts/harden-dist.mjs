/**
 * Post-build hardening of the shipped extension bundles.
 *
 * The Chrome Web Store rejected 0.8.4 for "remotely hosted code". None of it
 * runs today: extension pages declare `script-src 'self' 'wasm-unsafe-eval'`,
 * which already blocks both `new Function` and importing a remote module. The
 * strings still read as remote-code machinery to a scan, so this pass removes
 * them while leaving every outcome unchanged:
 *
 * - `new Function(` becomes an immediately-invoked thrower. Each call site
 *   already fails with an EvalError under the extension CSP; the rewrite makes
 *   that failure explicit and local.
 * - the loader's `eval(expr)` text — inside the expression evaluator the
 *   extension never constructs — becomes `void 0`.
 * - transformers.js's onnxruntime CDN fallback becomes the bundled `ort-tjs/`
 *   directory. All four local pipelines set `wasmPaths` explicitly, so the
 *   fallback was already dead.
 *
 * `sandbox.js` is exempt: the manifest declares it a sandbox page, the one
 * context where user-supplied plugin code may be compiled.
 *
 * The pass asserts its own result — a surviving pattern fails the build, so a
 * new dependency cannot quietly reintroduce one.
 *
 * Run after `vite build` (see the package's `build` script).
 */
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))

/** The manifest sandbox page, compiled by design; everything else is an extension page. */
const EXEMPT = new Set(['sandbox.js'])

/** Replaces a `new Function(...)` constructor call with a call that always throws. */
const THROWING_CALLEE = '(function(){throw new TypeError("dsh: dynamic code is unavailable in this package")})('

/** Pattern rewrites, in order (the loader's evaluator is rewritten before its `new Function` arg list is touched). */
const REWRITES = [
  { name: 'loader expression evaluator', pattern: /\beval\(expr\)/g, replacement: 'void 0' },
  { name: 'onnxruntime CDN fallback', pattern: /`https:\/\/cdn\.jsdelivr\.net\/npm\/onnxruntime-web@\$\{[^}]*\}\/dist\/`/g, replacement: '`/ort-tjs/`' },
  { name: 'dynamic code construction', pattern: /new\s+Function\s*\(/g, replacement: THROWING_CALLEE },
]

/** Post-rewrite invariants for every published script outside the sandbox page. */
const FORBIDDEN = [
  { name: 'new Function', pattern: /new\s+Function/g },
  { name: 'eval call', pattern: /(?<![\w$.])eval\s*\(/g },
  { name: 'onnxruntime code CDN', pattern: /cdn\.jsdelivr\.net\/npm\/onnxruntime-web@/g },
]

/** Every `.js` / `.mjs` file under the built package. */
async function scripts(dir) {
  const found = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...await scripts(path))
    else if (/\.(?:js|mjs)$/.test(entry.name)) found.push(path)
  }
  return found
}

const files = await scripts(dist)
const changed = []
const counts = new Map(REWRITES.map(rewrite => [rewrite.name, 0]))

for (const file of files) {
  if (EXEMPT.has(relative(dist, file))) continue
  const before = await readFile(file, 'utf8')
  let text = before
  for (const rewrite of REWRITES) {
    const hits = text.match(rewrite.pattern)?.length ?? 0
    if (hits === 0) continue
    counts.set(rewrite.name, (counts.get(rewrite.name) ?? 0) + hits)
    text = text.replace(rewrite.pattern, rewrite.replacement)
  }
  if (text !== before) {
    await writeFile(file, text)
    changed.push(relative(dist, file))
  }
}

const violations = []
for (const file of files) {
  if (EXEMPT.has(relative(dist, file))) continue
  const text = await readFile(file, 'utf8')
  for (const rule of FORBIDDEN) {
    const hits = text.match(rule.pattern)?.length ?? 0
    if (hits > 0) violations.push(`${relative(dist, file)}: ${String(hits)}× ${rule.name}`)
  }
}

const summary = [...counts].map(([name, count]) => `${String(count)}× ${name}`).join(', ')
if (violations.length > 0) {
  console.error(`harden-dist: ${String(violations.length)} surviving pattern(s):\n  ${violations.join('\n  ')}`)
  process.exit(1)
}
if (changed.length === 0) {
  console.error('harden-dist: no rewrite matched — the bundle changed shape; review the rules before shipping')
  process.exit(1)
}
console.log(`harden-dist: ${summary}; ${String(changed.length)} file(s) rewritten, no dynamic-code pattern left outside sandbox.js`)
