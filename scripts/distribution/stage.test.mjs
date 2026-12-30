import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,symlink,chmod,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {stageUnsignedDistribution,verifyDistribution} from './stage.mjs';
import {inspectDocs} from '../docs/validate.mjs';
import {createBoundDistributionFixture} from './test-fixture.mjs';
import {FORMAT,APPROVAL,PUBLIC_COPIES,RECIPE_INPUTS,sha256,compare,validateManifest,manifestBytes,parseManifest,allowedAssetPath,allowedSourceInputPath,reviewPacket} from './manifest.mjs';

const clone=value=>structuredClone(value);
function specimen(){
 const paths=['client/index.html','client/_headers','client/content-policy.json','client/third-party-licenses.json','client/core-graph-document.json','client/core-graph-worker.json','client/qr-graph-worker.json','client/local-build-evidence.json',
  'client/assets/index-demo123.js','client/assets/index-demo123.css','client/assets/OfflineRoot-demo123.js','client/assets/vault.worker-demo123.js','client/assets/decode.worker-demo123.js',
  ...['index.html','portal.css','_headers','content-policy.json','portal-build.json','downloads/BasicEscrow.json','downloads/BasicEscrow.sol','downloads/CANONICAL-EVM.md'].map(path=>'portal/'+path),
  ...PUBLIC_COPIES.map(([,path])=>path),'wiki/docs-consistency.json','review-packet.json'];
 const assets=[...paths].sort(compare).map(path=>({path,bytes:1,sha256:sha256('x')}));
 const inputs=[...new Set([...RECIPE_INPUTS,...PUBLIC_COPIES.map(([path])=>path)])].sort(compare).map(path=>({path,bytes:1,sha256:sha256('x')}));
 return{format:FORMAT,source:{commit:'a'.repeat(40),dirty:true,statusSha256:sha256('dirty'),inputs},
  build:{profile:'default-meta-client+scriptless-source-portal+unpublished-wiki',node:'v24.19.0',npm:'11.9.0',vite:'8.3.5',typescript:'7.0.2',react:'19.3.1',reactDom:'19.3.1',
   platform:'linux',arch:'x64',nodeExecutableSha256:sha256('node'),passes:2,localBytesEqual:true,independentWitnesses:0},
  approval:APPROVAL,assets,assetSetSha256:sha256(JSON.stringify(assets)),selfHashIncluded:false};
}
test('unsigned inventory is exact, detached and incapable of granting approval from metadata',()=>{
 const input=specimen(),checked=validateManifest(input);input.source.dirty=false;input.assets[0].sha256='0'.repeat(64);
 assert.equal(checked.source.dirty,true);assert.notEqual(checked.assets[0].sha256,input.assets[0].sha256);assert.ok(Object.isFrozen(checked.assets[0]));
 assert.deepEqual(parseManifest(new Uint8Array(manifestBytes(checked))),checked);
 for(const field of Object.keys(APPROVAL)){const bad=clone(checked);bad.approval[field]=true;assert.throws(()=>validateManifest(bad));}
 assert.throws(()=>validateManifest({...checked,reviewer:'self',status:'approved'}));
 const packet=reviewPacket({engineeringConsistency:true,semanticApproval:false,published:false,approvedRelease:null,sourceCommit:'a'.repeat(40),linkReportDigest:sha256('links')});
 assert.equal(packet.recovery.executableIncluded,false);assert.equal(packet.maintainedTrustKey,null);assert.ok(Object.values(packet.approval).every(value=>value===false));
 assert.throws(()=>reviewPacket({engineeringConsistency:true,semanticApproval:false,published:false,approvedRelease:null,sourceCommit:'PRIVATE',linkReportDigest:sha256('links')}));
 let accessed=false;assert.throws(()=>reviewPacket({get engineeringConsistency(){accessed=true;throw Error('PRIVATE');}}));assert.equal(accessed,false);
});
test('unknown files, traversal, credential paths, duplicate keys and accessor metadata fail closed',()=>{
 const original=specimen();
 for(const change of [m=>m.assets.push(m.assets[0]),m=>m.assets[0].path='../escape',m=>m.assets[0].path='client/assets/attack.js',m=>m.assets[0].bytes=-1,
  m=>m.assets[0].sha256='PRIVATE',m=>m.source.inputs[0].path='.env',m=>m.source.inputs[0].path='security/key.private.jwk',m=>m.selfHashIncluded=true,
  m=>m.build.independentWitnesses=2,m=>m.assets.splice(0,1)]){const bad=clone(original);change(bad);assert.throws(()=>validateManifest(bad));}
 let touched=false;const hostile=specimen();Object.defineProperty(hostile.source,'commit',{enumerable:true,get(){touched=true;throw Error('PRIVATE');}});
 assert.throws(()=>validateManifest(hostile));assert.equal(touched,false);
 const duplicate=JSON.stringify(original).replace('"format":','"format":"bad","format":');assert.throws(()=>parseManifest(new TextEncoder().encode(duplicate)));
 for(const path of ['../x','/x','client/assets/payload.mjs','public/key.private.jwk','archive.tar'])assert.throws(()=>{if(!allowedAssetPath(path))throw Error('refused');});
 for(const path of ['.env','apps/web/.env','docs/private-vault.json','node_modules/unknown/.credentials'])assert.equal(allowedSourceInputPath(path),false);
});
test('a public source copy cannot disagree with the retained scoped input identity',()=>{
 const bad=specimen();bad.assets.find(asset=>asset.path==='public/BasicEscrow.json').sha256=sha256('different source');
 bad.assetSetSha256=sha256(JSON.stringify(bad.assets));assert.throws(()=>validateManifest(bad));
 const missing=specimen();missing.source.inputs=missing.source.inputs.filter(record=>record.path!=='scripts/distribution/stage.mjs');assert.throws(()=>validateManifest(missing));
});
test('the default distribution requires the exact offline and pinned QR artifact roles',()=>{
 assert.doesNotThrow(()=>validateManifest(specimen()));
 assert.equal(PUBLIC_COPIES.some(([source,target])=>source==='docs/wiki-source/User-Guide.md'&&target==='wiki/docs/wiki-source/User-Guide.md'),true);
 assert.equal(PUBLIC_COPIES.some(([source,target])=>source==='docs/wiki-source/Developer-Guide.md'&&target==='wiki/docs/wiki-source/Developer-Guide.md'),true);
 assert.equal(allowedSourceInputPath('node_modules/jsqr/dist/jsQR.js'),true);
 assert.equal(allowedSourceInputPath('node_modules/jsqr/future.js'),false);
 for(const path of ['client/qr-graph-worker.json','client/assets/decode.worker-demo123.js','client/assets/OfflineRoot-demo123.js']){
  const missing=specimen();missing.assets=missing.assets.filter(asset=>asset.path!==path);
  missing.assetSetSha256=sha256(JSON.stringify(missing.assets));assert.throws(()=>validateManifest(missing));
 }
 for(const path of ['client/assets/decode.worker-second.js','client/assets/OfflineRoot-second.js']){
  const duplicate=specimen();duplicate.assets.push({path,bytes:1,sha256:sha256('x')});
  duplicate.assets.sort((a,b)=>compare(a.path,b.path));duplicate.assetSetSha256=sha256(JSON.stringify(duplicate.assets));
  assert.throws(()=>validateManifest(duplicate));
 }
});
test('personalization source inventory admits only the exact reviewed favorites and templates pairs',()=>{
 for(const path of ['packages/personalization/favorites.ts','packages/personalization/src/favorites.ts','packages/personalization/templates.ts','packages/personalization/src/trade-draft-store.ts'])assert.equal(allowedSourceInputPath(path),true,path);
 for(const path of ['packages/personalization/index.ts','packages/personalization/src/other.ts','packages/personalization/test/favorites.test.mjs','packages/personalization/test/trade-draft-store.test.mjs','packages/personalization/src/future-template.ts'])assert.equal(allowedSourceInputPath(path),false,path);
});
test('existing, source-tree, traversal and symlink-parent destinations are preserved without building',async t=>{
 const parent=await mkdtemp(join(tmpdir(),'p2p-stage-path-'));t.after(()=>rm(parent,{recursive:true,force:true}));
 const existing=join(parent,'existing');await mkdir(existing);await writeFile(join(existing,'sentinel'),'keep');
 await assert.rejects(stageUnsignedDistribution({outDir:existing}),/OUTPUT_EXISTS/);assert.equal(await readFile(join(existing,'sentinel'),'utf8'),'keep');
 await assert.rejects(stageUnsignedDistribution({outDir:parent+'/child/../new'}),/OUTPUT/);
 await symlink(parent,join(parent,'linked'));await assert.rejects(stageUnsignedDistribution({outDir:join(parent,'linked','new')}),/DIRECTORY/);
 await assert.rejects(stageUnsignedDistribution({outDir:resolve('scripts/distribution/new-output')}),/OUTPUT/);
});
test('current unsigned staging binds matching evidence or refuses stale records without waiving them',async t=>{
 const docs=await inspectDocs();assert.equal(docs.semanticApproval,false);assert.equal(docs.published,false);
 const parent=await mkdtemp(join(tmpdir(),'p2p-stage-stale-'));t.after(()=>rm(parent,{recursive:true,force:true}));
 const outDir=join(parent,'current');
 if(docs.stale.length){
  await assert.rejects(stageUnsignedDistribution({outDir}),{message:'DISTRIBUTION_SOURCE_CHANGED'});
  await assert.rejects(lstat(outDir),{code:'ENOENT'});
 }else{
  const staged=await stageUnsignedDistribution({outDir});assert.equal(await verifyDistribution(staged.directory,staged.manifest),true);
 }
});
test('draft generation keeps the immutable copy and staging diagnoses later drift before building',async t=>{
 const fixture=await createBoundDistributionFixture();t.after(()=>fixture.dispose());
 const registerPath=resolve(fixture.root,'docs/wiki-source/claims-register.json'),manifestPath=resolve(fixture.root,'docs/wiki-source/docs-manifest.json');
 const before=await readFile(registerPath),manifest=await readFile(manifestPath),register=JSON.parse(before);
 const path=resolve(fixture.root,register.copySource.path),source=await readFile(path,'utf8');
 const changed=source.replace('Authenticated encryption observed','Later unapproved working-tree copy');assert.notEqual(changed,source);
 await writeFile(path,changed);
 execFileSync('python',['scripts/docs/generate.py','--allow-local',register.sourceCommit],{cwd:fixture.root,stdio:'pipe',timeout:30000});
 assert.deepEqual(await readFile(registerPath),before);assert.deepEqual(await readFile(manifestPath),manifest);
 const report=await inspectDocs(fixture.root);assert.deepEqual(report.stale,[register.copySource.path]);
 assert.ok(report.claimsRegister.every(claim=>claim.evidenceCurrent===false));
 assert.equal(report.semanticApproval,false);assert.equal(report.published,false);
 // This syntax error would stop the client build if it ran before the binding check.
 await writeFile(path,changed+'\nexport const invalidClientSyntax = ;\n');
 const outDir=resolve(fixture.root,'..','refused');
 const result=spawnSync(process.execPath,['scripts/distribution/stage.mjs','--out',outDir],{cwd:fixture.root,encoding:'utf8',timeout:30000});
 assert.equal(result.status,1,result.stderr);
 assert.deepEqual(JSON.parse(result.stdout),{ok:false,error:{code:'DISTRIBUTION_STAGE_REFUSED',diagnostic:'npm run check:docs:bindings'},releaseEnabled:false,published:false});
 await assert.rejects(lstat(outDir),{code:'ENOENT'});
});
test('historical bound client with current tooling stages twice exactly; current-source distribution remains separate',async t=>{
 const parent=await mkdtemp(join(tmpdir(),'p2p-stage-real-'));t.after(()=>rm(parent,{recursive:true,force:true}));
 const fixture=await createBoundDistributionFixture();t.after(()=>fixture.dispose());
 const first=await fixture.stage(join(parent,'first')),second=await fixture.stage(join(parent,'second'));
 assert.equal(await verifyDistribution(first.directory,first.manifest),true);assert.deepEqual(first.manifest,second.manifest);
 assert.equal(first.manifest.build.passes,2);assert.equal(first.manifest.build.independentWitnesses,0);assert.ok(Object.values(first.manifest.approval).every(value=>value===false));
 for(const asset of first.manifest.assets){
  const a=await readFile(resolve(first.directory,asset.path)),b=await readFile(resolve(second.directory,asset.path));assert.deepEqual(a,b);
  assert.equal((await lstat(resolve(first.directory,asset.path))).mode&0o111,0);
 }
 for(const[source,path]of PUBLIC_COPIES)assert.deepEqual(await readFile(resolve(first.directory,path)),await readFile(resolve(fixture.root,source)));
 const stagedSet=new Set(first.manifest.assets.map(asset=>asset.path));
 for(const name of ['Home','Getting-Started','Privacy-and-Recovery','Wallet-and-QR-Safety','Architecture-and-Development','Codespaces-Test-Lab','Security-and-Release']){
  const page=await readFile(resolve(first.directory,`wiki/docs/wiki-source/${name}.md`),'utf8');
  for(const[,target]of page.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)){
   const base=target.split('#')[0];
   if(!target.startsWith('https://')&&!base.startsWith('../'))assert.ok(stagedSet.has(`wiki/docs/wiki-source/${base}`),`${name} link ${target} must be staged`);
  }
 }
 const packet=JSON.parse(await readFile(resolve(first.directory,'review-packet.json'),'utf8'));assert.equal(packet.recovery.reason,'KEY_UNPINNED');
 assert.equal(first.manifest.assets.some(asset=>/recover\.mjs|\.jwk$|\.env|\.wasm$|\.node$/.test(asset.path)),false);
 const asset=first.manifest.assets.find(asset=>asset.path==='public/BasicEscrow.json'),path=resolve(first.directory,asset.path),saved=await readFile(path);
 await writeFile(path,'[]');await assert.rejects(verifyDistribution(first.directory,first.manifest));await writeFile(path,saved);
 await chmod(path,0o755);await assert.rejects(verifyDistribution(first.directory,first.manifest),/FILE/);await chmod(path,0o644);
 await rm(path);await symlink(resolve(second.directory,asset.path),path);await assert.rejects(verifyDistribution(first.directory,first.manifest),/SYMLINK/);await rm(path);await writeFile(path,saved);
 await rm(path);execFileSync('mkfifo',[path]);const start=Date.now();await assert.rejects(verifyDistribution(first.directory,first.manifest));assert.ok(Date.now()-start<1000,'nonregular inputs fail before a blocking read');await rm(path);await writeFile(path,saved);
 await mkdir(resolve(first.directory,'unexpected'));await assert.rejects(verifyDistribution(first.directory,first.manifest),/ASSET_SET/);await rm(resolve(first.directory,'unexpected'),{recursive:true});
 await writeFile(resolve(first.directory,'public/key.private.jwk'),'PRIVATE');await assert.rejects(verifyDistribution(first.directory,first.manifest),/ASSET_SET/);await rm(resolve(first.directory,'public/key.private.jwk'));
 assert.equal(await verifyDistribution(first.directory,first.manifest),true);
 console.log(JSON.stringify({fixture:'historical-bound-client-current-tooling',sourceCommit:fixture.sourceCommit,sourceTree:fixture.sourceTree,
  toolingHashes:fixture.toolingHashes,currentSourceDistributionQualified:false,semanticApproval:false,published:false}));
});

