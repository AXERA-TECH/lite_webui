import { estimateTextTokens } from './api.js';

/**
 * ~2,200-token technical architecture reference document used by Pack 4 (shared_rag)
 * to demonstrate real multi-user Prefix Cache acceleration.
 */
export const DEFAULT_SHARED_RAG_DOC = `# AX8860P 边缘大模型推理平台架构与运维规范（Rev 4.2）

## 1. 硬件拓扑与内存子系统
AX8860P 是一颗面向边缘侧与私有化工作站部署的异构 AI SoC。系统采用 8 核 ARM64 CPU 与 4 核专用 NPU（NPU0 ~ NPU3）协同架构，片外挂载 256-bit 位宽 LPDDR5X-7500 统一内存。整板出厂默认内存容量为 64 GiB，其中操作系统（Linux Kernel 6.1 LTS）独占 16 GiB，连续物理内存池 CMM（Contiguous Memory Manager）预留 48 GiB，专门用于存放模型权重、KV Cache 张量及多核同步工作缓冲区。

LPDDR5X-7500 的理论峰值带宽为 240.0 GB/s，实测流式只读带宽稳定在 198 ~ 208 GB/s（约占理论峰值的 84% ~ 86%）。在多用户并发解码（Decode）阶段，系统吞吐受限于 CMM 权重读取与 KV Cache 访问带宽；在首字预填充（Prefill）阶段，四核 NPU 的矩阵计算单元（总计 4x INT8/W4A8 张量引擎）承担主要算力负载，典型功耗区间为 28 W ~ 42 W，SoC 热设计上限（Tj_max）为 95°C，温控降频阈值设定在 88°C，风扇全速阈值设定在 75°C。

## 2. 推理引擎与多槽位并发调度（llama-server）
平台默认推理后端采用定制优化的 llama.cpp AX8860P 后端，通过 \`llama-server\` 暴露 OpenAI 兼容 HTTP API（默认监听端口 \`18080\`，支持 \`/v1/chat/completions\`、\`/v1/models\`、\`/props\` 与 \`/slots\`）。

### 2.1 槽位（Slot）与上下文分配策略
启动参数 \`-np <N>\` 决定并行处理槽位数量，总上下文参数 \`-c <C>\` 将被均匀划分到每个槽位，即单槽位可用上下文为 \`n_ctx_slot = C / N\`。例如在 Qwen4-35B-A3B（MoE 架构，激活参数约 3B）16 路并发部署方案中，推荐配置为 \`-np 16 -c 65536\`（每槽位 4,096 tokens），或长文档 RAG 场景下配置 \`-np 8 -c 65536\`（每槽位 8,192 tokens）。当并发到达请求数超过 \`-np\` 时，超出的请求不会报错，而是进入服务端 FIFO 等待队列，直至任意活跃槽位释放。

### 2.2 前缀缓存（Prefix Cache / Slot Prompt Reuse）
llama-server 启用 \`--cache-reuse 256\` 与默认槽位前缀匹配机制。当多个并发用户请求携带完全一致的 \`system\` 提示词与共享参考文档前缀（例如企业知识库片段、API 手册或合同原文）时，首个请求完成 Prefill 后，后续命中相同前缀的槽位可复用已有 KV Cache 块，从而将有效新计算 Token 数从数千骤降至仅几十个问题 Token，典型 TTFT 可降低 65% ~ 85%。需要注意：
1. 若在共享前缀中插入每路不同的时间戳、随机请求 ID 或动态变量，会破坏前缀哈希匹配，导致 Prefix Cache 失效；
2. KV Cache 量化默认采用 Q8_0（Key/Value 均 8-bit），相比 FP16 节省约 48% CMM 占用，在长文本检索任务中 PPL 变化小于 0.08%；
3. 生产环境禁止在共享文档场景中混用不同的 \`system\` 提示词模板，统一由网关注入固定系统前缀。

## 3. DFlash2 投机解码与并行批处理加速
AX8860P 平台支持将 4 核 NPU 并行用于 MoE/Dense 主模型计算，并可选开启 DFlash2 轻量草稿模型（Draft Model）进行投机解码。关键参数与约束如下：
- 草稿长度 \`--draft-max\`：单路默认 \`8\`，多路并发（\`-np >= 8\`）推荐调整为 \`4\` 或关闭投机解码以优先保障高 Batch 下的权重复用效率；
- 接受率指标（Acceptance Rate）：常规自由对话场景平均接受率为 52% ~ 68%，结构化数学推导、代码模板与摘要改写场景可达 74% ~ 89%；
- 批处理上限 \`-b 2048 -ub 512\`：统一微批次大小 512 能在 4 核 NPU 上达到最佳的 DMA 传输与 MAC 阵列流水重叠，避免单次 Prefill 独占 NPU 导致并发解码尾延迟（P99 TPOT）抖动超过 120 ms。

## 4. 控制面、多路复用中继与端口规划
为避免现代浏览器遵循 HTTP/1.1 同源最多 6 条并发 TCP 连接的限制（导致前端直接发起 8 路或 16 路 SSE 流式请求时出现明显排队假象），平台定义了统一的多路复用 SSE 中继协议：
- **Model Manager 生产中继**：\`POST /api/v1/concurrent-stream\`，与设备遥测接口 \`GET /api/v1/resources/public\` 同源部署于管理端口 \`8080\`；
- **LiteWebUI 本地开发/预览中继**：\`POST /lw-concurrent-stream\`，内建于 Vite 开发与预览服务中间件，默认端口 \`5173\`（dev）或 \`4173\`（preview）；
- **核心端口清单**：
  - \`8080\`：AX Model Manager（控制面、模型生命周期管理、\`/api/v1/resources/public\` 遥测与 \`/api/v1/concurrent-stream\` 中继）
  - \`18080\`：主文本/推理大模型 \`llama-server\`（OpenAI API）
  - \`18081\`：视觉多模态 VLM 服务端口
  - \`18082\`：语音合成 VoxCPM2 TTS 与 ASR 服务端口
  - \`8888\`：独立只读板卡温度与带宽聚合器 \`tempmon\`（\`/api/all\` / \`/api/stats\`）

中继服务接收包含 \`target_url\`、可选 \`api_key\` 与 \`requests\` 数组的 JSON 请求，在服务端以非阻塞并发方式连接目标推理节点，并将所有槽位的流式事件复用为单条 \`text/event-stream\` 返回给浏览器。每个事件均携带 \`slot\` 索引与类型标识（\`start\` / \`chunk\` / \`done\` / \`error\`），全部槽位结束后发送 \`all_done\` 与 \`[DONE]\`。安全策略强制校验 \`target_url\` 仅允许 \`http:\` 或 \`https:\` 协议，并在客户端断开连接时立即销毁所有上游 HTTP 套接字，杜绝后端槽位泄漏。

## 5. 可观测性指标、告警阈值与性能验收基线
运维平台通过 \`StatusStrip\` 与 \`HealthPanel\` 每 1 秒采集一次板卡遥测数据，核心 SLO 与告警阈值定义如下：
- **CMM 使用率告警**：持续 3 分钟超过 90% 触发 \`Warning\`（P2），超过 96% 触发 \`Critical\`（P1）并拒绝新模型加载；
- **SoC 温度告警**：超过 82°C 触发 \`Warning\`，超过 88°C 触发 \`Critical\` 并自动记录降频事件；
- **并发压测验收指标（以 Qwen4-35B-A3B Q4_K_M 为例）**：
  - 单路（\`N=1\`）无投机基线：生成速度 >= 38 tok/s，短提示词 TTFT <= 120 ms；
  - 8 路并发（\`N=8\`）：有效聚合总吞吐 >= 195 tok/s，单路平均 >= 24 tok/s，TTFT P95 <= 450 ms；
  - 16 路并发（\`N=16\`）：有效聚合总吞吐 >= 310 tok/s，单路平均 >= 19 tok/s，请求成功率必须达到 100%（零 HTTP 5xx、零截断超时）。
- **聚合吞吐诚实统计口径**：严禁将各路峰值速率简单相加作为系统总吞吐；所有正式报告必须以墙钟有效聚合吞吐 \`Total_Generated_Tokens / Wall_Clock_Seconds\` 为第一主指标，并同时披露单路平均解码速度、TTFT P50 与 TTFT P95。

## 6. 故障分级与应急恢复手册
1. **P1 级（推理服务无响应 / 槽位全部挂起）**：先调用 \`GET /slots\` 确认是否全部槽位处于 \`is_processing=true\` 且持续超 180 秒；若发生 NPU 驱动超时，记录 \`dmesg | tail -n 100\` 与 \`/proc/ax_proc/npu\` 状态后，通过 Model Manager 执行受控重启，目标恢复时间 RTO <= 60 秒。
2. **P2 级（TTFT 突增但解码正常）**：检查是否出现超过 \`-np\` 的突发并发排队，或调用方变更了 \`system\` 提示词导致 Prefix Cache 命中率跌破 30%。
3. **P3 级（浏览器压测显示 8/16 路吞吐与 6 路持平）**：排查前端传输模式指示灯，若显示“浏览器直连”而非“多路复用中继”，需确认 URL 是否附带 \`?relay=\` 或是否正确配置了管理端 \`deviceMetricsUrl\`。`;

