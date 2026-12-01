/**
 * Rewrites the control flow the React Compiler (1.0) cannot lower, so the
 * components and hooks that contain it compile. See docs/dev/react-compiler.md.
 *
 *   import('x')                  → loadX(), with `const loadX = () => import('x')` at module level
 *   try { … } catch (e) { … }    → attempt / attemptAsync from src/utils/compilerControlFlow.ts
 *   try { … } finally { … }      → withCleanup / withCleanupAsync
 *   try { … } catch { … } finally { … } → both
 *
 * Only `try` statements the compiler rejects are rewritten: one with a `finally`,
 * one without a `catch`, or one whose block holds a `throw` or a value block
 * (`?:`, `&&`, `||`, `??`, `?.`). Each rewrite keeps the meaning of the original:
 * a `return` inside the try block is allowed only when the `try` is the last
 * statement of its function, where returning the attempt's value is the same as
 * falling off the end; `break` and `continue` are never moved into a callback.
 * Anything else is left as it is and listed, for a hand fix.
 *
 * The edits are spliced into the source text, so the rest of the file keeps its
 * formatting.
 *
 * Usage:
 *   node scripts/codemods/compiler-control-flow.mjs <file>…            # rewrite in place
 *   node scripts/codemods/compiler-control-flow.mjs --dry-run <file>…  # list what it would do
 *   node scripts/codemods/compiler-control-flow.mjs --skipped          # every file the compiler skips a function in
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const parser = require('@babel/parser');
const traverse = require('@babel/traverse').default;

const HELPERS_MODULE = '@/utils/compilerControlFlow';

function parse(code, file) {
  return parser.parse(code, {
    sourceType: 'module',
    plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'],
  });
}

/** Statements that leave a try block other than by finishing or throwing. */
function jumpsOf(nodePath) {
  const jumps = { return: false, loop: false, await: false };
  nodePath.traverse({
    Function(inner) { inner.skip(); },
    ReturnStatement() { jumps.return = true; },
    BreakStatement(p) {
      // A break of a loop or switch that sits inside the block stays inside it.
      if (!p.node.label && p.findParent((q) => q === nodePath || q.isLoop() || q.isSwitchStatement()) !== nodePath) return;
      jumps.loop = true;
    },
    ContinueStatement(p) {
      if (!p.node.label && p.findParent((q) => q === nodePath || q.isLoop()) !== nodePath) return;
      jumps.loop = true;
    },
    AwaitExpression() { jumps.await = true; },
    ForOfStatement(p) { if (p.node.await) jumps.await = true; },
  });
  return jumps;
}

/** Whether the compiler rejects this try statement. */
function isRejected(tryPath) {
  if (tryPath.node.finalizer || !tryPath.node.handler) return true;
  let rejected = false;
  tryPath.get('block').traverse({
    Function(inner) { inner.skip(); },
    ThrowStatement() { rejected = true; },
    ConditionalExpression() { rejected = true; },
    LogicalExpression() { rejected = true; },
    OptionalMemberExpression() { rejected = true; },
    OptionalCallExpression() { rejected = true; },
  });
  return rejected;
}

function hasVarDeclaration(blockPath) {
  let found = false;
  blockPath.traverse({
    Function(inner) { inner.skip(); },
    VariableDeclaration(p) { if (p.node.kind === 'var') found = true; },
  });
  return found;
}

/** Template literal spans of the file being rewritten; their lines keep their indentation. */
let templateSpans = [];

function insideTemplate(offset) {
  return templateSpans.some(([start, end]) => offset > start && offset < end);
}

/** Re-indents the lines of `code[start, end)` after the first, leaving lines inside template literals as they are. */
function reindent(code, start, end, transform) {
  let out = '';
  let offset = start;
  const text = code.slice(start, end);
  text.split('\n').forEach((line, index) => {
    out += index === 0 || insideTemplate(offset) ? (index === 0 ? line : `\n${line}`) : `\n${transform(line)}`;
    offset += line.length + 1;
  });
  return out;
}

