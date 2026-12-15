const path = require('path');
function scopeProtocolTest(source, {coreDir, strategiesDir, engineName = 'winws1.exe'}) {
  if (!require('./core-layout').ENGINE_NAMES.includes(engineName)) throw Error('Неизвестное ядро для теста стратегий.');
  const quote = value => "'" + value.replace(/'/g,"''") + "'";
  const executable = quote(path.join(coreDir,'bin',engineName));
  const getProcess = /Get-Process -Name "winws(?:2)?"(?:, "winws2")? -ErrorAction SilentlyContinue/g;
  const getSnapshot = /Get-CimInstance Win32_Process -Filter "Name='winws(?:2)?\.exe'"/g;
  // Fail closed on new upstream process-control formats instead of running an unscoped test.
  const processCalls = source.match(/Get-Process\b[^\r\n|)}]*/g) || [];
  if (!source.match(getProcess) || !source.match(getSnapshot) || !source.includes('$rootDir = Split-Path $PSScriptRoot') || !source.includes('$targetDir = $rootDir') || processCalls.some(call => !/^Get-Process -Name "winws(?:2)?"(?:, "winws2")? -ErrorAction SilentlyContinue\s*$/.test(call)) || /taskkill|Stop-Process\s+-(?:Name|InputObject)\b/i.test(source)) throw Error('Формат теста изменился: безопасный запуск этой версии пока не поддерживается.');
  return source.replace('$rootDir = Split-Path $PSScriptRoot',() => '$rootDir = ' + quote(coreDir))
    .replace('$targetDir = $rootDir',() => '$targetDir = ' + quote(strategiesDir))
    .replace(getProcess,() => '(Get-Process -Name "' + path.basename(engineName,'.exe') + '" -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ' + executable + ' })')
    .replace(getSnapshot,() => '(Get-CimInstance Win32_Process -Filter "Name=\'' + engineName + '\'" | Where-Object { $_.ExecutablePath -eq ' + executable + ' })');
}
module.exports = {scopeProtocolTest};
