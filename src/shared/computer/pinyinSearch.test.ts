import { describe, expect, it } from 'vitest';
import { matchesAppSearch, scoreAppSearch } from './pinyinSearch';

const REQUIRED_APP_PHRASES: ReadonlyArray<readonly [string, string, string]> = [
  ['访达', 'fangda', 'fd'],
  ['备忘录', 'beiwanglu', 'bwl'],
  ['终端', 'zhongduan', 'zd'],
  ['设置', 'shezhi', 'sz'],
  ['系统设置', 'xitongshezhi', 'xtsz'],
  ['微信', 'weixin', 'wx'],
  ['企业微信', 'qiyeweixin', 'qywx'],
  ['钉钉', 'dingding', 'dd'],
  ['飞书', 'feishu', 'fs'],
  ['浏览器', 'liulanqi', 'llq'],
  ['日历', 'rili', 'rl'],
  ['邮件', 'youjian', 'yj'],
  ['音乐', 'yinyue', 'yy'],
  ['照片', 'zhaopian', 'zp'],
  ['信息', 'xinxi', 'xx'],
  ['提醒事项', 'tixingshixiang', 'txsx'],
  ['地图', 'ditu', 'dt'],
  ['词典', 'cidian', 'cd'],
  ['计算器', 'jisuanqi', 'jsq'],
  ['预览', 'yulan', 'yl'],
  ['活动监视器', 'huodongjianshiqi', 'hdjsq'],
  ['文本编辑', 'wenbenbianji', 'wbbj'],
  ['通讯录', 'tongxunlu', 'txl'],
  ['播客', 'boke', 'bk'],
  ['图书', 'tushu', 'ts'],
  ['天气', 'tianqi', 'tq'],
  ['股市', 'gushi', 'gs'],
  ['语音备忘录', 'yuyinbeiwanglu', 'yybwl'],
  ['快捷指令', 'kuaijiezhiling', 'kjzl'],
  ['密码', 'mima', 'mm'],
  ['控制台', 'kongzhitai', 'kzt'],
  ['磁盘工具', 'cipangongju', 'cpgj'],
  ['截图', 'jietu', 'jt'],
  ['隔空投送', 'gekongtousong', 'gkts'],
  ['翻译', 'fanyi', 'fy'],
  ['备忘', 'beiwang', 'bw'],
  ['文件', 'wenjian', 'wj'],
  ['剪映', 'jianying', 'jy'],
  ['网易云音乐', 'wangyiyunyinyue', 'wyyyy'],
  ['腾讯会议', 'tengxunhuiyi', 'txhy'],
  ['百度网盘', 'baiduwangpan', 'bdwp'],
  ['支付宝', 'zhifubao', 'zfb'],
  ['淘宝', 'taobao', 'tb'],
  ['哔哩哔哩', 'bilibil', 'blbl'],
  ['小红书', 'xiaohongshu', 'xhs'],
  ['抖音', 'douyin', 'dy'],
  ['印象笔记', 'yinxiangbiji', 'yxbj'],
  ['语雀', 'yuque', 'yq'],
  ['蓝湖', 'lanhu', 'lh'],
  ['墨刀', 'modao', 'md'],
  ['搜狗', 'sougou', 'sg'],
  ['输入法', 'shurufa', 'srf'],
  ['笔记', 'biji', 'bj'],
  ['代码', 'daima', 'dm'],
  ['文档', 'wendang', 'wd'],
  ['表格', 'biaoge', 'bg'],
  ['演示', 'yanshi', 'ys'],
  ['会议', 'huiyi', 'hy'],
  ['聊天', 'liaotian', 'lt'],
  ['商店', 'shangdian', 'sd'],
  ['钱包', 'qianbao', 'qb'],
  ['家庭', 'jiating', 'jt'],
  ['时钟', 'shizhong', 'sz'],
  ['指南针', 'zhinanzhen', 'znz'],
  ['健康', 'jiankang', 'jk'],
  ['健身', 'jianshen', 'js'],
  ['电视', 'dianshi', 'ds'],
  ['电影', 'dianying', 'dy'],
  ['视频', 'shipin', 'sp'],
  ['音频', 'yinpin', 'yp'],
  ['相机', 'xiangji', 'xj'],
  ['录音', 'luyin', 'ly'],
  ['蓝牙', 'lanya', 'ly'],
  ['网络', 'wangluo', 'wl'],
  ['代理', 'daili', 'dl'],
  ['加速', 'jiasu', 'js'],
  ['清理', 'qingli', 'ql'],
  ['压缩', 'yasuo', 'ys'],
  ['解压', 'jieya', 'jy'],
  ['下载', 'xiazai', 'xz'],
  ['传输', 'chuanshu', 'cs'],
  ['同步', 'tongbu', 'tb'],
  ['备份', 'beifen', 'bf'],
  ['安全', 'anquan', 'aq'],
  ['隐私', 'yinsi', 'ys'],
];