function indentOf(code, offset) {
  const lineStart = code.lastIndexOf('\n', offset - 1) + 1;
  return /^[ \t]*/.exec(code.slice(lineStart))[0];
}

/** `{ a; b; }` → its inner statements, each line moved from indentation `from` to `to`. */
function innerStatements(code, block, from, to) {
  const firstLine = code.indexOf('\n', block.start) + 1;
  const text = reindent(code, firstLine - 1, block.end - 1, (line) => (
    line.startsWith(from) ? to + line.slice(from.length) : line.trimStart() === '' ? '' : line
  ));
  return text.replace(/^\n/, '').replace(/\s+$/, '');
}

/** A node's source text with every line after the first indented by `by` more. */
function indentNode(code, node, by) {
  return reindent(code, node.start, node.end, (line) => (line === '' ? line : by + line));
}

function uniqueName(tryPath, base) {
  const fn = tryPath.getFunctionParent() ?? tryPath.scope.getProgramParent().path;
  const taken = new Set();
  fn.traverse({ Identifier(p) { taken.add(p.node.name); } });
  let name = base;
  for (let n = 2; taken.has(name) || tryPath.scope.hasBinding(name); n += 1) name = `${base}${n}`;
  return name;
}

/** Whether the statement is the last one of its function's body. */
function isFunctionTail(tryPath) {
  const fn = tryPath.getFunctionParent();
  if (!fn || tryPath.parentPath !== fn.get('body')) return false;
  const body = fn.node.body.body;
  return body[body.length - 1] === tryPath.node;
}

/**
 * The replacement text for one try statement, or a reason it is left alone.
 * `used` collects the helper names the text calls.
 */
function rewriteTry(code, tryPath, used) {
  const { block, handler, finalizer } = tryPath.node;
  if (!Array.isArray(tryPath.container)) return { skip: 'not in a statement list' };
  if (hasVarDeclaration(tryPath.get('block'))) return { skip: '`var` in the try block' };
  if (handler && handler.param && handler.param.type !== 'Identifier') return { skip: 'destructured catch binding' };

  const ind = indentOf(code, tryPath.node.start);
  const unit = indentOf(code, block.body[0]?.start ?? block.start).slice(ind.length) || '  ';
  const blockJumps = jumpsOf(tryPath.get('block'));
  const handlerJumps = handler ? jumpsOf(tryPath.get('handler.body')) : { return: false, loop: false, await: false };
  const finalJumps = finalizer ? jumpsOf(tryPath.get('finalizer')) : { return: false, loop: false, await: false };
  const tail = isFunctionTail(tryPath);

  if (blockJumps.loop) return { skip: '`break`/`continue` in the try block' };
  if (finalJumps.return || finalJumps.loop) return { skip: 'a jump in the finally block' };
  if (blockJumps.return && !tail) return { skip: '`return` in the try block, and the try is not the last statement' };
  if (finalizer && handler && (handlerJumps.return || handlerJumps.loop) && !tail) {
    return { skip: 'a jump in the catch block of a try…catch…finally' };
  }
  if (handler && handlerJumps.loop && finalizer) return { skip: '`break`/`continue` in the catch block' };

  const blockText = code.slice(block.start, block.end);
  const asyncWork = blockJumps.await;
  const paramName = handler?.param?.name ?? null;
  const paramUsed = paramName != null && (tryPath.get('handler').scope.getBinding(paramName)?.referenced ?? false);

  /** The try…catch part at indentation `at`, as statements. */
  const attemptText = (at, returnsValue) => {
    const result = uniqueName(tryPath, 'attempted');
    const call = asyncWork ? 'attemptAsync' : 'attempt';
    used.add(call);
    const work = `${asyncWork ? 'await ' : ''}${call}(${asyncWork ? 'async ' : ''}() => ${indentNode(code, block, at.slice(ind.length))})`;
    const lines = [`const ${result} = ${work};`];
    const errorBinding = paramUsed ? `const ${paramName} = ${result}.error;` : null;
    if (returnsValue) {
      lines.push(`if (${result}.ok) return ${result}.value;`);
      if (errorBinding) lines.push(errorBinding);
      const handlerInner = innerStatements(code, handler.body, ind + unit, at);
      if (handlerInner) lines.push(...handlerInner.split('\n').map((line) => (line.startsWith(at) ? line.slice(at.length) : line.trimStart())));
    } else {
      const handlerText = indentNode(code, handler.body, at.slice(ind.length));
      const opened = errorBinding ? handlerText.replace('{', `{\n${at}${unit}${errorBinding}`) : handlerText;
      lines.push(`if (!${result}.ok) ${opened}`);
    }
    return lines.join(`\n${at}`).replace(/[ \t]+$/gm, '');
  };

  if (!finalizer) {
    return { text: attemptText(ind, blockJumps.return) };
  }

  const asyncCleanup = finalJumps.await;
  const asyncOuter = asyncWork || handlerJumps.await || asyncCleanup;
  const cleanupCall = asyncOuter ? 'withCleanupAsync' : 'withCleanup';
  used.add(cleanupCall);
  const finalText = code.slice(finalizer.start, finalizer.end);
  const cleanup = `${asyncCleanup ? 'async ' : ''}() => ${finalText}`;
  const returns = tail && (blockJumps.return || handlerJumps.return);
  const prefix = `${returns ? 'return ' : ''}${asyncOuter ? 'await ' : ''}`;

  if (!handler) {
    return { text: `${prefix}${cleanupCall}(${asyncWork ? 'async ' : ''}() => ${blockText}, ${cleanup});` };
  }
  const inner = attemptText(ind + unit, blockJumps.return);
  const work = `${asyncOuter ? 'async ' : ''}() => {\n${ind}${unit}${inner}\n${ind}}`;
  return { text: `${prefix}${cleanupCall}(${work}, ${cleanup});` };
}

