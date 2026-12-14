#!/usr/bin/env node

import('./src/main.ts').catch(error => {
  console.error(error);
  process.exit(1);
});
