const path = require('node:path');
const fs = require('node:fs/promises');
const {build} = require('esbuild');

async function buildAutomation(outDir) {
  await build({
    entryPoints: [path.join(__dirname, '../src/automation/bridge.mjs')],
    outfile: path.join(outDir, 'godji.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    legalComments: 'linked',
    banner: {js: "import {createRequire as createGodjiRequire} from 'node:module'; const require = createGodjiRequire(import.meta.url);"}
  });
  const sdkLicense = path.join(__dirname, '../node_modules/@modelcontextprotocol/server/LICENSE');
  await fs.copyFile(sdkLicense, path.join(outDir, 'MCP-SDK-LICENSE.txt'));
}

if (require.main === module) {
  buildAutomation(path.resolve('dist', 'automation')).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = buildAutomation;
