import {createCoreError,createOperationId} from '../../domain/index.ts';
import {parseStrictJsonBytes} from '../../schemas/index.ts';
import type {CoreErrorCode,CoreResult} from '../../schemas/index.ts';
import type {UnverifiedInput} from './types.ts';
const nativeReflectApply=Reflect.apply,nativeOwnKeys=Reflect.ownKeys;
const nativeHasOwn=Object.hasOwn,nativeDefineProperty=Object.defineProperty,nativeGetPrototypeOf=Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor=Object.getOwnPropertyDescriptor,nativeObjectIs=Object.is;
const nativeCreate=Object.create,nativeFreeze=Object.freeze,nativeObjectProto=Object.prototype;
const nativeIsArray=Array.isArray,nativeArrayProto=Array.prototype,NativeArray=Array,NativeString=String;
const nativeIsSafeInteger=Number.isSafeInteger,NativeUint8Array=Uint8Array,NativeUint8ArrayProto=Uint8Array.prototype;
const nativeArrayBufferProto=ArrayBuffer.prototype;
const nativeWeakMapGet=WeakMap.prototype.get,nativeWeakMapSet=WeakMap.prototype.set;
const nativeRegExpTest=RegExp.prototype.test,nativeCharCodeAt=String.prototype.charCodeAt;
const nativeCrypto=globalThis.crypto;
const nativeGetRandomValues=nativeCrypto&&typeof nativeCrypto.getRandomValues==='function'?nativeCrypto.getRandomValues.bind(nativeCrypto):undefined;
const HEX_CHARS='0123456789abcdef';
const LONE_SURROGATE_RE=/[\uD800-\uDFFF]/u;
const failures=new WeakMap<object,CoreErrorCode>();
export function reject(code:CoreErrorCode='INVALID_INPUT'):never {const error=new Error('Proof input unavailable.');nativeReflectApply(nativeWeakMapSet,failures,[error,code]);throw error;}
function safeOperationId():string{
  try{return createOperationId();}
  catch{
    const bytes=new NativeUint8Array(16);
    try{
      if(nativeGetRandomValues){try{nativeGetRandomValues(bytes);}catch{/* Best-effort fallback correlation ID. */}}
      let out='';
      for(let i=0;i<16;i++){const b=bytes[i]!;out+=HEX_CHARS[b>>4]!+HEX_CHARS[b&15]!;}
      return out;
    }finally{nativeReflectApply(fill,bytes,[0]);}
  }
}
export function checked<T>(work:()=>T):CoreResult<T>{try{return nativeFreeze({ok:true,value:work()});}catch(error){
  const code=typeof error==='object'&&error!==null?(nativeReflectApply(nativeWeakMapGet,failures,[error]) as CoreErrorCode|undefined)??'INVALID_INPUT':'INVALID_INPUT';
  return nativeFreeze({ok:false,error:createCoreError(code,{operationId:safeOperationId(),readOnly:true})});}}
