const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const {pipeline} = require('stream/promises');

function validId(value) {
  return typeof value === 'string' && value.length <= 64 && /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(value) && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(value);
}
function safeFile(root, name) {
  if(typeof name !== 'string' || !name.split('/').every(part => part && part !== '.' && part !== '..' && !/[<>:"\\|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) throw Error('Недопустимый путь файла клубного ядра');
  const result = path.resolve(root,...name.split('/'));
  if(!result.startsWith(path.resolve(root) + path.sep)) throw Error('Файл вне папки ядра');
  return result;
}
function loadClubDeployment({appDir,userDataPath}) {
  const file = path.join(appDir,'club.json');
  if(!fs.existsSync(file)) return null;
  if(fs.statSync(file).size > 2*1024*1024) throw Error('club.json слишком большой');
  const config = JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  if(config.schemaVersion !== 1 || !validId(config.deploymentId) || !validId(config.revision) || !Array.isArray(config.coreFiles) || !config.coreFiles.length || config.coreFiles.length > 5000) throw Error('Некорректный club.json');
  const sourceDir = path.join(appDir,'zapret-core');
  const names = new Set();
  for(const entry of config.coreFiles) {
    safeFile(sourceDir,entry.path);
    if(names.has(entry.path.toLowerCase()) || !/^[a-f0-9]{64}$/i.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 100*1024*1024) throw Error('Некорректный манифест клубного ядра');
    names.add(entry.path.toLowerCase());
  }
  if(!names.has('general.bat') || !require('./core-layout').ENGINE_NAMES.some(name => names.has('bin/' + name))) throw Error('В клубном пакете нет ядра Zapret');
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify(config.coreFiles)).digest('hex');
  const cacheRoot = path.join(userDataPath,'club',config.deploymentId);
  const coreDir = path.join(cacheRoot,config.revision + '-' + fingerprint.slice(0,12),'zapret-core');
  return {...config,sourceDir,cacheRoot,coreDir,fingerprint};
}
async function sha256(file) {
  const hash = crypto.createHash('sha256');
  for await(const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function createCoreManifest(directory) {
  const files = [];
  async function walk(relative = '') {
    const entries = await fsp.readdir(path.join(directory,relative),{withFileTypes:true});
    for(const entry of entries.sort((a,b) => a.name.localeCompare(b.name,'en'))) {
      const name = relative ? relative + '/' + entry.name : entry.name;
      if(entry.isSymbolicLink()) throw Error('Ссылки в клубном ядре не поддерживаются');
      if(entry.isDirectory()) await walk(name);
      else if(entry.isFile()) {
        const file = path.join(directory,...name.split('/'));
        files.push({path:name,size:(await fsp.stat(file)).size,sha256:await sha256(file)});
      }
    }
  }
  await walk();return files;
}
async function prepareClubCore(deployment) {
  if(!deployment) return;
  const target = path.dirname(deployment.coreDir), ready = path.join(target,'ready.json');
  try {if(JSON.parse(await fsp.readFile(ready,'utf8')).fingerprint === deployment.fingerprint && fs.existsSync(path.join(deployment.coreDir,'general.bat'))) return;} catch {}
  if(fs.existsSync(target)) throw Error('Локальный кэш клубного ядра повреждён. Закройте Godji и удалите только папку ' + target);
  await fsp.mkdir(deployment.cacheRoot,{recursive:true});
  const stage = await fsp.mkdtemp(path.join(deployment.cacheRoot,'.stage-'));
  try {
    const destination = path.join(stage,'zapret-core');await fsp.mkdir(destination);
    for(const entry of deployment.coreFiles) {
      const source = safeFile(deployment.sourceDir,entry.path), output = safeFile(destination,entry.path);
      const stat = await fsp.lstat(source);
      if(!stat.isFile() || stat.size !== entry.size) throw Error('Файл клубного пакета изменён: ' + entry.path);
      await fsp.mkdir(path.dirname(output),{recursive:true});
      await pipeline(fs.createReadStream(source),fs.createWriteStream(output,{flags:'wx'}));
      if(await sha256(output) !== entry.sha256.toLowerCase()) throw Error('Не совпала SHA-256: ' + entry.path);
    }
    await fsp.writeFile(path.join(stage,'ready.json'),JSON.stringify({fingerprint:deployment.fingerprint}));
    await fsp.rename(stage,target);
  } catch(error) {
    // Only our freshly generated staging directory, under this client's cache.
    if(path.dirname(stage) === path.resolve(deployment.cacheRoot) && path.basename(stage).startsWith('.stage-')) await fsp.rm(stage,{recursive:true,force:true});
    throw error;
  }
}
module.exports = {loadClubDeployment,prepareClubCore,createCoreManifest};
