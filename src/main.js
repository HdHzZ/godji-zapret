const { app, BrowserWindow, ipcMain, shell, net, screen, dialog, clipboard, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const os = require('os');
const { spawn, exec, execFile } = require('child_process');
const extractZip = require('extract-zip');
const {ENGINE_NAMES, inspectCore, findCoreRoot, buildHiddenStrategy} = require('./core-layout');
const {ensureServiceStopped, waitForStableCore, changeStrategy} = require('./core-runtime');
const {testStrategies} = require('./protocol-test');
const {createController, gameModes} = require('./automation/controller');
const {createLocalSession} = require('./automation/local-session');
const {logonArgument, createLoginTask, createStartupSettings} = require('./windows-startup');
const {createWindowActivation} = require('./window-activation');

// Opaque windows use the compositor. Opt in only for a broken GPU driver.
if (process.env.GODJI_SOFTWARE_RENDERING === '1') app.disableHardwareAcceleration();

// ==========================================
// ФИКС ПРОЗРАЧНОСТИ: кэш Electron — вне OneDrive/Dropbox
// ==========================================
const userDataPath = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'GodjiZapret');
try { app.setPath('userData', userDataPath); } catch (e) { console.warn('setPath userData:', e.message); }

// ==========================================
// ПУТИ
// ==========================================
const isDev = !app.isPackaged;
const appDir = isDev ? path.join(__dirname, '..') : path.dirname(app.getPath('exe'));
const {loadClubDeployment,prepareClubCore} = require('./club-deployment');
let clubDeployment;
try {clubDeployment = loadClubDeployment({appDir,userDataPath});}
catch(error) {dialog.showErrorBox('Godji: клубный пакет',error.message);app.exit(1);throw error;}
const zapretCoreDir = clubDeployment ? clubDeployment.coreDir : path.join(appDir,'zapret-core');
if (!clubDeployment && !fs.existsSync(zapretCoreDir)) fs.mkdirSync(zapretCoreDir,{recursive:true});

const LISTS_DIR = path.join(zapretCoreDir, 'lists');
const UTILS_DIR = path.join(zapretCoreDir, 'utils');
const GAME_FLAG = path.join(UTILS_DIR, 'game_filter.enabled');
const strategyFolder = path.join(userDataPath, 'settings');
const STRATEGY_FILE = path.join(strategyFolder, clubDeployment ? `club-${clubDeployment.deploymentId}-strategy.txt` : 'strategy.txt');
const IPSET_FILE = path.join(LISTS_DIR, 'ipset-all.txt');
const IPSET_BACKUP = IPSET_FILE + '.backup';
const IPSET_MARKER = '203.0.113.113/32';
const IPSET_URL = 'https://raw.githubusercontent.com/Flowseal/zapret-discord-youtube/refs/heads/main/.service/ipset-service.txt';
const HOSTS_URL = 'https://raw.githubusercontent.com/Flowseal/zapret-discord-youtube/refs/heads/main/.service/hosts';
const VERSION_FILE = path.join(zapretCoreDir, '_godji_version.txt');

// Рабочая папка клиента: ВСЕ временные файлы запуска пишем СЮДА (локально, writable),
// а НЕ в zapret-core. Это позволяет запускать программу с read-only сетевого диска
// (серверный D:), читая настройки админа оттуда, и убирает гонки между клиентами.
const runDir = path.join(userDataPath, 'run');
if (!fs.existsSync(runDir)) { try { fs.mkdirSync(runDir, { recursive: true }); } catch (e) {} }



// ==========================================
// ДИАГНОСТИЧЕСКИЙ ЛОГ СТАРТА (пишется до любых проверок)
// ==========================================
const _logDir = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'GodjiZapret');
const _logFile = path.join(_logDir, 'startup.log');
function logStartup(msg) {
  try {
    if (!fs.existsSync(_logDir)) fs.mkdirSync(_logDir, { recursive: true });
    fs.appendFileSync(_logFile, `[${new Date().toISOString()}] ${msg}\r\n`);
  } catch (e) {}
}

// ==========================================
// АДМИН + АВТО-РЕСТАРТ + ЛОГ
// ==========================================
async function isAdmin() {
  const command = 'if (([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 0 } else { exit 1 }';
  try { await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]); return true; }
  catch { return false; }
}
async function ensureAdmin() {
  if (await isAdmin()) return true;
  if (process.argv.includes(logonArgument) || process.argv.includes('--godji-elevated')) {
    logStartup('Запуск требует прав администратора Windows.');
    app.exit(1);
    return false;
  }
  const quote = value => "'" + value.replace(/'/g,"''") + "'";
  const args = isDev ? [`"${path.resolve(appDir)}"`, '--godji-elevated'] : ['--godji-elevated'];
  const argumentList = ' -ArgumentList @(' + args.map(quote).join(',') + ')';
  const command = 'Start-Process -FilePath ' + quote(process.execPath) + argumentList + ' -WorkingDirectory ' + quote(appDir) + ' -Verb RunAs';
  const helper = spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{detached:true,windowsHide:true,stdio:'ignore'});
  helper.on('error',error => logStartup(error.message));helper.unref();
  app.quit();return false;
}

