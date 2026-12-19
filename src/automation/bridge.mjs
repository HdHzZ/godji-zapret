import {McpServer, fromJsonSchema} from '@modelcontextprotocol/server';
import {serveStdio} from '@modelcontextprotocol/server/stdio';
import {parseArgs} from 'node:util';
import {request as httpRequest} from 'node:http';

const aliases = {status: 'godji_status', strategies: 'godji_strategies', diagnostics: 'godji_diagnostics', profiles: 'godji_profiles', activity: 'godji_activity'};

async function request(name, input = {}) {
  const {GODJI_PORT: port, GODJI_TOKEN: token} = process.env;
  if (!/^\d{1,5}$/.test(port || '') || Number(port) < 1 || Number(port) > 65535 || !/^[a-f0-9]{64}$/.test(token || '')) {
    throw Error('Скопируйте настройки активной сессии Godji и задайте GODJI_PORT и GODJI_TOKEN.');
  }
  const body = JSON.stringify({name, input});
  try {
    return await new Promise((resolve, reject) => {
      const req = httpRequest({hostname: '127.0.0.1', port: Number(port), path: '/godji/v1',
        agent: false, method: 'POST', signal: AbortSignal.timeout(260000),
        headers: {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: `Bearer ${token}`}
      }, async response => {
        try {
          const chunks = [];
          let length = 0;
          for await (const chunk of response) {
            length += chunk.length;
            if (length > 1024 * 1024) throw Error('Ответ Godji слишком большой.');
            chunks.push(chunk);
          }
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) { reject(error); }
      });
      req.once('error', reject);
      req.end(body);
    });
  } catch {
    throw Error('Локальная сессия Godji недоступна или превышено время ожидания. Проверьте её состояние перед повтором.');
  }
}

async function runMcp() {
  const catalog = await request('tools');
  if (!catalog.ok) throw Error(catalog.error.message);
  serveStdio(() => {
    const server = new McpServer({name: 'godji', version: '1.0.0'});
    for (const tool of catalog.result) {
      server.registerTool(tool.name, {
        description: tool.description,
        inputSchema: fromJsonSchema(tool.inputSchema),
        annotations: {readOnlyHint: tool.readOnly}
      }, async input => {
        let response;
        try { response = await request(tool.name, input); }
        catch (error) { response = {ok: false, error: {code: 'UNAVAILABLE', message: error.message}}; }
        return {content: [{type: 'text', text: JSON.stringify(response)}], structuredContent: response, isError: !response.ok};
      });
    }
    return server;
  });
}

async function main() {
  const {positionals: [command, name, ...extra], values} = parseArgs({
    allowPositionals: true,
    options: {json: {type: 'boolean'}, input: {type: 'string'}, help: {type: 'boolean', short: 'h'}}
  });
  if (!command || values.help) {
    console.log('Godji CLI\n  godji status | strategies | diagnostics | profiles | activity | tools\n  godji call <tool> --input <JSON>\n  godji mcp\n\nJSON output. Connection: GODJI_PORT and GODJI_TOKEN from the Godji settings.');
    return;
  }
  if (extra.length || (command === 'call' ? !name : name !== undefined || values.input !== undefined)) throw Error('Некорректные аргументы. См. --help.');
  if (command === 'mcp') return runMcp();
  const target = command === 'call' ? name : Object.hasOwn(aliases, command) ? aliases[command] : command === 'tools' ? 'tools' : null;
  if (!target) throw Error('Неизвестная команда. См. --help.');
  const result = await request(target, values.input === undefined ? {} : JSON.parse(values.input));
  console.log(JSON.stringify(result, null, values.json ? 0 : 2));
  if (!result.ok) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
