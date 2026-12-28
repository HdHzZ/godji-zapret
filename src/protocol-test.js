const https = require('node:https');

// Fixed public endpoints from the standard Zapret test. Each attempt needs a fresh TLS connection.
const hosts = ['discord.com', 'cdn.discordapp.com', 'www.youtube.com', 'i.ytimg.com'];
const protocols = ['TLSv1.2', 'TLSv1.3'];

function probe(hostname, protocol, signal) {
  return new Promise(resolve => {
    const request = https.request({
      hostname, method: 'HEAD', agent: false, signal,
      minVersion: protocol, maxVersion: protocol
    }, response => {
      response.resume();
      finish(response.statusCode >= 200 && response.statusCode < 500);
    });
    const timer = setTimeout(() => finish(false), 4500);
    function finish(ok) {
      clearTimeout(timer);
      request.destroy();
      resolve(ok);
    }
    request.once('error', () => finish(false));
    request.end();
  });
}

async function measure(signal) {
  const results = await Promise.all(hosts.flatMap(host => protocols.map(protocol => probe(host, protocol, signal))));
  return results.filter(Boolean).length;
}

async function testStrategies({names, current, start, stop, alive, progress, log, signal, check = measure}) {
  let best, lastError;
  let bestScore = 0, started = 0;
  for (const [index, name] of names.entries()) {
    signal.throwIfAborted();
    progress(index, names.length, name);
    try {
      const ids = await start(name);
      started++;
      signal.throwIfAborted();
      const score = await check(signal);
      if (!await alive(ids)) throw Error('Ядро остановилось во время проверки.');
      log(name + ': ' + score + '/' + hosts.length * protocols.length);
      if (score > bestScore || (score > 0 && score === bestScore && name === current)) {
        best = name;
        bestScore = score;
      }
    } catch (error) {
      lastError = error.message;
      log(name + ': ' + lastError);
    } finally {
      await stop();
    }
  }
  signal.throwIfAborted();
  if (!best) {
    if (!started && lastError) throw Error('Не запустилась ни одна стратегия. ' + lastError);
    throw Error('Нет успешных HTTPS-проверок Discord и YouTube. Выбор стратегии сохранён без изменений.');
  }
  return best;
}

module.exports = {testStrategies};
