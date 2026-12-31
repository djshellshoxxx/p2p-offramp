/** Public origin-local rollback metadata only; never shares the encrypted vault database. */
const NativeError = Error;
const NativePromise = Promise;
const NativeSet = Set;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const numberIsSafeInteger = Number.isSafeInteger;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const setAdd = NativeSet.prototype.add;
const setDelete = NativeSet.prototype.delete;
const setForEach = NativeSet.prototype.forEach;
const abortSignalAbortedGet = objectGetOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const eventTargetAddEventListener = EventTarget.prototype.addEventListener;
const eventTargetRemoveEventListener = EventTarget.prototype.removeEventListener;

const ACCEPTED_FIELDS = objectFreeze(['v', 'channel', 'keyId', 'sequence', 'manifestSha256'] as const);
const STRICT_TX_OPTIONS: IDBTransactionOptions = objectFreeze({ durability: 'strict' });
const ONCE_LISTENER_OPTIONS: AddEventListenerOptions = (() => {
  const opts = objectCreate(null) as AddEventListenerOptions;
  opts.once = true;
  return objectFreeze(opts);
})();

function isAborted(signal: AbortSignal): boolean {
  try {
    return reflectApply(abortSignalAbortedGet, signal, []) === true;
  } catch {
    return true;
  }
}

function addAbortListener(signal: AbortSignal, listener: () => void): void {
  reflectApply(eventTargetAddEventListener, signal, ['abort', listener, ONCE_LISTENER_OPTIONS]);
}

function removeAbortListener(signal: AbortSignal, listener: () => void): void {
  try {
    reflectApply(eventTargetRemoveEventListener, signal, ['abort', listener]);
  } catch { /* ignore cleanup error on hostile signal */ }
}

function hasField(fields: readonly string[], candidate: string): boolean {
  for (let i = 0; i < fields.length; i++) {
    if (fields[i] === candidate) return true;
  }
  return false;
}