function loaderName(specifier, taken) {
  const base = specifier.split('/').pop().replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9]+(.)?/g, (_, c) => (c ? c.toUpperCase() : ''));
  let name = `load${base.charAt(0).toUpperCase()}${base.slice(1)}`;
  for (let n = 2; taken.has(name); n += 1) name = `load${base.charAt(0).toUpperCase()}${base.slice(1)}${n}`;
  return name;
}

/** Functions the compiler sees: components and hooks, i.e. top-level functions. */
function isCompiledScope(p) {
  const fn = p.getFunctionParent();
  if (!fn) return false;
  let top = fn;
  while (top.parentPath.getFunctionParent()) top = top.parentPath.getFunctionParent();
  const name = top.node.id?.name
    ?? (top.parentPath.isVariableDeclarator() ? top.parentPath.node.id.name : null)
    ?? (top.parentPath.isCallExpression() && top.parentPath.parentPath.isVariableDeclarator() ? top.parentPath.parentPath.node.id.name : null);
  return typeof name === 'string' && /^(use[A-Z]|[A-Z])/.test(name);
}

function ensureHelperImport(code, ast, names) {
  if (names.size === 0) return code;
  const existing = ast.program.body.find((node) => node.type === 'ImportDeclaration' && node.source.value === HELPERS_MODULE);
  if (existing) {
    const have = new Set(existing.specifiers.map((s) => s.local.name));
    const all = [...new Set([...have, ...names])].sort();
    return `${code.slice(0, existing.start)}import { ${all.join(', ')} } from '${HELPERS_MODULE}';${code.slice(existing.end)}`;
  }
  const imports = ast.program.body.filter((node) => node.type === 'ImportDeclaration');
  const line = `import { ${[...names].sort().join(', ')} } from '${HELPERS_MODULE}';`;
  if (imports.length === 0) return `${line}\n${code}`;
  const last = imports[imports.length - 1];
  return `${code.slice(0, last.end)}\n${line}${code.slice(last.end)}`;
}

