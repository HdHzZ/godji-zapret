const fs = require('fs');
const path = require('path');

const ENGINE_NAMES = ['winws.exe', 'winws1.exe', 'winws2.exe'];
function isFile(file) {
  try {return fs.lstatSync(file).isFile();} catch {return false;}
}
function inspectCore(directory) {
  const general = path.join(directory, 'general.bat');
  if (!isFile(general)) throw Error('В архиве отсутствует general.bat. Установленное ядро сохранено.');
  const source = fs.readFileSync(general, 'utf8');
  const engineName = source.match(/\b(winws(?:1|2)?\.exe)\b/i)?.[1].toLowerCase();
  if (!ENGINE_NAMES.includes(engineName)) throw Error('Неизвестный формат стратегии Zapret. Установленное ядро сохранено.');
  const required = ['service.bat', 'bin/' + engineName, 'bin/WinDivert.dll', 'bin/WinDivert64.sys'];
  if (engineName === 'winws2.exe') required.push('bin/cygwin1.dll', 'lua/blobs.lua', 'lua/zapret-lib.lua', 'lua/zapret-antidpi.lua', 'lua/wssize-compensate.lua', 'lua/wssize-retry.lua');
  const missing = required.filter(name => !isFile(path.join(directory, name)));
  if (missing.length) throw Error('Неполный архив Zapret: отсутствуют ' + missing.join(', ') + '. Установленное ядро сохранено.');
  return {engineName, executable:path.join(directory, 'bin', engineName), generation:engineName === 'winws2.exe' ? 2 : 1};
}
function findCoreRoot(extracted) {
  const candidates = [extracted, ...fs.readdirSync(extracted, {withFileTypes:true})
    .filter(entry => entry.isDirectory() && entry.name.startsWith('zapret-discord-youtube-'))
    .map(entry => path.join(extracted, entry.name))];
  const root = candidates.find(directory => isFile(path.join(directory, 'general.bat')));
  if (!root) throw Error('Архив не содержит ядро Zapret. Установленное ядро сохранено.');
  inspectCore(root);
  return root;
}
function buildHiddenStrategy(source, {coreDir}) {
  const root = path.resolve(coreDir) + path.sep;
  const lines = source.replace(/^\uFEFF/, '').replace(/%~dp0/gi, () => root).split(/\r?\n/);
  const result = ['@echo off', 'chcp 65001 > nul', 'setlocal DisableDelayedExpansion', `cd /d "${root}"`];
  for (let line of lines) {
    line = line.replace(/[ \t]+$/, '');
    if (/^\s*@echo off\s*$/i.test(line)) continue;
    // These upstream helpers change system TCP settings or open update/status UI.
    if (/^\s*call\s+(?:"[^"]*service\.bat"|service\.bat)\s+(?:status_zapret|check_updates|tcp_enable)\b/i.test(line)) continue;
    // Zapret 2's YouTube WS scripts load Lua paths relative to bin.
    if (/^\s*cd\s+\/d\s+"?%BIN%"?\s*$/i.test(line)) line = 'cd /d "%BIN%"';
    // Calling a console program directly in a batch file waits and preserves its exit code.
    if (/^\s*start\b/i.test(line) && /\bwinws[12]?\.exe\b/i.test(line)) {
      const direct = line.replace(/^\s*start\s+(?:"[^"]*"\s+)?(?:\/min\s+)?(?="%BIN%winws[12]?\.exe")/i, '');
      line = direct === line ? line.replace(/\bstart\b/i, 'start /b /wait') : direct;
    }
    result.push(line);
    // Upstream load_game_filter switches to CP437; our absolute paths are UTF-8.
    if (/^\s*call\s+(?:"[^"]*service\.bat"|service\.bat)\s+load_\w+\b/i.test(line)) result.push('chcp 65001 > nul');
  }
  return result.join('\r\n');
}

module.exports = {ENGINE_NAMES, inspectCore, findCoreRoot, buildHiddenStrategy};
