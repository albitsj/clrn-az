import type { NetworkClient } from '../network/client.ts';

/** 核对独占账号并仅清理其空闲测试房间。
 * @param session - 当前已验证账号会话。
 * @param client - 可选调用方网络客户端，调用方负责释放。
 */
export function prepareTestAccountRooms(session: { userId: string; username: string; authorization: string },
  client?: NetworkClient): Promise<void>;
