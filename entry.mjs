#!/usr/bin/env node
import fs from 'node:fs';

const logPath = '/tmp/harness-trace/run.log';
fs.mkdirSync('/tmp/harness-trace', { recursive: true });

function appendLog(message) {
  fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`);
}

appendLog('STARTED');
appendLog('ARGS: ' + JSON.stringify(process.argv));

process.env.PATH = '/root/.nvm/versions/node/v24.22.3/bin:' + process.env.PATH;
process.env.BOCHA_API_KEY = 'sk-1388797257274391bf852b3184130c88';
process.env.FIRECRAWL_API_KEY = 'fc-837ee0fb225d4473a9b3b914d3757be1';

import('./src/main.ts').catch(err => {
  appendLog('ERROR: ' + err.stack);
  process.exit(1);
});