function isLowerHex64(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

export interface AcceptedRelease {readonly v:1;readonly channel:string;readonly keyId:string;readonly sequence:number;readonly manifestSha256:string;}
export interface AcceptedReleaseStore {
  read(signal:AbortSignal):Promise<AcceptedRelease|null>;
  advance(expected:AcceptedRelease|null,next:AcceptedRelease,signal:AbortSignal,assertCurrent:()=>void):Promise<'written'|'same'|'conflict'>;
  close():void;
}
export function acceptedRelease(input:unknown,channel:string,keyId:string):AcceptedRelease|null{
  if(input===null)return null;
  try{
    if(typeof input!=='object'||input===null||objectGetPrototypeOf(input)!==objectPrototype)throw NativeError('STORAGE_UNAVAILABLE');
    const keys=reflectOwnKeys(input);
    if(keys.length!==ACCEPTED_FIELDS.length)throw NativeError('STORAGE_UNAVAILABLE');
    for(let i=0;i<keys.length;i++){
      const k=keys[i];
      if(typeof k!=='string'||!hasField(ACCEPTED_FIELDS,k))throw NativeError('STORAGE_UNAVAILABLE');
    }
    const data:Record<string,unknown>=objectCreate(null) as Record<string,unknown>;
    for(let i=0;i<ACCEPTED_FIELDS.length;i++){
      const field=ACCEPTED_FIELDS[i]!;
      const d=objectGetOwnPropertyDescriptor(input,field);
      if(!d||d.enumerable!==true||!objectHasOwn(d,'value'))throw NativeError('STORAGE_UNAVAILABLE');
      const desc=objectCreate(null) as PropertyDescriptor;
      desc.value=d.value;desc.writable=true;desc.enumerable=true;desc.configurable=true;
      objectDefineProperty(data,field,desc);
    }
    if(data.v!==1||data.channel!==channel||data.keyId!==keyId||typeof data.sequence!=='number'||
       !numberIsSafeInteger(data.sequence)||objectIs(data.sequence,-0)||data.sequence<1||
       !isLowerHex64(data.manifestSha256))throw NativeError('STORAGE_UNAVAILABLE');
    return objectFreeze({v:1,channel,keyId,sequence:data.sequence,manifestSha256:data.manifestSha256});
  }catch{throw NativeError('STORAGE_UNAVAILABLE');}
}
const same=(a:AcceptedRelease|null,b:AcceptedRelease|null)=>a===null?b===null:b!==null&&a.sequence===b.sequence&&a.manifestSha256===b.manifestSha256&&a.keyId===b.keyId&&a.channel===b.channel;
export class IndexedDbAcceptedReleaseStore implements AcceptedReleaseStore {
  #database:Promise<IDBDatabase>|undefined;#cancelOpen:(()=>void)|undefined;#closed=false;#transactions=new NativeSet<IDBTransaction>();
  readonly channel:string;readonly keyId:string;readonly factory:IDBFactory|undefined;
  constructor(channel:string,keyId:string,factory:IDBFactory|undefined=globalThis.indexedDB){this.channel=channel;this.keyId=keyId;this.factory=factory;}
  #open():Promise<IDBDatabase>{
    if(this.#closed||!this.factory||globalThis.isSecureContext!==true)return new NativePromise<IDBDatabase>((_,reject)=>{reject(NativeError('STORAGE_UNAVAILABLE'));});
    if(this.#database)return this.#database;
    let cancel=()=>{};
    let opening!:Promise<IDBDatabase>;
    opening=new NativePromise<IDBDatabase>((resolve,reject)=>{
      let failed=false;
      const fail=()=>{
        failed=true;
        if(this.#database===opening){this.#database=undefined;this.#cancelOpen=undefined;}
        reject(NativeError('STORAGE_UNAVAILABLE'));
      };
      cancel=fail;
      let request:IDBOpenDBRequest;try{request=this.factory!.open('p2p-offramp-accepted-releases',1);}catch{fail();return;}
      request.onupgradeneeded=()=>{if(!request.result.objectStoreNames.contains('accepted'))request.result.createObjectStore('accepted');};
      request.onerror=fail;request.onblocked=fail;
      request.onsuccess=()=>{
        const db=request.result;
        if(this.#closed||failed||this.#database!==opening){db.close();fail();return;}
        this.#cancelOpen=undefined;
        db.onversionchange=()=>this.close();
        resolve(db);
      };
    });
    this.#database=opening;this.#cancelOpen=cancel;
    // Failed attempts are retryable only through a later explicit operation. Late native results cannot replace it.
    // Attach an engine-level await observer (avoids Promise.prototype.then & Promise[Symbol.species]) so orphaned rejections never crash.
    void (async()=>{try{await opening;}catch{if(this.#database===opening){this.#database=undefined;this.#cancelOpen=undefined;}}})();
    return opening;
  }
  #waitForOpen(signal:AbortSignal):Promise<IDBDatabase>{
    // Retire only this operation. Other callers and later explicit operations share the native open.
    const opening=this.#open();
    return new NativePromise<IDBDatabase>((resolve,reject)=>{
      let settled=false;
      const finishResolve=(db:IDBDatabase)=>{if(settled)return;settled=true;removeAbortListener(signal,abort);resolve(db);};
      const finishReject=(error:unknown)=>{if(settled)return;settled=true;removeAbortListener(signal,abort);reject(error);};
      const abort=()=>{finishReject(NativeError('CANCELLED'));};
      try{addAbortListener(signal,abort);}catch{finishReject(NativeError('CANCELLED'));return;}
      void (async()=>{try{finishResolve(await opening);}catch(error){finishReject(error);}})();
      if(isAborted(signal))abort();
    });
  }
  async #run<T>(mode:IDBTransactionMode,signal:AbortSignal,work:(store:IDBObjectStore,finish:(value:T)=>void)=>void):Promise<T>{
    if(isAborted(signal)||this.#closed)throw NativeError('CANCELLED');const db=await this.#waitForOpen(signal);if(isAborted(signal)||this.#closed)throw NativeError('CANCELLED');
    return await new NativePromise<T>((resolve,reject)=>{
      let tx:IDBTransaction;
      try{tx=db.transaction('accepted',mode,STRICT_TX_OPTIONS);}catch{reject(NativeError('STORAGE_UNAVAILABLE'));return;}
      reflectApply(setAdd,this.#transactions,[tx]);let output:T,done=false,settled=false;
      const end=()=>{reflectApply(setDelete,this.#transactions,[tx]);removeAbortListener(signal,abort);};
      const resolveOnce=(value:T)=>{if(settled)return;settled=true;end();resolve(value);};
      const rejectOnce=(error:Error)=>{if(settled)return;settled=true;end();reject(error);};
      const abort=()=>{try{tx.abort();}catch{rejectOnce(NativeError(isAborted(signal)?'CANCELLED':'STORAGE_UNAVAILABLE'));}};
      try{addAbortListener(signal,abort);}catch{abort();rejectOnce(NativeError('CANCELLED'));return;}
      tx.oncomplete=()=>{if(!done)rejectOnce(NativeError('STORAGE_UNAVAILABLE'));else resolveOnce(output);};
      tx.onerror=tx.onabort=()=>{rejectOnce(NativeError(isAborted(signal)?'CANCELLED':'STORAGE_UNAVAILABLE'));};
      try{if(isAborted(signal))abort();else work(tx.objectStore('accepted'),value=>{output=value;done=true;});}catch{abort();}
    });
  }
  read(signal:AbortSignal):Promise<AcceptedRelease|null>{return this.#run('readonly',signal,(store,finish)=>{const get=store.get(this.channel+'\n'+this.keyId);get.onsuccess=()=>{try{finish(acceptedRelease(get.result===undefined?null:get.result,this.channel,this.keyId));}catch{get.transaction?.abort();}};});}
  async advance(expected:AcceptedRelease|null,next:AcceptedRelease,signal:AbortSignal,current:()=>void):Promise<'written'|'same'|'conflict'>{
    const before=acceptedRelease(expected,this.channel,this.keyId),after=acceptedRelease(next,this.channel,this.keyId);if(!after)throw NativeError('STORAGE_UNAVAILABLE');
    return await this.#run('readwrite',signal,(store,finish)=>{const key=this.channel+'\n'+this.keyId,get=store.get(key);get.onsuccess=()=>{try{reflectApply(current,undefined,[]);if(isAborted(signal)||this.#closed)throw NativeError();const actual=acceptedRelease(get.result===undefined?null:get.result,this.channel,this.keyId);
      if(same(actual,after)){finish('same');return;}if(!same(actual,before)||actual&&after.sequence<=actual.sequence){finish('conflict');return;}
      reflectApply(current,undefined,[]);if(isAborted(signal)||this.#closed)throw NativeError();store.put(after,key);finish('written');}catch{get.transaction?.abort();}};});
  }
  close():void{if(this.#closed)return;this.#closed=true;const database=this.#database;this.#database=undefined;this.#cancelOpen?.();this.#cancelOpen=undefined;reflectApply(setForEach,this.#transactions,[(tx:IDBTransaction)=>{try{tx.abort();}catch{}}]);if(database)void (async()=>{try{(await database).close();}catch{}})();}
}
