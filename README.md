# 笙Code

笙Code — 你的专属编码智能体。基于 Electron 的 macOS 桌面 AI 编码助手。

## 功能

- **聊天** — 通过 OMP (Oh My Pi) ACP 协议流式对话，支持工具调用展示
- **助手** — 自定义系统提示词与推理参数
- **项目** — 文件树、代码编辑（行号、Tab 缩进）、保存、内容搜索
- **模型中心** — 浏览和切换 OMP 可用模型
- **终端** — 内嵌 Shell，支持 ANSI 颜色
- **自动驾驶** — `/pipeline 目标` 启动 architect → coder → tester → reviewer 流水线
- **云端备用** — OMP 离线时可回退到 Anthropic / OpenAI / OpenRouter / Gemini

## 依赖

- [Electron](https://www.electronjs.org/)（已打包在 .app 中）
- [OMP](https://github.com/openagentmarketplace/omp) — `bun install -g omp`
- [Bun](https://bun.sh/)
- 可选：Ruflo CLI（流水线多智能体）、Ollama（本地模型）

## 配置

- OMP 配置：`~/.omp/agent/config.yml`
- 应用数据：`~/Library/Application Support/笙Code/shengai-data/`
- 云端 API 密钥：应用内「设置」页面配置

## 快捷键

| 快捷键 | 功能 |
|--------|------|
| ⌘N | 新建对话 |
| ⌘K | 聚焦输入框 |
| ⌘1-4 , | 切换页面 |
| ⌘⇧P | 自动驾驶流水线 |
| ⌘⇧R | 运行选中代码 |
| ⌘/ | 快捷键帮助 |
| Esc | 停止生成 |

## 版本

v4.0.0
