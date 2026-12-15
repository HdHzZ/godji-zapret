const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const {inspectCore,findCoreRoot,buildHiddenStrategy,ENGINE_NAMES} = require('../src/core-layout');
const {scopeProtocolTest} = require('../src/protocol-test');
const {createReleaseClient} = require('../src/release-client');
const {createCoreManifest,loadClubDeployment,prepareClubCore} = require('../src/club-deployment');

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'godji-core-test-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
function core(directory,engineName = 'winws2.exe') {
  const files = {'general.bat':`@echo off\r\nstart "zapret" /min "%BIN%${engineName}" --fixture`, 'service.bat':'fixture', ['bin/'+engineName]:'fixture', 'bin/WinDivert.dll':'fixture', 'bin/WinDivert64.sys':'fixture'};
  if(engineName === 'winws2.exe') for(const name of ['bin/cygwin1.dll','lua/blobs.lua','lua/zapret-lib.lua','lua/zapret-antidpi.lua','lua/wssize-compensate.lua','lua/wssize-retry.lua']) files[name] = 'fixture';
  for(const [name,text] of Object.entries(files)) {const file = path.join(directory,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);}
  return directory;
}

test('release lookup selects the Zapret 2 binary ZIP from API and HTML fallback',async () => {
  const repo = 'https://github.com/Flowseal/zapret-discord-youtube', url = repo+'/releases/download/2.0.0/zapret-discord-youtube-2.0.0.zip';
  const api = createReleaseClient(async () => ({status:200,text:JSON.stringify({tag_name:'2.0.0',assets:[{name:'source.zip',browser_download_url:'https://elsewhere.test/source.zip'},{name:'zapret-discord-youtube-2.0.0.zip',browser_download_url:url}]})}));
  assert.equal((await api.latest()).url,url);
  const fallback = createReleaseClient(async target => target.includes('api.github') ? {status:403} : target.endsWith('latest') ? {status:200,url:repo+'/releases/tag/2.0.0'} : {status:200,text:'<a href="/Flowseal/zapret-discord-youtube/releases/download/2.0.0/zapret-discord-youtube-2.0.0.zip">ZIP</a>'});
  assert.equal((await fallback.latest()).url,url);
});

test('both generations and the renamed legacy executable validate',t => {
  const root = temp(t);
  for(const name of ENGINE_NAMES) {const directory = core(path.join(root,name),name);assert.equal(inspectCore(directory).engineName,name);}
  const extracted = path.join(root,'extracted');core(path.join(extracted,'zapret-discord-youtube-2.0.0'));
  assert.equal(inspectCore(findCoreRoot(extracted)).generation,2);
  assert.equal(findCoreRoot(path.join(root,'winws.exe')),path.join(root,'winws.exe'));
});

test('incomplete Zapret 2 packages fail before they can replace the installed core',t => {
  const directory = core(temp(t));
  fs.unlinkSync(path.join(directory,'lua/wssize-retry.lua'));
  assert.throws(() => inspectCore(directory),/wssize-retry/);
  fs.writeFileSync(path.join(directory,'general.bat'),'start unknown.exe');
  assert.throws(() => inspectCore(directory),/Неизвестный формат/);
});

test('hidden Zapret 2 launcher keeps bin working directory and Lua setup with quoted paths',() => {
  const source = '@echo off\r\ncd /d "%~dp0"\r\ncall service.bat status_zapret\r\ncall service.bat check_updates\r\ncall service.bat load_game_filter\r\ncall service.bat load_youtube_ws\r\nset "LUA=%~dp0lua\\"\r\ncd /d %BIN%\r\nstart "zapret" /min "%BIN%winws2.exe" %YoutubeWSOptions% ^\r\n--lua-init=@"%LUA%blobs.lua"';
  const result = buildHiddenStrategy(source,{coreDir:path.resolve('game disk/core')});
  assert(result.includes('cd /d "%BIN%"'));
  assert(result.includes('start /b /wait "zapret"'));
  assert(result.includes('load_youtube_ws'));assert(result.includes('load_game_filter'));assert(result.includes('--lua-init='));
  assert(!/status_zapret|check_updates|tcp_enable/.test(result));assert(!result.includes('%~dp0'));
  assert(result.indexOf('chcp 65001') < result.indexOf('cd /d'));
});

test('Zapret 2 test readiness, stop and snapshot queries only see the owned executable',() => {
  const source = '$rootDir = Split-Path $PSScriptRoot\n$targetDir = $rootDir\nif (Get-Process -Name "winws2" -ErrorAction SilentlyContinue) { }\nGet-Process -Name "winws", "winws2" -ErrorAction SilentlyContinue | Stop-Process -Force\nGet-CimInstance Win32_Process -Filter "Name=\'winws2.exe\'"';
  const result = scopeProtocolTest(source,{coreDir:path.resolve("own core/O'Name"),strategiesDir:path.resolve('strategies'),engineName:'winws2.exe'});
  assert.equal((result.match(/\$_\.Path -eq/g)||[]).length,2);
  assert(result.includes('ExecutablePath -eq'));assert(result.includes("O''Name"));
  assert(!result.includes('Get-Process -Name "winws",'));
  assert.throws(() => scopeProtocolTest(source+'\nGet-Process -Name "other" | Stop-Process',{coreDir:'core',strategiesDir:'strategies',engineName:'winws2.exe'}),/Формат теста изменился/);
});