export const DEFAULT_BROADCAST_PROMPT =
  '请分析边缘端部署 30B 级 MoE 大模型在 16 路并发场景下的核心性能瓶颈与工程优化手段，按硬件带宽、KV Cache 管理和调度策略三个维度给出可执行建议。';

export const BROADCAST_PERSPECTIVES = [
  { role: '系统架构师', suffix: '请从【系统架构师】视角，侧重整体拓扑、网关解耦与高可用容错展开回答。' },
  { role: '性能优化工程师', suffix: '请从【性能优化工程师】视角，侧重内存带宽利用率、Batch 调度与尾延迟优化展开回答。' },
  { role: '底层驱动专家', suffix: '请从【底层驱动与 NPU 算子专家】视角，侧重 DMA 流水、权重布局与多核负载均衡展开回答。' },
  { role: '运维 SRE', suffix: '请从【运维 SRE】视角，侧重可观测性指标、容量规划、告警阈值与故障自愈展开回答。' },
  { role: '模型量化研究员', suffix: '请从【模型量化研究员】视角，侧重权重量化（W4A8/Q4_K_M）与 KV Cache 量化精度权衡展开回答。' },
  { role: '产品经理', suffix: '请从【AI 产品经理】视角，侧重用户感知延迟（TTFT/TPOT）、流式体验与并发 SLA 定义展开回答。' },
  { role: '企业安全架构师', suffix: '请从【企业安全架构师】视角，侧重多租户隔离、KV Cache 隐私防串话与私有化合规展开回答。' },
  { role: '成本与能效审计', suffix: '请从【成本与能效审计】视角，侧重每瓦特吞吐（tok/s/W）、硬件 TCO 与机房部署密度展开回答。' },
  { role: 'RAG 应用开发', suffix: '请从【RAG 应用开发者】视角，侧重长上下文前缀复用（Prefix Cache）与检索拼接策略展开回答。' },
  { role: 'Agent 平台工程师', suffix: '请从【多 Agent 平台工程师】视角，侧重高频短请求并发、工具调用 JSON 稳定性与排队控制展开回答。' },
  { role: '前端交互工程师', suffix: '请从【前端交互工程师】视角，侧重多路 SSE 连接复用、60 FPS 渲染节流与弱网断流恢复展开回答。' },
  { role: '测试与压测专家', suffix: '请从【压测验证专家】视角，侧重阶梯并发基准设计、诚实墙钟口径与长稳压测方法展开回答。' },
  { role: '编译器工程师', suffix: '请从【AI 编译器工程师】视角，侧重图融合、算子下沉与静态内存规划（CMM 复用）展开回答。' },
  { role: '政企客户 CTO', suffix: '请从【政企客户 CTO】视角，侧重 PoC 验收标准、平滑扩容与国产边缘硬件落地风险展开回答。' },
  { role: '网络与网关专家', suffix: '请从【网络与网关专家】视角，侧重 HTTP/1.1 连接限制、HTTP/2/SSE 中继背压与超时治理展开回答。' },
  { role: '技术文档专家', suffix: '请从【技术文档与交付专家】视角，用最精炼的 Checklist 与参数对照表总结最佳实践。' },
];

