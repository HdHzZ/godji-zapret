const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {createLocalSession} = require('./automation/local-session');

function createWindowActivation(directory, open) {
  const file = path.join(directory, 'window-activation.json');
  const session = createLocalSession((_scope, name) => {
    if (name !== 'open') return {ok: false};
    open();
    return {ok: true};
  });
  let connection;

  async function listen() {
    try {
      await session.start('read');
      connection = JSON.stringify(session.connection());
      fs.mkdirSync(directory, {recursive: true});
      fs.writeFileSync(file, connection);
    } catch (error) {
      await session.stop();
      throw error;
    }
  }

  async function stop() {
    try {
      if (connection && fs.readFileSync(file, 'utf8') === connection) fs.rmSync(file);
    } catch {}
    await session.stop();
  }

  function request() {
    let credentials;
    try { credentials = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { return Promise.resolve(false); }
    const {GODJI_PORT: port, GODJI_TOKEN: token} = credentials || {};
    if (!/^\d{1,5}$/.test(port || '') || Number(port) < 1 || Number(port) > 65535 || !/^[a-f0-9]{64}$/.test(token || '')) return Promise.resolve(false);

    return new Promise(resolve => {
      const body = '{"name":"open"}';
      const req = http.request({host:'127.0.0.1', port:Number(port), path:'/godji/v1', method:'POST', agent:false, signal:AbortSignal.timeout(1000),
        headers:{'Content-Type':'application/json','Content-Length':body.length, Authorization:`Bearer ${token}`}
      }, response => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          data += chunk;
          if (data.length > 1024) { response.destroy(); resolve(false); }
        });
        response.once('error', () => resolve(false));
        response.once('end', () => {
          try { resolve(response.statusCode === 200 && JSON.parse(data).ok === true); }
          catch { resolve(false); }
        });
      });
      req.once('error', () => resolve(false));
      req.end(body);
    });
  }

  return {listen, request, stop};
}

module.exports = {createWindowActivation};
