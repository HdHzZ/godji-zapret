const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createLoginTask, createStartupSettings, logonArgument} = require('../src/windows-startup');
const {createWindowActivation} = require('../src/window-activation');

function fixtureDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'godji-background-'));
  t.after(() => fs.rmSync(directory, {force:true, recursive:true}));
  return directory;
}

test('Windows startup remains opt-in and turning it off persists the manual mode', async t => {
  const tasks = [];
  const options = {directory:fixtureDirectory(t), canSchedule:true, configureLogin:async enabled => tasks.push(enabled)};
  const settings = createStartupSettings(options);
  assert.deepEqual(settings.status(), {runAtLogin:false, startHidden:false, autoConnect:false, canSchedule:true});
  assert.deepEqual(tasks, []);
  const all = {runAtLogin:true, startHidden:true, autoConnect:true};
  await settings.save(all);
  assert.deepEqual(createStartupSettings(options).status(), {...all, canSchedule:true});
  await settings.save({...all, runAtLogin:false, autoConnect:false});
  assert.deepEqual(tasks, [true,false]);
  assert.equal(createStartupSettings(options).status().autoConnect, false);
});

test('a failed task registration keeps the previous startup options', async t => {
  const directory = fixtureDirectory(t);
  const settings = createStartupSettings({directory, canSchedule:true, configureLogin:async () => { throw Error('Task Scheduler unavailable'); }});
  await assert.rejects(settings.save({runAtLogin:true, startHidden:true, autoConnect:true}), /Планировщик/);
  assert.equal(settings.status().runAtLogin, false);
  assert.equal(settings.status().autoConnect, false);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('Windows logon uses the current user, fixed executable and an interactive task', async () => {
  const commands = [];
  const configure = createLoginTask({executable:path.join(os.tmpdir(), "Godji Admin's Folder", 'GodjiZapret.exe'), delayed:true,
    execute:async (_exe, args) => commands.push(Buffer.from(args.at(-1),'base64').toString('utf16le'))});
  await configure(true);
  await configure(false);
  assert.match(commands[0], /Godji Admin''s Folder/);
  assert(commands[0].includes(logonArgument));
  assert.match(commands[0], /-AtLogOn -User \$sid/);
  assert.match(commands[0], /-LogonType Interactive -RunLevel Highest/);
  assert.match(commands[0], /-MultipleInstances IgnoreNew/);
  assert.match(commands[0], /PT15S/);
  assert.match(commands[1], /Unregister-ScheduledTask -InputObject \$task/);
});

test('Shell can open the primary instance without a tray and cannot start protection', async t => {
  const directory = fixtureDirectory(t);
  let visits = 0;
  const primary = createWindowActivation(directory, () => { visits++; });
  const secondary = createWindowActivation(directory, () => assert.fail('Secondary must not open a window'));
  t.after(primary.stop);
  assert.equal(await secondary.request(), false);
  await primary.listen();
  const {GODJI_PORT, GODJI_TOKEN} = JSON.parse(fs.readFileSync(path.join(directory, 'window-activation.json'), 'utf8'));
  const response = await fetch(`http://127.0.0.1:${GODJI_PORT}/godji/v1`, {
    method:'POST', headers:{'Content-Type':'application/json', Authorization:`Bearer ${GODJI_TOKEN}`},
    body:JSON.stringify({name:'godji_zapret_set', input:{enabled:true}})
  });
  assert.equal((await response.json()).ok, false);
  assert.equal(await secondary.request(), true);
  assert.equal(visits, 1);
  await primary.stop();
  assert.equal(await secondary.request(), false);
  assert.equal(fs.existsSync(path.join(directory, 'window-activation.json')), false);
});