export function unverified<T>(data:T):UnverifiedInput<T>{return nativeFreeze({kind:'unverified-proof-input',data,compatibilityAvailable:false,sourceAuthenticated:false,semanticCoverage:false,proofVerified:false,receiptAuthority:false,economicPreparationAllowed:false});}
function hasKey(keys:readonly string[],target:string):boolean{
  for(let i=0;i<keys.length;i++)if(keys[i]===target)return true;
  return false;
}
export function record(input:unknown,required:readonly string[],optional:readonly string[]=[]):Record<string,unknown>{
  if(typeof input!=='object'||input===null||nativeIsArray(input))return reject();
  const proto=nativeGetPrototypeOf(input);
  if(proto!==nativeObjectProto&&proto!==null)return reject();
  const keys=nativeOwnKeys(input),totalAllowed=required.length+optional.length;
  if(keys.length>totalAllowed)return reject();
  for(let i=0;i<keys.length;i++){
    const key=keys[i];
    if(typeof key!=='string'||(!hasKey(required,key)&&!hasKey(optional,key)))return reject();
  }
  const out:Record<string,unknown>=nativeCreate(null);
  for(let i=0;i<required.length;i++){
    const key=required[i]!,d=nativeGetOwnPropertyDescriptor(input,key);
    if(!d||!d.enumerable||!nativeHasOwn(d,'value'))return reject();
    out[key]=d.value;
  }
  for(let i=0;i<optional.length;i++){
    const key=optional[i]!,d=nativeGetOwnPropertyDescriptor(input,key);
    if(!d)continue;
    if(!d.enumerable||!nativeHasOwn(d,'value'))return reject();
    out[key]=d.value;
  }
  return out;
}
export function integer(input:unknown,max:number):number{return typeof input==='number'&&nativeIsSafeInteger(input)&&!nativeObjectIs(input,-0)&&input>=0&&input<=max?input:reject();}
const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const nativeEncode=TextEncoder.prototype.encode,nativeDecode=TextDecoder.prototype.decode;
export function text(input:unknown,max:number,nonempty=true):string{
  if(typeof input!=='string'||input.length>max||nonempty&&!input.length)return reject();
  if(nativeReflectApply(nativeRegExpTest,LONE_SURROGATE_RE,[input]))return reject();
  if(utf8Length(input)>max)return reject('LIMIT_EXCEEDED');
  return input;
}
export const utf8Length=(input:string):number=>nativeReflectApply(length,nativeReflectApply(nativeEncode,encoder,[input]),[]) as number;
export function utf8(bytes:Uint8Array):string{let decoded:string;try{decoded=nativeReflectApply(nativeDecode,decoder,[bytes]);}catch{return reject();}if(nativeReflectApply(nativeCharCodeAt,decoded,[0])===0xfeff)return reject();return decoded;}
const typed=nativeGetPrototypeOf(NativeUint8ArrayProto) as object;
const nativeToStringTag=nativeGetOwnPropertyDescriptor(typed,Symbol.toStringTag)!.get!;
const nativeTypedAt=(typed as {at:(index:number)=>unknown}).at;
const length=nativeGetOwnPropertyDescriptor(typed,'byteLength')!.get!;
const buffer=nativeGetOwnPropertyDescriptor(typed,'buffer')!.get!;
const offset=nativeGetOwnPropertyDescriptor(typed,'byteOffset')!.get!;
const bufferLength=nativeGetOwnPropertyDescriptor(nativeArrayBufferProto,'byteLength')!.get!;
const bufferDetached=nativeGetOwnPropertyDescriptor(nativeArrayBufferProto,'detached')?.get;
const set=NativeUint8ArrayProto.set,fill=NativeUint8ArrayProto.fill;
/** Borrow only; no shared/detached/OOB/proxy/foreign/subclass views. */
export function view(input:unknown,max:number):Uint8Array<ArrayBuffer>{
  if(typeof input!=='object'||input===null)return reject();
  let size:number,backing:ArrayBuffer,byteOffset:number;
  try{
    if(nativeReflectApply(nativeToStringTag,input,[])!=='Uint8Array')return reject();
    if(nativeGetPrototypeOf(input)!==NativeUint8ArrayProto)return reject();
    nativeReflectApply(nativeTypedAt,input,[0]);
    size=nativeReflectApply(length,input,[]) as number;
    backing=nativeReflectApply(buffer,input,[]) as ArrayBuffer;
    if(nativeGetPrototypeOf(backing)!==nativeArrayBufferProto)return reject();
    nativeReflectApply(bufferLength,backing,[]);
    if(bufferDetached&&nativeReflectApply(bufferDetached,backing,[])===true)return reject();
    byteOffset=nativeReflectApply(offset,input,[]) as number;
  }catch{return reject();}
  if(size>max)return reject('LIMIT_EXCEEDED');
  return new NativeUint8Array(backing,byteOffset,size);
}
export function copy(input:Uint8Array<ArrayBuffer>):Uint8Array<ArrayBuffer>{const size=nativeReflectApply(length,input,[]) as number;const output=new NativeUint8Array(size);nativeReflectApply(set,output,[input]);return output;}
export function wipe(input:Uint8Array|undefined):void{try{if(input)nativeReflectApply(fill,input,[0]);}catch{/* Detached buffers are already inaccessible. */}}
export function json(input:unknown):unknown {const bytes=view(input,32768);return parseStrictJsonBytes(bytes,32768);}
export function list(input:unknown,max:number):unknown[]{
  if(!nativeIsArray(input)||nativeGetPrototypeOf(input)!==nativeArrayProto)return reject();
  const size=nativeGetOwnPropertyDescriptor(input,'length');if(!size||!nativeHasOwn(size,'value'))return reject();
  const count=integer(size.value,max),keys=nativeOwnKeys(input);if(keys.length!==count+1)return reject();
  const out:unknown[]=new NativeArray<unknown>(count);
  for(let i=0;i<count;i++){
    const d=nativeGetOwnPropertyDescriptor(input,NativeString(i));if(!d||!d.enumerable||!nativeHasOwn(d,'value'))return reject();
    const desc=nativeCreate(null) as PropertyDescriptor;desc.value=d.value;desc.enumerable=true;desc.writable=true;desc.configurable=true;
    nativeDefineProperty(out,i,desc);
  }
  return out;
}
