/** Defense-in-depth output gate; never a sandbox or proof against encoded exfiltration. */
import { execFileSync } from 'node:child_process';
import { accessSync, constants as fsConstants, lstatSync, realpathSync, statSync } from 'node:fs';
import { devNull } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_SECRETS = 64;
const MAX_SECRET_LENGTH = 8192;
const GIT_TIMEOUT_MS = 30_000;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const nativeApply = Reflect.apply;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayByteLengthGet = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength').get;
const uint8ArrayIncludes = Uint8Array.prototype.includes;
const SAFE_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'PATHEXT',
];
// Also refuses package manifests and npm/git config, which change what CI installs or how files are interpreted.
const protectedPath = /(?:^|\/)(?:\.github|\.git|\.husky|\.env[^/]*)(?:\/|$)|\.(?:pem|key|p12|pfx|jks)$|(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|\.npmrc|\.yarnrc(?:\.ya?ml)?|\.gitattributes|\.gitmodules|\.gitconfig|Cargo\.lock)$|^scripts\/agent(?:\/|$)/i;
const credentials = [
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/,
  /-----BEGIN (?:[A-Z0-9]{1,32} ){0,8}PRIVATE KEY(?: BLOCK)?-----/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
];
const refuse = () => { throw new Error('AGENT_OUTPUT_REFUSED'); };

function buildSafeGitEnv() {
  const env = Object.create(null);
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === 'string' && value.length > 0 && !value.includes('\0')) {
      env[key] = value;
    }
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = devNull;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_NO_REPLACE_OBJECTS = '1';
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_ALLOW_PROTOCOL = '';
  env.GIT_SSH_COMMAND = 'false';
  env.GIT_ASKPASS = '';
  env.SSH_ASKPASS = '';
  env.GIT_OPTIONAL_LOCKS = '0';
  return env;
}

function isStrictAbsolutePath(entry) {
  if (process.platform === 'win32') return /^[A-Za-z]:[\\/]/.test(entry);
  return isAbsolute(entry);
}

