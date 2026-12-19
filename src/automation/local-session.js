const http = require('node:http');
const {randomBytes, timingSafeEqual} = require('node:crypto');
const {levels} = require('./controller');

const endpointPath = '/godji/v1';
const maxBody = 16 * 1024;

function send(response, status, value) {
  response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  response.end(JSON.stringify(value));
}

function rejected(response, status, code, message) {
  send(response, status, {ok: false, error: {code, message}});
}

function createLocalSession(dispatch) {
  let active;

  function status() {
    return active?.port ? {active: true, scope: active.scope} : {active: false};
  }

  async function stop() {
    const previous = active;
    active = undefined;
    if (previous) {
      await new Promise(resolve => {
        previous.server.close(resolve);
        previous.server.closeAllConnections();
      });
    }
    return status();
  }

  async function start(scope) {
    if (!levels.includes(scope)) throw Error('Выберите уровень доступа Godji.');
    if (active) throw Error('Сначала завершите текущую сессию.');
    const session = {scope, token: randomBytes(32).toString('hex')};
    const expected = Buffer.from(`Bearer ${session.token}`);
    const server = http.createServer({headersTimeout: 5000, requestTimeout: 10000, connectionsCheckingInterval: 1000}, async (request, response) => {
      try {
        if (active !== session || request.method !== 'POST' || request.url !== endpointPath ||
            request.headers.host !== `127.0.0.1:${session.port}` || request.headers.origin !== undefined) {
          rejected(response, 404, 'NOT_FOUND', 'Маршрут недоступен.');
          return;
        }
        const received = Buffer.from(request.headers.authorization || '');
        if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
          rejected(response, 401, 'UNAUTHORIZED', 'Нужен ключ активной сессии Godji.');
          return;
        }
        if (request.headers['content-type'] !== 'application/json') {
          rejected(response, 415, 'INVALID_REQUEST', 'Ожидается JSON.');
          return;
        }
        const chunks = [];
        let length = 0;
        for await (const chunk of request) {
          length += chunk.length;
          if (length > maxBody) {
            request.destroy();
            return;
          }
          chunks.push(chunk);
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!payload || typeof payload.name !== 'string' || payload.name.length > 64 || active !== session) {
          rejected(response, 400, 'INVALID_REQUEST', 'Некорректная команда Godji.');
          return;
        }
        const result = await dispatch(scope, payload.name, Object.hasOwn(payload, 'input') ? payload.input : {});
        send(response, 200, result);
      } catch {
        if (!response.destroyed && !response.headersSent) rejected(response, 400, 'INVALID_REQUEST', 'Не удалось обработать запрос.');
      }
    });
    server.maxConnections = 12;
    server.keepAliveTimeout = 1000;
    session.server = server;
    active = session;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      if (active !== session) throw Error('Сессия уже завершена.');
      session.port = server.address().port;
      return status();
    } catch (error) {
      if (active === session) await stop();
      throw error;
    }
  }

  function connection() {
    if (!active?.port) throw Error('Включите сессию автоматизации в Godji.');
    return {GODJI_PORT: String(active.port), GODJI_TOKEN: active.token};
  }

  return {start, stop, status, connection};
}

module.exports = {createLocalSession};
