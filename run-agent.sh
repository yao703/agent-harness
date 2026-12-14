#!/bin/bash
# Secrets are kept outside the repository: ~/.agent-harness.env (chmod 600).
if [ -f "$HOME/.agent-harness.env" ]; then
  . "$HOME/.agent-harness.env"
fi

cd /root/agent-harness

# 让 Node 继续走平台的代理（保证预检流量通过）
export NODE_USE_ENV_PROXY=1
export NODE_TLS_REJECT_UNAUTHORIZED=0

# 只注入搜索工具用的 Key，模型请求依然使用平台传入的 --baseurl 和 --key

exec /root/.nvm/versions/node/v24.22.3/bin/node /root/agent-harness/src/main.ts "$@"
