/** Development-only receipt admission. No network, private keys, command runner or release authority. */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  accessSync, closeSync, constants as fsConstants, fstatSync, lstatSync,
  openSync, readFileSync, readSync, realpathSync, statSync,
} from 'node:fs';
import { devNull } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { types } from 'node:util';

const schema = JSON.parse(readFileSync(new URL('./schema.json', import.meta.url), 'utf8'));
export const MAX_RECEIPT_BYTES = 262144;
export const MAX_LOG_BYTES = 8192;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_SOURCE_BYTES = 64 * 1024 * 1024;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const nativeApply = Reflect.apply;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayByteLengthGet = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength').get;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SAFE_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'PATHEXT',
];
const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = code => { throw new Error(code); };
const schemaError = () => fail('EVIDENCE_SCHEMA');
const plain = value => value !== null && typeof value === 'object' && !types.isProxy(value)
  && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

function ownDataDescriptor(object, key, onFail = schemaError) {
  const desc = Object.getOwnPropertyDescriptor(object, key);
  if (!desc || !Object.hasOwn(desc, 'value')) return onFail();
  return desc.value;
}

function stripTrailingNewline(text) {
  return text.replace(/\r?\n$/, '');
}

function canonicalizeValue(value, depth) {
  if (depth > 16) return schemaError();
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') {
    if (!value.isWellFormed()) return schemaError();
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0)) return String(value);
  if (typeof value !== 'object' || types.isProxy(value)) return schemaError();
  if (Array.isArray(value)) {
    const parts = [];
    for (let i = 0; i < value.length; i++) {
      const item = ownDataDescriptor(value, String(i));
      parts.push(canonicalizeValue(item, depth + 1));
    }
    return '[' + parts.join(',') + ']';
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return schemaError();
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const key of keys) {
    if (!key.isWellFormed()) return schemaError();
    const item = ownDataDescriptor(value, key);
    parts.push(JSON.stringify(key) + ':' + canonicalizeValue(item, depth + 1));
  }
  return '{' + parts.join(',') + '}';
}

/** This wire profile is deliberately narrower than general JSON: sorted keys, UTF-8, no whitespace. */
export function canonicalize(value) {
  return canonicalizeValue(value, 0);
}

export function parseCanonical(input) {
  try {
    let text;
    if (typeof input === 'string') {
      if (!input.isWellFormed() || Buffer.byteLength(input, 'utf8') > MAX_RECEIPT_BYTES) return schemaError();
      text = input;
    } else if (!types.isProxy(input) && Buffer.isBuffer(input) && types.isUint8Array(input)) {
      const byteLength = nativeApply(typedArrayByteLengthGet, input, []);
      if (byteLength > MAX_RECEIPT_BYTES) return schemaError();
      text = UTF8_DECODER.decode(input);
    } else {
      return schemaError();
    }
    const value = JSON.parse(text);
    if (canonicalizeValue(value, 0) !== text) return schemaError();
    return value;
  } catch { return schemaError(); }
}

// This intentionally small validator consumes the checked-in schema, never a caller-supplied schema.
// Reject unsupported keywords so a schema change cannot silently weaken local validation.
const keywords = new Set(['$schema', '$id', 'title', '$defs', '$ref', 'type', 'const', 'enum', 'anyOf',
  'additionalProperties', 'required', 'properties', 'minLength', 'maxLength', 'pattern',
  'minimum', 'maximum', 'minItems', 'maxItems', 'items']);
function shape(value, rule, depth = 0) {
  if (depth > 32) return schemaError();
  if (Object.keys(rule).some(key => !keywords.has(key))) return schemaError();
  if (rule.$ref) {
    if (Object.keys(rule).length !== 1) return schemaError();
    const name = rule.$ref.match(/^#\/\$defs\/([A-Za-z0-9]+)$/)?.[1];
    if (!name || !Object.hasOwn(schema.$defs, name)) return schemaError();
    return shape(value, schema.$defs[name], depth + 1);
  }
  if (rule.anyOf) {
    if (Object.keys(rule).length !== 1) return schemaError();
    return rule.anyOf.some(option => shape(value, option, depth + 1));
  }
  if (Object.hasOwn(rule, 'const') && value !== rule.const) return false;
  if (rule.enum && !rule.enum.includes(value)) return false;
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isSafeInteger(value) ? 'integer' : typeof value;
  if (rule.type && ![rule.type].flat().includes(type)) return false;
  if (typeof value === 'string') {
    const length = [...value].length;
    if (length < (rule.minLength ?? 0) || length > (rule.maxLength ?? Infinity)) return false;
    if (rule.pattern && !new RegExp(rule.pattern, 'u').test(value)) return false;
    // Lone surrogate values cannot have an unambiguous UTF-8 representation.
    if (!value.isWellFormed()) return false;
  }
  if (type === 'integer' && (value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity))) return false;
  if (type === 'array') return value.length >= (rule.minItems ?? 0) && value.length <= (rule.maxItems ?? Infinity)
    && value.every(item => shape(item, rule.items, depth + 1));
  if (type === 'object') {
    if (!plain(value) || rule.additionalProperties !== false) return false;
    if ((rule.required ?? []).some(key => !Object.hasOwn(value, key))) return false;
    return Object.keys(value).every(key => Object.hasOwn(rule.properties, key) && shape(value[key], rule.properties[key], depth + 1));
  }
  return true;
}

