#!/bin/bash
cd /root/agent-harness
exec /root/.nvm/versions/node/v24.22.3/bin/node /root/agent-harness/src/main.ts "$@"