function hasUnsafeWritableComponent(resolvedPath) {
  if (process.platform === 'win32') return false;
  let current = resolvedPath;
  for (;;) {
    const st = lstatSync(current);
    if ((st.mode & 0o002) !== 0) return true;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function resolveSafeGit(env) {
  const rawPath = typeof env.PATH === 'string' ? env.PATH : '';
  const dirs = rawPath.split(delimiter).filter(entry => entry.length > 0 && !entry.includes('\0') && isStrictAbsolutePath(entry));
  const suffixes = process.platform === 'win32'
    ? ['', ...(typeof env.PATHEXT === 'string' ? env.PATHEXT : '.EXE;.CMD;.BAT').split(';').filter(Boolean)]
    : [''];
  for (const dir of dirs) {
    let realDir;
    try {
      const dirStat = statSync(dir);
      if (!dirStat.isDirectory()) continue;
      realDir = realpathSync(dir);
      if (hasUnsafeWritableComponent(realDir)) continue;
    } catch {
      continue;
    }
    for (const suffix of suffixes) {
      const candidate = join(realDir, `git${suffix}`);
      try {
        const st = statSync(candidate);
        if (!st.isFile()) continue;
        const resolved = realpathSync(candidate);
        if (process.platform !== 'win32') {
          accessSync(resolved, fsConstants.X_OK);
          if (hasUnsafeWritableComponent(resolved)) continue;
        }
        return resolved;
      } catch {
        continue;
      }
    }
  }
  refuse();
}

function git(cwd, args) {
  const env = buildSafeGitEnv();
  const gitBin = resolveSafeGit(env);
  try {
    return execFileSync(gitBin, [
      '--no-pager',
      '--no-replace-objects',
      '--no-optional-locks',
      '-c', 'core.fsmonitor=false',
      '-c', `core.hooksPath=${devNull}`,
      '-c', `core.attributesFile=${devNull}`,
      '-c', 'core.sshCommand=false',
      '-c', 'core.useReplaceRefs=false',
      '-c', 'protocol.allow=never',
      '-c', 'color.ui=never',
      '-c', 'color.diff=never',
      '-c', 'diff.external=',
      '-c', 'core.quotePath=false',
      '-c', 'diff.mnemonicPrefix=false',
      '-c', 'diff.noprefix=false',
      '-c', 'diff.srcPrefix=a/',
      '-c', 'diff.dstPrefix=b/',
      '-c', 'diff.context=3',
      '-c', 'diff.interHunkContext=0',
      '-c', 'diff.ignoreSubmodules=none',
      '-c', 'diff.submodule=short',
      '-c', 'diff.suppressBlankEmpty=false',
      '-c', 'diff.relative=false',
      '-c', 'diff.algorithm=myers',
      '-c', 'diff.autoRefreshIndex=false',
      '-c', 'core.autocrlf=false',
      '-c', 'core.safecrlf=false',
      '-c', 'diff.renames=false',
      '-c', 'diff.copies=false',
      ...args,
    ], {
      cwd,
      maxBuffer: MAX_BYTES + 4096,
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
  } catch {
    refuse();
  }
}

function parseKnownSecrets(knownSecrets) {
  if (!Array.isArray(knownSecrets) || types.isProxy(knownSecrets) || knownSecrets.length > MAX_SECRETS) {
    refuse();
  }
  const validated = [];
  for (let i = 0; i < knownSecrets.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(knownSecrets, String(i));
    if (!desc || !Object.hasOwn(desc, 'value')) refuse();
    const secret = desc.value;
    if (typeof secret !== 'string' || secret.length < 8 || secret.length > MAX_SECRET_LENGTH || !secret.isWellFormed()) refuse();
    validated.push(secret);
  }
  return validated;
}

export function checkBytes(bytes, knownSecrets = []) {
  const secrets = parseKnownSecrets(knownSecrets);
  if (!Buffer.isBuffer(bytes) || !types.isUint8Array(bytes) || types.isProxy(bytes)) refuse();
  let byteLength, hasNul;
  try {
    byteLength = nativeApply(typedArrayByteLengthGet, bytes, []);
    hasNul = nativeApply(uint8ArrayIncludes, bytes, [0]);
  } catch {
    refuse();
  }
  if (byteLength > MAX_BYTES || hasNul) refuse();
  let text;
  try {
    text = UTF8_DECODER.decode(bytes);
  } catch {
    refuse();
  }
  if (credentials.some(pattern => pattern.test(text))) refuse();
  if (secrets.length > 0) {
    const textLower = text.toLowerCase();
    for (const secret of secrets) {
      const secretBuf = Buffer.from(secret, 'utf8');
      const b64Unpadded = secretBuf.toString('base64').replace(/=+$/, '');
      const b64Url = secretBuf.toString('base64url');
      const exactForms = [secret, b64Unpadded, b64Url];
      if (exactForms.some(value => value.length > 0 && text.includes(value))) refuse();
      const lowerForms = [secretBuf.toString('hex'), encodeURIComponent(secret).toLowerCase()];
      if (lowerForms.some(value => value.length > 0 && textLower.includes(value))) refuse();
    }
  }
}

function validateStagedPath(path) {
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.length > 4096 ||
    /[\x00-\x1f\x7f-\x9f]/.test(path) ||
    /\p{Cf}/u.test(path) ||
    path.includes('\\') ||
    path.startsWith('/') ||
    path.endsWith('/') ||
    protectedPath.test(path)
  ) {
    refuse();
  }
  const segments = path.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..' || /[. ]$/.test(seg)) refuse();
  }
}

function isRegularFileMode(mode) {
  return mode === '100644' || mode === '100755';
}

function assertNoPromisorConfig(realCwd) {
  // Runs before any object-accessing git command so even Git < 2.45 (e.g. Ubuntu 24.04 Git 2.43.0,
  // which ignores GIT_NO_LAZY_FETCH and lacks --no-lazy-fetch) never spawns a lazy-fetch child.
  const configRaw = git(realCwd, ['config', '--list', '--null', '--includes']);
  if (configRaw.length > 0 && configRaw[configRaw.length - 1] !== 0) refuse();
  let start = 0;
  while (start < configRaw.length) {
    const end = configRaw.indexOf(0, start);
    if (end === -1) refuse();
    let keyEnd = configRaw.indexOf(0x0a, start);
    if (keyEnd === -1 || keyEnd > end) keyEnd = end;
    const key = configRaw.subarray(start, keyEnd).toString('utf8').toLowerCase();
    if (
      key === 'extensions.partialclone' ||
      (key.startsWith('remote.') && (key.endsWith('.promisor') || key.endsWith('.partialclonefilter')))
    ) {
      refuse();
    }
    start = end + 1;
  }
}

/** Inspect index objects, not working-tree files; never follow output symlinks. */
export function checkIndex(cwd, knownSecrets = []) {
  const secrets = parseKnownSecrets(knownSecrets);
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.includes('\0')) refuse();
  let realCwd;
  try {
    if (!statSync(cwd).isDirectory()) refuse();
    realCwd = realpathSync(cwd);
  } catch {
    refuse();
  }
  const isBare = git(realCwd, ['rev-parse', '--is-bare-repository']).toString('utf8').trim();
  if (isBare !== 'false') refuse();
  let repoTop;
  try {
    const rawTop = UTF8_DECODER.decode(git(realCwd, ['rev-parse', '--show-toplevel'])).trim();
    if (!rawTop) refuse();
    repoTop = realpathSync(rawTop);
  } catch {
    refuse();
  }
  if (repoTop !== realCwd) refuse();
  assertNoPromisorConfig(realCwd);

  const commonDiffFlags = [
    '--cached',
    '--no-renames',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-relative',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--ignore-submodules=none',
    '--submodule=short',
    `-O${devNull}`,
  ];
  const rawDiffBuf = git(realCwd, ['diff', ...commonDiffFlags, '--raw', '--no-abbrev', '-z']);
  let rawDiffText;
  try {
    rawDiffText = UTF8_DECODER.decode(rawDiffBuf);
  } catch {
    refuse();
  }
  let total = 0, count = 0;
  if (rawDiffText.length > 0) {
    if (!rawDiffText.endsWith('\0')) refuse();
    const entries = rawDiffText.slice(0, -1).split('\0');
    if (entries.length % 2 !== 0) refuse();
    for (let i = 0; i < entries.length; i += 2) {
      const metadata = entries[i], path = entries[i + 1];
      const match = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([AMD])$/.exec(metadata);
      if (!match) refuse();
      validateStagedPath(path);
      // Scan the raw unescaped path directly so Git's C-escaping of `"` cannot mask secrets in filenames.
      checkBytes(Buffer.from(path, 'utf8'), secrets);
      const oldMode = match[1], newMode = match[2], status = match[5];
      if (status === 'D') {
        if (!isRegularFileMode(oldMode) || newMode !== '000000') refuse();
        count++;
        continue;
      }
      if (status === 'A') {
        if (oldMode !== '000000' || !isRegularFileMode(newMode)) refuse();
      } else {
        if (!isRegularFileMode(oldMode) || !isRegularFileMode(newMode)) refuse();
      }
      const bytes = git(realCwd, ['cat-file', 'blob', match[4]]);
      total += bytes.length;
      if (total > MAX_BYTES) refuse();
      checkBytes(bytes, secrets);
      count++;
    }
  }
  // Scan deleted/context lines too: the patch itself is an output channel.
  // Use --text so .git/info/attributes binary/-diff cannot conceal secrets in zlib+base85 GIT binary patches.
  const patch = git(realCwd, ['diff', ...commonDiffFlags, '--text', '-U3']);
  checkBytes(patch, secrets);
  return { files: count, bytes: total };
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  try {
    if (process.argv.length !== 3) refuse();
    const secrets = Object.hasOwn(process.env, 'AGENT_OUTPUT_SECRET') ? [process.env.AGENT_OUTPUT_SECRET] : [];
    checkIndex(process.argv[2], secrets);
    process.stdout.write('Agent output check passed.\n');
  } catch {
    // Neither file names, patch content, git diagnostics nor secret values reach logs.
    process.stderr.write('AGENT_OUTPUT_REFUSED\n');
    process.exitCode = 1;
  }
}
