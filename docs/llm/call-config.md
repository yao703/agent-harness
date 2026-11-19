# Call Config

场景：同一会话的模型调用需要固定 provider、model、推理强度与采样参数；`call-config` 负责冻结、比较并复用请求配置，避免调用间静默漂移。
