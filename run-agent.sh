#!/bin/bash
# Secrets are kept outside the repository: ~/.agent-harness.env (chmod 600).
if [ -f "$HOME/.agent-harness.env" ]; then
  . "$HOME/.agent-harness.env"
fi
# 模型调用一律走平台下发的 --baseurl/--key；本地文件里的第三方大模型 key 不注入
unset GLM_API_KEY ZHIPU_API_KEY GLM_BASE_URL GLM_VISION_MODEL
cd /root/agent-harness
# 让 Node 继续走平台的代理（保证预检流量通过）
export NODE_USE_ENV_PROXY=1
export NODE_TLS_REJECT_UNAUTHORIZED=0
exec /root/.nvm/versions/node/v24.22.3/bin/node /root/agent-harness/src/main.ts "$@"
