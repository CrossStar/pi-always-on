// 调用方的信任等级（T1 设备角色，gateway.md §9.4）：所有“只限本人”的授权判断都经过这里，
// 不在各处直接比较 clientClass。
// - pi：本机 socket 上的连接（pi 终端、agent 宿主、exec 对端），没有 clientClass；
// - local-ui：本机网关上通过令牌认证的图形客户端；
// - remote-owner：经中继接入、角色为主设备（owner）的设备；
// - remote-device：经中继接入的普通设备（member，手机），只能用白名单里的方法。

export type ClientClass = 'local-ui' | 'remote-owner' | 'remote-device';
export type CallerClass = ClientClass | 'pi';

interface HasState {
  readonly state: Map<string, unknown>;
}

export function callerClass(peer: HasState): CallerClass {
  const c = peer.state.get('clientClass');
  return c === 'local-ui' || c === 'remote-owner' || c === 'remote-device' ? c : 'pi';
}

/** 本人级调用方：pi、本机图形客户端、主设备。放宽权限、研究类决定、setup.* 等只对它们开放。 */
export function isOwnerLevel(peer: HasState): boolean {
  return callerClass(peer) !== 'remote-device';
}

/** 经中继接入的设备（主设备或普通设备）。 */
export function isRelayDevice(peer: HasState): boolean {
  const c = callerClass(peer);
  return c === 'remote-owner' || c === 'remote-device';
}

const MOBILE = new Set(['ios', 'android', 'ipados']);

/** 消息与审批记录里的来源：pi、desk（电脑上的图形客户端）、phone（手机）。普通设备一律记为 phone，主设备按平台区分。 */
export function viaOf(peer: HasState): 'pi' | 'desk' | 'phone' {
  const c = callerClass(peer);
  if (c === 'pi') return 'pi';
  if (c === 'local-ui') return 'desk';
  if (c === 'remote-device') return 'phone';
  return MOBILE.has(String(peer.state.get('devicePlatform') ?? '').toLowerCase()) ? 'phone' : 'desk';
}

/** 记录“谁做的”：设备 ID、local-ui 或 pi。 */
export function callerLabel(peer: HasState): string {
  const c = callerClass(peer);
  if (c === 'remote-owner' || c === 'remote-device') return String(peer.state.get('deviceId') ?? 'device');
  return c;
}
