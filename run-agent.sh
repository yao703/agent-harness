#!/bin/bash
export PATH=/root/.nvm/versions/node/v24.22.3/bin:$PATH
node --import tsx/esm src/main.ts "$@"