// ==========================================
// КЛУБНЫЙ ПАТЧ winws.exe -> winws1.exe
// ВАЖНО: это ЗАПИСЬ в zapret-core, поэтому выполняется ОДИН РАЗ админом на сервере.
// У клиента (read-only шара) шаг становится пустым и записи не требует.
// ==========================================
function patchForClub() {
  try {
    const binDir = path.join(zapretCoreDir, 'bin');
    if (!fs.existsSync(binDir)) return;
    const oldExe = path.join(binDir, 'winws.exe'), newExe = path.join(binDir, 'winws1.exe');
    if (fs.existsSync(oldExe) && !fs.existsSync(newExe)) { fs.renameSync(oldExe, newExe); console.log('✅ winws.exe -> winws1.exe'); }
    else if (fs.existsSync(oldExe) && fs.existsSync(newExe)) { try { fs.unlinkSync(oldExe); } catch (e) {} }
    if (!fs.existsSync(newExe)) return;
    for (const b of fs.readdirSync(zapretCoreDir).filter(f => f.toLowerCase().endsWith('.bat'))) {
      const bp = path.join(zapretCoreDir, b);
      try { let t = fs.readFileSync(bp, 'utf8'); if (t.includes('winws.exe')) { fs.writeFileSync(bp, t.split('winws.exe').join('winws1.exe')); console.log('  ↳ пропатчен:', b); } } catch (e) {}
    }
  } catch (e) { console.warn('patchForClub warning:', e.message); }
}

// ==========================================
// СОСТОЯНИЕ ЗАЩИТЫ
// ==========================================
const {createOwnedProcesses,execute} = require('./owned-processes');
const zapretProcesses = createOwnedProcesses({executables:ENGINE_NAMES.map(name => path.join(zapretCoreDir,'bin',name))});
async function checkZapretRunning() {return (await zapretProcesses.list()).length > 0;}
let startedCore;
async function zapretStatus(options) {
  const ids = await zapretProcesses.list(options);
  const runningStrategy = ids.some(pid => startedCore?.ids.includes(pid)) ? startedCore.strategy : null;
  return {running: ids.length > 0, runningStrategy};
}

// ==========================================
// СКАЧИВАНИЕ
// ==========================================
function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', 'Accept': '*/*', 'Connection': 'keep-alive' } }, (res) => {
      if (res.statusCode === 302 || res.statusCode === 301) { file.close(); fs.unlink(destPath, () => {}); downloadFile(res.headers.location, destPath).then(resolve).catch(reject); return; }
      if (res.statusCode !== 200) { file.close(); fs.unlink(destPath, () => {}); reject(new Error(`Failed to download (${res.statusCode})`)); return; }
      res.pipe(file); file.on('finish', () => file.close(resolve));
    }).on('error', (err) => { fs.unlink(destPath, () => {}); reject(err); });
  });
}

// ===== универсальный HTTP/HTTPS GET со следованием редиректам =====
function requestUrl(url, cb) {
  const lib = url.startsWith('https') ? https : http;
  const req = lib.get(url, { headers: { 'User-Agent': 'Godji-Zapret-App', 'Accept': '*/*' } }, (res) => {
    if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
      res.resume();
      const loc = res.headers.location;
      if (!loc) return cb.error(new Error('redirect without location'));
      return requestUrl(new URL(loc, url).toString(), cb);
    }
    cb.response(res);
  });
  req.on('error', (e) => cb.error(e));
}

// ===== GitHub API: последний релиз ядра =====
const {createReleaseClient} = require('./release-client');
let releaseError = '';
async function requestReleaseText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await net.fetch(url, {signal:controller.signal, headers:{'User-Agent':'Godji-Zapret-App'}});
    const text = await response.text();
    if (text.length > 2 * 1024 * 1024) throw Error('Слишком большой ответ сервера');
    return {status:response.status,url:response.url,text};
  } finally {clearTimeout(timer);}
}
const releaseClient = createReleaseClient(requestReleaseText);
async function getLatestRelease() {
  try { const release = await releaseClient.latest(); releaseError = ''; return release; }
  catch (error) { releaseError = error.message; return null; }
}
async function downloadCoreArchive(url, destination) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180000);
  try {
    const response = await net.fetch(url, {signal:controller.signal});
    if (!response.ok || !response.body) throw Error('Скачивание ядра: HTTP ' + response.status);
    await require('stream/promises').pipeline(require('stream').Readable.fromWeb(response.body), fs.createWriteStream(destination));
  } finally {clearTimeout(timer);}
}
function readVersionFile() { try { if (!fs.existsSync(VERSION_FILE)) return null; const v = fs.readFileSync(VERSION_FILE, 'utf8').trim(); return v || null; } catch (e) { return null; } }

const {createAppUpdater} = require('./app-update');
const appUpdater = createAppUpdater({
  request:requestReleaseText,
  localVersion:app.getVersion(),
  directory:path.join(userDataPath,'updates'),
  openInstaller:async installer => {
    await runZapretService(false);
    const telegram = await telegramProxy.action('stop');
    if (!telegram.success) return 'Не удалось остановить Telegram-прокси: ' + telegram.message;
    return shell.openPath(installer);
  },
  download:async (url,destination,onProgress) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(),180000);
    try {
      const response = await net.fetch(url,{signal:controller.signal});
      if (!response.ok || !response.body) throw Error('Не удалось скачать установщик: HTTP ' + response.status);
      const total = Number(response.headers.get('content-length'));
      let received = 0;
      const stream = require('stream').Readable.fromWeb(response.body);
      stream.on('data',chunk => {received += chunk.length; if(onProgress) onProgress(total > 0 ? Math.min(100,Math.floor(received / total * 100)) : -1);});
      await require('stream/promises').pipeline(stream,fs.createWriteStream(destination));
    } finally {clearTimeout(timer);}
  }
});
async function checkAppUpdate() {if(clubDeployment) return {success:true,centralManaged:true,hasUpdate:false,canApply:false,message:'Клубная версия обновляется администратором в игровом образе.'};return appUpdater.check();}
async function applyAppUpdate(onProgress) {if(clubDeployment) return {success:false,message:'Клубная версия обновляется на сервере, без установщика на клиенте.'};return appUpdater.apply(onProgress);}

