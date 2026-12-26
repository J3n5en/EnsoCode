/** 紧急开关：关掉后 host 不声明 direct-v1，所有设备退回纯中继 */
export const PAIR_DIRECT_ENABLED = true;

/** 由 host 经 host-info 下发，guest（手机 PWA / 另一台桌面）跟随 */
export { STUN_SERVERS as PAIR_STUN_SERVERS } from '@shared/pair/stunServers';
