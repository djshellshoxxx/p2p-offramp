import { CDL_HOME_LINK, CDL_HOME_URL } from '../../apps/web/scripts/cdl-brand-policy.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { buildPortal, PORTAL_DOWNLOADS, readPortalSource, sha256, validatePortalFiles, verifyPortalDirectory } from './build.mjs';
import { PORTAL_HEADERS } from './policy.mjs';

test('unsigned scriptless build binds genuine source bytes and reports missing trust without approval',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'portal-unit-')); t.after(()=>rm(temp,{recursive:true,force:true}));
  const directory=join(temp,'portal'), built=await buildPortal({outDir:directory});
  assert.equal(await verifyPortalDirectory(directory,built.report),true);
  assert.equal(built.report.releaseEnabled,false); assert.equal(built.report.keyConfigured,false);
  assert.equal(built.report.approvedDeployment,false); assert.equal(built.report.signedRelease,false); assert.equal(built.report.hostHeadersVerified,false);
  assert.match(built.report.sourceCommit,/^[a-f0-9]{40}$/); assert.equal(typeof built.report.sourceDirty,'boolean');
  const repeated=await buildPortal({outDir:join(temp,'same-source')});
  assert.deepEqual(repeated.report,built.report,'unchanged source/status produces the same identity report');
  for(const asset of built.report.assets)assert.deepEqual(await readFile(join(repeated.directory,asset.path)),await readFile(join(directory,asset.path)));
  const html=await readFile(join(directory,'index.html'),'utf8');
  assert.match(html,/Trading disabled/);assert.match(html,/No approved deployment/);assert.match(html,/No approved release key/);
  assert.match(html,/<li>On Solana, release and refund only record the outcome\. The funds move in a separate payout transaction/);
  for(const item of PORTAL_DOWNLOADS){
    const copied=await readFile(join(directory,item.path)),source=await readPortalSource(item.source);
    assert.deepEqual(copied,source);assert.ok(html.includes(sha256(source)));
    const recorded=built.report.assets.find(asset=>asset.path===item.path);assert.equal(recorded.sha256,sha256(source));assert.equal(recorded.bytes,source.length);
  }
  const files=Object.fromEntries(await Promise.all(built.report.assets.map(async asset=>[asset.path,await readFile(join(directory,asset.path))])));
  for(const badHtml of [html.replace('</head>','<script src="./attack.js"></script></head>'),html.replace('href="./portal.css"','href="https://evil.invalid/"'),html.replace('href="./portal.css"','href=https://evil.invalid/'),html.replace('id="content"','id="changed"'),html.replace("script-src &#39;none&#39;","script-src &#39;self&#39;"),html.replace('<main ','<main onfocus="attack()" ')]){
    assert.throws(()=>validatePortalFiles({...files,'index.html':Buffer.from(badHtml)}));
  }
  assert.throws(()=>validatePortalFiles({...files,'../escape':Buffer.from('x')}));
  assert.throws(()=>validatePortalFiles({...files,'portal.css':Buffer.from('@import "https://evil.invalid/x";')}));
  await assert.rejects(verifyPortalDirectory(directory,{...built.report,releaseEnabled:true}),/PORTAL_REPORT_MISMATCH/);
  await assert.rejects(verifyPortalDirectory(directory,{...built.report,assets:built.report.assets.map(()=>built.report.assets[0])}),/PORTAL_REPORT_MISMATCH/);
  await assert.rejects(readPortalSource('../../.env'),/PORTAL_SOURCE_PATH/);
  await writeFile(join(directory,'downloads/BasicEscrow.json'),'[]');
  await assert.rejects(verifyPortalDirectory(directory,built.report),/PORTAL_ASSET_MISMATCH/);
  await rm(join(directory,'downloads/BasicEscrow.json'));
  await symlink(join(directory,'index.html'),join(directory,'downloads/BasicEscrow.json'));
  await assert.rejects(verifyPortalDirectory(directory,built.report),/PORTAL_ARTIFACT_SYMLINK/);
  await assert.rejects(buildPortal({outDir:directory}),/EEXIST/);
  assert.ok((await readFile(join(directory,'index.html'),'utf8')).includes('Trading disabled'),'existing output is preserved');
});
test('dedicated delivery headers forbid executable, connection and framing authority',()=>{
  const csp=PORTAL_HEADERS['Content-Security-Policy'];
  for(const directive of ['default-src','script-src','connect-src','object-src','base-uri','form-action','frame-src','frame-ancestors','worker-src'])assert.ok(csp.includes(`${directive} 'none'`));
  assert.equal(PORTAL_HEADERS['Referrer-Policy'],'no-referrer');
});

