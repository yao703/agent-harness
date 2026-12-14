#!/usr/bin/env python3
"""同一图片 URL 只 OCR 一次；第二次调用直接返回已有结果并强制收手。

同时去掉提示词里“把返回的图片链接再传给 image_analyzer”这条重复调用诱导。
备份：index.ts.bakC / tool-schema.ts.bakC
"""
import os
import shutil
import sys

root = '/root/agent-harness'
if not os.path.isdir(root):
    root = os.path.join(os.getcwd())
index_ts = os.path.join(root, 'src', 'plugins', 'tools', 'image-analyzer', 'index.ts')
schema_ts = os.path.join(root, 'src', 'app', 'runtime', 'tool-schema.ts')
for p in (index_ts, schema_ts):
    if not os.path.isfile(p):
        print('FAIL: 缺文件', p)
        sys.exit(1)

text = open(index_ts, encoding='utf-8').read()
if 'analyzedByUrl' in text:
    print('SKIP: index.ts 已打过补丁')
else:
    shutil.copyfile(index_ts, index_ts + '.bakC')

    old1 = "      const url = readUrl(input)\n      try {"
    new1 = """      const url = readUrl(input)
      const seen = analyzedByUrl.get(url)
      if (seen !== undefined) {
        return {
          content: `这张图片已经分析过一次，禁止再次调用 image_analyzer。
以下为首次分析结果，请立刻基于它和已经读到的其它信息给出最终答案，不要再调用任何工具。

${seen}`,
        }
      }
      try {"""
    if old1 not in text:
        print('FAIL: 未匹配 execute 入口')
        sys.exit(1)
    text = text.replace(old1, new1, 1)

    old2 = "        return { content: formatImageAnalysis(output) }"
    new2 = """        const analysis = formatImageAnalysis(output)
        analyzedByUrl.set(url, analysis)
        return {
          content: `${analysis}

提示：同一图片只需分析一次。若这里的信息已经足够回答，请直接给出最终答案。`,
        }"""
    if old2 not in text:
        print('FAIL: 未匹配成功返回')
        sys.exit(1)
    text = text.replace(old2, new2, 1)

    old3 = "const MAX_FORMATTED_IMAGE_LINKS = 20"
    new3 = "const analyzedByUrl = new Map<string, string>()\nconst MAX_FORMATTED_IMAGE_LINKS = 20"
    if old3 not in text:
        print('FAIL: 未匹配常量声明')
        sys.exit(1)
    text = text.replace(old3, new3, 1)

    open(index_ts, 'w', encoding='utf-8').write(text)
    print('OK: index.ts 已加同 URL 去重缓存')

schema = open(schema_ts, encoding='utf-8').read()
if '同一图片最多调用一次' in schema:
    print('SKIP: tool-schema.ts 已打过补丁')
else:
    shutil.copyfile(schema_ts, schema_ts + '.bakC')

    old_a = "  + '如果需要对返回的图片继续识别文字或图表，再把图片链接传给 image_analyzer。'"
    new_a = "  + '同一张图片或同一个页面最多调用一次 image_analyzer，禁止对同一 URL 重复调用；如果 OCR 结果不足以回答（例如需要数出图里的物体个数），不要反复重试同一张图，直接结合已读到的信息作答。'"
    if old_a in schema:
        schema = schema.replace(old_a, new_a, 1)
    else:
        print('WARN: 未匹配“继续识别文字”句')

    old_b = "  + '如果用户消息中包含图片链接，必须先调用 image_analyzer 实际抓取并识别，禁止直接凭记忆猜测图片内容；'"
    new_b = "  + '如果用户消息中包含图片链接，必须先调用 image_analyzer 实际抓取并识别，禁止直接凭记忆猜测图片内容；每张图片最多调用一次 image_analyzer。'"
    if old_b in schema:
        schema = schema.replace(old_b, new_b, 1)
    else:
        print('WARN: 未匹配“必须先调用 image_analyzer”句')

    open(schema_ts, 'w', encoding='utf-8').write(schema)
    print('OK: tool-schema.ts 提示词已改')

print('回滚: cp src/plugins/tools/image-analyzer/index.ts.bakC src/plugins/tools/image-analyzer/index.ts && cp src/app/runtime/tool-schema.ts.bakC src/app/runtime/tool-schema.ts')
