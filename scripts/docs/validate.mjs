/** Offline engineering consistency only. Never semantic review or wiki publication. */
import {lstat,open}from'node:fs/promises';
import{constants,realpathSync}from'node:fs';
import{execFileSync}from'node:child_process';
import{createHash}from'node:crypto';
import{resolve,dirname,relative,isAbsolute,sep}from'node:path';
import{fileURLToPath}from'node:url';
import{types}from'node:util';
import{parseClaimsBytes,safeClaimPath,projectClaimsRegister,CLAIM_CATALOG,CLAIM_COPY_BINDINGS}from'../../packages/claims/index.ts';
import{parseStrictJsonBytes}from'../../packages/schemas/index.ts';
import{claimCopyTextsFromSource}from'./copy-source.mjs';
import{isMain}from'../lib/is-main.mjs';
import{resolveTool}from'../lib/tool-path.mjs';
/** Global link bound across all pages; per-page extraction stays at 128. */
const MAX_LINKS_TOTAL=256;
const SAFE_ENV_KEYS=Object.freeze(['PATH','HOME','USER','LOGNAME','LANG','LC_ALL','LC_CTYPE','TMPDIR','TEMP','TMP','SYSTEMROOT','COMSPEC','WINDIR']);
const nativeGetPrototypeOf=Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor=Object.getOwnPropertyDescriptor;
const nativeHasOwn=Object.hasOwn;
const nativeOwnKeys=Reflect.ownKeys;
const DISALLOWED_URL_CHARS=/[\s\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
const FORBIDDEN_CLAIM_RE=/^[ \t\v\f\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]*(?:This app is|We provide|Guaranteed)[ \t\v\f\n\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]+(?:anonymous|trustless fiat|audited|guaranteed recovery)/im;
const ROOT=fileURLToPath(new URL('../../',import.meta.url)), sha=b=>createHash('sha256').update(b).digest('hex');
// Hash the exact UTF-8 bytes, including any leading BOM.
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const refuse=()=>{throw Error('DOCS_STALE');
};
const decodeUtf8=bytes=>{try{return utf8.decode(bytes);}catch{return refuse();}};
function exact(v,keys ) {
  if(!v||typeof v!=='object'||types.isProxy(v))refuse();
  const proto=nativeGetPrototypeOf(v);
  if(proto!==Object.prototype&&proto!==null)refuse();
  const own=nativeOwnKeys(v);
  if(own.length!==keys.length)refuse();
  for(const key of keys){
    const descriptor=nativeGetOwnPropertyDescriptor(v,key);
    if(!descriptor||!nativeHasOwn(descriptor,'value')||!nativeHasOwn(descriptor,'enumerable')||descriptor.enumerable!==true)refuse();
  }
  return v;
}
function safeGitEnv() {
  const env=Object.create(null);
  for(const key of SAFE_ENV_KEYS){
    if(!nativeHasOwn(process.env,key))continue;
    const value=process.env[key];
    if(typeof value==='string'&&value.length>0&&!value.includes('\0'))env[key]=value;
  }
  env.GIT_CONFIG_GLOBAL=process.platform==='win32'?'NUL':'/dev/null';
  env.GIT_CONFIG_NOSYSTEM='1';
  env.GIT_TERMINAL_PROMPT='0';
  env.GIT_NO_REPLACE_OBJECTS='1';
  return env;
}
function normalizeNewlines(text) {
  return text.replace(/\r\n?/g,'\n').replace(/[\u2028\u2029]/g,'\n');
}
function isHorizSpace(code) {
  return code===9||code===11||code===12||code===32||code===160||code===0x1680||(code>=0x2000&&code<=0x200a)||code===0x202f||code===0x205f||code===0x3000||code===0xfeff;
}
function isAnySpace(code) {
  return code===10||isHorizSpace(code);
}
/** Linear-time check matching the closed authored Markdown grammar (no fences, HTML tags, or reference links). */
function hasDisallowedMarkdown(normalized) {
  if(normalized.includes('```')||normalized.includes('~~~'))return true;
  let cursor=0;
  while(cursor<normalized.length){
    const open=normalized.indexOf('<',cursor);
    if(open<0)break;
    const close=normalized.indexOf('>',open+1);
    if(close<0)break;
    if(close>open+1)return true;
    cursor=close+1;
  }
  // Reference link definition: /^\s*\[[^\]]+\]:/m (strictly O(N) via monotonic nextClose).
  let lineStart=0;
  let nextClose=-1;
  while(lineStart<normalized.length){
    let pos=lineStart;
    while(pos<normalized.length&&isHorizSpace(normalized.charCodeAt(pos)))pos++;
    if(pos<normalized.length&&normalized[pos]==='['){
      if(nextClose<=pos){
        nextClose=normalized.indexOf(']',pos+1);
        if(nextClose<0)break;
      }
      if(nextClose>pos+1&&normalized[nextClose+1]===':')return true;
    }
    const nl=normalized.indexOf('\n',pos);
    if(nl<0)break;
    lineStart=nl+1;
  }
  // Reference-style link: /\[[^\]]*\]\s*\[[^\]]*\]/ (strictly O(N)).
  cursor=0;
  while(cursor<normalized.length){
    const open1=normalized.indexOf('[',cursor);
    if(open1<0)break;
    const close1=normalized.indexOf(']',open1+1);
    if(close1<0)break;
    let pos=close1+1;
    while(pos<normalized.length&&isAnySpace(normalized.charCodeAt(pos)))pos++;
    if(pos<normalized.length&&normalized[pos]==='['){
      if(normalized.indexOf(']',pos+1)>=0)return true;
      break;
    }
    cursor=close1+1;
  }
  return false;
}
function validateRemoteHttpsTarget(target) {
  if(!target.startsWith('https://')||DISALLOWED_URL_CHARS.test(target)||target.includes('\\'))refuse();
  const afterScheme=target.slice('https://'.length);
  const authorityEnd=afterScheme.search(/[/?#]/);
  const authority=authorityEnd<0?afterScheme:afterScheme.slice(0,authorityEnd);
  if(!authority||authority.includes('@'))refuse();
  let parsed;
  try { parsed=new URL(target); } catch { refuse(); }
  if(parsed.protocol!=='https:'||!parsed.hostname||parsed.username!==''||parsed.password!=='')refuse();
}
function normalizedRelativePath(resolvedRoot,fullPath) {
  const rel=relative(resolvedRoot,fullPath);
  const posix=sep==='\\'?rel.split(sep).join('/'):rel;
  if(!posix||posix==='..'||posix.startsWith('../')||isAbsolute(rel)||posix.includes('\\'))refuse();
  return posix;
}
/** Closed inline-link extraction; every delimiter search advances the cursor. */
export function docLinkTargets(text) {
  if(typeof text!=='string'||Buffer.byteLength(text)>65536)refuse();
  const targets=[];
  let cursor=0;
  while(cursor<text.length) {
    const label=text.indexOf('[',cursor);
    if(label<0)break;
    const close=text.indexOf(']',label+1);
    if(close<0)break;
    cursor=close+1;
    if(text[cursor]!=='(')continue;
    const start=cursor+1,end=text.indexOf(')',start);
    if(end<0)break;
    cursor=end+1;
    if(end===start)continue;
    if(targets.length>=128||end-start>240)refuse();
    targets.push(text.slice(start,end));
  }
  return targets;
}
async function file(resolvedRoot,rootIdentity,path,max=1048576 ) {
  try { safeClaimPath(path); } catch { refuse(); }
  const fullPath=resolve(resolvedRoot,path);
  normalizedRelativePath(resolvedRoot,fullPath);
  const rootNow=await lstat(resolvedRoot,{bigint:true});
  if(rootNow.isSymbolicLink()||!rootNow.isDirectory()||rootNow.dev!==rootIdentity.dev||rootNow.ino!==rootIdentity.ino)refuse();
  const parts=path.split('/');
  const dirChecks=[];
  let before;
  for (let i=1; i<=parts.length; i++) {
    const currentPath=resolve(resolvedRoot,...parts.slice(0,i));
    const stat=await lstat(currentPath,{bigint:true});
    if(stat.isSymbolicLink())refuse();
    if(i===parts.length ) {
      if(!stat.isFile()||stat.size>BigInt(max))refuse();
      before=stat;
    } else {
      if(!stat.isDirectory())refuse();
      dirChecks.push({path:currentPath,dev:stat.dev,ino:stat.ino});
    }
  }
  const handle=await open(fullPath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await handle.stat({bigint:true});
    if(!stat.isFile()||stat.dev!==before.dev||stat.ino!==before.ino||stat.size!==before.size)refuse();
    const rootAfterOpen=await lstat(resolvedRoot,{bigint:true});
    if(rootAfterOpen.isSymbolicLink()||!rootAfterOpen.isDirectory()||rootAfterOpen.dev!==rootIdentity.dev||rootAfterOpen.ino!==rootIdentity.ino)refuse();
    for(const dir of dirChecks){
      const current=await lstat(dir.path,{bigint:true});
      if(current.isSymbolicLink()||!current.isDirectory()||current.dev!==dir.dev||current.ino!==dir.ino)refuse();
    }
    const buffer=Buffer.alloc(max+1);
    let length=0;
    while(length<buffer.length ) {
      const {bytesRead}=await handle.read(buffer,length,buffer.length-length,null);
      if(!bytesRead)break;
      length+=bytesRead;
    }
    const after=await handle.stat({bigint:true});
    if(length>max||BigInt(length)!==stat.size||after.size!==stat.size||after.mtimeNs!==stat.mtimeNs||after.ctimeNs!==stat.ctimeNs)refuse();
    const leafAfter=await lstat(fullPath,{bigint:true});
    if(leafAfter.isSymbolicLink()||!leafAfter.isFile()||leafAfter.dev!==stat.dev||leafAfter.ino!==stat.ino)refuse();
    return buffer.subarray(0,length);
  } finally {
    await handle.close();
  }
}
export async function inspectDocs(root=ROOT ) {
  if(typeof root!=='string'||!root||root.includes('\0'))refuse();
  const resolvedRoot=resolve(root);
  let rootStat;
  try { rootStat=await lstat(resolvedRoot,{bigint:true}); } catch { refuse(); }
  if(rootStat.isSymbolicLink()||!rootStat.isDirectory())refuse();
  const rootIdentity={dev:rootStat.dev,ino:rootStat.ino};
  let registerBytes;
  try { registerBytes=await file(resolvedRoot,rootIdentity,'docs/wiki-source/claims-register.json',65536); } catch { refuse(); }
  let register;
  try { register=exact(parseStrictJsonBytes(new Uint8Array(registerBytes),65536),['version','sourceCommit','reviewers','approvedRelease','claims','evidence','copySource','copyKeys']); } catch { refuse(); }
  if(register.version!==1||! /^[0-9a-f]{40}$/.test(register.sourceCommit)||!Array.isArray(register.reviewers)||register.reviewers.length||register.approvedRelease!==null)refuse();
  let claims;
  try { claims=parseClaimsBytes(new TextEncoder().encode(JSON.stringify({version:1,claims:register.claims}))); } catch { refuse(); }
  const ids=new Set(claims.map(c=>c.id));
  if(claims.length!==CLAIM_CATALOG.length||claims.some(c=>{
    const known=CLAIM_CATALOG.find(k=>k.id===c.id&&k.capability===c.capability);
    return !known||JSON.stringify(known.evidencePaths)!==JSON.stringify(c.evidencePaths)||(known.availability==='unsupported'&&c.status!=='unsupported');
  }))refuse();
  if(claims.some(c=>c.reviewedAt!==null||!['proposed','unsupported'].includes(c.status)))refuse();
  if(!Array.isArray(register.evidence)||register.evidence.length>128||!Array.isArray(register.copyKeys)||register.copyKeys.length>128)refuse();
  if(register.evidence.length!==CLAIM_CATALOG.reduce((n,c)=>n+c.evidencePaths.length,0)||register.copyKeys.length!==claims.length)refuse();
  const paths=new Set(),stale=new Set();
  // Evidence rows bind the bytes at the immutable sourceCommit (strict). Current bytes that drifted since
  // then, for example a later edit by another owner, are reported stale and never presented as current.
  const gitEnv=safeGitEnv();
  const git=(args)=>execFileSync(resolveTool('git'),['--no-replace-objects',...args],Object.assign(Object.create(null),{cwd:resolvedRoot,env:gitEnv,maxBuffer:1048576,stdio:['ignore','pipe','pipe'],timeout:30000,shell:false}));
  let top,shallow,commitType;
  try {
    top=git(['rev-parse','--show-toplevel']).toString('utf8').trim();
    shallow=git(['rev-parse','--is-shallow-repository']).toString('utf8').trim();
    commitType=git(['cat-file','-t',register.sourceCommit]).toString('utf8').trim();
  } catch { refuse(); }
  let realTop,realRoot;
  try { realTop=realpathSync(top); realRoot=realpathSync(resolvedRoot); } catch { refuse(); }
  if(realTop!==realRoot||shallow!=='false'||commitType!=='commit')refuse();
  const committedBytes=(path)=>{ try { return git(['cat-file','blob',`${register.sourceCommit}:${path}`]); } catch { return refuse(); } };
  const committedHash=(path)=>sha(committedBytes(path));
  const unreadable=[];
  const currentBytes=async path=>{
    try { return await file(resolvedRoot,rootIdentity,path); }
    catch { unreadable.push(path); return null; }
  };
  for(const item of register.evidence ) {
    exact(item,['path','sha256']);
    if(paths.has(item.path)||! /^[0-9a-f]{64}$/.test(item.sha256))refuse();
    paths.add(item.path);
    try { safeClaimPath(item.path); } catch { refuse(); }
    if(committedHash(item.path)!==item.sha256)refuse();
    const bytes=await currentBytes(item.path);
    if(!bytes||sha(bytes)!==item.sha256)stale.add(item.path);
  }
  for(const claim of claims)if(claim.evidencePaths.some(p=>!paths.has(p)))refuse();
  exact(register.copySource,['path','sha256']);
  if(register.copySource.path!=='apps/web/src/ui/locale/en.ts'||typeof register.copySource.sha256!=='string'||! /^[0-9a-f]{64}$/.test(register.copySource.sha256))refuse();
  const copyBytes=committedBytes(register.copySource.path);
  if(sha(copyBytes)!==register.copySource.sha256)refuse();
  const copyTexts=claimCopyTextsFromSource(copyBytes);
  const workingCopy=await currentBytes(register.copySource.path);
  const copyStale=!workingCopy||sha(workingCopy)!==register.copySource.sha256;
  const ascii=(a,b)=>a<b?-1:a>b?1:0;
  let changedCopyKeys=[];
  if(copyStale){
    stale.add(register.copySource.path);
    // Diagnose the same bytes we hashed. Text equality never clears whole-file staleness.
    try {
      const currentTexts=claimCopyTextsFromSource(workingCopy);
      changedCopyKeys=Object.keys(copyTexts).filter(key=>currentTexts[key]!==copyTexts[key]).sort(ascii);
    } catch { changedCopyKeys=null; }
  }

  const keys=new Set(),staleClaimIds=new Set();
  for(const item of register.copyKeys ) {
    exact(item,['key','claimId','sourceTextSha256']);
    if(typeof item.key!=='string'||! /^[A-Za-z0-9._-]{1,64}$/.test(item.key)||keys.has(item.key)||!ids.has(item.claimId)||!nativeHasOwn(CLAIM_COPY_BINDINGS,item.key)||CLAIM_COPY_BINDINGS[item.key]!==item.claimId||typeof item.sourceTextSha256!=='string'||! /^[0-9a-f]{64}$/.test(item.sourceTextSha256))refuse();
    keys.add(item.key);
    // Recorded text always binds the immutable catalog, even when current source has legitimately drifted.
    if(sha(copyTexts[item.key])!==item.sourceTextSha256)refuse();
    // Every claim bound to a copy source that drifted from its recorded bytes is not current.
    if(copyStale)staleClaimIds.add(item.claimId);
  }
  for(const claim of claims)if(claim.evidencePaths.some(p=>stale.has(p)))staleClaimIds.add(claim.id);
  let manifestBytes;
  try { manifestBytes=await file(resolvedRoot,rootIdentity,'docs/wiki-source/docs-manifest.json',65536); } catch { refuse(); }
  let manifest;
  try { manifest=exact(parseStrictJsonBytes(new Uint8Array(manifestBytes),65536),['version','releaseId','sourceCommit','dirtyDraft','reviewers','approvedRelease','documents','linkReportDigest']); } catch { refuse(); }
  if(manifest.version!==1||manifest.releaseId!=='local-unapproved-draft'||manifest.sourceCommit!==register.sourceCommit||manifest.dirtyDraft!==true||!Array.isArray(manifest.reviewers)||manifest.reviewers.length||manifest.approvedRelease!==null||!Array.isArray(manifest.documents)||manifest.documents.length!==7)refuse();
  const reports=[],seen=new Set(),topics=new Set();
  const expectedTopics=['Home','Getting-Started','Privacy-and-Recovery','Wallet-and-QR-Safety','Architecture-and-Development','Codespaces-Test-Lab','Security-and-Release'];
  for(const doc of manifest.documents ) {
    exact(doc,['locale','topic','sourcePath','sha256','implementedCapabilities','lastVerifiedRelease']);
    if(doc.locale!=='en'||!expectedTopics.includes(doc.topic)||doc.sourcePath!==`docs/wiki-source/${doc.topic}.md`||typeof doc.topic!=='string'||! /^[A-Za-z0-9-]{1,64}$/.test(doc.topic)||seen.has(doc.sourcePath)||topics.has(doc.topic)||doc.lastVerifiedRelease!==null||!Array.isArray(doc.implementedCapabilities)||doc.implementedCapabilities.length>32||new Set(doc.implementedCapabilities).size!==doc.implementedCapabilities.length||doc.implementedCapabilities.some(id=>!claims.some(c=>c.capability===id)))refuse();
    seen.add(doc.sourcePath);
    topics.add(doc.topic);
    if(!/^docs\/wiki-source\/[A-Za-z0-9-]+\.md$/.test(doc.sourcePath))refuse();
    let docBytes;
    try { docBytes=await file(resolvedRoot,rootIdentity,doc.sourcePath,65536); } catch { refuse(); }
    const text=decodeUtf8(docBytes);
    if(sha(docBytes)!==doc.sha256)refuse();
    const normalized=normalizeNewlines(text);
    // Closed authored grammar: unverified examples, HTML and reference links are refused.
    if (hasDisallowedMarkdown(normalized)) refuse();
    if (FORBIDDEN_CLAIM_RE.test(normalized)) refuse();
    for (const target of docLinkTargets(text)) {
      if (reports.length >= MAX_LINKS_TOTAL) refuse();
      if (/^https:\/\//.test(target)) {
        validateRemoteHttpsTarget(target);
        reports.push({source:doc.sourcePath,target,status:'remote-unverified'});
        continue;
      }
      if (target.split('#').length > 2 || target.includes('%') || target.includes('?') || target.startsWith('/') || target.includes('\\') || DISALLOWED_URL_CHARS.test(target) || /^[a-z][a-z0-9+.-]*:/i.test(target)) refuse();
      const [relTarget,anchor] = target.split('#');
      if (!relTarget || (target.includes('#') && !anchor)) refuse();
      const absolute = resolve(resolvedRoot,dirname(doc.sourcePath),relTarget);
      const path = normalizedRelativePath(resolvedRoot,absolute);
      let targetBytes;
      try { targetBytes = await file(resolvedRoot,rootIdentity,path); } catch { refuse(); }
      const content = decodeUtf8(targetBytes);
      if (anchor && !normalizeNewlines(content).split('\n').some(line => /^#+ /.test(line) && line.replace(/^#+ /,'').toLowerCase().replace(/[^a-z0-9 -]/g,'').replace(/ /g,'-') === anchor)) refuse();
      reports.push({source:doc.sourcePath,target,status:'local-valid',sha256:sha(targetBytes)});
    }
  }
  reports.sort((a,b) => JSON.stringify(a)<JSON.stringify(b)?-1:JSON.stringify(a)>JSON.stringify(b)?1:0);
  const digest = sha(JSON.stringify(reports));
  if (manifest.linkReportDigest !== digest) refuse();
  return {
    engineeringConsistency:true, semanticApproval:false, published:false, approvedRelease:null,
    claims:claims.length, copySource:register.copySource, copyKeys:register.copyKeys, sourceEvidence:register.evidence,
    claimsRegister:claims.map(c => ({...projectClaimsRegister(c,sha(JSON.stringify(register.evidence.filter(e => c.evidencePaths.includes(e.path))))),evidenceCurrent:!staleClaimIds.has(c.id)})),
    stale:[...stale].sort(ascii), staleClaims:[...staleClaimIds].sort(ascii),
    ...(stale.size ? {bindingDrift:{changedCopyKeys,unreadable:unreadable.sort(ascii)}} : {}),
    sourceCommit:register.sourceCommit, dirtyDraft:true,
    excludedAuthority:['semantic-review','professional-crypto-review','wiki-publication','release-approval'],
    documents:seen.size, linkReportDigest:digest, links:reports,
  };
}
if (isMain(import.meta.url)) {
  try {
    if (process.argv.length !== 2) refuse();
    console.log(JSON.stringify(await inspectDocs()));
  } catch {
    console.log(JSON.stringify({engineeringConsistency:false,code:'DOCS_STALE',semanticApproval:false,published:false}));
    process.exitCode=1;
  }
}