// ==========================================
// РАСПАКОВКА ЯДРА
// ==========================================
function moveFilesFromSubfolder() {
  return new Promise((resolve, reject) => {
    fs.readdir(zapretCoreDir, (err, files) => {
      if (err) { reject(err); return; }
      const vf = files.find(f => f.startsWith('zapret-discord-youtube-') && fs.statSync(path.join(zapretCoreDir, f)).isDirectory());
      if (!vf) { resolve(); return; }
      const src0 = path.join(zapretCoreDir, vf);
      function copyDir(s, d) { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); for (const e of fs.readdirSync(s, { withFileTypes: true })) { const a = path.join(s, e.name), b = path.join(d, e.name); if (e.isDirectory()) copyDir(a, b); else { try { fs.copyFileSync(a, b); } catch (x) {} } } }
      try { copyDir(src0, zapretCoreDir); try { fs.rmSync(src0, { recursive: true, force: true }); } catch (e) {} resolve(); } catch (e) { reject(e); }
    });
  });
}
let coreUpdatePending = false;
async function downloadAndExtractZapret() {
  if(clubDeployment) return {success:false,message:'Обновите ядро в клубном пакете на сервере.'};
  if (coreUpdatePending) return {success:false,message:'Обновление ядра уже выполняется.'};
  coreUpdatePending = true;
  let stage, backup;
  function removeStage(directory) {
    if (path.dirname(path.resolve(directory)) !== path.resolve(appDir) || !path.basename(directory).startsWith('.godji-core-')) throw Error('Некорректный путь временной папки');
    fs.rmSync(directory,{recursive:true,force:true});
  }
  try {
    if (testProcess || protectionOperation) throw Error('Дождитесь завершения теста или переключения защиты.');
    if ((await zapretProcesses.list({fresh:true})).length) throw Error('Сначала выключите защиту, затем обновите ядро.');
    const latest = await getLatestRelease();
    if (!latest) throw Error(releaseError || 'Не удалось проверить последнюю версию. Установленное ядро сохранено.');
    const savedConfig = fs.existsSync(path.join(zapretCoreDir,'best-config.txt')) ? fs.readFileSync(path.join(zapretCoreDir,'best-config.txt'),'utf8').trim() : null;
    stage = fs.mkdtempSync(path.join(appDir,'.godji-core-stage-'));
    const archive = path.join(stage,'download.zip'), extracted = path.join(stage,'extracted');
    await downloadCoreArchive(latest.url,archive);
    await extractZip(archive,{dir:extracted});
    const newCore = findCoreRoot(extracted);
    for (const name of ['lists/list-general-user.txt','lists/list-exclude-user.txt','lists/ipset-exclude-user.txt','utils/game_filter.enabled','utils/youtube_ws.enabled']) {
      const oldFile = path.join(zapretCoreDir,name);
      if (fs.existsSync(oldFile)) {fs.mkdirSync(path.dirname(path.join(newCore,name)),{recursive:true});fs.copyFileSync(oldFile,path.join(newCore,name));}
    }
    if (savedConfig && path.basename(savedConfig) === savedConfig && fs.existsSync(path.join(newCore,savedConfig))) fs.writeFileSync(path.join(newCore,'best-config.txt'),savedConfig);
    fs.writeFileSync(path.join(newCore,'_godji_version.txt'),latest.tag);
    backup = path.join(appDir,'.godji-core-backup-' + Date.now());
    fs.renameSync(zapretCoreDir,backup);
    try { fs.renameSync(newCore,zapretCoreDir); }
    catch (error) { fs.renameSync(backup,zapretCoreDir); backup = null; throw error; }
    patchForClub();
    zapretProcesses.invalidate();
    try { removeStage(backup); backup = null; } catch (error) { console.warn('Core backup retained:',error.message); }
    return {success:true,message:'Zapret ' + latest.tag + ' установлен.'};
  } catch (error) {return {success:false,message:error.message};}
  finally {coreUpdatePending = false; if(stage) {try{removeStage(stage);}catch(error){console.warn(error.message);}}}
}
async function checkForUpdates() {
  if(clubDeployment) return {success:true,centralManaged:true,hasUpdate:false,message:'Ядро поставляется в клубном пакете. Обновления распространяет администратор игрового образа.'};
  const latest = await getLatestRelease();
  if (!latest) return { success: false, message: releaseError || 'Не удалось проверить релиз. Установленное ядро сохранено.' };
  const local = readVersionFile(); const localLabel = local || 'не установлено';
  if (local && local === latest.tag) return { success: true, hasUpdate: false, message: `Ядро актуально: ${latest.tag}` };
  return { success: true, hasUpdate: true, currentVersion: localLabel, newVersion: latest.tag, message: `Доступно ядро ${latest.tag} (у вас ${localLabel}). Нажмите «СКАЧАТЬ ZAPRET» для обновления.` };
}

