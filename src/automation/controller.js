const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const levels = ['read', 'control', 'maintenance'];
const gameModes = ['disabled', 'all', 'tcp', 'udp'];
class CommandError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function saveJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), {flag: 'wx'});
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, {force: true});
  }
}

function validateInput(input, schema) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new CommandError('INVALID_ARGUMENT', 'Ожидается объект с параметрами команды.');
  }
  for (const key of schema.required) {
    if (!Object.hasOwn(input, key)) throw new CommandError('INVALID_ARGUMENT', `Укажите параметр ${key}.`);
  }
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(schema.properties, key)) throw new CommandError('INVALID_ARGUMENT', 'Неизвестный параметр.');
    const rule = schema.properties[key];
    if (typeof value !== rule.type || (rule.enum && !rule.enum.includes(value)) ||
        (rule.type === 'string' && (value.length < 1 || value.length > rule.maxLength))) {
      throw new CommandError('INVALID_ARGUMENT', `Некорректное значение параметра ${key}.`);
    }
  }
}

function createController({directory, api, isBusy, clubMode = false, logError = () => {}, onMutation = () => {}}) {
  const commands = new Map();
  const profileFile = path.join(directory, 'profiles.json');
  const auditFile = path.join(directory, 'activity.jsonl');
  let writeInProgress = false;

  async function exclusive(operation) {
    if (writeInProgress || isBusy()) throw new CommandError('BUSY', 'Godji выполняет другую операцию. Повторите после её завершения.');
    writeInProgress = true;
    try { return await operation(); }
    finally { writeInProgress = false; }
  }

  function readProfiles() {
    try { return JSON.parse(fs.readFileSync(profileFile, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }

  function audit(name, scope, outcome, settings) {
    try {
      fs.mkdirSync(directory, {recursive: true});
      if (fs.existsSync(auditFile) && fs.statSync(auditFile).size >= 256 * 1024) {
        fs.renameSync(auditFile, `${auditFile}.previous`);
      }
      fs.appendFileSync(auditFile, JSON.stringify({time: new Date().toISOString(), source: 'automation', scope, command: name, outcome, settings}) + '\n');
    } catch (error) { logError(`Automation audit: ${error.code || 'write failed'}`); }
  }

  function requireSuccess(result, message) {
    if (!result || result.success === false) throw new CommandError('OPERATION_FAILED', message);
    return result;
  }

  const string = maxLength => ({type: 'string', minLength: 1, maxLength});
  function add(name, description, invoke, {scope = 'read', properties = {}, required = []} = {}) {
    commands.set(name, {scope, invoke, name, description, inputSchema: {type: 'object', properties, required, additionalProperties: false}});
  }

  function readSettings() {
    return {strategy: api.strategies().current, gameFilter: api.gameFilter()};
  }

  async function applySettings(changes, restart) {
    const before = readSettings();
    const desired = {...before, ...changes};
    if (changes.strategy !== undefined && !api.strategies().list.includes(desired.strategy)) {
      throw new CommandError('INVALID_ARGUMENT', 'Выберите стратегию из godji_strategies.');
    }
    if (!gameModes.includes(desired.gameFilter)) throw new CommandError('INVALID_ARGUMENT', 'Некорректный режим игрового фильтра.');
    const needsWrite = before.strategy !== desired.strategy || before.gameFilter !== desired.gameFilter;
    const wasRunning = (await api.zapretStatus()).running;
    const shouldRestart = restart && wasRunning;
    if (shouldRestart && !api.strategies().list.includes(desired.strategy)) {
      throw new CommandError('INVALID_ARGUMENT', 'Выберите доступную стратегию перед перезапуском.');
    }
    if (!needsWrite && !shouldRestart) return {settings: before, restarted: false};

    // Capture the actual files so rollback also restores older settings and custom port ranges.
    const snapshot = api.captureSettings();
    let stopped = false;
    try {
      if (shouldRestart) {
        requireSuccess(await api.zapretSet(false), 'Не удалось остановить Zapret.');
        stopped = true;
      }
      if (before.strategy !== desired.strategy) api.setStrategy(desired.strategy);
      if (before.gameFilter !== desired.gameFilter) api.setGameFilter(desired.gameFilter);
      if (shouldRestart) requireSuccess(await api.zapretSet(true), 'Zapret не запустился с выбранными настройками.');
    } catch (error) {
      let restored = true;
      try { api.restoreSettings(snapshot); } catch { restored = false; }
      if (stopped) {
        try {
          requireSuccess(await api.zapretSet(false), 'Не удалось остановить Zapret.');
          requireSuccess(await api.zapretSet(true), 'Не удалось запустить Zapret.');
        } catch { restored = false; }
      }
      logError(`Automation settings: ${error.code || 'operation failed'}`);
      throw new CommandError(restored ? 'ROLLED_BACK' : 'ROLLBACK_FAILED', restored
        ? 'Изменение не применилось. Godji восстановил предыдущие настройки.'
        : 'Изменение не применилось. Проверьте состояние Zapret и настройки в Godji.');
    }
    return {settings: readSettings(), restarted: Boolean(shouldRestart), zapret: await api.zapretStatus()};
  }

  add('godji_status', 'Версии, режим развёртывания, состояние Zapret и Telegram-прокси и сохранённые настройки.', async () => ({
    ...api.deployment(),
    zapret: await api.zapretStatus(),
    telegram: await api.telegramStatus(),
    settings: {...readSettings(), ipset: api.ipsetStatus()},
    busy: writeInProgress || Boolean(isBusy())
  }));
  add('godji_strategies', 'Доступные стратегии и сохранённый выбор.', api.strategies);
  add('godji_diagnostics', 'Проверить состояние Windows и возможные конфликты служб.', async () => ({checks: await api.diagnostics(), services: await api.scanServices()}));
  add('godji_updates_check', 'Проверить версии приложения и ядра из официальных источников.', async () => ({app: await api.checkAppUpdate(), core: await api.checkCoreUpdate()}));
  add('godji_activity', 'Показать последние 20 действий автоматизации.', () => {
    if (!fs.existsSync(auditFile)) return [];
    return fs.readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean).slice(-20).map(line => JSON.parse(line));
  });
  add('godji_profiles', 'Список сохранённых профилей стратегии и игрового фильтра.', readProfiles);
  add('godji_zapret_set', 'Установить состояние собственного ядра Zapret и проверить результат.', async ({enabled}) => {
    requireSuccess(await api.zapretSet(enabled), 'Не удалось переключить Zapret. Проверьте его состояние и журнал Godji.');
    return api.zapretStatus();
  }, {scope: 'control', properties: {enabled: {type: 'boolean'}}, required: ['enabled']});
  add('godji_telegram_set', 'Включить, выключить или перезапустить локальный Telegram-прокси.', async ({action}) => {
    requireSuccess(await api.telegramAction(action), 'Не удалось переключить Telegram-прокси. Проверьте его состояние и журнал Godji.');
    return api.telegramStatus();
  }, {scope: 'control', properties: {action: {type: 'string', enum: ['start', 'stop', 'restart']}}, required: ['action']});
  add('godji_settings_apply', 'Выбрать установленную стратегию и/или игровой фильтр. С restart=true перезапускает уже работающий Zapret и восстанавливает прежние параметры при сбое.', ({restart, ...changes}) => {
    if (!Object.keys(changes).length) throw new CommandError('INVALID_ARGUMENT', 'Укажите strategy или gameFilter.');
    return applySettings(changes, restart);
  }, {scope: 'control', properties: {strategy: string(128), gameFilter: {type: 'string', enum: gameModes}, restart: {type: 'boolean'}}});
  add('godji_profile_save', 'Сохранить текущую стратегию и игровой фильтр в локальный профиль.', ({label}) => {
    const profiles = readProfiles();
    if (!label.trim()) throw new CommandError('INVALID_ARGUMENT', 'Укажите название профиля.');
    const existing = profiles.find(profile => profile.label === label.trim());
    if (!existing && profiles.length >= 100) throw new CommandError('PROFILE_LIMIT', 'Достигнут лимит профилей. Используйте существующее название для замены.');
    const profile = {id: existing?.id || randomUUID(), label: label.trim(), settings: readSettings()};
    saveJson(profileFile, [...profiles.filter(item => item.id !== profile.id), profile]);
    return profile;
  }, {scope: 'control', properties: {label: string(64)}, required: ['label']});
  add('godji_profile_restore', 'Восстановить сохранённую стратегию и игровой фильтр по ID профиля.', ({id, restart}) => {
    const profile = readProfiles().find(item => item.id === id);
    if (!profile) throw new CommandError('NOT_FOUND', 'Профиль не найден.');
    return applySettings({strategy: profile.settings.strategy, gameFilter: profile.settings.gameFilter}, restart);
  }, {scope: 'control', properties: {id: string(36), restart: {type: 'boolean'}}, required: ['id']});
  add('godji_ipset_set', 'Переключить режим списка IPSet. Для loaded нужен сохранённый список.', ({mode}) => {
    const saved = api.setIpsetMode(mode);
    if (saved !== mode) throw new CommandError('OPERATION_FAILED', 'Godji не смог применить выбранный режим IPSet.');
    return {mode: saved};
  }, {scope: 'control', properties: {mode: {type: 'string', enum: ['none', 'any', 'loaded']}}, required: ['mode']});
  if (!clubMode) add('godji_core_update', 'Скачать и установить официальное ядро Zapret при выключенном Zapret.', async () => {
    const result = await api.downloadCore();
    if (!result.success) throw new CommandError('OPERATION_FAILED', result.message);
    return result;
  }, {scope: 'maintenance'});

  const allowed = (scope, command) => levels.includes(scope) && levels.indexOf(scope) >= levels.indexOf(command.scope);
  async function dispatch(scope, name, input) {
    if (name === 'tools') {
      const tools = [...commands.values()].filter(command => allowed(scope, command))
        .map(({name, description, inputSchema, scope}) => ({name, description, inputSchema, readOnly: scope === 'read'}));
      return {ok: true, result: tools};
    }
    const command = commands.get(name);
    if (!command) return {ok: false, error: {code: 'UNKNOWN_COMMAND', message: 'Неизвестная команда Godji.'}};
    if (!allowed(scope, command)) return {ok: false, error: {code: 'FORBIDDEN', message: 'Локальная сессия не разрешает эту команду.'}};
    try {
      validateInput(input, command.inputSchema);
      const result = command.scope === 'read' ? await command.invoke(input) : await exclusive(async () => {
        try { return await command.invoke(input); }
        finally { onMutation(); }
      });
      if (command.scope !== 'read') audit(name, scope, 'OK', result?.settings);
      return {ok: true, result};
    } catch (error) {
      if (!(error instanceof CommandError)) logError(`Automation ${name}: ${error.code || 'operation failed'}`);
      const code = error instanceof CommandError ? error.code : 'OPERATION_FAILED';
      if (command.scope !== 'read') audit(name, scope, code);
      return {ok: false, error: {code, message: error instanceof CommandError ? error.message : 'Godji не смог выполнить команду. Проверьте состояние и журнал приложения.'}};
    }
  }

  return {dispatch, exclusive};
}

module.exports = {CommandError, createController, gameModes, levels};
