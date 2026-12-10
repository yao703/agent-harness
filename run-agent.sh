#!/bin/bash
# 强行记录运行参数和错误
echo "=== ARGS: $@" >> /tmp/agent-debug.log
export PATH=/root/.nvm/versions/node/v24.22.3/bin:$PATH
cd /root/agent-harness

# 注入搜索 Key
export BOCHA_API_KEY="sk-1388797257274391bf852b3184130c88"
export FIRECRAWL_API_KEY="fc-837ee0fb225d4473a9b3b914d3757be1"

# 运行主程序，把错误写到日志
/root/.nvm/versions/node/v24.22.3/bin/node /root/agent-harness/src/main.ts "$@" >> /tmp/agent-debug.log 2>&1