describe('pinyinSearch', () => {
  it('matches case-insensitive English and Chinese substrings', () => {
    expect(matchesAppSearch('Terminal — zsh', 'term')).toBe(true);
    expect(matchesAppSearch('Terminal — zsh', 'TERM')).toBe(true);
    expect(matchesAppSearch('Terminal — zsh', 'zsh')).toBe(true);
    expect(matchesAppSearch('备忘录', '备忘')).toBe(true);
    expect(matchesAppSearch('系统设置', '设置')).toBe(true);
    expect(matchesAppSearch('Terminal — zsh', 'firefox')).toBe(false);
  });

  it('matches pinyin initials and full pinyin across all common macOS and Chinese apps', () => {
    for (const [label, fullPinyin, initials] of REQUIRED_APP_PHRASES) {
      expect(matchesAppSearch(label, fullPinyin), `${label} full=${fullPinyin}`).toBe(true);
      expect(matchesAppSearch(label, initials), `${label} initials=${initials}`).toBe(true);
      expect(matchesAppSearch(label, initials.toUpperCase()), `${label} upper`).toBe(true);
    }
    expect(matchesAppSearch('哔哩哔哩', 'bilibil')).toBe(true);
    expect(matchesAppSearch('哔哩哔哩', 'bilibili')).toBe(true);
  });

  it('matches mixed multi-token queries requiring every whitespace token to match', () => {
    expect(matchesAppSearch('终端 — zsh', 'zd zsh')).toBe(true);
    expect(matchesAppSearch('终端 — zsh', 'zhongduan zsh')).toBe(true);
    expect(matchesAppSearch('终端 — zsh', 'zsh zd')).toBe(true);
    expect(matchesAppSearch('终端 — zsh', 'zd bash')).toBe(false);
    expect(matchesAppSearch('企业微信 — 产品群', 'qywx chanpin')).toBe(false);
    expect(matchesAppSearch('企业微信 — 文件传输', 'qywx wjcs')).toBe(true);
  });

  it('supports mixed full-syllable, initial, and Chinese character queries', () => {
    expect(matchesAppSearch('企业微信', 'qiyewx')).toBe(true);
    expect(matchesAppSearch('企业微信', '企业wx')).toBe(true);
    expect(matchesAppSearch('备忘录', 'beiwl')).toBe(true);
    expect(matchesAppSearch('备忘录', 'bwlx')).toBe(false);
  });

  it('ranks matches in descending order: exact > prefix > substring > pinyin full > pinyin initial', () => {
    const exact = scoreAppSearch('备忘录', '备忘录');
    const prefix = scoreAppSearch('备忘录', '备忘');
    const substring = scoreAppSearch('备忘录', '忘录');
    const pinyinFullExact = scoreAppSearch('备忘录', 'beiwanglu');
    const pinyinFullPrefix = scoreAppSearch('备忘录', 'beiwang');
    const pinyinFullSub = scoreAppSearch('备忘录', 'wanglu');
    const pinyinInitialExact = scoreAppSearch('备忘录', 'bwl');
    const pinyinInitialPrefix = scoreAppSearch('备忘录', 'bw');
    const pinyinInitialSub = scoreAppSearch('备忘录', 'wl');
    const pinyinMixed = scoreAppSearch('备忘录', 'beiwl');
    const noMatch = scoreAppSearch('备忘录', 'xyz');

    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(substring);
    expect(substring).toBeGreaterThan(pinyinFullExact);
    expect(pinyinFullExact).toBeGreaterThan(pinyinFullPrefix);
    expect(pinyinFullPrefix).toBeGreaterThan(pinyinFullSub);
    expect(pinyinFullSub).toBeGreaterThan(pinyinInitialExact);
    expect(pinyinInitialExact).toBeGreaterThan(pinyinInitialPrefix);
    expect(pinyinInitialPrefix).toBeGreaterThan(pinyinInitialSub);
    expect(pinyinInitialSub).toBeGreaterThan(pinyinMixed);
    expect(pinyinMixed).toBeGreaterThan(0);
    expect(noMatch).toBe(0);
  });

  it('prefers closer English and Pinyin candidates when ranking multiple apps', () => {
    expect(scoreAppSearch('Terminal', 'term')).toBeGreaterThan(
      scoreAppSearch('My Terminal', 'term')
    );
    expect(scoreAppSearch('微信', 'wx')).toBeGreaterThan(scoreAppSearch('企业微信', 'wx'));
    expect(scoreAppSearch('设置', 'sz')).toBeGreaterThan(scoreAppSearch('系统设置', 'sz'));
    expect(scoreAppSearch('备忘录', 'beiwanglu')).toBeGreaterThan(
      scoreAppSearch('语音备忘录', 'beiwanglu')
    );
  });

  it('handles empty queries and empty text safely', () => {
    expect(matchesAppSearch('Finder', '')).toBe(true);
    expect(matchesAppSearch('Finder', '   ')).toBe(true);
    expect(scoreAppSearch('Finder', '')).toBeGreaterThan(0);
    expect(matchesAppSearch('', 'finder')).toBe(false);
    expect(scoreAppSearch('', 'finder')).toBe(0);
    expect(matchesAppSearch('', '')).toBe(true);
  });

  it('does not falsely match unrelated English text with pinyin heuristics', () => {
    expect(matchesAppSearch('Terminal — zsh', 'tz')).toBe(false);
    expect(matchesAppSearch('Visual Studio Code', 'vsc')).toBe(false);
  });
});
