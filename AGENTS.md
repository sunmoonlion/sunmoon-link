# 项目入口指针

## 产品定位与开发依据

SunMoon 是一个以人为客户、以 Agent 为核心生产能力的专业智能体平台。遵循[项目架构总纲](../sunmoonun/docs/总纲/项目架构总纲.md)与[Agent 架构总纲](../sunmoonun/docs/总纲/agent架构总纲.md)。

- 从已确定的用户任务出发，前端、后端与实际调用方同批设计、开发和验收。业务规则由服务端执行。新增接口须说明具体调用方和用途。
- 区分人员岗位与 AI 执行职责。按事项核对权限、资源、交付和费用，派工或服务凭据不赋予客户权益。需本人决定时回原业务办理。
- 本期只运行默认 Agent。长期配置、多 Agent 分工和按需 A2A 协作遵循已定范围。按实际业务验证权限撤回、失败恢复、重复请求和费用记录。

本仓是 SunMoonAI 的客户端仓之一（`sunmoon-link` / `desktop-app`）。

**先读**：`../sunmoonun/docs/process/pipeline.md`（九站，你接的是哪一格）。
**动代码前必读**：`../sunmoonun/docs/design/rules/constraints.md`。
要建什么：`../sunmoonun/docs/design/PRD/requirement.md`；本仓的模块说明在 `../sunmoonun/docs/design/SDD/modules/`。
开发规范：`../sunmoonun/docs/process/turn/README.md`。

`sunmoonun` 仓与本仓同为 sunmoonlion 名下仓库；路径按各自检出位置解析。