export const PRESET_PACKS = [
  {
    id: 'office_mixed',
    name: '🏢 综合办公混合（16 路真实多角色）',
    shortName: '综合办公混合',
    badge: '默认推荐',
    description: '16 路完全不同的真实办公与工程任务，模拟企业多部门混合并发负载。',
    prompts: [
      {
        title: 'Python 线程安全缓存',
        role: 'Python 研发',
        prompt: '请用 Python 3.11 编写一个线程安全的 `TTLCache` 类，同时支持按容量上限（LRU）淘汰和按条目的 TTL 过期自动清理，给出完整代码并简要分析 `get`/`set` 的时间复杂度。',
      },
      {
        title: 'PostgreSQL 复购分析',
        role: 'SQL 分析',
        prompt: '已知订单表 `orders(order_id, user_id, city, amount, status, created_at)`，请写出一条 PostgreSQL SQL：筛选 `status=\'paid\'` 的记录，计算近 30 天内复购率（下单>=2次的用户占比）最高的 Top 5 城市，并附带各城市客单价与订单总量。',
      },
      {
        title: '推理网关升级方案摘要',
        role: '技术方案摘要',
        prompt: '我们计划将边缘 AI 推理网关从单进程同步阻塞架构升级为异步多路流式并发网关（支持 16 路 SSE 复用与健康探活）。请撰写一份结构清晰的技术方案摘要，包含改造目标、核心组件变更、主要风险及分阶段里程碑。',
      },
      {
        title: '政企客户 PoC 跟进邮件',
        role: '商业邮件',
        prompt: '请起草一封发给重点政企客户技术负责人的正式英文商务跟进邮件，确认下周三上午 10:00 的边缘大模型 PoC 现场联调议程，包含硬件测试清单、16 路并发压测演示环节及双方对接联系人确认，语气专业得体。',
      },
      {
        title: '贝叶斯次品溯源',
        role: '数学应用题',
        prompt: '某精密制造厂三条产线 A、B、C 的日产能占比分别为 40%、35%、25%，历史次品率分别为 1.5%、2.0%、3.0%。现从当日成品库中随机抽检一件发现为次品，请使用贝叶斯公式分步计算该次品来自产线 B 的精确概率（保留分数与百分数形式）。',
      },
      {
        title: '内存带宽与 KV 量化英译中',
        role: '英译中',
        prompt: '请将下面这段英文技术文档翻译为准确流畅的中文专业技术表述：\n\n"During autoregressive decoding on edge SoCs, throughput is predominantly memory-bandwidth bound rather than compute bound. Quantizing the KV cache from FP16 to Q8_0 nearly halves memory traffic per token while preserving long-context retrieval fidelity, unlocking higher batch concurrency within a fixed contiguous memory budget."',
      },
      {
        title: 'ReDoS 正则排障',
        role: '正则排障',
        prompt: '线上表单校验使用正则 `^([a-zA-Z0-9._%+-]+)+@([a-zA-Z0-9.-]+)+\\.[a-zA-Z]{2,}$` 时，遇到特定恶意长字符串导致 CPU 飙升至 100%。请解释灾难性回溯（ReDoS）的触发机理，给出安全的改写版本及 4 组边界测试用例。',
      },
      {
        title: '研发流水账提炼周报',
        role: '周报提炼',
        prompt: '请将以下零散工作记录提炼为一份精炼的研发周报（分“本周进展”“核心指标”“风险与阻塞”“下周计划”四部分，总字数控制在 260 字以内）：\n1. 修复了 SSE 流式解析在中文多字节 UTF-8 分片处的乱码；\n2. 联调完成 16 路并发压测，聚合吞吐从 182 tok/s 提升到 324 tok/s；\n3. 客户现场网络防火墙暂未放通 8080 端口，预计下周一审批完成；\n4. 下周计划补齐 CSV/JSON 报告导出及长稳 2 小时烤机。',
      },
      {
        title: 'ARM64 内存泄漏排查',
        role: 'Linux 排障',
        prompt: '一台 ARM64 Linux 推理服务器出现 `free -h` 中可用内存持续下降，但 `top` 中所有用户态进程 RSS 之和远小于已用内存的现象。请给出系统化的排查步骤与关键诊断命令（涵盖 `/proc/meminfo`、Slab/dentry、tmpfs、页缓存与 DMA-buf/CMM）。',
      },
      {
        title: '单调队列优化多重背包',
        role: '算法讲解',
        prompt: '请用清晰直观的步骤讲解动态规划中“单调队列优化多重背包”的核心思想：说明按余数分组的方式、状态转移中的偏移量消除技巧，对比朴素算法与二进制拆分的时间复杂度，并给出核心伪代码。',
      },
      {
        title: 'HTTP Range 解析单测',
        role: '单元测试',
        prompt: '假设你要为一个解析 HTTP 请求头 `Range: bytes=start-end` 的 JavaScript 函数 `parseByteRange(header, totalSize)` 编写单元测试。请列出至少 8 个关键测试用例（覆盖正常区间、开放区间、后缀区间、越界、反转区间与非法语法），并给出预期返回值。',
      },
      {
        title: '私有化软件合同审查',
        role: '合同条款摘要',
        prompt: '作为企业法务与采购顾问，在审查一份“私有化大模型软件与算力一体机采购合同”时，甲方最应重点关注哪 6 类高风险条款（如交付验收标准、SLA 可用性、定制代码知识产权、数据安全边界、违约责任上限、后续维保续费）？请逐条给出修改建议。',
      },
      {
        title: '多文档对比摘要 PRD',
        role: '产品 PRD',
        prompt: '请为企业知识库问答产品撰写“多文档差异对比与一键摘要”功能的精简版 PRD，需包含：目标用户与典型场景、核心交互流程（上传→字段对齐→差异高亮→导出）、边界异常策略，以及 3 个可量化的产品验收指标。',
      },
      {
        title: 'gRPC vs REST+SSE 对比',
        role: '架构对比',
        prompt: '在大模型推理服务网关架构选型中，请对比 `gRPC + Protobuf` 与 `REST + JSON + SSE` 两种方案。从首字延迟、流式 token 推送、浏览器直连兼容性、调试与生态成本四个维度用 Markdown 表格总结，并给出适用建议。',
      },
      {
        title: '巡检工单 JSON 提取',
        role: 'JSON 信息提取',
        prompt: '请从以下设备巡检记录中提取关键信息，仅输出合法 JSON（包含字段 `device_id`, `location`, `severity`, `symptoms` 数组, `recommended_action`）：\n“今日 14:20 巡检发现位于华东 B2 机房 07 机柜的边缘计算节点 AX8860-E04 出现严重告警：SoC 温度攀升至 89.4°C，NPU 频率从 1000MHz 降频至 750MHz，且 16 路并发压测时 TTFT 抖动超过 900ms。现场排查散热风道积灰严重，建议立即切换备用节点并停机清理风扇滤网。”',
      },
      {
        title: 'Prefill 与 Decode 瓶颈科普',
        role: '科普解答',
        prompt: '请用通俗易懂同时不失专业严谨的语言，解释为什么大语言模型推理的 Prefill（首字预填充）阶段通常是“算力受限（Compute-Bound）”，而 Decode（逐字生成）阶段通常是“内存带宽受限（Memory-Bound）”，并说明增大 Batch Size 如何改变这一特性。',
      },
    ],
  },
  {
    id: 'dflash_peak',
    name: '⚡ DFlash2 极限峰值（Maclaurin 16 路）',
    shortName: 'DFlash2 Maclaurin 极限',
    badge: 'Maclaurin 极限复现',
    highPredictability: true,
    samePromptPeak: true,
    description: '全部 16 路均采用接受率最高的 Maclaurin 级数推导题，一键复现 AX8860P + DFlash2 极限聚合吞吐。',
    prompts: Array.from({ length: 16 }, (_, idx) => ({
      title: `Maclaurin 级数推导 #${idx + 1}`,
      role: `Maclaurin #${idx + 1}`,
      prompt: 'Derive the Maclaurin series up to the x^7 term for e^x, sin(x), cos(x), and ln(1+x) step by step, then use them to evaluate lim_{x->0} (sin(x) - x + x^3/6) / x^5.',
    })),
  },
  {
    id: 'multi_agent',
    name: '🤖 多 Agent 研发并发（Coding & Tools）',
    shortName: '多 Agent 研发并发',
    badge: '研发与工具调用',
    description: '模拟 16 个并行 Coding / DevOps / Security / Tool-Calling Agent 并发执行工程研发任务。',
    prompts: [
      {
        title: 'SRE 告警 Tool-Calling 计划',
        role: 'Tool-Calling Agent',
        prompt: '你是自动化运维 Agent，可用工具有：`inspect_cmm_allocations(node_id)`、`list_inference_slots(endpoint)`、`dump_kernel_dmesg(node_id, lines)`。收到告警：“node-03 CMM 使用率 94.6% 持续 5 分钟，端口 18080 推理延迟升高”。请严格输出一个包含 `thought` 与 `tool_calls` 数组的 JSON 诊断计划。',
      },
      {
        title: 'Go 反向代理竞态审查',
        role: 'Code Review Agent',
        prompt: '请审查以下 Go 片段并指出并发安全、资源泄漏与错误处理的全部问题，再给出修复版本：\n```go\nvar active = map[int]*http.Response{}\nfunc proxy(id int, url string, w http.ResponseWriter) {\n  resp, err := http.Get(url)\n  if err != nil { return }\n  active[id] = resp\n  io.Copy(w, resp.Body)\n  delete(active, id)\n}\n```',
      },
      {
        title: 'Python FastAPI 多阶段 Dockerfile',
        role: 'Dockerfile 优化',
        prompt: '请为一个基于 Python 3.12 + FastAPI + Uvicorn 的 AI 网关服务编写生产级多阶段 Dockerfile，要求：使用 `python:3.12-slim`、分离 wheel 编译阶段与运行阶段、切换非 root 用户、合理利用依赖层缓存，并配置 `HEALTHCHECK`。',
      },
      {
        title: 'GitHub Actions Node 24 CI',
        role: 'CI/CD Agent',
        prompt: '请编写一份完整的 `.github/workflows/ci.yml`，在 `push` 与 `pull_request` 时触发：使用 Node 24 与 npm 缓存，依次执行 `npm ci`、`npm test`、`npm run build`，并在构建完成后校验 `dist/index.html` 存在，失败时上传测试日志产物。',
      },
      {
        title: 'TypeScript 递归类型工具',
        role: 'TS 类型专家',
        prompt: '请用 TypeScript 实现两个高级工具类型：`DeepReadonly<T>`（支持嵌套对象、数组与元组但保留函数类型不变）和 `RequireKeys<T, K>`，并给出具体接口示例与验证代码。',
      },
      {
        title: 'Python Asyncio 阻塞重构',
        role: 'Asyncio 排障',
        prompt: '某 Python 压测脚本在 `async def` 协程中调用了 `requests.post(..., stream=True)` 导致 16 路并发实际退化为串行执行。请解释事件循环被阻塞的原因，并用 `httpx.AsyncClient` + `asyncio.Semaphore(16)` 重写成真异步流式消费代码。',
      },
      {
        title: 'ARM64 NEON 点积安全修复',
        role: 'C++ NEON 审查',
        prompt: '请检查这段 ARM64 NEON `float32` 向量点积函数在非 4 倍数长度与空指针输入时的隐患，并给出带安全标量尾处理（tail loop）与 `vaddvq_f32` 水平归约的修复版 C++ 代码：\n```cpp\nfloat dot_neon(const float* a, const float* b, int n) {\n  float32x4_t acc = vdupq_n_f32(0.0f);\n  for (int i = 0; i < n; i += 4) acc = vmlaq_f32(acc, vld1q_f32(a+i), vld1q_f32(b+i));\n  return acc[0]+acc[1]+acc[2]+acc[3];\n}\n```',
      },
      {
        title: '千万级日志表慢查询调优',
        role: 'SQL 优化 Agent',
        prompt: '日志表 `inference_logs(id, tenant_id, level, latency_ms, created_at)` 有 3,000 万行数据，查询 `WHERE tenant_id = ? AND level = \'ERROR\' ORDER BY created_at DESC LIMIT 20 OFFSET 200000` 耗时 4.2 秒。请给出联合索引设计、执行计划分析以及基于游标（Keyset Pagination）的 SQL 改写方案。',
      },
      {
        title: '并发中继接口 OpenAPI 3.1',
        role: 'API 设计 Agent',
        prompt: '请为多路并发中继接口 `POST /api/v1/concurrent-stream` 编写规范的 OpenAPI 3.1 YAML 定义，涵盖请求体（`target_url`, `api_key`, `requests[{slot, body}]`）、`text/event-stream` 响应说明以及 `400`/`502` 错误响应结构。',
      },
      {
        title: '无依赖 Bash 进程监控脚本',
        role: 'Shell 脚本 Agent',
        prompt: '请编写一个仅依赖 Linux `/proc` 文件系统的 Bash 监控脚本 `watch_proc.sh <PID> [MAX_RSS_MB]`：每秒采集一次该进程的 VmRSS、Threads 数量和 `/proc/<PID>/fd` 打开句柄数，超出阈值时打印带时间戳的 `[ALERT]` 日志，进程退出时优雅终止。',
      },
      {
        title: '16 路高频流前端渲染优化',
        role: '前端性能 Agent',
        prompt: '浏览器页面需要同时实时渲染 16 路总计 400+ tok/s 的 SSE 文本流，直接每次收到 chunk 就重渲染 Markdown 导致主线程掉帧严重。请设计基于 `requestAnimationFrame` 批处理、`textContent` 增量更新与 10 Hz HUD 节流的纯 Vanilla JS 渲染架构并给出核心代码片段。',
      },
      {
        title: 'Git Rebase 冲突处理指南',
        role: 'Git 协作 Agent',
        prompt: '功能分支 `feat/concurrent-bench` 与主分支 `main` 同时修改了 `vite.config.js` 的插件数组与中间件代码。请给出使用 `git rebase main` 解决冲突、运行回归测试验证以及如果 rebase 出错如何用 `git reflog` 安全恢复的完整命令流程。',
      },
      {
        title: 'HTTP 中继代理安全审计',
        role: '安全审计 Agent',
        prompt: '请对一个接受 JSON 中 `target_url` 并在服务端发起并发 HTTP POST 转发的 Node.js 中继端点进行安全审计：列举 SSRF、请求体 DoS、上游连接泄漏、敏感响应头透传四类风险，并给出针对性的防护代码建议。',
      },
      {
        title: 'ARM64 CMake 交叉编译修复',
        role: 'CMake 构建 Agent',
        prompt: '在 x86_64 主机上使用 `aarch64-linux-gnu-g++` 交叉编译依赖 `pthread` 和本地共享库 `libax_npu.so` 的 C++ 项目时，遇到 `undefined reference to pthread_create` 以及开发板运行时找不到 `libax_npu.so` 的问题。请给出规范的 `CMakeLists.txt` 修复片段（含 `Threads::Threads` 与 `$ORIGIN` RPATH 配置）。',
      },
      {
        title: 'Vitest SSE 流单元测试策略',
        role: '测试工程 Agent',
        prompt: '请为一个基于 `fetch` 和 `ReadableStream` 解析 SSE 的前端客户端模块设计 Vitest 单元测试方案：如何构造可分片控制的 mock `ReadableStream`、如何测试多字节中文跨 chunk 切分、如何验证 `AbortController` 立即取消并释放 `reader` 锁？给出简明示例代码。',
      },
      {
        title: '大模型 Pod K8s 探针配置',
        role: 'K8s 运维 Agent',
        prompt: '某大模型推理容器加载权重需要 45 秒，启动完成后在 `18080` 端口提供 `/health` 接口并支持 16 并发推理。请编写 Kubernetes Deployment 的 `startupProbe`、`readinessProbe`、`livenessProbe` 及 `terminationGracePeriodSeconds` YAML 配置并解释参数选择依据。',
      },
    ],
  },
  {
    id: 'shared_rag',
    name: '📚 共享文档 RAG 并发（Prefix Cache）',
    shortName: '共享文档 RAG',
    badge: 'Prefix Cache 共享前缀',
    hasSharedDocument: true,
    defaultSharedDocument: DEFAULT_SHARED_RAG_DOC,
    description: '内置约 2,200 Token 的 AX8860P 架构规范作为共享系统前缀，16 路并发查询不同细节，实测前缀缓存加速。',
    prompts: [
      {
        title: '硬件内存容量与分区',
        role: 'RAG #1 硬件规格',
        prompt: '根据参考文档，AX8860P 出厂默认总内存是多少？Linux 操作系统与 CMM 连续物理内存池各自占用多少 GiB？',
      },
      {
        title: 'LPDDR5X 带宽实测区间',
        role: 'RAG #2 内存带宽',
        prompt: '文档中 LPDDR5X-7500 的理论峰值带宽和实测流式只读带宽区间分别是多少？占理论峰值的比例是多少？',
      },
      {
        title: '热设计与风扇阈值',
        role: 'RAG #3 温控策略',
        prompt: 'AX8860P 的典型功耗区间、SoC 热设计上限（Tj_max）、温控降频阈值以及风扇全速阈值分别是多少？',
      },
      {
        title: '单槽位上下文计算',
        role: 'RAG #4 槽位配额',
        prompt: 'llama-server 中单槽位可用上下文 `n_ctx_slot` 如何计算？文档为 Qwen4-35B-A3B 的 16 路并发与 8 路长文档 RAG 分别推荐了什么 `-np` 和 `-c` 参数？',
      },
      {
        title: '超槽位排队行为',
        role: 'RAG #5 队列机制',
        prompt: '当到达推理服务的并发请求数超过 `-np` 设定值时，服务端会直接报错还是排队？请依据文档说明具体行为。',
      },
      {
        title: 'Prefix Cache 生效条件',
        role: 'RAG #6 前缀缓存',
        prompt: '文档提到的 Prefix Cache 可以将 TTFT 降低多少？有哪些常见操作会破坏前缀哈希匹配导致缓存失效？',
      },
      {
        title: 'KV Cache 量化收益',
        role: 'RAG #7 KV 量化',
        prompt: '平台默认采用的 KV Cache 量化格式是什么？相比 FP16 能节省多少比例的 CMM 占用，对长文本检索 PPL 的影响有多大？',
      },
      {
        title: 'DFlash2 草稿长度建议',
        role: 'RAG #8 投机解码',
        prompt: '开启 DFlash2 投机解码时，单路和多路并发（`-np >= 8`）的 `--draft-max` 分别建议设为多少？常规对话与结构化推导的接受率范围分别是多少？',
      },
      {
        title: '微批次大小调优依据',
        role: 'RAG #9 批处理参数',
        prompt: '文档推荐的 `-b` 和 `-ub` 批处理参数是多少？为什么要将微批次限制在 512？',
      },
      {
        title: '中继端点与开发端口',
        role: 'RAG #10 中继架构',
        prompt: '为什么要引入多路复用 SSE 中继？Model Manager 生产中继与 LiteWebUI 本地开发/预览中继的 URL 路径和端口分别是什么？',
      },
      {
        title: '平台完整端口映射',
        role: 'RAG #11 端口清单',
        prompt: '请列出文档第 4 节中提到的全部 5 个核心服务端口（8080、18080、18081、18082、8888）及其各自对应的服务用途。',
      },
      {
        title: '中继安全与清理约束',
        role: 'RAG #12 中继安全',
        prompt: '多路复用中继服务发送的事件包含哪些 `type` 类型？文档对 `target_url` 校验与客户端断连清理提出了哪两条安全要求？',
      },
      {
        title: 'CMM 与温度告警阈值',
        role: 'RAG #13 运维告警',
        prompt: '遥测采集频率是多少？请准确列出 CMM 使用率与 SoC 温度的 Warning（P2）和 Critical（P1）告警阈值及触发动作。',
      },
      {
        title: 'Qwen4 并发验收基线',
        role: 'RAG #14 性能基线',
        prompt: '请以表格形式总结文档第 5 节中 Qwen4-35B-A3B Q4_K_M 在 N=1、N=8、N=16 三档并发下的吞吐、延迟和成功率验收基线。',
      },
      {
        title: '聚合吞吐统计口径',
        role: 'RAG #15 指标口径',
        prompt: '文档对正式性能报告中的“聚合吞吐诚实统计口径”作出了什么强制规定？禁止哪种做法？',
      },
      {
        title: 'P1/P2/P3 故障排查手册',
        role: 'RAG #16 应急恢复',
        prompt: '请简述文档第 6 节中 P1、P2、P3 三级故障的判定现象与首要排查动作，以及 P1 级故障的目标恢复时间（RTO）。',
      },
    ],
  },
  {
    id: 'broadcast',
    name: '🔁 单题广播 / 自定义（1 拖 N）',
    shortName: '单题广播 / 自定义',
    badge: '1 拖 N / 自定义导入',
    isBroadcast: true,
    defaultBroadcastPrompt: DEFAULT_BROADCAST_PROMPT,
    description: '将单条可编辑 Prompt 广播至全部 N 路（可从 Prompt 库一键填入、附加防重复视角，或导入 JSON/TXT 列表）。',
    prompts: BROADCAST_PERSPECTIVES.map((item, idx) => ({
      title: `视角 #${idx + 1} · ${item.role}`,
      role: item.role,
      prompt: `${DEFAULT_BROADCAST_PROMPT}\n\n${item.suffix}`,
    })),
  },
];