// ==========================================
// ТЕСТ ПРОТОКОЛОВ
// ==========================================
let testProcess = null;
async function switchStrategy(name, signal) {
  const {list, current} = listStrategies();
  const candidates = signal ? automationStrategies().list : [];
  if (signal && !candidates.length) throw Error('Нет установленных стратегий для проверки.');
  if (!signal && !list.includes(name)) throw Error('Стратегия отсутствует в установленном ядре.');
  const {running, runningStrategy} = await zapretStatus({fresh:true});
  const previous = runningStrategy || current;
  if (running && !list.includes(previous)) throw Error('Не удалось определить прежнюю стратегию. Сначала выключите Zapret.');
  if (running || signal) await checkCoreConflicts();
  signal?.throwIfAborted();
  const select = signal ? () => testStrategies({
    names: candidates, current, signal,
    start: async candidate => (await startCore(candidate)).ids,
    stop: stopCore,
    alive: async ids => (await zapretProcesses.list({fresh:true})).some(pid => ids.includes(pid)),
    progress: (index, total, strategy) => sendToWindow('test-progress', {index, total, strategy}),
    log: message => logStartup('Тест: ' + message)
  }) : () => name;
  try {
    const selected = await changeStrategy({
      previous, running, select, start:startCore, stop:stopCore,
      save: selected => {
        signal?.throwIfAborted();
        setStrategy(selected);
      }
    });
    protectionError = '';
    logStartup('Стратегия ' + (running ? 'применена: ' : 'сохранена: ') + selected);
    return {selected, running};
  } catch (error) {
    if (running && startedCore?.strategy === previous) protectionError = '';
    logStartup('Смена стратегии: ' + error.message);
    throw error;
  } finally {
    zapretProcesses.invalidate();
    void refreshTray();
  }
}

function runTests() {
  const cancellation = new AbortController();
  const timer = setTimeout(() => cancellation.abort(Error('Истекло время проверки стратегий.')), 12 * 60 * 1000);
  const done = switchStrategy(null, cancellation.signal)
    .then(({selected, running}) => ({success:true, bestConfig:selected, running}))
    .catch(error => ({success:false, message:error.message}))
    .then(result => {
      clearTimeout(timer);
      testProcess = null;
      sendToWindow('test-complete', result);
      void refreshTray();
    });
  testProcess = {cancellation, done};
  return {success:true};
}

// ==========================================
// СКРЫТЫЙ ЗАПУСК Zapret 1 / 2
// ==========================================
function buildHiddenBat(configName) {
  const destination = path.join(runDir, '_godji_copy.bat');
  const text = buildHiddenStrategy(fs.readFileSync(path.join(zapretCoreDir,configName),'utf8'),{coreDir:zapretCoreDir});
  fs.writeFileSync(destination,text);
  return destination;
}
function runHiddenBat(batch) {
  const log = fs.openSync(path.join(runDir,'_godji_run.log'),'w');
  let child;
  try {
    // A detached cmd has no console for chcp and misreads UTF-8 paths on Windows.
    child = spawn('cmd.exe', ['/d','/s','/c', '""' + batch + '""'], {
      cwd:zapretCoreDir, windowsVerbatimArguments:true, windowsHide:true, stdio:['ignore',log,log]
    });
  }
  finally {fs.closeSync(log);}
  child.unref();
  return new Promise((resolve,reject) => {
    child.once('spawn', () => resolve(child));
    child.once('error', reject);
  });
}
async function checkCoreConflicts() {
  inspectCore(zapretCoreDir);
  await ensureServiceStopped(execute);
  if ((await zapretProcesses.foreign()).length) throw Error('Запущена другая копия Zapret. Сначала выключите её, чтобы подключить Godji.');
}
async function stopCore() {
  const before = startedCore;
  startedCore = undefined;
  try { await zapretProcesses.stop(); }
  catch (error) { startedCore = before; throw error; }
  return true;
}
async function startCore(name) {
  if (!listStrategies().list.includes(name)) throw Error('Стратегия отсутствует в установленном ядре.');
  const launcher = await runHiddenBat(buildHiddenBat(name));
  let ids;
  try {
    ids = await waitForStableCore({processes:zapretProcesses, launcher, strategy:name});
  } catch (error) {
    if (launcher.exitCode == null && !launcher.signalCode) launcher.kill();
    await stopCore();
    throw error;
  }
  const session = {ids, strategy:name};
  startedCore = session;
  const onExit = code => {
    if (startedCore !== session) return;
    zapretProcesses.invalidate();
    void checkZapretRunning().then(running => {
      if (running || startedCore !== session) return;
      startedCore = undefined;
      protectionError = 'Ядро Zapret остановилось. Стратегия «' + name + '», код ' + code + '. Проверьте журнал запуска или выберите другую стратегию.';
      logStartup(protectionError);
      void refreshTray();
    }).catch(error => logStartup(error.message));
  };
  if (launcher.exitCode != null || launcher.signalCode) onExit(launcher.exitCode);
  else launcher.once('exit', onExit);
  return session;
}
async function runZapretService(enabled) {
  if (!enabled) return stopCore();
  if (coreUpdatePending || testProcess) throw Error('Дождитесь завершения обновления ядра или теста стратегий.');
  if ((await zapretProcesses.list({fresh:true})).length) return true;
  await checkCoreConflicts();
  await startCore(listStrategies().current);
  return true;
}

// ==========================================
// СЛУЖБЫ: статус / удаление сервиса / скан конфликтов
// ==========================================
const CONFLICT_SERVICES = ['zapret', 'WinDivert', 'WinDivert14', 'GoodbyeDPI', 'discordfix_zapret', 'winws1', 'winws2'];
async function scanServices() {
  const found = [];
  for (const name of CONFLICT_SERVICES) {
    const result = await runCmd('sc query "' + name + '"');
    if (result.code === 0) found.push({name,running:/RUNNING/i.test(result.out)});
  }
  return found;
}
async function removeServices(names) {
  const results = [];
  for (const name of Array.isArray(names) ? names : []) {
    if (!CONFLICT_SERVICES.includes(name)) {results.push({name,removed:false});continue;}
    const config = await runCmd('sc qc "' + name + '"');
    if (!config.out.toLowerCase().includes((zapretCoreDir + path.sep).toLowerCase())) {results.push({name,removed:false});continue;}
    await runCmd('sc stop "' + name + '"');
    const deletion = await runCmd('sc delete "' + name + '"');
    results.push({name,removed:deletion.code === 0});
  }
  return results;
}
async function removeZapretService() {
  await zapretProcesses.stop();
  const [result] = await removeServices(['zapret']);
  return {success:true,message:result.removed ? 'Собственное ядро и служба Godji остановлены.' : 'Собственное ядро остановлено. Сторонние службы и общий драйвер WinDivert не изменялись.'};
}

