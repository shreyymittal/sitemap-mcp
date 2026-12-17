// Runs AI Connect's own checks against this server, on the demo site:
// - aiconnect-mcp-tools/scripts/mcp-check.mjs: the tool design rules, then realistic calls (demo/calls.json)
// - aiconnect-hardening/scripts/pentest.mjs --unit --mcp: the guards with the demo policy, hostile arguments,
//   internal names in results, result sizes and the rate limit
// The scripts are TensorPass's, unmodified, in vendor/ (Apache-2.0, see vendor/README.md).
//
//   npm run check

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startDemo } from './demo.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));

function run(args: string[]): Promise<number> {
  return new Promise((resolve) => {
    console.log(`\n$ node ${args.join(' ')}\n`);
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

const { siteServer, mcpServer } = await startDemo({ sitePort: 0, mcpPort: 0, quiet: true });
const mcp = `http://localhost:${(mcpServer.address() as { port: number }).port}/mcp`;
const design = await run(['vendor/aiconnect-mcp-tools/scripts/mcp-check.mjs', '--url', mcp, '--calls', 'demo/calls.json']);
// A fresh server for the pen test, so the calls above do not count against its rate limit window.
mcpServer.close();
siteServer.close();
const second = await startDemo({ sitePort: 0, mcpPort: 0, quiet: true });
const mcp2 = `http://localhost:${(second.mcpServer.address() as { port: number }).port}/mcp`;
const pentest = await run(['vendor/aiconnect-hardening/scripts/pentest.mjs', '--unit', '--mcp', mcp2,
  '--policy', 'demo/chatPolicy.mjs']);
second.mcpServer.close();
second.siteServer.close();
console.log(`\nmcp-check: ${design === 0 ? 'PASS' : 'FAIL'}   pentest --unit --mcp: ${pentest === 0 ? 'PASS' : 'FAIL'}`);
process.exit(design || pentest);