test('failed portal build preserves a replacement output owned by another operation',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'portal-cleanup-owner-')); t.after(()=>rm(temp,{recursive:true,force:true}));
  const directory=join(temp,'portal'),retired=join(temp,'retired'),retained='Unrelated output must survive a failed portal build.\n';
  const write=fsPromises.writeFile;
  const injected=t.mock.method(fsPromises,'writeFile',async(path,...args)=>{
    if(path===join(directory,'downloads/BasicEscrow.json')){
      await fsPromises.rename(directory,retired);
      await fsPromises.mkdir(directory);
      await write(join(directory,'KEEP.txt'),retained,{flag:'wx'});
      throw Error('INJECTED_PORTAL_WRITE_FAILURE');
    }
    return write(path,...args);
  });
  syncBuiltinESMExports();
  try{
    await assert.rejects(buildPortal({outDir:directory}),/INJECTED_PORTAL_WRITE_FAILURE/);
    assert.equal(await readFile(join(directory,'KEEP.txt'),'utf8'),retained);
    assert.equal((await fsPromises.lstat(retired)).isDirectory(),true);
  }finally{injected.mock.restore();syncBuiltinESMExports();}
});

test('failed portal build still removes its own incomplete output',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'portal-cleanup-own-')); t.after(()=>rm(temp,{recursive:true,force:true}));
  const directory=join(temp,'portal'),write=fsPromises.writeFile;
  const injected=t.mock.method(fsPromises,'writeFile',async(path,...args)=>{
    if(path===join(directory,'downloads/BasicEscrow.json'))throw Error('INJECTED_PORTAL_WRITE_FAILURE');
    return write(path,...args);
  });
  syncBuiltinESMExports();
  try{
    await assert.rejects(buildPortal({outDir:directory}),/INJECTED_PORTAL_WRITE_FAILURE/);
    await assert.rejects(fsPromises.lstat(directory),{code:'ENOENT'});
  }finally{injected.mock.restore();syncBuiltinESMExports();}
});

test('portal keeps its closed resource policy while allowing the exact CDL footer', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'portal-cdl-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const built = await buildPortal({ outDir: join(temp, 'portal') });
  const files = Object.fromEntries(await Promise.all(built.report.assets.map(async asset =>
    [asset.path, await readFile(join(built.directory, asset.path))])));
  const html = files['index.html'].toString('utf8');
  assert.equal(html.split(CDL_HOME_LINK).length, 2);
  assert.doesNotThrow(() => validatePortalFiles(files));
  assert.match(PORTAL_HEADERS['Content-Security-Policy'], /img-src 'none'/);
  assert.match(PORTAL_HEADERS['Content-Security-Policy'], /connect-src 'none'/);
  for (const replacement of [
    CDL_HOME_LINK + CDL_HOME_LINK,
    CDL_HOME_LINK.replace(CDL_HOME_URL, CDL_HOME_URL + '?payload=test'),
    CDL_HOME_LINK.replace(CDL_HOME_URL, CDL_HOME_URL.replace('github.io', 'github.io.example.invalid')),
    CDL_HOME_LINK.replace(CDL_HOME_URL, CDL_HOME_URL.replace('https://', 'https://name:password@')),
    CDL_HOME_LINK.replace('<svg ', '<svg onload="alert(1)" '),
    CDL_HOME_LINK.replace('href="', 'href="./safe" href="'),
    '<!-- ' + CDL_HOME_LINK + ' -->',
    "<a class='" + CDL_HOME_LINK + "'></a>",
    '<svg><foreignObject>' + CDL_HOME_LINK + '</foreignObject></svg>',
    '<script>' + CDL_HOME_LINK + '</script>',
  ]) {
    assert.throws(() => validatePortalFiles({ ...files,
      'index.html': Buffer.from(html.replace(CDL_HOME_LINK, replacement)) }), /PORTAL_/);
  }
});