test('manifest and reviewPacket reject -0, non-plain/stale docs, and Object.prototype pollution without invoking accessors or setters',()=>{
 const negZero=specimen();negZero.build.independentWitnesses=-0;
 assert.throws(()=>validateManifest(negZero),/DISTRIBUTION_MANIFEST_INVALID/);

 const validDocs={engineeringConsistency:true,semanticApproval:false,published:false,approvedRelease:null,sourceCommit:'a'.repeat(40),linkReportDigest:sha256('links')};
 const arrayDocs=Object.assign([],validDocs);
 const protoDocs=Object.assign(Object.create({inherited:true}),validDocs);
 const revocableDocs=Proxy.revocable(validDocs,{});revocableDocs.revoke();
 for(const badDocs of [
  arrayDocs,protoDocs,new Date(),revocableDocs.proxy,
  {...validDocs,stale:['apps/web/src/ui/locale/en.ts']},{...validDocs,stale:'not-an-array'},
  {...validDocs,stale:[],staleClaims:['C1']},{...validDocs,stale:[],staleClaims:'not-an-array'},
  {...validDocs,stale:[],staleClaims:[],bindingDrift:{changedCopyKeys:['k']}},
  {...validDocs,stale:[],staleClaims:[],bindingDrift:null},
 ]){
  assert.throws(()=>reviewPacket(badDocs),/DISTRIBUTION_MANIFEST_INVALID/);
 }
 assert.equal(reviewPacket({...validDocs,stale:[],staleClaims:[]}).documentation.sourceCommit,'a'.repeat(40));

 // Prototype pollution immunity: Object.prototype.{value, [Symbol.iterator], path/0 setters, enumerable} must not bypass validation or fire setters.
 const proto=Object.prototype;
 let getterHits=0,setterHits=0;
 const accessorManifest=specimen();
 Object.defineProperty(accessorManifest.build,'profile',{enumerable:true,get(){getterHits++;return 'default-meta-client+scriptless-source-portal+unpublished-wiki';}});
 const accessorListManifest=specimen();
 Object.defineProperty(accessorListManifest.assets,'0',{enumerable:true,get(){getterHits++;return {path:'client/index.html',bytes:1,sha256:sha256('x')};}});
 const accessorDocs={...validDocs};
 Object.defineProperty(accessorDocs,'sourceCommit',{enumerable:true,get(){getterHits++;return 'a'.repeat(40);}});
 try{
  Object.defineProperty(proto,'path',{configurable:true,set(){setterHits++;},get(){return undefined;}});
  Object.defineProperty(proto,'0',{configurable:true,set(){setterHits++;},get(){return undefined;}});
  Object.defineProperty(proto,'value',{configurable:true,writable:true,value:'polluted'});
  Object.defineProperty(proto,'enumerable',{configurable:true,writable:true,value:true});
  Object.defineProperty(proto,Symbol.iterator,{configurable:true,writable:true,value:function*(){yield 0;}});
  assert.throws(()=>validateManifest(accessorManifest),/DISTRIBUTION_MANIFEST_INVALID/);
  assert.throws(()=>validateManifest(accessorListManifest),/DISTRIBUTION_MANIFEST_INVALID/);
  assert.throws(()=>reviewPacket(accessorDocs),/DISTRIBUTION_MANIFEST_INVALID/);
  const clean=validateManifest(specimen());
  assert.equal(clean.assets.length>0,true);
  assert.equal(reviewPacket(validDocs).documentation.sourceCommit,'a'.repeat(40));
 }finally{
  delete proto.value;
  delete proto.enumerable;
  delete proto[Symbol.iterator];
  delete proto.path;
  delete proto['0'];
 }
 assert.equal(getterHits,0);
 assert.equal(setterHits,0);
});