const secretName = '(?:password|passwd|secret|client[-_]?secret|api[-_]?key|access[-_]?token|refresh[-_]?token|token|private[-_]?key|mnemonic|seed|authorization|cookie|credentials?|x[-_]amz[-_](?:signature|credential)|signature|sig)';
const secretSuffix = '(?:[-_.](?:key|keys|access[-_]?key|id|value|val|hex|pem|phrase|b64|base64|hash|token|secret|pass|password)){0,3}';
const secretPatterns = [
  /-----BEGIN (?:[A-Z0-9]{1,32} ){0,8}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]{1,32} ){0,8}PRIVATE KEY(?: BLOCK)?-----|$)/gu,
  /https?:\/\/[^\s/@:]+:[^\s/@]+@[^\s]+/giu,
  /(?<![A-Za-z0-9])authorization[ \t]*:[ \t]*(?!\[REDACTED\][ \t]*(?:$|[\r\n]|["'](?=$|[\s,;&}\])])))[^\s\r\n][^\r\n]*/giu,
  /(?<![A-Za-z0-9])(?:set-)?cookie[ \t]*:[ \t]*(?!\[REDACTED\][ \t]*(?:$|[\r\n]|["'](?=$|[\s,;&}\])])))[^\s\r\n][^\r\n]*/giu,
  /\bbearer[ \t]+(?!\[REDACTED\](?:$|[\s,;&"']))(?!of\b|to\b|is\b)[A-Za-z0-9+/_=.-]+/giu,
  new RegExp(
    String.raw`(?:["'](?:[A-Za-z0-9_.-]{0,64}[-_.])?|(?<![A-Za-z0-9]))${secretName}${secretSuffix}["']?[ \t]*[:=][ \t]*(?!\[REDACTED\](?:$|[\s,;&]|["'](?=$|[\s,;&}\])]))|(?:"\[REDACTED\]"|'\[REDACTED\]')(?=$|[\s,;&}\])]))(?:"(?:\\.|[^"\\\r\n])*(?:"[^\s,;&}\])]*|\\?(?=\r|\n|$))|'(?:\\.|[^'\\\r\n])*(?:'[^\s,;&}\])]*|\\?(?=\r|\n|$))|[^\s,;&]+)`,
    'giu',
  ),
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,})\b/gu,
];
const contextualSecretNameRe = new RegExp(`(?:^|[-_.])${secretName}(?:$|[-_.])`, 'iu');
const exactBareSecretRe = new RegExp(`^${secretName}$`, 'iu');
const cliOptionFlagRe = /^--?[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function checkSecrets(secrets) {
  if (types.isProxy(secrets) || !Array.isArray(secrets) || secrets.length > 256) {
    fail('EVIDENCE_SECRET_CONFIGURATION');
  }
  const validated = [];
  for (let i = 0; i < secrets.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(secrets, String(i));
    if (!desc || !Object.hasOwn(desc, 'value')) fail('EVIDENCE_SECRET_CONFIGURATION');
    const secret = desc.value;
    if (typeof secret !== 'string' || !secret.length || secret.length > 4096 || !secret.isWellFormed()) {
      fail('EVIDENCE_SECRET_CONFIGURATION');
    }
    validated.push(secret);
  }
  return validated;
}
function redactLiterals(text, secrets) {
  let output = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) output = output.split(secret).join('[REDACTED]');
  return output;
}
function redact(text, secrets) {
  let output = redactLiterals(text, secrets);
  for (const pattern of secretPatterns) output = output.replace(pattern, '[REDACTED]');
  return output;
}
function assertNoSecrets(value, secrets) {
  if (typeof value === 'string' && redact(value, secrets) !== value) fail('EVIDENCE_SECRET');
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) { assertNoSecrets(key, secrets); assertNoSecrets(item, secrets); }
  }
}
function assertNoContextualSecrets(receipt, secrets) {
  const isSensitiveName = name => contextualSecretNameRe.test(name.replace(/^--?/, ''));
  for (const setting of receipt.buildConfiguration) {
    if (isSensitiveName(setting.name) && setting.value !== '[REDACTED]') fail('EVIDENCE_SECRET');
  }
  for (const command of receipt.commands) {
    for (let i = 0; i < command.argv.length; i++) {
      const arg = command.argv[i];
      const eq = arg.indexOf('=');
      if (eq > 0) {
        const lhs = arg.slice(0, eq);
        const rhs = arg.slice(eq + 1);
        if (!lhs.includes('/') && isSensitiveName(lhs)
          && rhs !== '[REDACTED]' && rhs !== '"[REDACTED]"' && rhs !== "'[REDACTED]'") {
          fail('EVIDENCE_SECRET');
        }
      } else if (i + 1 < command.argv.length
        && ((cliOptionFlagRe.test(arg) && isSensitiveName(arg)) || exactBareSecretRe.test(arg))
        && command.argv[i + 1] !== '[REDACTED]') {
        fail('EVIDENCE_SECRET');
      }
    }
    // Known literals can span argv entries with or without whitespace; do not hide them by checking strings separately.
    assertNoSecrets(command.argv.join(' '), secrets);
    if (secrets.length > 0) {
      const compact = command.argv.join('');
      if (redactLiterals(compact, secrets) !== compact) fail('EVIDENCE_SECRET');
    }
  }
}

/** Hash only retained, redacted bytes. Never publish a digest of the pre-redaction secret-bearing log. */
export function makeLog(commandIndex, text, options = undefined) {
  let rawSecrets = [];
  if (options !== undefined) {
    if (!plain(options)) fail('EVIDENCE_SECRET_CONFIGURATION');
    if (Object.hasOwn(options, 'secrets')) {
      const val = ownDataDescriptor(options, 'secrets', () => fail('EVIDENCE_SECRET_CONFIGURATION'));
      rawSecrets = val === undefined ? [] : val;
    }
  }
  const secrets = checkSecrets(rawSecrets);
  if (!Number.isSafeInteger(commandIndex) || commandIndex < 0 || commandIndex > 63
    || typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 1024 * 1024 || !text.isWellFormed()) return schemaError();
  const sanitized = redact(text, secrets);
  let bytes = 0, retained = '';
  for (const character of sanitized) {
    const length = Buffer.byteLength(character, 'utf8');
    if (bytes + length > MAX_LOG_BYTES) break;
    retained += character; bytes += length;
  }
  return { commandIndex, text: retained, sha256: sha256(retained), redacted: sanitized !== text,
    truncated: retained.length !== sanitized.length };
}

function safePath(path, allowRoot = false) {
  if (allowRoot && path === '.') return true;
  return !path.split('/').some(part => part === '.' || part === '..' || part.toLowerCase() === '.git' || part.endsWith('.'));
}
const unique = values => new Set(values).size === values.length;
function semantics(receipt) {
  if (!Number.isFinite(Date.parse(receipt.createdAt)) || new Date(receipt.createdAt).toISOString() !== receipt.createdAt) return schemaError();
  let url;
  try { url = new URL(receipt.repository); } catch { return schemaError(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.href !== receipt.repository) return schemaError();
  for (const field of ['sources', 'fixtures']) {
    if (!unique(receipt[field].map(item => item.path)) || receipt[field].some(item => !safePath(item.path))) return schemaError();
  }
  for (const field of ['tools', 'buildConfiguration']) if (!unique(receipt[field].map(item => item.name))) return schemaError();
  if (receipt.fixtures.some(f => !receipt.sources.some(s => f.path === s.path && f.sha256 === s.sha256))) return schemaError();
  if (receipt.commands.some(c => !safePath(c.cwd, true))) return schemaError();
  if (!unique(receipt.logs.map(log => log.commandIndex)) || receipt.logs.length !== receipt.commands.length) return schemaError();
  if (receipt.logs.some(log => log.commandIndex >= receipt.commands.length || Buffer.byteLength(log.text, 'utf8') > MAX_LOG_BYTES || sha256(log.text) !== log.sha256)) return schemaError();
  if (receipt.result === 'PASS') {
    const clean = receipt.commands.every(c => c.execution === 'EXECUTED' && c.exitCode === 0 && c.signal === null
      && (c.tests === null || (c.tests.passed > 0 && c.tests.failed === 0 && c.tests.skipped === 0 && c.tests.todo === 0 && c.tests.cancelled === 0)));
    if (!clean || !receipt.commands.some(c => c.tests?.passed > 0)) fail('EVIDENCE_RESULT_CONTRADICTION');
  }
}

function buildSafeGitEnv() {
  const env = Object.create(null);
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === 'string' && value.length > 0 && !value.includes('\0')) env[key] = value;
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
  env.GIT_PAGER = 'cat';
  env.GIT_LITERAL_PATHSPECS = '1';
  return env;
}

function isStrictAbsolutePath(entry) {
  if (process.platform === 'win32') return /^[A-Za-z]:[\\/]/.test(entry);
  return isAbsolute(entry);
}

function hasUnsafeWritableComponent(pathToCheck) {
  if (process.platform === 'win32') return false;
  let current = pathToCheck;
  for (;;) {
    const st = lstatSync(current);
    // Symlink inodes on POSIX report 0o777; directory permissions govern link modification.
    if (!st.isSymbolicLink() && (st.mode & 0o002) !== 0) return true;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function resolveSafeGit(env) {
  const rawPath = typeof env.PATH === 'string' ? env.PATH : '';
  const dirs = rawPath.split(delimiter)
    .map(entry => (process.platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry))
    .filter(entry => entry.length > 0 && !entry.includes('\0') && isStrictAbsolutePath(entry));
  const suffixes = process.platform === 'win32' ? ['.exe', '.EXE', '.com', '.COM'] : [''];
  for (const dir of dirs) {
    let realDir;
    try {
      if (hasUnsafeWritableComponent(dir)) continue;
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
        if (hasUnsafeWritableComponent(candidate)) continue;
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
  fail('EVIDENCE_SOURCE_MISMATCH');
}

function assertNoPromisorConfig(git) {
  const configRaw = git(['config', '--list', '--null', '--includes']);
  if (configRaw.length > 0 && configRaw[configRaw.length - 1] !== 0) fail('EVIDENCE_SOURCE_MISMATCH');
  let start = 0;
  while (start < configRaw.length) {
    const end = configRaw.indexOf(0, start);
    if (end === -1) fail('EVIDENCE_SOURCE_MISMATCH');
    let keyEnd = configRaw.indexOf(0x0a, start);
    if (keyEnd === -1 || keyEnd > end) keyEnd = end;
    const key = configRaw.subarray(start, keyEnd).toString('utf8').toLowerCase();
    if (
      key === 'extensions.partialclone' ||
      (key.startsWith('remote.') && (key.endsWith('.promisor') || key.endsWith('.partialclonefilter')))
    ) {
      fail('EVIDENCE_SOURCE_MISMATCH');
    }
    start = end + 1;
  }
}

function readSourceFileBounded(directory, relativePath, maxBytes) {
  const segments = relativePath.split('/');
  let current = directory;
  for (let i = 0; i < segments.length - 1; i++) {
    current = join(current, segments[i]);
    const st = lstatSync(current);
    if (st.isSymbolicLink() || !st.isDirectory()) fail('EVIDENCE_SOURCE_MISMATCH');
  }
  const fullPath = resolve(directory, relativePath);
  if (!fullPath.startsWith(directory.endsWith(sep) ? directory : directory + sep)) fail('EVIDENCE_SOURCE_MISMATCH');
  const leafStat = lstatSync(fullPath, { bigint: true });
  if (leafStat.isSymbolicLink() || !leafStat.isFile() || leafStat.size > BigInt(maxBytes)) {
    fail('EVIDENCE_SOURCE_MISMATCH');
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(fullPath, flags);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size > BigInt(maxBytes) || st.dev !== leafStat.dev || st.ino !== leafStat.ino) {
      fail('EVIDENCE_SOURCE_MISMATCH');
    }
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(65536);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) fail('EVIDENCE_SOURCE_MISMATCH');
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    if (realpathSync(fullPath) !== fullPath) fail('EVIDENCE_SOURCE_MISMATCH');
    const postStat = lstatSync(fullPath, { bigint: true });
    if (postStat.isSymbolicLink() || !postStat.isFile() || postStat.dev !== st.dev || postStat.ino !== st.ino) {
      fail('EVIDENCE_SOURCE_MISMATCH');
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

function sourceAdmission(receipt, { root, repository, commit }) {
  if (typeof root !== 'string' || !root.length || root.includes('\0')
    || repository !== receipt.repository || commit !== receipt.commit) fail('EVIDENCE_SOURCE_MISMATCH');
  try {
    if (!statSync(root).isDirectory()) fail('EVIDENCE_SOURCE_MISMATCH');
    const directory = realpathSync(root);
    const env = buildSafeGitEnv();
    const gitBin = resolveSafeGit(env);
    const git = args => execFileSync(gitBin, [
      '--no-pager',
      '--no-replace-objects',
      '--no-optional-locks',
      '--literal-pathspecs',
      '-c', 'core.fsmonitor=false',
      '-c', `core.hooksPath=${devNull}`,
      '-c', `core.attributesFile=${devNull}`,
      '-c', 'core.sshCommand=false',
      '-c', 'core.useReplaceRefs=false',
      '-c', 'protocol.allow=never',
      '-c', 'core.autocrlf=false',
      '-c', 'core.safecrlf=false',
      '-c', 'core.quotePath=false',
      '-C', directory,
      ...args,
    ], {
      maxBuffer: MAX_SOURCE_BYTES + 4096,
      timeout: 10000,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (stripTrailingNewline(UTF8_DECODER.decode(git(['rev-parse', '--is-bare-repository']))) !== 'false') {
      fail('EVIDENCE_SOURCE_MISMATCH');
    }
    const toplevel = stripTrailingNewline(UTF8_DECODER.decode(git(['rev-parse', '--show-toplevel'])));
    if (!toplevel || realpathSync(toplevel) !== directory) fail('EVIDENCE_SOURCE_MISMATCH');
    assertNoPromisorConfig(git);
    if (stripTrailingNewline(UTF8_DECODER.decode(git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']))) !== commit) {
      fail('EVIDENCE_SOURCE_MISMATCH');
    }
    let total = 0;
    for (const source of receipt.sources) {
      // Verify the path is a committed regular blob in `commit` BEFORE opening any local path.
      const tree = UTF8_DECODER.decode(git(['ls-tree', '-z', commit, '--', source.path]));
      const match = /^100(?:644|755) blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(tree);
      if (!match || match[2] !== source.path) fail('EVIDENCE_SOURCE_MISMATCH');
      const maxBytes = Math.min(MAX_SOURCE_BYTES, MAX_TOTAL_SOURCE_BYTES - total);
      const localBytes = readSourceFileBounded(directory, source.path, maxBytes);
      total += localBytes.length;
      if (total > MAX_TOTAL_SOURCE_BYTES) fail('EVIDENCE_SOURCE_MISMATCH');
      const committedBytes = git(['cat-file', 'blob', match[1]]);
      if (committedBytes.length > MAX_SOURCE_BYTES) fail('EVIDENCE_SOURCE_MISMATCH');
      if (sha256(localBytes) !== source.sha256 || sha256(committedBytes) !== source.sha256) fail('EVIDENCE_SOURCE_MISMATCH');
    }
  } catch { fail('EVIDENCE_SOURCE_MISMATCH'); }
}

function exactData(object, fields) {
  if (!plain(object)) return false;
  const keys = Object.keys(object).sort();
  const expected = [...fields].sort();
  if (keys.length !== expected.length) return false;
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] !== expected[i]) return false;
    const desc = Object.getOwnPropertyDescriptor(object, keys[i]);
    if (!desc || !Object.hasOwn(desc, 'value')) return false;
  }
  return true;
}

function parseCanonicalEd25519Pem(pem) {
  if (typeof pem !== 'string' || pem.length > 1024) fail('EVIDENCE_POLICY');
  const match = /^-----BEGIN PUBLIC KEY-----\n([A-Za-z0-9+/=\n]+)\n-----END PUBLIC KEY-----\n?$/.exec(pem);
  if (!match) fail('EVIDENCE_POLICY');
  const lines = match[1].split('\n');
  if (lines.some(line => line.length === 0)) fail('EVIDENCE_POLICY');
  const b64 = lines.join('');
  if (b64.length === 0 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) fail('EVIDENCE_POLICY');
  const der = Buffer.from(b64, 'base64');
  if (der.toString('base64') !== b64 || der.length !== 44 || !der.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
    fail('EVIDENCE_POLICY');
  }
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') fail('EVIDENCE_POLICY');
  return key;
}

function trustedPolicy(policy, repository, commit) {
  if (policy === undefined) return { requireSigner: false, keys: new Map() };
  try {
    if (!exactData(policy, ['format', 'repository', 'commit', 'requireSigner', 'trustedSigners'])
      || policy.format !== 'p2p-offramp/research-trust/v1' || policy.repository !== repository || policy.commit !== commit
      || typeof policy.requireSigner !== 'boolean'
      || types.isProxy(policy.trustedSigners) || !Array.isArray(policy.trustedSigners) || policy.trustedSigners.length > 64) {
      fail('EVIDENCE_POLICY');
    }
    const keys = new Map();
    for (let i = 0; i < policy.trustedSigners.length; i++) {
      const signer = ownDataDescriptor(policy.trustedSigners, String(i), () => fail('EVIDENCE_POLICY'));
      if (!exactData(signer, ['id', 'publicKeyPem']) || typeof signer.id !== 'string'
        || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(signer.id) || keys.has(signer.id)) {
        fail('EVIDENCE_POLICY');
      }
      const key = parseCanonicalEd25519Pem(signer.publicKeyPem);
      keys.set(signer.id, key);
    }
    return { requireSigner: policy.requireSigner, keys };
  } catch { fail('EVIDENCE_POLICY'); }
}

/** Domain-separated complete receipt, including signer identity/algorithm, excluding only signature. */
export function signingBytes(receipt) {
  if (!plain(receipt)) return schemaError();
  const attestation = Object.hasOwn(receipt, 'attestation') ? ownDataDescriptor(receipt, 'attestation') : undefined;
  if (attestation === null || attestation === undefined) fail('EVIDENCE_SIGNER_REQUIRED');
  if (!plain(attestation)) return schemaError();
  const identity = {};
  for (const key of Object.keys(attestation)) {
    const val = ownDataDescriptor(attestation, key);
    if (key !== 'signature') {
      Object.defineProperty(identity, key, { value: val, enumerable: true, writable: true, configurable: true });
    }
  }
  const receiptCopy = {};
  for (const key of Object.keys(receipt)) {
    const val = key === 'attestation' ? identity : ownDataDescriptor(receipt, key);
    Object.defineProperty(receiptCopy, key, { value: val, enumerable: true, writable: true, configurable: true });
  }
  return Buffer.from('p2p-offramp/research-evidence-attestation/v1\n' + canonicalizeValue(receiptCopy, 0), 'utf8');
}

function readOptions(options) {
  if (options === undefined) return { root: undefined, repository: undefined, commit: undefined, policy: undefined, secrets: [] };
  if (!plain(options)) fail('EVIDENCE_SCHEMA');
  const get = (key, fallback, code) => (Object.hasOwn(options, key)
    ? ownDataDescriptor(options, key, () => fail(code))
    : fallback);
  const secrets = get('secrets', [], 'EVIDENCE_SECRET_CONFIGURATION');
  const root = get('root', undefined, 'EVIDENCE_SOURCE_MISMATCH');
  const repository = get('repository', undefined, 'EVIDENCE_SOURCE_MISMATCH');
  const commit = get('commit', undefined, 'EVIDENCE_SOURCE_MISMATCH');
  const policy = get('policy', undefined, 'EVIDENCE_POLICY');
  return { root, repository, commit, policy, secrets: secrets === undefined ? [] : secrets };
}

/** Admission never re-executes commands. Trust must be supplied independently of receipt contents. */
export function admitReceipt(input, options) {
  const receipt = parseCanonical(input);
  if (!shape(receipt, schema)) return schemaError();
  const opts = readOptions(options);
  const secrets = checkSecrets(opts.secrets);
  assertNoSecrets(receipt, secrets);
  assertNoContextualSecrets(receipt, secrets);
  semantics(receipt);
  sourceAdmission(receipt, opts);
  const trust = trustedPolicy(opts.policy, receipt.repository, receipt.commit);
  if (!receipt.attestation && (trust.requireSigner || receipt.result === 'PASS')) fail('EVIDENCE_SIGNER_REQUIRED');
  if (receipt.attestation) {
    const key = trust.keys.get(receipt.attestation.signer);
    if (!key) fail('EVIDENCE_UNTRUSTED_SIGNER');
    if (!verify(null, signingBytes(receipt), key, Buffer.from(receipt.attestation.signature, 'hex'))) fail('EVIDENCE_BAD_SIGNATURE');
  }
  return { result: receipt.result, admission: receipt.attestation ? 'TRUSTED_ATTESTATION' : 'UNAUTHENTICATED_RECORD',
    signer: receipt.attestation?.signer ?? null, executionVerified: false, releaseAuthorized: false };
}
