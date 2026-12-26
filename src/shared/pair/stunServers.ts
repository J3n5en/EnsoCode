/**
 * 配对隧道的公共 STUN。Cloudflare 与中继同信任域，且是三家里唯一有 IPv6 的；
 * 国内两家为社区公开地址、无 SLA。电脑端隧道每次只用一个，顺序就是优先级（见 pairStunPicker）。
 * 不配 TURN：中继本身就是兜底。
 */
export const STUN_SERVERS: { urls: string[] }[] = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
  { urls: ['stun:stun.miwifi.com:3478'] },
  { urls: ['stun:stun.chat.bilibili.com:3478'] },
];

/**
 * 控屏视频两端都是浏览器内核，会同时问全部，失效一个只是少一份候选。
 * 多带 Google：除 Cloudflare 外只有它有 IPv6；DNS 不返回它的 AAAA 时只能给出 IPv4。
 */
export const SCREEN_STUN_SERVERS = [...STUN_SERVERS, { urls: ['stun:stun.l.google.com:19302'] }];
