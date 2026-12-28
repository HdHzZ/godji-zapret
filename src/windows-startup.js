const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const logonArgument = '--godji-logon';
const defaults = Object.freeze({runAtLogin: false, startHidden: false, autoConnect: false});

function quote(value) { return "'" + value.replaceAll("'", "''") + "'"; }
function createLoginTask({executable, execute, delayed = false}) {
  return async enabled => {
    const identity = [
      "$ErrorActionPreference = 'Stop'",
      '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
      "$name = 'GodjiZapret-' + $sid"
    ];
    const changes = enabled ? [
      `$action = New-ScheduledTaskAction -Execute ${quote(executable)} -Argument '${logonArgument}' -WorkingDirectory ${quote(path.dirname(executable))}`,
      '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $sid',
      ...(delayed ? ["$trigger.Delay = 'PT15S'"] : []),
      '$principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Highest',
      '$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries',
      "Register-ScheduledTask -TaskPath '\' -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Godji Zapret: optional Windows sign-in launch' -Force | Out-Null"
    ] : [
      "$task = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue",
      'if ($task) { Unregister-ScheduledTask -InputObject $task -Confirm:$false }'
    ];
    const script = Buffer.from([...identity, ...changes].join('\r\n'), 'utf16le').toString('base64');
    await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', script]);
  };
}

function createStartupSettings({directory, configureLogin, canSchedule, logError = () => {}}) {
  const file = path.join(directory, 'startup.json');
  let busy = false;
  function read() {
    try {
      const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Object.fromEntries(Object.keys(defaults).map(key => [key, settings?.[key] === true]));
    } catch (error) {
      if (error.code !== 'ENOENT') logError('Не удалось прочитать параметры запуска: ' + error.message);
      return {...defaults};
    }
  }
  function status() { return {...read(), canSchedule}; }
  async function save(input) {
    if (busy) throw Error('Параметры запуска уже сохраняются.');
    if (!input || Object.keys(input).length !== Object.keys(defaults).length || Object.keys(defaults).some(key => typeof input[key] !== 'boolean')) {
      throw Error('Некорректные параметры запуска.');
    }
    if (input.runAtLogin && !canSchedule) throw Error('Автозапуск доступен в собранной версии Godji.');
    busy = true;
    const before = read();
    const changeTask = canSchedule && (input.runAtLogin || before.runAtLogin);
    const temporary = `${file}.${randomUUID()}.tmp`;
    let taskChanged = false;
    try {
      fs.mkdirSync(directory, {recursive: true});
      fs.writeFileSync(temporary, JSON.stringify(input, null, 2), {flag: 'wx'});
      if (changeTask) {
        try { await configureLogin(input.runAtLogin); taskChanged = true; }
        catch (error) {
          logError('Задание запуска Windows: ' + error.message);
          throw Error('Не удалось изменить задание запуска Windows. Проверьте Планировщик заданий.');
        }
      }
      fs.renameSync(temporary, file);
      return status();
    } catch (error) {
      if (taskChanged) {
        try { await configureLogin(before.runAtLogin); }
        catch (rollback) { logError('Не удалось восстановить задание запуска: ' + rollback.message); }
      }
      throw error;
    } finally {
      busy = false;
      try { fs.rmSync(temporary, {force: true}); } catch (error) { logError('Параметры запуска: ' + error.message); }
    }
  }
  return {status, save};
}

module.exports = {logonArgument, createLoginTask, createStartupSettings};