export const DEFAULT_PRESET_ID = 'office_mixed';

export function getPresetPack(packId) {
  return PRESET_PACKS.find((p) => p.id === packId) || PRESET_PACKS[0];
}

export function estimateSharedDocTokens(docText) {
  return estimateTextTokens(String(docText || ''));
}

/**
 * Parses imported JSON or plain-text prompts into normalized `{ title, role, prompt }` items.
 * - JSON supports: `string[]`, `{ title?, role?, prompt | content | text }[]`, or `{ prompts: [...] }`.
 * - TXT splits on blank lines (`\n\s*\n`), or falls back to non-empty lines if there is only one block.
 */
export function parseImportedPrompts(rawText, fileName = '') {
  const text = String(rawText || '').trim();
  if (!text) return [];

  const looksJson = fileName.toLowerCase().endsWith('.json')
    || text.startsWith('[')
    || text.startsWith('{');

  if (looksJson) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.prompts)
          ? parsed.prompts
          : null;
      if (list) {
        return list
          .map((item, idx) => {
            if (typeof item === 'string') {
              const p = item.trim();
              return p ? { title: `自定义 #${idx + 1}`, role: `导入 #${idx + 1}`, prompt: p } : null;
            }
            if (item && typeof item === 'object') {
              const p = String(item.prompt ?? item.content ?? item.text ?? '').trim();
              if (!p) return null;
              const role = String(item.role || item.title || `导入 #${idx + 1}`).trim().slice(0, 32);
              const title = String(item.title || role || `自定义 #${idx + 1}`).trim().slice(0, 64);
              return { title, role, prompt: p };
            }
            return null;
          })
          .filter(Boolean);
      }
    } catch {
      // Fall through to plain-text parsing if not valid JSON
    }
  }

  let segments = text
    .split(/\r?\n[ \t]*\r?\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length <= 1) {
    segments = text
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  return segments.map((p, idx) => ({
    title: `导入 #${idx + 1}`,
    role: `导入 #${idx + 1}`,
    prompt: p,
  }));
}