function rewriteImports(code, file) {
  const ast = parse(code, file);
  const taken = new Set();
  traverse(ast, { Identifier(p) { taken.add(p.node.name); } });
  const loaders = new Map();
  const edits = [];
  traverse(ast, {
    CallExpression(p) {
      if (p.node.callee.type !== 'Import' || !isCompiledScope(p)) return;
      const arg = p.node.arguments[0];
      if (arg?.type !== 'StringLiteral') return;
      if (!loaders.has(arg.value)) {
        const name = loaderName(arg.value, taken);
        taken.add(name);
        loaders.set(arg.value, name);
      }
      edits.push({ start: p.node.start, end: p.node.end, text: `${loaders.get(arg.value)}()` });
    },
  });
  if (edits.length === 0) return { code, count: 0 };
  let out = code;
  for (const edit of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  const outAst = parse(out, file);
  const imports = outAst.program.body.filter((node) => node.type === 'ImportDeclaration');
  const anchor = imports.length > 0 ? imports[imports.length - 1].end : 0;
  const decls = [...loaders].map(([specifier, name]) => `const ${name} = () => import('${specifier}');`).join('\n');
  out = `${out.slice(0, anchor)}\n\n// Dynamic imports live outside components: the React Compiler cannot lower \`import()\`.\n${decls}${out.slice(anchor)}`;
  return { code: out, count: edits.length };
}

function rewriteTries(code, file, skipped) {
  const used = new Set();
  let count = 0;
  // Innermost first: one pass rewrites the try statements with no rejected try
  // inside them, so every splice works on text the pass has not touched.
  for (let pass = 0; pass < 10; pass += 1) {
    const ast = parse(code, file);
    const edits = [];
    templateSpans = [];
    traverse(ast, { TemplateLiteral(p) { templateSpans.push([p.node.start, p.node.end]); } });
    traverse(ast, {
      TryStatement(p) {
        if (!isCompiledScope(p) || !isRejected(p)) return;
        let nested = false;
        p.traverse({ TryStatement(q) { if (isCompiledScope(q) && isRejected(q) && !skipped.has(q.node.start)) nested = true; } });
        if (nested) return;
        if (skipped.has(p.node.start)) return;
        const result = rewriteTry(code, p, used);
        if (result.skip) {
          skipped.set(p.node.start, `${file}:${p.node.loc.start.line} ${result.skip}`);
          return;
        }
        edits.push({ start: p.node.start, end: p.node.end, text: result.text });
      },
    });
    if (edits.length === 0) break;
    edits.sort((a, b) => b.start - a.start);
    for (const edit of edits) code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
    count += edits.length;
    // Positions moved; remember skips by their text instead of offsets.
    const remembered = [...skipped.values()];
    skipped.clear();
    const fresh = parse(code, file);
    traverse(fresh, {
      TryStatement(p) {
        const hit = remembered.find((entry) => entry.startsWith(`${file}:${p.node.loc.start.line} `));
        if (hit) skipped.set(p.node.start, hit);
      },
    });
  }
  return { code: ensureHelperImport(code, parse(code, file), used), count };
}

function skippedFiles() {
  const out = execFileSync(process.execPath, ['scripts/check-compiler-skips.mjs', '--report'], { encoding: 'utf8' });
  const files = new Set();
  for (const line of out.split('\n')) {
    const match = /^(\S+?):\d+ .* — (.*)$/.exec(line);
    if (match && /Try|try\/catch|Import expressions/.test(match[2])) files.add(match[1]);
  }
  return [...files];
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const files = args.includes('--skipped') ? skippedFiles() : args.filter((arg) => !arg.startsWith('--'));
  let total = 0;
  const leftAlone = [];
  for (const file of files) {
    const original = fs.readFileSync(file, 'utf8');
    const imports = rewriteImports(original, file);
    const skipped = new Map();
    const tries = rewriteTries(imports.code, file, skipped);
    leftAlone.push(...skipped.values());
    const changes = imports.count + tries.count;
    if (changes === 0) continue;
    total += changes;
    console.log(`${path.normalize(file)}: ${imports.count} import(), ${tries.count} try`);
    if (!dryRun) fs.writeFileSync(file, tries.code);
  }
  for (const entry of leftAlone) console.log(`left alone: ${entry}`);
  console.log(`[compiler-control-flow] ${total} rewrites in ${files.length} files${dryRun ? ' (dry run)' : ''}.`);
}

main();
