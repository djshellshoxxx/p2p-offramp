import { parseArgs, types } from 'node:util';
import { inspectDocs } from './validate.mjs';
import { isMain } from '../lib/is-main.mjs';

const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeHasOwn = Object.hasOwn;
const nativeOwnKeys = Reflect.ownKeys;

function parsePullRequestOption(options) {
  if (options === undefined) return false;
  if (options === null || typeof options !== 'object' || types.isProxy(options)) throw Error('DOCS_STALE');
  const proto = nativeGetPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) throw Error('DOCS_STALE');
  const keys = nativeOwnKeys(options);
  if (keys.length === 0) return false;
  if (keys.length !== 1 || keys[0] !== 'pullRequest') throw Error('DOCS_STALE');
  const descriptor = nativeGetOwnPropertyDescriptor(options, 'pullRequest');
  if (!descriptor || !nativeHasOwn(descriptor, 'value') || !nativeHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true || typeof descriptor.value !== 'boolean') {
    throw Error('DOCS_STALE');
  }
  return descriptor.value;
}

/** Inspect only. Draft regeneration and semantic review are separate actions. */
export async function preflight(root, options = undefined) {
  const pullRequest = parsePullRequestOption(options);
  const report = await inspectDocs(root);
  if (!report.stale.length) {
    return {exitCode: 0, message: `Unsigned staging documentation bindings match ${report.sourceCommit}.`};
  }

  const {changedCopyKeys, unreadable} = report.bindingDrift;
  const lines = [
    `Unsigned staging blocked by stale documentation bindings at ${report.sourceCommit}.`,
    `Changed or unavailable files: ${report.stale.join(', ')}.`,
    `Claims with stale evidence: ${report.staleClaims.join(', ')}.`,
  ];
  if (unreadable.length) lines.push(`Restore readable, regular bound files: ${unreadable.join(', ')}.`);
  if (changedCopyKeys === null) {
    lines.push('Cannot compare monitored wording. Restore a readable English catalog with all monitored literal definitions.');
  } else if (changedCopyKeys.length) {
    const changed = report.copyKeys.filter(row => changedCopyKeys.includes(row.key));
    lines.push(`Review changed wording and evidence: ${changed.map(row => `${row.key} (${row.claimId})`).join(', ')}.`);
  } else if (report.stale.includes(report.copySource.path)) {
    lines.push('The full English catalog changed. All monitored strings match their bound text.');
  }
  const invalid = unreadable.length > 0 || changedCopyKeys === null;
  if (!invalid) {
    lines.push('After reviewing the changes, run python scripts/docs/generate.py <reviewed-main-commit> once the source is on origin/main. Review both draft records and rerun npm run check:docs:bindings.');
  }
  // A PR-only source cannot yet serve as the generator's immutable main baseline.
  // Invalid inputs and inconsistent records still fail on pull requests.
  const advisory = pullRequest === true && !invalid;
  return {exitCode: advisory ? 0 : 1, message: (advisory ? '::warning::' : '') + lines.join(' ')};
}

if (isMain(import.meta.url)) {
  try {
    const parseOptions = Object.assign(Object.create(null), {
      args: process.argv.slice(2),
      options: Object.assign(Object.create(null), {
        'pull-request': Object.assign(Object.create(null), { type: 'boolean', default: false }),
      }),
      strict: true,
      allowPositionals: false,
    });
    const { values } = parseArgs(parseOptions);
    const result = await preflight(undefined, { pullRequest: values['pull-request'] === true });
    console.log(result.message);
    process.exitCode = result.exitCode;
  } catch {
    console.error('Documentation binding preflight failed. Check the command arguments, Git history for the recorded sourceCommit, immutable hashes, and wiki page and link bindings. See scripts/docs/README.md.');
    process.exitCode = 1;
  }
}