/**
 * Builds the exact `count` slot specifications for a concurrent run.
 * Each returned item has `{ slot, title, role, prompt, messages, hasSharedContext }`.
 */
export function buildPackSlots(packId, count, options = {}) {
  const safeCount = Math.min(16, Math.max(1, Math.round(Number(count) || 1)));
  const pack = getPresetPack(packId);
  const {
    customSlots = null,
    sharedDocument = null,
    broadcastPrompt = null,
    diversePerspectives = true,
    systemPrompt = '',
  } = options;

  const hasCustom = Array.isArray(customSlots) && customSlots.length > 0;
  const ragDoc = pack.hasSharedDocument
    ? String(sharedDocument ?? pack.defaultSharedDocument ?? '').trim()
    : '';

  const slots = [];
  for (let i = 0; i < safeCount; i++) {
    let title;
    let role;
    let prompt;

    if (hasCustom) {
      const src = customSlots[i % customSlots.length];
      title = String(src?.title || `任务 #${i + 1}`).trim();
      role = String(src?.role || `槽位 #${i + 1}`).trim();
      prompt = String(src?.prompt || '').trim();
    } else if (pack.isBroadcast) {
      const basePrompt = String(broadcastPrompt ?? pack.defaultBroadcastPrompt ?? '').trim()
        || DEFAULT_BROADCAST_PROMPT;
      const persp = BROADCAST_PERSPECTIVES[i % BROADCAST_PERSPECTIVES.length];
      if (diversePerspectives) {
        role = persp.role;
        title = `视角 #${i + 1} · ${persp.role}`;
        prompt = `${basePrompt}\n\n${persp.suffix}`;
      } else {
        role = `广播 #${i + 1}`;
        title = `广播 #${i + 1}`;
        prompt = basePrompt;
      }
    } else {
      const src = pack.prompts[i % pack.prompts.length];
      title = src.title;
      role = src.role;
      prompt = src.prompt;
    }

    const messages = [];
    if (pack.hasSharedDocument && ragDoc) {
      // Identical system message across every slot maximizes llama.cpp Prefix Cache reuse.
      messages.push({
        role: 'system',
        content: `请严格依据以下共享参考技术文档回答问题，给出准确的数据、参数与条款依据，回答保持精炼清晰。\n\n${ragDoc}`,
      });
    } else if (systemPrompt && String(systemPrompt).trim()) {
      messages.push({ role: 'system', content: String(systemPrompt).trim() });
    }
    messages.push({ role: 'user', content: prompt });

    slots.push({
      slot: i,
      title,
      role,
      prompt,
      messages,
      hasSharedContext: Boolean(pack.hasSharedDocument && ragDoc),
    });
  }

  return slots;
}
