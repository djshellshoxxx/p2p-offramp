/** Compiled PUBLIC conformance fixture. No TLS, provider, wallet, storage or network driver. */
import {parseWorkerCommand,PUBLIC_RESOURCE_PROFILE,type JobIdentity,type ProofWorkerReply} from '../src/protocol.ts';
import {G29_BUDGET} from '../src/budget.ts';
declare const self:DedicatedWorkerGlobalScope;

const NativeUint8Array=Uint8Array;
const NativeDataView=DataView;
const NativeError=Error;
const objectGetPrototypeOf=Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor=Object.getOwnPropertyDescriptor;
const objectHasOwn=Object.hasOwn;
const arrayBufferIsView=ArrayBuffer.isView;
const reflectApply=Reflect.apply;
const typedArrayPrototype=objectGetPrototypeOf(NativeUint8Array.prototype) as object;
const typedArrayTagGet=objectGetOwnPropertyDescriptor(typedArrayPrototype,Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet=objectGetOwnPropertyDescriptor(typedArrayPrototype,'byteLength')!.get!;
const typedArrayBufferGet=objectGetOwnPropertyDescriptor(typedArrayPrototype,'buffer')!.get!;
const typedArrayFill=NativeUint8Array.prototype.fill;
const dataViewSetUint32=NativeDataView.prototype.setUint32;
const perfTarget=typeof performance==='object'&&performance!==null?performance:undefined;
const perfNow=perfTarget&&typeof perfTarget.now==='function'?perfTarget.now:undefined;
const wasmTarget=typeof WebAssembly==='object'&&WebAssembly!==null?WebAssembly:undefined;
const wasmInstantiate=wasmTarget&&typeof wasmTarget.instantiate==='function'?wasmTarget.instantiate:undefined;
const workerPostMessage=self.postMessage;
const workerClose=self.close;
const workerAddEventListener=self.addEventListener;
const MAX_WITNESS_BYTES=G29_BUDGET.maxWitnessBytes;
const MAX_PROOF_BYTES=G29_BUDGET.maxProofBytes;

function isNativeUint8Array(value:unknown):value is Uint8Array{
  if(typeof value!=='object'||value===null||!arrayBufferIsView(value))return false;
  try{return reflectApply(typedArrayTagGet,value,[])==='Uint8Array';}
  catch{return false;}
}
function zeroBytes(bytes:Uint8Array):void{
  try{reflectApply(typedArrayFill,bytes,[0]);}catch{/* Detached or non-writable buffer. */}
}
function makeSingleByte(value:number):Uint8Array<ArrayBuffer>{
  const out=new NativeUint8Array(1);
  out[0]=value&255;
  return out;
}

let identity:JobIdentity|undefined,phase:'idle'|'ready'|'running'|'closed'='idle';
const send=(reply:ProofWorkerReply):void=>{
  const transfer=reply.kind==='result'?[reflectApply(typedArrayBufferGet,reply.result,[]) as ArrayBuffer]:[];
  reflectApply(workerPostMessage,self,[reply,transfer]);
};
const failure=(code:'INVALID_INPUT'|'INTEGRITY_FAILURE'|'UNSUPPORTED_PROVIDER'):void=>{
  if(identity)send({...identity,kind:'failed',code});phase='closed';
};
function execute(input:Uint8Array<ArrayBuffer>):void{
  if(!identity)return;const id=identity;
  const inputLen=reflectApply(typedArrayByteLengthGet,input,[]) as number;
  const mode=inputLen>0?input[0]!:0;
  try{
    if(mode===1){
      // Deliberately ignores cooperative messages during a finite five-second CPU task.
      const now=()=>perfNow&&perfTarget?(reflectApply(perfNow,perfTarget,[]) as number):Date.now();
      const started=now();let sum=0;
      while(now()-started<5_000)for(let i=0;i<10_000;i++)sum=(sum+i)>>>0;
      send({...id,kind:'result',result:makeSingleByte(sum)});
    }else if(mode===2){
      // Native event loop remains alive, but no heartbeat/result is emitted.
    }else if(mode===3){send({...id,kind:'result',result:new NativeUint8Array(MAX_PROOF_BYTES+1)});
    }else if(mode===4){send({...id,generation:id.generation+1,kind:'progress',progress:1});
    }else if(mode===5){for(let i=0;i<300;i++)send({...id,kind:'progress',progress:1});
    }else if(mode===6){throw new NativeError('Public resource fixture crash.');
    }else if(mode===7){
      // This is a separate unsupported-path probe, never a JS fallback after WASM failure.
      const header=new NativeUint8Array(8);
      header[0]=0;header[1]=97;header[2]=115;header[3]=109;header[4]=1;header[5]=0;header[6]=0;header[7]=0;
      void (async ()=>{
        if(!wasmTarget||!wasmInstantiate){failure('UNSUPPORTED_PROVIDER');return;}
        try{
          await (reflectApply(wasmInstantiate,wasmTarget,[header]) as Promise<unknown>);
          failure('INTEGRITY_FAILURE');
        }catch{
          failure('UNSUPPORTED_PROVIDER');
        }
      })();
    }else if(mode===8){
      reflectApply(workerPostMessage,self,[{...id,kind:'result',result:makeSingleByte(1),verified:true}]);
    }else if(mode===9){setInterval(()=>send({...id,kind:'progress',progress:1}),5);
    }else{
      let sum=0;for(let i=0;i<inputLen;i++)sum=(sum+input[i]!)>>>0;
      const output=new NativeUint8Array(4);
      const view=new NativeDataView(reflectApply(typedArrayBufferGet,output,[]) as ArrayBuffer);
      reflectApply(dataViewSetUint32,view,[0,sum]);
      send({...id,kind:'result',result:output});
    }
  }finally{zeroBytes(input);}
}
reflectApply(workerAddEventListener,self,['message',(event:MessageEvent)=>{
  let data:unknown;
  try{data=event.data;}catch{failure('INVALID_INPUT');return;}
  const parsed=parseWorkerCommand(data);
  try{
    const raw=typeof data==='object'&&data!==null?objectGetOwnPropertyDescriptor(data,'input'):undefined;
    if(raw&&objectHasOwn(raw,'value')&&isNativeUint8Array(raw.value)){
      const byteLength=reflectApply(typedArrayByteLengthGet,raw.value,[]) as number;
      if(byteLength<=MAX_WITNESS_BYTES)zeroBytes(raw.value);
    }
  }catch{/* Foreign malformed messages do not acquire a job. */}
  if(!parsed.ok){failure('INVALID_INPUT');return;}
  const command=parsed.value;
  if(command.kind==='cancel'){phase='closed';reflectApply(workerClose,self,[]);return;}
  if(command.kind==='init'){
    if(phase!=='idle'){failure('INTEGRITY_FAILURE');return;}
    identity={v:1,jobId:command.jobId,generation:command.generation};
    if(command.profileId!==PUBLIC_RESOURCE_PROFILE){failure('UNSUPPORTED_PROVIDER');return;}
    phase='ready';send({...identity,kind:'ready'});return;
  }
  if(phase!=='ready'||!identity||command.jobId!==identity.jobId||command.generation!==identity.generation){zeroBytes(command.input);failure('INTEGRITY_FAILURE');return;}
  phase='running';execute(command.input);
}]);
reflectApply(workerAddEventListener,self,['messageerror',()=>{failure('INTEGRITY_FAILURE');reflectApply(workerClose,self,[]);}]);
