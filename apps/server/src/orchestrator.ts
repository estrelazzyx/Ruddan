/**
 * 编排器的旧入口。已经交付的模块测试（apps/server/src/inbox/、threads/ 下的测试）
 * 按 `../orchestrator.ts` 导入并用老方式构造编排器，这里保留给它们。
 * 新代码请从 `./orchestrator/index.ts` 导入。
 * 下线条件：那几份测试改用新入口之后删除本文件。
 */
export { Orchestrator } from './orchestrator/index.ts';
export type { OrchestratorDeps } from './orchestrator/index.ts';
