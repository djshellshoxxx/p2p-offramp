/** Historical canonical-EVM recovery only. No signing, sending, funding or journal replay. */
import { RegistryService } from '../../packages/domain/index.ts';
import { parseTradeBinding } from '../../packages/schemas/index.ts';
import { EvmChainReader, MAX_ANCESTOR_WALK } from '../../packages/chain-evm/src/reader.ts';
import { buildGetTrade, buildPendingWithdrawals, buildRelease, buildRefund, buildWithdraw, decodeEscrowLog, decodeTrade } from '../../packages/wallet/src/evm-escrow.ts';
import { rpcClient } from '../sepolia/lib.mjs';

export const RECOVERY_FORMAT = 'p2p-offramp/canonical-evm-recovery/v1';
const HASH = /^0x[0-9a-f]{64}$/, DIGEST = /^[0-9a-f]{64}$/, ADDRESS = /^0x[0-9a-f]{40}$/;
const ZERO = '0x'+'0'.repeat(40), codes = new WeakMap(), NO_BINDING = Symbol('no-binding');
// Verification also reads one header per block between a receipt and the finalized head, within the reader's own bound.
const MAX_READS = 20, MAX_VERIFY_READS = MAX_READS + MAX_ANCESTOR_WALK;
export class RecoveryError extends Error {
  constructor(code) { super('EVM recovery refused.'); this.code = code; codes.set(this, code); }
}
export const refuseRecovery = code => { throw new RecoveryError(code); };
export const recoveryErrorCode = error => typeof error === 'object' && error !== null ? codes.get(error) ?? 'UNAVAILABLE' : 'UNAVAILABLE';
function object(value, names) {
  if (typeof value !== 'object' || value === null || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return refuseRecovery('INVALID_INPUT');
  const keys = Reflect.ownKeys(value);
  if (keys.length !== names.length || keys.some(key => !names.includes(key))) return refuseRecovery('INVALID_INPUT');
  const result = Object.create(null);
  for (const name of names) {
    const d = Object.getOwnPropertyDescriptor(value, name);
    if (!d || !d.enumerable || !('value' in d)) return refuseRecovery('INVALID_INPUT');
    result[name] = d.value;
  }
  return result;
}
const text = (value, pattern) => typeof value === 'string' && pattern.test(value) ? value : refuseRecovery('INVALID_INPUT');
const quantity = value => typeof value === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(value) ? BigInt(value).toString() : refuseRecovery('INTEGRITY_FAILURE');
const tag = number => '0x'+BigInt(number).toString(16);
function own(value, name) {
  if (typeof value !== 'object' || value === null) return refuseRecovery('INTEGRITY_FAILURE');
  const d = Object.getOwnPropertyDescriptor(value,name);
  if (!d || !('value' in d)) return refuseRecovery('INTEGRITY_FAILURE');
  return d.value;
}
function header(value) {
  const field = name => own(value,name);
  const number = quantity(field('number')), timestamp = quantity(field('timestamp'));
  if (BigInt(timestamp) >= 1n << 64n) return refuseRecovery('INTEGRITY_FAILURE');
  return Object.freeze({ number, hash: text(field('hash'), HASH), timestamp });
}
const sameHeader = (a,b) => a.number === b.number && a.hash === b.hash && a.timestamp === b.timestamp;
const unwrap = result => result.ok ? result.value : refuseRecovery(result.error.code);

/** The executable's embedded profile is trusted composition, not an imported approval token. */
export async function loadArchivedRecoveryProfile(input) {
  try {
    const outer = object(input, ['format','release','registry','abi','networkId','deploymentId','historicalOnly','releaseEnabled']);
    if (outer.format !== RECOVERY_FORMAT || outer.historicalOnly !== true || outer.releaseEnabled !== false) return refuseRecovery('INVALID_INPUT');
    const registry = Object.freeze(object(outer.registry, ['path','sha256','bytes'])), abi = Object.freeze(object(outer.abi, ['path','sha256','bytes']));
    const release = Object.freeze(object(outer.release, ['releaseId','manifestSha256','sequence','expiresAt','sourceCommit']));
    const profile = Object.freeze({...outer,registry,abi,release});
    text(profile.networkId,/^[A-Za-z0-9:_-]{1,64}$/); text(profile.deploymentId,/^[A-Za-z0-9:_-]{1,64}$/);
    text(registry.path,/^[A-Za-z0-9._/-]{1,240}$/); text(abi.path,/^[A-Za-z0-9._/-]{1,240}$/);
    text(registry.sha256, DIGEST); text(abi.sha256, DIGEST); text(release.manifestSha256, DIGEST); text(release.sourceCommit, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
    if (!Number.isSafeInteger(release.sequence) || release.sequence < 1 || !Number.isSafeInteger(release.expiresAt) || release.expiresAt < 0 ||
        !Number.isSafeInteger(abi.bytes) || abi.bytes < 1 || abi.bytes > 1024*1024 || typeof registry.bytes !== 'string' || registry.bytes.length > 1_398_104 || !/^[A-Za-z0-9_-]+$/.test(registry.bytes)) return refuseRecovery('INVALID_INPUT');
    const bytes = Buffer.from(registry.bytes, 'base64url');
    if (bytes.toString('base64url') !== registry.bytes) return refuseRecovery('INVALID_INPUT');
    const service = new RegistryService(), parsed = unwrap(await service.load(new Uint8Array(bytes), registry.sha256));
    if (parsed.releaseId !== release.releaseId) return refuseRecovery('ASSET_MISMATCH');
    const network = service.network(profile.networkId), deployment = service.deployment(profile.networkId, profile.deploymentId);
    if (!network || !deployment || network.chain !== 'evm' || network.environment === 'mainnet' || network.finality.kind !== 'evm-finalized-tag' ||
        deployment.protocolVersion !== 1 || deployment.runtime.kind !== 'evm-code' || deployment.runtime.upgradeable !== false) return refuseRecovery('UNSUPPORTED_PROVIDER');
    return { profile, registry: service, network, deployment };
  } catch (error) { return refuseRecovery(recoveryErrorCode(error)); }
}

/** One bounded read-only session: a registered endpoint, one deadline and at most `maxReads` reads. `input` is a trade binding,
 * or NO_BINDING when the command names no trade. The reader decodes only the canonical layout for the pinned runtime. */
async function recoverySession({ profile, endpointId, request, signal }, input, maxReads, work) {
  let live;
  try {
    const deadline = performance.now()+10_000;
    const timed = AbortSignal.timeout(10_000), readSignal = signal ? AbortSignal.any([signal,timed]) : timed;
    const stopped = () => new RecoveryError(signal?.aborted ? 'CANCELLED' : 'TIMEOUT');
    const guard = () => {
      if (readSignal.aborted) throw stopped();
      if (performance.now() >= deadline) refuseRecovery('TIMEOUT');
    };
    guard();
    let binding = null;
    if (input !== NO_BINDING) {
      try { binding = parseTradeBinding(input); }
      catch { return refuseRecovery('INVALID_INPUT'); }
    }
    const selected = await loadArchivedRecoveryProfile(profile); guard();
    const { registry, network, deployment } = selected;
    if (binding) {
      if (binding.chain !== 'evm') return refuseRecovery('WRONG_CHAIN');
      if (!DIGEST.test(binding.tradeId)) return refuseRecovery('INVALID_INPUT');
      if (binding.networkId !== selected.profile.networkId || binding.deploymentId !== selected.profile.deploymentId) return refuseRecovery('WRONG_CHAIN');
    }
    const endpoint = network.endpoints.find(item => item.id === endpointId);
    if (!endpoint) return refuseRecovery('UNSUPPORTED_PROVIDER');
    const rpc = request ?? (({method,params}) => transport(method,params));
    const transport = request ? undefined : rpcClient(endpoint.url, { timeoutMs: 10_000 });
    let reads = 0;
    const call = async (method, params = []) => {
      guard(); if (++reads > maxReads) return refuseRecovery('LIMIT_EXCEEDED');
      let onAbort;
      const cancelled = new Promise((_,reject) => { onAbort=()=>reject(stopped()); readSignal.addEventListener('abort',onAbort,{once:true}); });
      try {
        const physical = Promise.resolve().then(() => { guard(); return rpc({method,params}); });
        const answer = await Promise.race([physical,cancelled]); guard(); return answer;
      } finally { readSignal.removeEventListener('abort',onAbort); }
    };
    live = new EvmChainReader({ registry, rpc: { request: ({method,params}) => call(method,params) }, timeoutMs: 10_000,
      escrowLayouts: { [deployment.runtime.keccak256]: 'canonical-get-trade-v1' } });
    const answer = await work({ binding, network, deployment, live, call, guard, readSignal }); guard();
    return answer;
  } catch (error) { return refuseRecovery(recoveryErrorCode(error)); }
  finally { live?.dispose(); }
}

/** Fresh native read. The isolated reader is used only for validateLive, never its escrow ABI. */
function readRecovery(options) {
  return recoverySession(options, options.binding, MAX_READS, async ({ binding, network, deployment, live, call, guard, readSignal }) => {
    const identity = await live.validateLive(binding.networkId,binding.deploymentId,readSignal); guard();
    const identityAnchor = unwrap(identity);
    const anchor = header(await call('eth_getBlockByNumber',['latest',false]));
    if (BigInt(anchor.number) < BigInt(identityAnchor.height) || BigInt(anchor.timestamp) < BigInt(identityAnchor.timestampSeconds)) return refuseRecovery('INTEGRITY_FAILURE');
    if (anchor.number === identityAnchor.height && (anchor.hash !== identityAnchor.hash || anchor.timestamp !== identityAnchor.timestampSeconds)) return refuseRecovery('INTEGRITY_FAILURE');
    const getTrade = buildGetTrade(deployment.address,binding.tradeId);
    const stateAt = Object.freeze({blockHash:anchor.hash,requireCanonical:true});
    const raw = await call('eth_call',[{to:getTrade.to,data:getTrade.data},stateAt]);
    if (typeof raw !== 'string' || raw.length !== 386) return refuseRecovery('INTEGRITY_FAILURE');
    const trade = decodeTrade(raw);
    const asset = network.assets.find(item => trade.token === ZERO ? item.kind === 'native' : item.kind === 'erc20' && item.address === trade.token);
    if (trade.state !== 'absent' && (!asset || !deployment.supportedAssetIds.includes(asset.id))) return refuseRecovery('UNSUPPORTED_PROVIDER');
    let pendingWithdrawal = null;
    if (trade.state === 'released' || trade.state === 'refunded') {
      const recipient = trade.state === 'released' ? trade.buyer : trade.seller, pending = buildPendingWithdrawals(deployment.address,recipient,trade.token);
      const returned = await call('eth_call',[{to:pending.to,data:pending.data},stateAt]);
      if (typeof returned !== 'string' || !/^0x[0-9a-f]{64}$/.test(returned)) return refuseRecovery('INTEGRITY_FAILURE');
      pendingWithdrawal = Object.freeze({recipient,token:trade.token,amount:BigInt(returned).toString()});
    }
    if (!sameHeader(anchor,header(await call('eth_getBlockByNumber',[tag(anchor.number),false])))) return refuseRecovery('INTEGRITY_FAILURE');
    if (quantity(await call('eth_chainId')) !== network.chainIdentity) return refuseRecovery('WRONG_CHAIN');
    const genesis = header(await call('eth_getBlockByNumber',['0x0',false]));
    if (genesis.number !== '0' || genesis.hash !== network.genesisHash) return refuseRecovery('WRONG_CHAIN');
    if (!sameHeader(anchor,header(await call('eth_getBlockByNumber',[tag(anchor.number),false])))) return refuseRecovery('INTEGRITY_FAILURE');
    guard();
    return { snapshot:Object.freeze({ binding, trade, anchor, identityAnchor, pendingWithdrawal, historicalOnly:true, releaseEnabled:false }),network,deployment };
  });
}

export async function inspectEvmRecovery(options) { return (await readRecovery(options)).snapshot; }

export async function prepareEvmRecovery(options) {
  try {
    const { action, from, signal } = options;
    text(from,ADDRESS); if (from === ZERO) return refuseRecovery('INVALID_INPUT');
    if (!['release','refund','withdraw'].includes(action)) return refuseRecovery('INVALID_INPUT');
    const { snapshot, network, deployment } = await readRecovery(options), { trade } = snapshot;
    let call;
    if (action === 'withdraw') {
      const credit = snapshot.pendingWithdrawal;
      if (!credit || credit.amount === '0') return refuseRecovery('CONFLICT');
      call = buildWithdraw(deployment.address,credit.recipient,credit.token);
    } else {
      if (trade.state !== 'funded') return refuseRecovery('CONFLICT');
      if (action === 'release') {
        if (from !== trade.seller) return refuseRecovery('USER_REJECTED');
        if (BigInt(snapshot.anchor.timestamp) >= BigInt(trade.deadline)) return refuseRecovery('CONFLICT');
        call = buildRelease(deployment.address,snapshot.binding.tradeId);
      } else {
        if (BigInt(snapshot.anchor.timestamp) < BigInt(trade.deadline)) return refuseRecovery('CONFLICT');
        call = buildRefund(deployment.address,snapshot.binding.tradeId);
      }
    }
    if (signal?.aborted) return refuseRecovery('CANCELLED');
    return Object.freeze({ ...snapshot, transaction:Object.freeze({chainId:tag(network.chainIdentity),from,to:call.to,data:call.data,value:'0x0'}) });
  } catch (error) { return refuseRecovery(recoveryErrorCode(error)); }
}

const decoded = work => { try { return work(); } catch { return refuseRecovery('INTEGRITY_FAILURE'); } };
const transactionOf = proof => Object.freeze({ hash:proof.transactionHash, block:Object.freeze({number:proof.height,hash:proof.blockHash}), feeWei:proof.feeWei });

/** The trade is still funded at the finalized head, so this hash settled nothing there. Only its own finalized receipt can
 * show that it reverted; a pending, unknown or unexpectedly successful exit stays uncertain. */
async function refuseUnsettledExit({ binding, deployment, live, call, guard, readSignal }, hash, observed) {
  const sent = await call('eth_getTransactionByHash',[hash]);
  if (sent === null) return refuseRecovery('UNAVAILABLE');
  const input = own(sent,'input'), exit = [buildRelease,buildRefund].map(build => build(deployment.address,binding.tradeId)).find(item => item.data === input);
  if (!exit) return refuseRecovery('INTEGRITY_FAILURE');
  const result = await live.receipt(binding,{ hash, from:own(sent,'from'), to:exit.to, data:exit.data, value:'0' },readSignal); guard();
  const seen = unwrap(result), head = seen.classifiedAgainst;
  // The receipt job takes its own finalized head. Two finalized blocks at one height cannot both be final.
  if (head.height === observed.height && head.hash !== observed.hash) return refuseRecovery('INTEGRITY_FAILURE');
  // Above the finalized head that classified this receipt a block can still lose a reorganization: that is uncertain.
  // At or below it the answers contradict each other. The head of the earlier trade read may be another one.
  if (seen.kind === 'reorged') return refuseRecovery(BigInt(seen.anchor.height) > BigInt(head.height) ? 'UNAVAILABLE' : 'INTEGRITY_FAILURE');
  return refuseRecovery(seen.kind === 'finalized' && seen.succeeded === false ? 'CONFLICT' : 'UNAVAILABLE');
}

/** Reads back one finalized release or refund. The exit, the credit it may have created and the bucket's current
 * aggregate credit are separate facts. None of them says whether a withdrawal happened. */
export async function verifyEvmSettlement(options) {
  try {
    const transactionHash = text(options.hash,HASH);
    return await recoverySession(options, options.binding, MAX_VERIFY_READS, async session => {
      const { binding, deployment, live, call, guard, readSignal } = session;
      const identity = await live.validateLive(binding.networkId,binding.deploymentId,readSignal); guard();
      const observed = unwrap(identity), escrow = deployment.address, getTrade = buildGetTrade(escrow,binding.tradeId);
      const raw = await call('eth_call',[{to:getTrade.to,data:getTrade.data},Object.freeze({blockHash:observed.hash,requireCanonical:true})]);
      const trade = decoded(() => decodeTrade(raw)), released = trade.state === 'released';
      if (trade.state === 'funded') return refuseUnsettledExit(session,transactionHash,observed);
      // No trade at the finalized head: its funding may still be pending, so this is not a contradiction.
      if (!released && trade.state !== 'refunded') return refuseRecovery('UNAVAILABLE');
      const recipient = released ? trade.buyer : trade.seller, bucket = { recipient, token:trade.token };
      const exitCall = (released ? buildRelease : buildRefund)(escrow,binding.tradeId);
      // The reader rereads the trade at its own finalized anchor and refuses any difference from these terms.
      const result = await live.settlement(binding,
        { seller:trade.seller, buyer:trade.buyer, asset:trade.token, amountBaseUnits:trade.amount, expirySeconds:trade.deadline },
        { hash:transactionHash, state:trade.state, to:exitCall.to, data:exitCall.data,
          creditData:buildPendingWithdrawals(escrow,recipient,trade.token).data, observed, previous:observed }, readSignal); guard();
      const proof = unwrap(result), [exit,credit,...extra] = decoded(() => proof.logs.map(log => decodeEscrowLog(escrow,log)));
      const matches = event => event.tradeId === binding.tradeId && event.token === trade.token && event.amount === trade.amount;
      if (!exit || extra.length || exit.kind !== (released ? 'Released' : 'Refunded') || !matches(exit) ||
          (released ? exit.buyer !== recipient || proof.payer !== trade.seller : exit.seller !== recipient || exit.caller !== proof.payer) ||
          credit && (credit.kind !== 'PayoutDeferred' || credit.recipient !== recipient || !matches(credit))) return refuseRecovery('INTEGRITY_FAILURE');
      return Object.freeze({ kind:'settlement', binding,
        settlement:Object.freeze({ state:trade.state, caller:proof.payer, ...bucket, amount:trade.amount }),
        creditCreated:credit ? Object.freeze({ ...bucket, amount:credit.amount }) : null,
        aggregateCredit:Object.freeze({ scope:'recipient-asset-bucket', ...bucket, amount:proof.aggregateCredit }),
        transaction:transactionOf(proof), anchor:proof.anchor, historicalOnly:true, releaseEnabled:false });
    });
  } catch (error) { return refuseRecovery(recoveryErrorCode(error)); }
}

/** Verifies one direct withdraw() call for a recipient and asset. It takes no trade and reports no trade: the contract
 * pays the whole shared credit and its event carries no trade ID. */
export async function verifyEvmWithdrawal(options) {
  try {
    const hash = text(options.hash,HASH), recipient = text(options.recipient,ADDRESS), token = text(options.token,ADDRESS);
    if (recipient === ZERO) return refuseRecovery('INVALID_INPUT');
    return await recoverySession(options, NO_BINDING, MAX_VERIFY_READS, async ({ network, deployment, live, guard, readSignal }) => {
      const result = await live.withdrawal({ networkId:network.id, deploymentId:deployment.id, hash, recipient, token }, readSignal); guard();
      const proof = unwrap(result);
      return Object.freeze({ kind:'withdrawal', scope:proof.scope, networkId:network.id, deploymentId:deployment.id,
        withdrawal:Object.freeze({ caller:proof.caller, recipient:proof.recipient, token:proof.token, amount:proof.amount }),
        transaction:transactionOf(proof), anchor:proof.anchor, historicalOnly:true, releaseEnabled:false });
    });
  } catch (error) { return refuseRecovery(recoveryErrorCode(error)); }
}