// ==========================================
// НАСТРОЙКИ
// ==========================================
function runCmd(command) {
  return new Promise(resolve => exec(command,{windowsHide:true,timeout:10000,maxBuffer:2*1024*1024},(error,stdout,stderr) => resolve({out:stdout || stderr || '',code:error ? error.code || 1 : 0})));
}
function countLines(file) { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(l => l.length > 0).length; } catch (e) { return 0; } }
function readOptionalFile(file) {
  try { return fs.readFileSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function getGameFilter() {
  const contents = readOptionalFile(GAME_FLAG)?.toString('utf8').trim().toLowerCase() || '';
  const mode = contents.match(/^mode=([a-z]+)\s*$/m)?.[1] || contents;
  return gameModes.includes(mode) ? mode : 'disabled';
}
function setGameFilter(mode) {
  if (!gameModes.includes(mode)) throw Error('Некорректный режим игрового фильтра.');
  const contents = readOptionalFile(GAME_FLAG)?.toString('utf8') || '';
  if (/^(mode|tcp|udp)=/im.test(contents)) {
    const lines = contents.split(/\r?\n/).filter(line => !/^mode=/i.test(line));
    fs.writeFileSync(GAME_FLAG, [`mode=${mode}`, ...lines].join('\r\n'));
  } else if (mode === 'disabled') {
    fs.rmSync(GAME_FLAG, {force: true});
  } else {
    fs.mkdirSync(UTILS_DIR, {recursive: true});
    fs.writeFileSync(GAME_FLAG, mode);
  }
  return getGameFilter();
}
function getIpsetStatus() { if (!fs.existsSync(IPSET_FILE)) return 'none'; if (countLines(IPSET_FILE) === 0) return 'any'; try { if (fs.readFileSync(IPSET_FILE, 'utf8').includes(IPSET_MARKER)) return 'none'; } catch (e) {} return 'loaded'; }
function setIpsetMode(target) { const cur = getIpsetStatus(); if (target === cur) return cur; if (!fs.existsSync(LISTS_DIR)) fs.mkdirSync(LISTS_DIR, { recursive: true }); if (target === 'none') { if (cur === 'loaded' && !fs.existsSync(IPSET_BACKUP)) { try { fs.copyFileSync(IPSET_FILE, IPSET_BACKUP); } catch (e) {} } fs.writeFileSync(IPSET_FILE, IPSET_MARKER + '\r\n'); } else if (target === 'any') { fs.writeFileSync(IPSET_FILE, ''); } else if (target === 'loaded') { if (fs.existsSync(IPSET_BACKUP)) { try { fs.copyFileSync(IPSET_BACKUP, IPSET_FILE); } catch (e) { return cur; } } else return cur; } return getIpsetStatus(); }
async function updateIpset() { try { if (!fs.existsSync(LISTS_DIR)) fs.mkdirSync(LISTS_DIR, { recursive: true }); await downloadFile(IPSET_URL, IPSET_FILE); return { success: true, status: getIpsetStatus(), message: 'Список IPSet обновлён' }; } catch (e) { return { success: false, message: e.message }; } }
async function updateHosts() {
  const hostsFile = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts');
  const tempFile = path.join(os.tmpdir(), 'godji_hosts.txt');
  try { await downloadFile(HOSTS_URL, tempFile); } catch (e) { return { success: false, message: 'Не удалось скачать hosts: ' + e.message }; }
  let need = false;
  try { const tl = fs.readFileSync(tempFile, 'utf8').split(/\r?\n/).filter(l => l.trim().length); const first = tl[0] || '', last = tl[tl.length - 1] || ''; const sys = fs.existsSync(hostsFile) ? fs.readFileSync(hostsFile, 'utf8') : ''; if (first && !sys.includes(first)) need = true; if (last && !sys.includes(last)) need = true; } catch (e) { need = true; }
  if (!need) { try { fs.unlinkSync(tempFile); } catch (e) {} return { success: true, updated: false, message: 'Hosts актуален' }; }
  try { spawn('notepad.exe', [tempFile], { detached: true, stdio: 'ignore' }).unref(); } catch (e) {}
  try { spawn('explorer.exe', ['/select,' + hostsFile], { detached: true, stdio: 'ignore' }).unref(); } catch (e) {}
  return { success: true, updated: true, message: 'Hosts устарел. Скопируйте содержимое открывшегося Блокнота в системный hosts (он выделен в проводнике).' };
}
function listStrategies() {
  let files = []; try { files = fs.readdirSync(zapretCoreDir).filter(f => f.toLowerCase().endsWith('.bat')); } catch (e) {}
  files = files.filter(f => { const l = f.toLowerCase(); return !l.startsWith('service') && l !== '_godji_run.bat' && l !== '_godji_copy.bat'; });
  files.sort((a, b) => a.replace(/\d+/g, m => m.padStart(8, '0')).localeCompare(b.replace(/\d+/g, m => m.padStart(8, '0'))));
  const saved = readOptionalFile(STRATEGY_FILE)?.toString('utf8').trim();
  const current = files.find(file => file.toLowerCase() === saved?.toLowerCase()) || 'general.bat';
  return { list: files, current };
}
function setStrategy(name) {
  if (!listStrategies().list.includes(name)) throw Error('Стратегия отсутствует в установленном ядре.');
  fs.mkdirSync(strategyFolder, {recursive: true});
  const pending = STRATEGY_FILE + '.tmp';
  fs.writeFileSync(pending, name);
  fs.renameSync(pending, STRATEGY_FILE);
  return name;
}
function migrateStrategy() {
  if (fs.existsSync(STRATEGY_FILE)) return;
  const candidates = [path.join(zapretCoreDir, 'best-config.txt')];
  if (clubDeployment && fs.existsSync(clubDeployment.cacheRoot)) {
    const previous = fs.readdirSync(clubDeployment.cacheRoot, {withFileTypes: true})
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => path.join(clubDeployment.cacheRoot, entry.name, 'zapret-core', 'best-config.txt'))
      .flatMap(file => { try { const stat = fs.lstatSync(file); return stat.isFile() ? [{file, time:stat.mtimeMs}] : []; } catch { return []; } })
      .sort((a, b) => b.time - a.time);
    candidates.push(...previous.map(entry => entry.file));
  }
  const {list} = listStrategies();
  for (const file of candidates) {
    const name = readOptionalFile(file)?.toString('utf8').trim();
    if (list.includes(name)) { setStrategy(name); return; }
  }
}
function automationStrategies() {
  const {list, current} = listStrategies();
  const strategies = list.filter(name => {
    if (!/^general(?: \([a-z0-9 ._-]+\))?\.bat$/i.test(name)) return false;
    try { return fs.lstatSync(path.join(zapretCoreDir, name)).isFile(); } catch { return false; }
  });
  return {list: strategies, current};
}
async function runDiagnostics() {
  const results = [], add = (status,text) => results.push({status,text});
  const [bfe,proxy,tcp,adguard,services] = await Promise.all(['sc query BFE','reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable','netsh interface tcp show global','tasklist /FI "IMAGENAME eq AdguardSvc.exe" /FO CSV /NH','sc query type= service state= all'].map(runCmd));
  add(/RUNNING/i.test(bfe.out)?'ok':'warn','Base Filtering Engine: ' + (/RUNNING/i.test(bfe.out)?'работает':'проверьте состояние службы'));
  add(/0x1/i.test(proxy.out)?'warn':'ok',/0x1/i.test(proxy.out)?'Включён системный прокси. Godji не изменяет его настройки.':'Системный прокси отключён');
  add('ok','Состояние TCP прочитано. Системные параметры не изменялись.');
  if (tcp.code !== 0) add('warn','Не удалось прочитать параметры TCP');
  add(/adguardsvc\.exe/i.test(adguard.out)?'warn':'ok',/adguardsvc\.exe/i.test(adguard.out)?'Обнаружен AdGuard: проверьте совместимость выбранной стратегии':'AdGuard не обнаружен');
  for (const name of ['killer','smartbyte','tracsrvwrapper','epwd','vpn']) if(services.out.toLowerCase().includes(name)) add('warn','Обнаружена возможная несовместимость: ' + name + '. Служба не изменялась.');
  add(fs.existsSync(path.join(zapretCoreDir,'bin','WinDivert64.sys'))?'ok':'err','Проверка драйвера WinDivert64.sys');
  return results;
}

// ==========================================
// ОКНО
// ==========================================
const { createTelegramProxy } = require('./telegram-proxy');
const telegramProxy = createTelegramProxy({
  executable: path.join(app.isPackaged ? process.resourcesPath : appDir, 'tg-proxy', 'GodjiTelegramProxy', 'GodjiTelegramProxy.exe'),
  dataDir: userDataPath, shell
});
async function telegramStatusForAutomation() {
  const {installed, running, ready, error} = await telegramProxy.status();
  return {installed, running, ready, hasError: Boolean(error)};
}

const controller = createController({
  directory: path.join(userDataPath, 'automation'),
  isBusy: () => Boolean(coreUpdatePending || testProcess || protectionOperation),
  clubMode: Boolean(clubDeployment),
  logError: logStartup,
  onMutation: () => { sendToWindow('automation-change'); void refreshTray(); },
  api: {
    deployment: () => ({appVersion: app.getVersion(), coreVersion: readVersionFile(), clubMode: Boolean(clubDeployment), revision: clubDeployment?.revision || null}),
    strategies: automationStrategies,
    gameFilter: getGameFilter,
    setGameFilter,
    setStrategy,
    ipsetStatus: getIpsetStatus,
    setIpsetMode,
    diagnostics: runDiagnostics,
    scanServices,
    checkAppUpdate,
    checkCoreUpdate: checkForUpdates,
    downloadCore: downloadAndExtractZapret,
    zapretStatus,
    zapretSet: async enabled => {
      // Only the installed strategies shown in the catalog may be started by automation.
      if (enabled) {
        const {list, current} = automationStrategies();
        if (!list.includes(current)) return false;
      }
      return runZapretService(enabled);
    },
    telegramStatus: telegramStatusForAutomation,
    telegramAction: name => telegramProxy.action(name),
    captureSettings: () => [readOptionalFile(STRATEGY_FILE), readOptionalFile(GAME_FLAG)],
    restoreSettings: snapshot => {
      let failed;
      for (const [index, file] of [STRATEGY_FILE, GAME_FLAG].entries()) {
        try {
          if (snapshot[index] === null) fs.rmSync(file, {force: true});
          else fs.writeFileSync(file, snapshot[index]);
        } catch (error) { failed = error; }
      }
      if (failed) throw failed;
    }
  }
});
const automation = createLocalSession(controller.dispatch);
const startup = createStartupSettings({
  directory: userDataPath, canSchedule: app.isPackaged && process.platform === 'win32',
  configureLogin: createLoginTask({executable:app.getPath('exe'), execute, delayed:Boolean(clubDeployment)}),
  logError: logStartup
});
const launchedAtLogin = process.argv.includes(logonArgument);
let foregroundRequested = !launchedAtLogin;
const activation = createWindowActivation(userDataPath, revealWindow);
let mainWindow;
let primary = false, quitAllowed = false, exiting = false;
let tray, trayTimer, trayRefresh;
let protectionOperation = null;
let protectionError = '';
let currentTrayState;

function sendToWindow(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}
function revealWindow() {
  foregroundRequested = true;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}
function createWindow() {
  const area = screen.getPrimaryDisplay().workAreaSize;
  mainWindow = new BrowserWindow({ width: Math.min(480,area.width - 24), height: Math.min(680,area.height - 24), frame: false, show: false, transparent: false, backgroundColor: '#080c17', maximizable: false, resizable: false, hasShadow: false, webPreferences: { preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true, backgroundThrottling: true } });
  mainWindow.on('close', event => { if (!quitAllowed) { event.preventDefault(); mainWindow.hide(); } });
  mainWindow.once('ready-to-show', () => { if (foregroundRequested) revealWindow(); });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html')); mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.once('did-finish-load',() => {try {os.setPriority(mainWindow.webContents.getOSProcessId(),os.constants.priority.PRIORITY_BELOW_NORMAL);} catch {}});
}

function trayImage(state) {
  return nativeImage.createFromPath(path.join(__dirname, 'renderer', 'brand', `tray-${state}.png`));
}
function paintTray({state, profile, running}) {
  if (!tray) return;
  const label = {on:'Включено', off:'Выключено', error:'Ошибка'}[state];
  const displayProfile = profile.replace(/[\x00-\x1f&]/g, ' ');
  const menu = Menu.buildFromTemplate([
    {label:`Godji Zapret · ${label}`, enabled:false},
    {label:`Профиль: ${displayProfile}`, enabled:false},
    {type:'separator'},
    {label:'Открыть', click:revealWindow},
    {label:running ? 'Отключить' : 'Включить', click:() => {
      void controller.exclusive(() => setProtection(!running)).catch(error => sendToWindow('background-notice', error.message));
    }},
    {type:'separator'},
    {label:'Выход', click:() => { void requestExit().then(result => { if (!result.success) dialog.showErrorBox('Godji Zapret', result.message); }); }}
  ]);
  const icon = trayImage(state);
  if (!icon.isEmpty()) tray.setImage(icon);
  tray.setToolTip(`Godji Zapret · ${label}\n${displayProfile}`.slice(0, 120));
  tray.setContextMenu(menu);
}
async function refreshTray() {
  if (testProcess) return;
  if (trayRefresh) return trayRefresh;
  trayRefresh = (async () => {
    let running = currentTrayState?.running ?? false;
    let state, message = protectionError;
    try {
      const [zapret, telegram] = await Promise.all([checkZapretRunning(), telegramProxy.status()]);
      running = zapret || telegram.running;
      const complete = zapret && telegram.ready && !telegram.error;
      state = message || (running && !complete) ? 'error' : complete ? 'on' : 'off';
    } catch (error) {
      state = 'error';
      message ||= 'Не удалось прочитать состояние подключения.';
      logStartup('Проверка трея: ' + error.message);
    }
    const snapshot = {state, running, message, profile:listStrategies().current};
    if (JSON.stringify(snapshot) !== JSON.stringify(currentTrayState)) {
      currentTrayState = snapshot;
      paintTray(snapshot);
      sendToWindow('background-change', snapshot);
    }
  })().catch(error => logStartup('Обновление трея: ' + error.message)).finally(() => {trayRefresh = null;});
  return trayRefresh;
}
function createTray() {
  try {
    tray = new Tray(trayImage('off'));
    tray.on('double-click', revealWindow);
    paintTray({state:'off', profile:listStrategies().current, running:false});
  } catch (error) { logStartup('Трей недоступен: ' + error.message); }
  trayTimer = setInterval(() => { void refreshTray(); }, 15000);
  trayTimer.unref();
}
function setProtection(enabled) {
  if (typeof enabled !== 'boolean') return {success:false, message:'Некорректная команда.'};
  if (protectionOperation) return {success:false, message:'Дождитесь завершения предыдущей операции.'};
  protectionError = '';
  protectionOperation = (async () => {
    const failures = [];
    try {
      if (!await runZapretService(enabled)) throw Error('Zapret не запустился. Проверьте ядро и стратегию.');
    } catch (error) { failures.push(error.message); }
    if (!enabled || !failures.length) {
      try {
        const telegram = await telegramProxy.action(enabled ? 'start' : 'stop');
        if (!telegram.success) failures.push(telegram.message || 'Ошибка Telegram-прокси.');
      } catch (error) { failures.push(error.message); }
    }
    if (enabled && !failures.length && !await checkZapretRunning()) {
      failures.push(protectionError || 'Ядро завершилось во время запуска Telegram. Проверьте стратегию Zapret.');
    }
    protectionError = failures.join('\n');
    if (protectionError) logStartup(protectionError);
    if (trayRefresh) await trayRefresh;
    await refreshTray();
    return {success:!protectionError, message:protectionError};
  })().finally(() => { protectionOperation = null; });
  return protectionOperation;
}
async function requestExit() {
  if (exiting) return {success:false, message:'Godji уже завершает работу.'};
  exiting = true;
  try {
    if (testProcess) {
      testProcess.cancellation.abort(Error('Тест прерван при выходе.'));
      await testProcess.done;
    }
    if (protectionOperation) {
      await protectionOperation;
      await new Promise(resolve => setImmediate(resolve));
    }
    const stopped = await controller.exclusive(() => setProtection(false));
    if (!stopped.success) return stopped;
    quitAllowed = true;
    await Promise.all([activation.stop(), automation.stop()]);
    app.quit();
    return stopped;
  } catch (error) { return {success:false, message:error.message}; }
  finally { exiting = false; }
}

app.whenReady().then(async () => {
  if (!launchedAtLogin && await activation.request()) { app.quit(); return; }
  const preferences = startup.status();
  if (launchedAtLogin && !preferences.runAtLogin) { app.quit(); return; }
  if (!await ensureAdmin()) return;
  if (!app.requestSingleInstanceLock()) {app.quit();return;}
  primary = true;
  foregroundRequested ||= !preferences.startHidden;
  app.on('second-instance', (_event, argv) => {if (!argv?.includes(logonArgument)) revealWindow();});
  try { await activation.listen(); } catch (error) {logStartup('Открытие из Shell: ' + error.message);}
  try {os.setPriority(process.pid,os.constants.priority.PRIORITY_BELOW_NORMAL);} catch {}
  if(clubDeployment) await prepareClubCore(clubDeployment);
  try { patchForClub(); } catch (e) {}
  migrateStrategy();
  if (app.isPackaged) {
    try { app.setLoginItemSettings({ openAtLogin: false, name: 'GodjiZapret' }); } catch (e) {}
  }
  logStartup('app ready -> creating window');
  createWindow();
  createTray();
  if (preferences.autoConnect) await controller.exclusive(() => setProtection(true));
  else await refreshTray();
}).catch(error => {
  logStartup(error.stack || error.message);
  quitAllowed = true;
  if (!launchedAtLogin) dialog.showErrorBox('Godji Zapret', error.message);
  app.quit();
});

// ==========================================
// IPC
// ==========================================
function exclusiveIpc(channel, handler) {
  ipcMain.handle(channel, (_event, ...args) => controller.exclusive(() => handler(...args)));
}
function localAutomationIpc(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
      throw Error('Сессию автоматизации можно настроить только из окна Godji.');
    }
    return handler(...args);
  });
}

