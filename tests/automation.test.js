const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {createController} = require('../src/automation/controller');
const {createLocalSession} = require('../src/automation/local-session');
const buildAutomation = require('../scripts/build-automation');

const original = 'general.bat';
const alternate = 'general (ALT).bat';

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'godji-automation-'));
  t.after(() => fs.rmSync(directory, {force: true, recursive: true}));
  const state = {strategy: original, gameFilter: 'disabled', running: true};
  const api = {
    strategies: () => ({current: state.strategy, list: [original, alternate]}),
    gameFilter: () => state.gameFilter,
    setGameFilter: mode => { state.gameFilter = mode; return mode; },
    setStrategy: strategy => { state.strategy = strategy; },
    captureSettings: () => ({strategy: state.strategy, gameFilter: state.gameFilter}),
    restoreSettings: settings => Object.assign(state, settings),
    zapretStatus: async () => ({running: state.running}),
    zapretSet: async enabled => { state.running = enabled; return true; },
    telegramStatus: async () => ({ready: false}),
    deployment: () => ({appVersion: '1.4.0'}),
    ipsetStatus: () => 'none'
  };
  const controller = createController({directory, api, isBusy: () => false, ...options});
  return {directory, controller, api, state};
}

test('local session enforces authorization and scope and revokes an old token', async t => {
  const {controller, state} = fixture(t, {clubMode: true});
  const session = createLocalSession(controller.dispatch);
  t.after(session.stop);
  await session.start('read');
  const first = session.connection();
  const invoke = async (name, input = {}, token, extra = {}) => {
    const response = await fetch(`http://127.0.0.1:${session.connection().GODJI_PORT}/godji/v1`, {
      method: 'POST', headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...extra},
      body: JSON.stringify({name, input})
    });
    return {status: response.status, body: await response.json()};
  };
  assert.equal((await invoke('tools', {}, 'incorrect')).status, 401);
  assert.equal((await invoke('tools', {}, first.GODJI_TOKEN, {Origin: 'https://example.test'})).status, 404);
  const catalog = (await invoke('tools', {}, first.GODJI_TOKEN)).body.result;
  assert(catalog.every(tool => tool.readOnly));
  assert.equal((await invoke('godji_zapret_set', {enabled: false}, first.GODJI_TOKEN)).body.error.code, 'FORBIDDEN');
  assert.equal(state.running, true);
  await session.stop();
  await session.start('maintenance');
  assert.notEqual(session.connection().GODJI_TOKEN, first.GODJI_TOKEN);
  assert.equal((await invoke('tools', {}, first.GODJI_TOKEN)).status, 401);
  const maintenance = (await invoke('tools', {}, session.connection().GODJI_TOKEN)).body.result;
  assert(!maintenance.some(tool => tool.name === 'godji_core_update'));
});

test('a failed restart restores the prior strategy, filter and running state', async t => {
  const {controller, api, state} = fixture(t);
  const start = api.zapretSet;
  api.zapretSet = enabled => enabled && state.strategy === alternate ? false : start(enabled);
  const result = await controller.dispatch('control', 'godji_settings_apply', {strategy: alternate, gameFilter: 'udp', restart: true});
  assert.equal(result.error.code, 'ROLLED_BACK');
  assert.deepEqual(state, {strategy: original, gameFilter: 'disabled', running: true});
  const invalid = await controller.dispatch('control', 'godji_settings_apply', {strategy: 'missing.bat'});
  assert.equal(invalid.error.code, 'INVALID_ARGUMENT');
});

test('a GUI operation and an agent mutation share the same lock', async t => {
  const {controller, state} = fixture(t);
  let release;
  const pending = controller.exclusive(() => new Promise(resolve => { release = resolve; }));
  try {
    const denied = await controller.dispatch('control', 'godji_zapret_set', {enabled: false});
    assert.equal(denied.error.code, 'BUSY');
    assert.equal(state.running, true);
  } finally { release(); await pending; }
  assert.equal((await controller.dispatch('control', 'godji_zapret_set', {enabled: false})).ok, true);
});

test('the bundled CLI and a real MCP client can save, apply and restore a profile', async t => {
  const {directory, controller, state} = fixture(t);
  const session = createLocalSession(controller.dispatch);
  t.after(session.stop);
  await session.start('control');
  await buildAutomation(directory);
  const bridge = path.join(directory, 'godji.mjs');
  const env = {...process.env, ...session.connection()};
  const result = await promisify(execFile)(process.execPath, [bridge, 'status', '--json'], {env});
  assert.equal(JSON.parse(result.stdout).result.settings.strategy, original);

  const {Client} = await import('@modelcontextprotocol/client');
  const {StdioClientTransport} = await import('@modelcontextprotocol/client/stdio');
  const client = new Client({name: 'godji-integration-test', version: '1.0.0'});
  const transport = new StdioClientTransport({command: process.execPath, args: [bridge, 'mcp'], env: session.connection()});
  t.after(() => client.close());
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  assert(tools.some(tool => tool.name === 'godji_profile_restore'));
  assert(!tools.some(tool => tool.name === 'godji_core_update'));
  async function call(name, args) {
    const response = await client.callTool({name, arguments: args});
    assert.equal(response.structuredContent?.ok, true, JSON.stringify(response.content));
    return response.structuredContent.result;
  }
  const profile = await call('godji_profile_save', {label: 'До проверки'});
  const applied = await call('godji_settings_apply', {strategy: alternate, gameFilter: 'tcp', restart: true});
  assert.equal(applied.restarted, true);
  assert.equal(state.strategy, alternate);
  await call('godji_profile_restore', {id: profile.id, restart: true});
  assert.deepEqual(state, {strategy: original, gameFilter: 'disabled', running: true});
  const history = await call('godji_activity', {});
  assert.deepEqual(history.map(entry => entry.command), ['godji_profile_save', 'godji_settings_apply', 'godji_profile_restore']);
  await session.stop();
  const revoked = await client.callTool({name: 'godji_status', arguments: {}});
  assert.equal(revoked.isError, true);
});