test('stage CLI and stageUnsignedDistribution refuse duplicate/unknown flags, polluted/hostile options, and symlinked-ROOT escapes',async t=>{
 const parent=await mkdtemp(join(tmpdir(),'p2p-stage-cli-'));t.after(()=>rm(parent,{recursive:true,force:true}));
 const outA=join(parent,'out-a'),outB=join(parent,'out-b');
 for(const args of [['--out',outA,'--out',outB],['--out',''],[],['--unknown',outA],['--out',outA,'extra']]){
  const result=spawnSync(process.execPath,['scripts/distribution/stage.mjs',...args],{encoding:'utf8',timeout:15000});
  assert.equal(result.status,1,result.stderr);
  assert.equal(result.stderr,'');
  assert.deepEqual(JSON.parse(result.stdout),{ok:false,error:{code:'DISTRIBUTION_STAGE_REFUSED'},releaseEnabled:false,published:false});
 }
 await assert.rejects(lstat(outA),{code:'ENOENT'});
 await assert.rejects(lstat(outB),{code:'ENOENT'});

 // M1: stageUnsignedDistribution options must reject Object.prototype.outDir, getters, extra keys, and revoked Proxies as DISTRIBUTION_OUTPUT.
 const proto=Object.prototype;
 let optGetterHit=0;
 const getterOpts={};
 Object.defineProperty(getterOpts,'outDir',{enumerable:true,get(){optGetterHit++;return outA;}});
 const revOpts=Proxy.revocable({outDir:outA},{});revOpts.revoke();
 try{
  Object.defineProperty(proto,'outDir',{configurable:true,writable:true,value:join(parent,'nonexistent','polluted')});
  await assert.rejects(stageUnsignedDistribution(),{message:'DISTRIBUTION_OUTPUT'});
  await assert.rejects(stageUnsignedDistribution({}),{message:'DISTRIBUTION_OUTPUT'});
  await assert.rejects(stageUnsignedDistribution(getterOpts),{message:'DISTRIBUTION_OUTPUT'});
  await assert.rejects(stageUnsignedDistribution(revOpts.proxy),{message:'DISTRIBUTION_OUTPUT'});
  await assert.rejects(stageUnsignedDistribution({outDir:outA,extra:1}),{message:'DISTRIBUTION_OUTPUT'});
 }finally{
  delete proto.outDir;
 }
 assert.equal(optGetterHit,0);

 // M4: invoking stage.mjs via a symlinked repo path must still enforce source-tree containment against realpath(ROOT).
 const repoLink=join(parent,'repo-link');
 await symlink(process.cwd(),repoLink);
 const escapedTarget=resolve('scripts/distribution/should-not-create');
 const symlinkRun=spawnSync(process.execPath,['--preserve-symlinks','-e',`import {stageUnsignedDistribution} from ${JSON.stringify(join(repoLink,'scripts/distribution/stage.mjs'))}; try { await stageUnsignedDistribution({outDir:${JSON.stringify(escapedTarget)}}); console.log('UNEXPECTED_OK'); } catch (e) { console.log(e.message); }`],{encoding:'utf8',timeout:15000});
 assert.equal(symlinkRun.status,0,symlinkRun.stderr);
 assert.equal(symlinkRun.stdout.trim(),'DISTRIBUTION_OUTPUT');
 await assert.rejects(lstat(escapedTarget),{code:'ENOENT'});
});

