/**
 * chat-commands 服务端半边：把 session_goal 工具声明注册进服务端执行域。
 *
 * 不提供 HTTP 端点：/goal 的登记/查看/收尾由前端 user.prompt 旁听写
 * cap.kv（namespace=chat-commands，key=goal.<sessionId>）；本工具给 AI 一个
 * 只读/收尾通道（协议描述即约定，goal-keeper 同款机制、去掉自动监督）。
 * 删除本文件宿主照常启动，只是 AI 的 session_goal 工具消失。
 */
import { registerSessionGoalTool } from './tool.mjs';

export function createServerPart(options = {}) {
  if (options.registry) registerSessionGoalTool(options.registry);
  return function chatCommandsServer(_req, _res, next) {
    return next?.();
  };
}