localAutomationIpc('automation-status', automation.status);
localAutomationIpc('automation-start', automation.start);
localAutomationIpc('automation-stop', automation.stop);
localAutomationIpc('automation-copy', () => {
  const bridge = app.isPackaged ? path.join(process.resourcesPath, 'automation', 'godji.mjs') : path.join(appDir, 'src', 'automation', 'bridge.mjs');
  clipboard.writeText(JSON.stringify({mcpServers: {godji: {command: 'node', args: [bridge, 'mcp'], env: automation.connection()}}}, null, 2));
  return true;
});
localAutomationIpc('startup-status', startup.status);
localAutomationIpc('startup-save', startup.save);
localAutomationIpc('exit-app', requestExit);
app.on('before-quit', event => {
  if (primary && !quitAllowed) {
    event.preventDefault();
    void requestExit().then(result => { if (!result.success) sendToWindow('background-notice', result.message); });
    return;
  }
  if (!primary) return;
  clearInterval(trayTimer);
  tray?.destroy();
  void activation.stop();
  void automation.stop();
});

exclusiveIpc('download-zapret', downloadAndExtractZapret);
ipcMain.handle('check-updates', () => checkForUpdates());
exclusiveIpc('run-tests', runTests);
ipcMain.handle('get-deployment-info',() => ({clubMode:!!clubDeployment,revision:clubDeployment?.revision || null}));
ipcMain.handle('get-app-version',() => app.getVersion());
ipcMain.handle('check-status',async () => ({running:await checkZapretRunning(), error:protectionError, profile:listStrategies().current}));
ipcMain.handle('get-game-filter', () => getGameFilter());
exclusiveIpc('set-game-filter', setGameFilter);
ipcMain.handle('get-ipset-status', () => getIpsetStatus());
exclusiveIpc('set-ipset-mode', setIpsetMode);
exclusiveIpc('update-ipset', updateIpset);
ipcMain.handle('update-hosts', () => updateHosts());
ipcMain.handle('run-diagnostics', () => runDiagnostics());
ipcMain.handle('list-strategies', () => listStrategies());
exclusiveIpc('set-strategy', name => switchStrategy(name));
ipcMain.handle('cancel-tests', () => testProcess?.cancellation.abort(Error('Тест отменён.')));
exclusiveIpc('remove-zapret-service', removeZapretService);
ipcMain.handle('scan-services', () => scanServices());
exclusiveIpc('remove-services', removeServices);
ipcMain.handle('check-app-update', () => checkAppUpdate());
exclusiveIpc('apply-app-update', () => applyAppUpdate((pct) => { if (mainWindow) mainWindow.webContents.send('app-update-progress', pct); }));
exclusiveIpc('toggle-zapret', setProtection);
ipcMain.handle('telegram-status', () => telegramProxy.status());
exclusiveIpc('telegram-action', async action => {
  const result = await telegramProxy.action(action);
  if (result.success && ['start','stop','restart'].includes(action)) protectionError = '';
  void refreshTray();
  return result;
});
ipcMain.on('open-admin-panel', () => {});
ipcMain.on('minimize-app',() => mainWindow?.minimize());
ipcMain.on('close-app', () => mainWindow?.close());
