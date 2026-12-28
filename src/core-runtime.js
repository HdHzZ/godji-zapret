const {setTimeout: delay} = require('node:timers/promises');

async function ensureServiceStopped(execute) {
  // A missing service makes Get-Service -Name return exit code 1 in Windows PowerShell.
  const query = "$ErrorActionPreference = 'Stop'; $service = Get-Service | Where-Object { $_.Name -eq 'zapret' }; if ($service -and $service.Status -ne 'Stopped') { 'active' }";
  let result;
  try {
    result = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query]);
  } catch (error) {
    throw Error('Не удалось проверить состояние службы zapret. Код Windows: ' + (error.code ?? 'неизвестен'));
  }
  if (result.trim() === 'active') throw Error('Обнаружена активная старая служба zapret. Отключите её перед подключением Godji.');
}

async function waitForStableCore({processes, launcher, strategy, wait = delay}) {
  const failure = () => {
    const code = launcher.exitCode == null ? '' : ' Код выхода: ' + launcher.exitCode + '.';
    return Error('Ядро Zapret завершилось при запуске «' + strategy + '».' + code + ' Журнал: %LOCALAPPDATA%\\GodjiZapret\\run\\_godji_run.log');
  };
  for (let attempt = 0; attempt < 8; attempt++) {
    await wait(350);
    const ids = await processes.list({fresh:true});
    if (ids.length) {
      // The launcher waits for the engine. A process visible once can still exit during initialization.
      for (let i = 0; i < 11; i++) {
        await wait(500);
        if (launcher.exitCode != null || launcher.signalCode) throw failure();
      }
      const current = await processes.list({fresh:true});
      const stable = ids.filter(id => current.includes(id));
      if (!stable.length) throw failure();
      return stable;
    }
    if (launcher.exitCode != null || launcher.signalCode) throw failure();
  }
  throw Error('Ядро не появилось после запуска «' + strategy + '». Проверьте %LOCALAPPDATA%\\GodjiZapret\\run\\_godji_run.log');
}

// Only commit the selection after a live switch (or the entire test) succeeds.
async function changeStrategy({previous, running, select, start, stop, save}) {
  if (running) await stop();
  try {
    const selected = await select();
    if (running) await start(selected);
    save(selected);
    return selected;
  } catch (error) {
    if (running) {
      try {
        await stop();
        await start(previous);
      } catch (restoreError) {
        throw Error(error.message + ' Не удалось вернуть «' + previous + '». ' + restoreError.message);
      }
      throw Error(error.message + ' Восстановлена стратегия «' + previous + '».');
    }
    throw error;
  }
}

module.exports = {ensureServiceStopped, waitForStableCore, changeStrategy};
