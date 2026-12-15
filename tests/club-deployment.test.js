const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {loadClubDeployment,prepareClubCore,createCoreManifest} = require('../src/club-deployment');
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'godji-club-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const appDir = path.join(root,'game disk'), userDataPath = path.join(root,'local profile'), core = path.join(appDir,'zapret-core');
  fs.mkdirSync(path.join(core,'bin'),{recursive:true});
  for(const [name,text] of [['general.bat','start core'],['general (ALT).bat','alternate'],['bin/winws.exe','engine fixture'],['_godji_version.txt','test']]) fs.writeFileSync(path.join(core,name),text);
  const config = {schemaVersion:1,deploymentId:'test-club',revision:'1.3.1',coreFiles:await createCoreManifest(core)};
  const save = () => fs.writeFileSync(path.join(appDir,'club.json'),JSON.stringify(config));save();
  return {root,appDir,userDataPath,core,config,save,load:() => loadClubDeployment({appDir,userDataPath})};
}
test('ordinary app without club.json keeps its deployment unchanged',async t => {
  const f = await fixture(t);fs.unlinkSync(path.join(f.appDir,'club.json'));
  assert.equal(f.load(),null);assert.equal(fs.existsSync(f.userDataPath),false);
});
test('club preparation writes only to the client cache and supports strategy names with spaces',async t => {
  const f = await fixture(t), before = await createCoreManifest(f.core), deployment = f.load();
  await prepareClubCore(deployment);
  assert(deployment.coreDir.startsWith(f.userDataPath + path.sep));
  assert.equal(fs.readFileSync(path.join(deployment.coreDir,'general (ALT).bat'),'utf8'),'alternate');
  assert.deepEqual(await createCoreManifest(f.core),before);
  assert.deepEqual(fs.readdirSync(f.appDir).sort(),['club.json','zapret-core']);
});
test('prepared cache is reused without reading the source core again',async t => {
  const f = await fixture(t), deployment = f.load();await prepareClubCore(deployment);
  fs.renameSync(f.core,f.core+'-offline');await prepareClubCore(deployment);
  assert.equal(fs.readFileSync(path.join(deployment.coreDir,'bin/winws.exe'),'utf8'),'engine fixture');
});
test('tampered source fails hash verification and leaves no partial executable cache',async t => {
  const f = await fixture(t), deployment = f.load();fs.writeFileSync(path.join(f.core,'bin/winws.exe'),'changed engine');
  await assert.rejects(prepareClubCore(deployment),/изменён|SHA-256/);
  assert.equal(fs.existsSync(deployment.coreDir),false);assert.deepEqual(fs.readdirSync(deployment.cacheRoot),[]);
});
test('unsafe manifest file paths and deployment identifiers are rejected',async t => {
  const f = await fixture(t);
  for(const name of ['../escape.exe','bin/../../escape.exe','C:/escape.exe','bin\\escape.exe','bin/CON.exe']) {
    const original = f.config.coreFiles[0].path;f.config.coreFiles[0].path = name;f.save();assert.throws(f.load);f.config.coreFiles[0].path = original;
  }
  f.config.deploymentId = '../escape';f.save();assert.throws(f.load);
});
test('changed server core gets a new cache without deleting the old version',async t => {
  const f = await fixture(t), first = f.load();await prepareClubCore(first);
  fs.writeFileSync(path.join(f.core,'general.bat'),'new strategy');f.config.coreFiles = await createCoreManifest(f.core);f.save();
  const second = f.load();assert.notEqual(first.coreDir,second.coreDir);await prepareClubCore(second);
  assert.equal(fs.readFileSync(path.join(first.coreDir,'general.bat'),'utf8'),'start core');
  assert.equal(fs.readFileSync(path.join(second.coreDir,'general.bat'),'utf8'),'new strategy');
});