function updater(t,overrides = {}) {
  const appDir = temp(t), zapretCoreDir = core(path.join(appDir,'zapret-core'),'winws1.exe');
  fs.mkdirSync(path.join(zapretCoreDir,'lists'));fs.mkdirSync(path.join(zapretCoreDir,'utils'));
  fs.writeFileSync(path.join(zapretCoreDir,'_godji_version.txt'),'1.10.3');
  fs.writeFileSync(path.join(zapretCoreDir,'best-config.txt'),'general.bat');
  fs.writeFileSync(path.join(zapretCoreDir,'lists/list-general-user.txt'),'user.example');
  fs.writeFileSync(path.join(zapretCoreDir,'utils/game_filter.enabled'),'disabled');
  const source = fs.readFileSync(path.join(__dirname,'../src/main.js'),'utf8');
  const begin = source.indexOf('let coreUpdatePending = false;'), end = source.indexOf('async function checkForUpdates()',begin);
  const context = {fs,path,appDir,zapretCoreDir,clubDeployment:null,testProcess:null,protectionOperation:null,console,
    zapretProcesses:{list:async () => [],invalidate:() => {}},findCoreRoot,
    getLatestRelease:async () => ({tag:'2.0.0',url:'fixture'}),
    downloadCoreArchive:async (url,file) => fs.writeFileSync(file,'archive fixture'),
    extractZip:async (file,{dir}) => {core(path.join(dir,'zapret-discord-youtube-2.0.0'));},
    patchForClub:() => {},...overrides};
  vm.createContext(context);vm.runInContext(source.slice(begin,end),context);
  return {context,appDir,zapretCoreDir,update:() => context.downloadAndExtractZapret()};
}

test('upgrade 1 to 2 commits only a validated package and preserves user settings',async t => {
  const f = updater(t);const result = await f.update();assert.equal(result.success,true,result.message);
  assert.equal(inspectCore(f.zapretCoreDir).engineName,'winws2.exe');
  assert.equal(fs.readFileSync(path.join(f.zapretCoreDir,'_godji_version.txt'),'utf8'),'2.0.0');
  assert.equal(fs.readFileSync(path.join(f.zapretCoreDir,'lists/list-general-user.txt'),'utf8'),'user.example');
  assert.equal(fs.readFileSync(path.join(f.zapretCoreDir,'utils/game_filter.enabled'),'utf8'),'disabled');
  assert.deepEqual(fs.readdirSync(f.appDir),['zapret-core']);
});

test('bad download and incomplete package preserve the previous working core',async t => {
  for(const overrides of [{downloadCoreArchive:async () => {throw Error('offline');}},{extractZip:async (file,{dir}) => {const root = core(dir);fs.unlinkSync(path.join(root,'bin/winws2.exe'));}}]) {
    const f = updater(t,overrides);const before = await createCoreManifest(f.zapretCoreDir);
    assert.equal((await f.update()).success,false);assert.deepEqual(await createCoreManifest(f.zapretCoreDir),before);
    assert.deepEqual(fs.readdirSync(f.appDir),['zapret-core']);
  }
});

test('failed swap rolls back the complete old core',async t => {
  const f = updater(t);f.context.fs = {...fs,renameSync:(from,to) => {if(from.includes('extracted') && to === f.zapretCoreDir) throw Error('locked target');fs.renameSync(from,to);}};
  const before = await createCoreManifest(f.zapretCoreDir);
  assert.equal((await f.update()).success,false);assert.deepEqual(await createCoreManifest(f.zapretCoreDir),before);
});

test('parallel downloads and updates during an active test or process are rejected',async t => {
  let release;const gate = new Promise(resolve => {release = resolve;});
  const f = updater(t,{downloadCoreArchive:async () => gate});const first = f.update();assert.equal((await f.update()).success,false);release();assert.equal((await first).success,true);
  for(const overrides of [{testProcess:{}},{protectionOperation:{}},{zapretProcesses:{list:async () => [123]}}]) assert.equal((await updater(t,overrides).update()).success,false);
});

test('club manifest accepts Zapret 2 and prepares a verified local copy',async t => {
  const root = temp(t), appDir = path.join(root,'server'), directory = core(path.join(appDir,'zapret-core'));
  const config = {schemaVersion:1,deploymentId:'test',revision:'2.0.0',coreFiles:await createCoreManifest(directory)};
  fs.writeFileSync(path.join(appDir,'club.json'),JSON.stringify(config));
  const deployment = loadClubDeployment({appDir,userDataPath:path.join(root,'local')});await prepareClubCore(deployment);
  assert.equal(inspectCore(deployment.coreDir).engineName,'winws2.exe');
});
