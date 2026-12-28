const {test} = require('node:test');
const assert = require('node:assert/strict');
const {ensureServiceStopped, waitForStableCore, changeStrategy} = require('../src/core-runtime');
const {testStrategies} = require('../src/protocol-test');

test('missing or stopped Windows service is allowed, active service and query failure are not', async () => {
  await ensureServiceStopped(async (file, args) => {
    assert.equal(file, 'powershell.exe');
    assert.doesNotMatch(args.at(-1), /Get-Service -Name/);
    return '';
  });
  await assert.rejects(ensureServiceStopped(async () => 'active\r\n'), /старая служба/);
  await assert.rejects(ensureServiceStopped(async () => { throw Object.assign(Error(), {code:5}); }), /Windows: 5/);
});

test('the same owned PID must survive startup, including a failure after five seconds', async () => {
  const launcher = {exitCode:null};
  let elapsed = 0;
  let ids = [42];
  const options = {
    strategy:'general.bat', launcher,
    processes:{list:async ({fresh}) => {assert(fresh); return ids;}},
    wait:async ms => {elapsed += ms;}
  };
  assert.deepEqual(await waitForStableCore(options), [42]);
  assert(elapsed > 5000);
  elapsed = 0;
  await assert.rejects(waitForStableCore({...options, wait:async ms => {
    elapsed += ms;
    if (elapsed >= 5000) launcher.exitCode = 17;
  }}), /Код выхода: 17/);
  launcher.exitCode = null;
  await assert.rejects(waitForStableCore({...options, wait:async ms => {
    if (ms === 500) ids = [99];
  }}), /завершилось/);
});

function fixture() {
  const state = {saved:'old', running:'old', calls:[]};
  const api = {
    running:true, previous:'old', select:async () => 'new',
    start:async name => {
      state.calls.push('start ' + name);
      assert.equal(state.running, null);
      state.running = name;
      return [123];
    },
    stop:async () => {state.calls.push('stop'); state.running = null;},
    save:name => {state.saved = name; state.calls.push('save ' + name);}
  };
  const task = {
    ...api, names:['old','new'], current:'old', signal:new AbortController().signal,
    alive:async ids => ids.includes(123), progress:() => {}, log:() => {},
    check:async () => state.running === 'old' ? 1 : 5
  };
  return {api, task, state};
}

test('manual change restarts the running engine before saving, offline change stays offline', async () => {
  const {api, state} = fixture();
  await changeStrategy(api);
  assert.deepEqual(state.calls, ['stop', 'start new', 'save new']);
  state.calls = [];
  state.running = null;
  await changeStrategy({...api, running:false, select:async () => 'old'});
  assert.deepEqual(state.calls, ['save old']);
});

test('failed manual launch restores the previous running strategy and saved selection', async () => {
  const {api, state} = fixture();
  await assert.rejects(changeStrategy({...api, start:async name => {
    if (name === 'new') throw Error('failed');
    return api.start(name);
  }}), /Восстановлена/);
  assert.equal(state.saved, 'old');
  assert.equal(state.running, 'old');
});

test('test cleans up each candidate, switches to the highest live score and saves it', async () => {
  const {api, task, state} = fixture();
  await changeStrategy({...api, select:() => testStrategies(task)});
  assert.equal(state.running, 'new');
  assert.equal(state.saved, 'new');
  assert.deepEqual(state.calls, ['stop','start old','stop','start new','stop','start new','save new']);
});

test('failed checks, dead engines and cancellation cannot overwrite the previous strategy', async () => {
  for (const reason of ['offline','exit','cancel']) {
    const {api, task, state} = fixture();
    const abort = new AbortController();
    task.signal = abort.signal;
    if (reason === 'offline') task.check = async () => 0;
    if (reason === 'exit') task.alive = async () => false;
    if (reason === 'cancel') task.check = async () => {abort.abort(Error('cancelled')); return 5;};
    await assert.rejects(changeStrategy({...api, select:() => testStrategies(task)}), /Восстановлена/);
    assert.equal(state.saved, 'old');
    assert.equal(state.running, 'old');
    assert(!state.calls.some(call => call.startsWith('save')));
  }
});

test('test skips a broken candidate, favors current on ties, and leaves an idle core stopped', async () => {
  const {api, task, state} = fixture();
  state.running = null;
  task.names = ['bad','new','old'];
  task.start = async name => {
    if (name === 'bad') throw Error('broken');
    return api.start(name);
  };
  task.check = async () => 2;
  await changeStrategy({...api, running:false, select:() => testStrategies(task)});
  assert.equal(state.running, null);
  assert.equal(state.saved, 'old');
});
