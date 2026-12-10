#!/bin/bash
# 注入 Node 路径
export PATH=/root/.nvm/versions/node/v24.22.3/bin:$PATH
# 把 Runner 传进来的所有参数原封不动交给我们的程序
node --import tsx/esm src/main.ts "$@"