test('verifyDistribution enforces linear-time non-public content scanning, prototype-safe readRegular, cross-artifact bindings, and build evidence',async t=>{
 const parent=await mkdtemp(join(tmpdir(),'p2p-verify-hardening-'));t.after(()=>rm(parent,{recursive:true,force:true}));
 const fixture=await createBoundDistributionFixture();t.after(()=>fixture.dispose());
 const staged=await fixture.stage(join(parent,'staged'));

 for(const badDir of [null,undefined,'','/tmp/a\0b',`${parent}/staged/../staged`]){
  await assert.rejects(verifyDistribution(badDir,staged.manifest),/DISTRIBUTION_DIRECTORY/);
 }

 // Helper that re-binds a single asset + manifest on disk so only semantic/policy checks can catch tampering.
 const rebindAsset=async(assetPath,nextBytes)=>{
  const nextManifest=clone(staged.manifest);
  const row=nextManifest.assets.find(a=>a.path===assetPath);
  row.bytes=nextBytes.length;row.sha256=sha256(nextBytes);
  const copyPair=PUBLIC_COPIES.find(([,target])=>target===assetPath);
  if(copyPair){
   const srcRow=nextManifest.source.inputs.find(i=>i.path===copyPair[0]);
   if(srcRow){srcRow.bytes=nextBytes.length;srcRow.sha256=sha256(nextBytes);}
  }
  nextManifest.assetSetSha256=sha256(JSON.stringify(nextManifest.assets));
  const diskManifest=manifestBytes(nextManifest);
  await writeFile(resolve(staged.directory,assetPath),nextBytes);
  await writeFile(resolve(staged.directory,'distribution-manifest.json'),diskManifest);
  return nextManifest;
 };
 const savedManifestBytes=await readFile(resolve(staged.directory,'distribution-manifest.json'));
 const restoreFile=async(assetPath,originalBytes)=>{
  await writeFile(resolve(staged.directory,assetPath),originalBytes);
  await writeFile(resolve(staged.directory,'distribution-manifest.json'),savedManifestBytes);
 };

 // 1. Non-public content (private keys, NUL byte, credential URLs) must fail DISTRIBUTION_NON_PUBLIC_CONTENT (never swallowed as NON_TEXT),
 // while invalid UTF-8 fails DISTRIBUTION_NON_TEXT and 80KB adversarial ReDoS text completes in linear time (< 1000ms).
 const mdPath='public/CANONICAL-EVM.md',savedMd=await readFile(resolve(staged.directory,mdPath));
 try{
  for(const forbidden of [
   Buffer.from('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n'),
   Buffer.from('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n'),
   Buffer.from('hello\0world'),
   Buffer.from('see https://alice:secret@example.com/path\n'),
   Buffer.from('see https://@@example.com/path\n'),
  ]){
   const m=await rebindAsset(mdPath,forbidden);
   await assert.rejects(verifyDistribution(staged.directory,m),{message:'DISTRIBUTION_NON_PUBLIC_CONTENT'});
  }
  const invalidUtf8=Buffer.from([0xff,0xfe,0x00,0x41]);
  const mUtf8=await rebindAsset(mdPath,invalidUtf8);
  await assert.rejects(verifyDistribution(staged.directory,mUtf8),{message:'DISTRIBUTION_NON_TEXT'});

  // H1: 80KB long ASCII run with :// and no @ (catastrophic O(N^2) backtracking under old regex) must verify quickly.
  const redosProbe=Buffer.from('a'.repeat(40_000)+'://'+'b'.repeat(40_000)+'\nhttps://@example.com/\n-----BEGIN RSAPRIVATE KEY-----\n');
  const mLinear=await rebindAsset(mdPath,redosProbe);
  const t0=Date.now();
  assert.equal(await verifyDistribution(staged.directory,mLinear),true);
  assert.ok(Date.now()-t0<1500,`linear text scan expected < 1500ms, took ${Date.now()-t0}ms`);

  // 2. sourceMappingURL in public/ must be caught by inspectArtifactFiles during verifyDistribution.
  const mMap=await rebindAsset(mdPath,Buffer.from('# doc\n//# sourceMappingURL=leak.map\n'));
  await assert.rejects(verifyDistribution(staged.directory,mMap),/ARTIFACT_POLICY/);
 }finally{await restoreFile(mdPath,savedMd);}

 // M1: Object.prototype.{executable, max} pollution must not let 0o755 executable files pass or break max bounds.
 const proto=Object.prototype;
 try{
  Object.defineProperty(proto,'executable',{configurable:true,writable:true,value:true});
  Object.defineProperty(proto,'max',{configurable:true,writable:true,value:0});
  assert.equal(await verifyDistribution(staged.directory,staged.manifest),true);
  await chmod(resolve(staged.directory,mdPath),0o755);
  await assert.rejects(verifyDistribution(staged.directory,staged.manifest),{message:'DISTRIBUTION_FILE'});
 }finally{
  await chmod(resolve(staged.directory,mdPath),0o644);
  delete proto.executable;
  delete proto.max;
 }

 // 3. Mismatched portal sourceStatusSha256 vs manifest.source.statusSha256 must fail verifyDistribution.
 const mismatchManifest=clone(staged.manifest);
 mismatchManifest.source.statusSha256=sha256('tampered-status');
 await writeFile(resolve(staged.directory,'distribution-manifest.json'),manifestBytes(mismatchManifest));
 try{
  await assert.rejects(verifyDistribution(staged.directory,mismatchManifest),/DISTRIBUTION_SOURCE_CHANGED/);
 }finally{
  await writeFile(resolve(staged.directory,'distribution-manifest.json'),savedManifestBytes);
 }

 // 4 (M2): Tampered wiki/docs-consistency.json with non-empty stale, omitted stale, non-empty staleClaims, or bindingDrift must fail.
 const docsPath='wiki/docs-consistency.json',savedDocs=await readFile(resolve(staged.directory,docsPath));
 try{
  const baseDocs=JSON.parse(savedDocs.toString('utf8'));
  const omittedStale=clone(baseDocs);delete omittedStale.stale;
  const omittedClaims=clone(baseDocs);delete omittedClaims.staleClaims;
  for(const tamperedDocs of [
   {...baseDocs,stale:['apps/web/src/ui/locale/en.ts']},
   omittedStale,
   omittedClaims,
   {...baseDocs,stale:[],staleClaims:['C1']},
   {...baseDocs,stale:[],staleClaims:[],bindingDrift:{changedCopyKeys:['k'],unreadable:[]}},
  ]){
   const mStale=await rebindAsset(docsPath,Buffer.from(JSON.stringify(tamperedDocs,null,2)+'\n'));
   await assert.rejects(verifyDistribution(staged.directory,mStale),/DISTRIBUTION_REVIEW_PACKET|DISTRIBUTION_MANIFEST_INVALID/);
  }
 }finally{await restoreFile(docsPath,savedDocs);}

 // 5 (L1): Tampered client/local-build-evidence.json claiming ReleaseEnabled: 1 or signedRelease: true must fail verifyDistribution.
 const evPath='client/local-build-evidence.json',savedEv=await readFile(resolve(staged.directory,evPath));
 try{
  const badEv=JSON.parse(savedEv.toString('utf8'));
  badEv.ReleaseEnabled=1;badEv.signedRelease=true;
  const mEv=await rebindAsset(evPath,Buffer.from(JSON.stringify(badEv,null,2)+'\n'));
  await assert.rejects(verifyDistribution(staged.directory,mEv),/DISTRIBUTION_BUILD_PROOF/);
 }finally{await restoreFile(evPath,savedEv);}

 // Restored directory still verifies cleanly.
 assert.equal(await verifyDistribution(staged.directory,staged.manifest),true);
});
