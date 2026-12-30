import { spawn } from 'node:child_process';
import { types } from 'node:util';
import { LabError, sha256 } from './recipe.mjs';

const MAX_ALLOWED_BYTES = 256 * 1024 * 1024;
const MAX_ALLOWED_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const getAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get;
const addEventListener = EventTarget.prototype.addEventListener;
const removeEventListener = EventTarget.prototype.removeEventListener;

function isPlainNonProxy(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOptionalOwn(obj, key, fallback) {
  if (!Object.hasOwn(obj, key)) return { ok: true, value: fallback };
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || !desc.enumerable || !Object.hasOwn(desc, 'value')) return { ok: false, value: undefined };
  return { ok: true, value: desc.value === undefined ? fallback : desc.value };
}

function extractSafeEnv(env) {
  if (typeof env !== 'object' || env === null || Array.isArray(env) || types.isProxy(env)) return null;
  const proto = Object.getPrototypeOf(env);
  if (proto !== Object.prototype && proto !== null) return null;
  const safe = Object.create(null);
  const keys = Reflect.ownKeys(env);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== 'string' || key.length === 0 || key.includes('\0') || key.includes('=')) return null;
    const desc = Object.getOwnPropertyDescriptor(env, key);
    if (!desc || !desc.enumerable || !Object.hasOwn(desc, 'value')) return null;
    if (typeof desc.value !== 'string' || desc.value.includes('\0')) return null;
    safe[key] = desc.value;
  }
  return safe;
}

/** Bounded local logs and owned process groups; callers cannot supply shell code. */
export function runLabCommand(command, args, options) {
  return new Promise((done, fail) => {
    const bad = () => { fail(new LabError('LAB_COMMAND_FAILED')); };
    if (typeof command !== 'string' || command.length === 0 || command.includes('\0')) { bad(); return; }
    if (!Array.isArray(args) || types.isProxy(args) || Object.getPrototypeOf(args) !== Array.prototype) { bad(); return; }
    const lenDesc = Object.getOwnPropertyDescriptor(args, 'length');
    const argCount = lenDesc && Object.hasOwn(lenDesc, 'value') ? lenDesc.value : -1;
    if (!Number.isSafeInteger(argCount) || argCount < 0 || Reflect.ownKeys(args).length !== argCount + 1) { bad(); return; }
    const safeArgs = [];
    for (let i = 0; i < argCount; i++) {
      const desc = Object.getOwnPropertyDescriptor(args, String(i));
      if (!desc || !desc.enumerable || !Object.hasOwn(desc, 'value') || typeof desc.value !== 'string' || desc.value.includes('\0')) {
        bad(); return;
      }
      safeArgs.push(desc.value);
    }
    if (!isPlainNonProxy(options)) { bad(); return; }
    const rootOpt = readOptionalOwn(options, 'root', undefined);
    const envOpt = readOptionalOwn(options, 'env', undefined);
    const signalOpt = readOptionalOwn(options, 'signal', undefined);
    const maxBytesOpt = readOptionalOwn(options, 'maxBytes', 16 * 1024 * 1024);
    const timeoutMsOpt = readOptionalOwn(options, 'timeoutMs', 30 * 60 * 1000);
    if (!rootOpt.ok || !envOpt.ok || !signalOpt.ok || !maxBytesOpt.ok || !timeoutMsOpt.ok) { bad(); return; }
    const root = rootOpt.value, signal = signalOpt.value, maxBytes = maxBytesOpt.value, timeoutMs = timeoutMsOpt.value;
    if (typeof root !== 'string' || root.length === 0 || root.includes('\0')) { bad(); return; }
    const safeEnv = extractSafeEnv(envOpt.value);
    if (safeEnv === null) { bad(); return; }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ALLOWED_BYTES) { bad(); return; }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_ALLOWED_TIMEOUT_MS) { bad(); return; }
    if (signal !== undefined) {
      if (typeof signal !== 'object' || signal === null || types.isProxy(signal) || Object.getPrototypeOf(signal) !== AbortSignal.prototype) {
        bad(); return;
      }
      let aborted;
      try { aborted = getAborted.call(signal); } catch { bad(); return; }
      if (aborted === true) { fail(new LabError('LAB_CANCELLED')); return; }
    }

    let child;
    try {
      const spawnOpts = Object.assign(Object.create(null), {
        cwd: root, env: safeEnv, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = spawn(command, safeArgs, spawnOpts);
    } catch { bad(); return; }
    const chunks = []; let size = 0, stopping = false, timedOut = false, settled = false, killTimer;
    const stop = () => {
      if (stopping) return; stopping = true;
      const kill = sig => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* already exited */ } };
      kill('SIGTERM'); killTimer = setTimeout(() => kill('SIGKILL'), 2000); killTimer.unref();
    };
    const timeout = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    if (signal !== undefined) addEventListener.call(signal, 'abort', stop, { once: true });
    const cleanup = () => {
      clearTimeout(timeout); clearTimeout(killTimer);
      if (signal !== undefined) removeEventListener.call(signal, 'abort', stop);
      // Even a successful child may leave an unref'd descendant with closed pipes.
      // This group belongs solely to this invocation, including its descendants.
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already exited */ } }
    };
    const collect = chunk => {
      size += chunk.length;
      if (size > maxBytes) { stop(); return; }
      chunks.push(chunk);
    };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    child.once('error', () => {
      if (settled) return; settled = true;
      cleanup(); fail(new LabError('LAB_COMMAND_FAILED'));
    });
    child.once('close', (exitCode, exitSignal) => {
      if (settled) return; settled = true;
      cleanup(); const log = Buffer.concat(chunks);
      const cancelled = signal !== undefined ? getAborted.call(signal) === true : false;
      done(Object.freeze({
        command: Object.freeze([command, ...safeArgs]),
        exitCode, exitSignal, logSha256: sha256(log), log,
        bounded: size <= maxBytes, timedOut, cancelled,
      }));
    });
  });
}
