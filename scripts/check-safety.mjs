import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const stagedOnly = process.argv.includes('--staged');
const errors = [];

function walkTsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      results.push(path.relative(root, full).replaceAll(path.sep, '/'));
    }
  }
  return results;
}

function getStagedTsFiles() {
  const out = execFileSync(
    'git',
    ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACM'],
    { encoding: 'utf8' }
  );
  return out
    .split('\0')
    .filter((file) => file.endsWith('.ts') && (file.startsWith('src/') || file.startsWith('tests/')));
}

function readTargetFile(relPath) {
  if (stagedOnly) {
    return execFileSync('git', ['show', `:${relPath}`], { encoding: 'utf8' });
  }
  return readFileSync(path.join(root, relPath), 'utf8');
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

const files = stagedOnly
  ? getStagedTsFiles()
  : [...walkTsFiles(path.join(root, 'src')), ...walkTsFiles(path.join(root, 'tests'))];

for (const relPath of files) {
  const raw = readTargetFile(relPath);
  const code = stripComments(raw);

  if (relPath.startsWith('src/')) {
    if (relPath === 'src/runner.ts') {
      if (/\b(execSync|execFileSync|spawn|spawnSync|fork)\b/.test(code)) {
        errors.push(`Safety check failed: ${relPath} references forbidden child_process API (execSync/execFileSync/spawn/fork).`);
      }
      if (/import\s*\{[^}]*\bexec\b[^}]*\}\s*from\s*['"](node:)?child_process['"]/s.test(code)) {
        errors.push(`Safety check failed: ${relPath} imports child_process.exec.`);
      }
      if (/import\s+(\*\s+as\s+)?\w+\s+from\s*['"](node:)?child_process['"]/s.test(code)) {
        errors.push(`Safety check failed: ${relPath} uses default/namespace import of child_process; import execFile explicitly.`);
      }
      if (/\bshell\s*:/.test(code)) {
        errors.push(`Safety check failed: ${relPath} sets 'shell:' option on execFile.`);
      }
    } else {
      if (/['"](node:)?child_process['"]/.test(code)) {
        errors.push(`Safety check failed: ${relPath} references child_process outside src/runner.ts.`);
      }
    }
  } else if (relPath.startsWith('tests/')) {
    if (/['"](node:)?child_process['"]/.test(code)) {
      errors.push(`Safety check failed: ${relPath} references child_process. Automated tests must use injected fixtures only.`);
    }
  }
}

if (errors.length > 0) {
  for (const err of errors) {
    console.error(`BLOCKED: ${err}`);
  }
  process.exit(1);
}

if (!stagedOnly) {
  console.log('Safety checks passed: child_process isolated to execFile-only src/runner.ts; zero child_process in tests.');
}
