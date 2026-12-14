#!/usr/bin/env python3
"""恢复 TLS 校验，改为显式信任 Runner 下发的 NODE_EXTRA_CA_CERTS。

改动：
1) 删掉 NODE_TLS_REJECT_UNAUTHORIZED=0 与 https.globalAgent.rejectUnauthorized=false
2) 保存 CA 证书内容到 extraCaCertBuffer
3) ProxyAgent 的 requestTls 改为携带该 CA，去掉 proxyTls.rejectUnauthorized=false
备份：adapter.ts.bakC
"""
import os
import shutil
import sys

root = '/root/agent-harness'
if not os.path.isdir(root):
    root = os.getcwd()
path = os.path.join(root, 'src', 'plugins', 'providers', 'deepseek', 'adapter.ts')
if not os.path.isfile(path):
    print('FAIL: 找不到 adapter.ts')
    sys.exit(1)

text = open(path, encoding='utf-8').read()
if 'NODE_TLS_REJECT_UNAUTHORIZED' not in text and 'extraCaCertBuffer' in text:
    print('SKIP: 已经改过')
    sys.exit(0)

shutil.copyfile(path, path + '.bakC')
edits = []

A_OLD = "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'\nhttps.globalAgent.options.rejectUnauthorized = false\n"
if A_OLD in text:
    text = text.replace(A_OLD, '', 1)
    edits.append('删除进程级关闭 TLS 校验')
else:
    print('WARN: 未匹配 NODE_TLS_REJECT_UNAUTHORIZED 段')

B_OLD = """const extraCaCertPath = process.env.NODE_EXTRA_CA_CERTS?.trim()
if (extraCaCertPath !== undefined && extraCaCertPath.length > 0) {
  try {
    https.globalAgent.options.ca = readFileSync(extraCaCertPath)"""
B_NEW = """const extraCaCertPath = process.env.NODE_EXTRA_CA_CERTS?.trim()
let extraCaCertBuffer: Buffer | undefined
if (extraCaCertPath !== undefined && extraCaCertPath.length > 0) {
  try {
    extraCaCertBuffer = readFileSync(extraCaCertPath)
    https.globalAgent.options.ca = extraCaCertBuffer"""
if B_OLD in text:
    text = text.replace(B_OLD, B_NEW, 1)
    edits.append('保留 CA 内容供 ProxyAgent 使用')
else:
    print('WARN: 未匹配 CA 读取段')

C_OLD = "  readonly requestTls?: { readonly rejectUnauthorized?: boolean }"
C_NEW = "  readonly requestTls?: { readonly rejectUnauthorized?: boolean; readonly ca?: Buffer | string }"
if C_OLD in text:
    text = text.replace(C_OLD, C_NEW, 1)
    edits.append('ProxyAgent 选项类型允许 ca')
else:
    print('WARN: 未匹配 ProxyAgentOptionsLike.requestTls')

D_OLD = """  const dispatcher = new undici.ProxyAgent({
    uri: proxyUrl,
    requestTls: { rejectUnauthorized: false },
    proxyTls: { rejectUnauthorized: false },
  })"""
D_NEW = """  const dispatcher = new undici.ProxyAgent({
    uri: proxyUrl,
    ...(extraCaCertBuffer === undefined ? {} : { requestTls: { ca: extraCaCertBuffer } }),
  })"""
if D_OLD in text:
    text = text.replace(D_OLD, D_NEW, 1)
    edits.append('ProxyAgent 改为携带 CA 并校验证书')
else:
    print('WARN: 未匹配 ProxyAgent 构造')

open(path, 'w', encoding='utf-8').write(text)
print('完成:', '；'.join(edits) if edits else '无改动')
print('回滚: cp src/plugins/providers/deepseek/adapter.ts.bakC src/plugins/providers/deepseek/adapter.ts')
