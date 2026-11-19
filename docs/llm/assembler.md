# Assembler

场景：模型把一句回答分成多个文本增量返回，调用方通过 `BlockAssembler` 将增量组装为完整的 Assistant 消息，并汇总工具调用、用量与结束原因。
