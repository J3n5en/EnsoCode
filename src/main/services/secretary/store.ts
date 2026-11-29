import { createHash } from 'node:crypto';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  initialGenerationState,
  parseGenerationState,
  type SecretaryGenerationState,
} from '../../../shared/secretary/generation';
import {
  parseDispatchFile,
  parseProfile,
  parseSchedules,
  parseTodos,
} from '../../../shared/secretary/parse';
import type {
  SecretaryDispatchFile,
  SecretaryProfile,
  SecretarySchedule,
  SecretaryTodo,
} from '../../../shared/types/secretary';
import { readJson, writeAtomic, writeJsonAtomic } from '../bots/files';
import { prepareSecretaryAvatarWrite, readableSecretaryAvatar } from './avatarFile';

/** 头像字节的短指纹：同一张图同一个值，换图必变，用作 URL 的缓存失效参数 */
export function imageHash(bytes: Uint8Array): string {
  return createHash('sha1').update(bytes).digest('hex').slice(0, 8);
}

function readAvatarBytes(file: string): Uint8Array | null {
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
}

/**
 * dispatch.json 动辄近 1MB，秘书每个流式事件要读好几次：按文件签名复用解析结果。
 * outbox / inflight 独立落盘到轻量热文件 outbox.json：高频状态流转时若冷主体未变，
 * 直接跳过重写近 1MB 的 dispatch.json，仅原子写几 KB 的热文件。
 */
const dispatchCache = new Map<
  string,
  { sig: string; bodyJson: string; hotJson: string; file: SecretaryDispatchFile }
>();

function fileSignature(path: string): string | null {
  try {
    const stat = statSync(path);
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

interface OutboxHotFile {
  version: 1;
  outbox: SecretaryDispatchFile['outbox'];
  inflight?: SecretaryDispatchFile['inflight'];
}

function splitDispatch(parsed: SecretaryDispatchFile): {
  body: SecretaryDispatchFile;
  hot: OutboxHotFile;
} {
  const { outbox, inflight, ...rest } = parsed;
  const body: SecretaryDispatchFile = { ...rest, outbox: [] };
  const hot: OutboxHotFile = {
    version: 1,
    outbox,
    ...(inflight ? { inflight } : {}),
  };
  return { body, hot };
}

/** userData/secretary/{profile.json, persona.md, avatar.png, dispatch.json, todos.json, schedules.json} */
export class SecretaryStore {
  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now
  ) {}

  profile(): SecretaryProfile | null {
    return parseProfile(readJson(this.file('profile.json')));
  }

  saveProfile(profile: SecretaryProfile): SecretaryProfile {
    const parsed = parseProfile(profile);
    if (!parsed) throw new Error('Invalid secretary profile');
    writeJsonAtomic(this.file('profile.json'), parsed);
    return parsed;
  }

  readPersona(): string {
    try {
      return readFileSync(this.file('persona.md'), 'utf8');
    } catch {
      return '';
    }
  }

  writePersona(persona: string): void {
    writeAtomic(this.file('persona.md'), persona);
  }

  /** 重来：档案、人设与头像一起清掉；会话、待办与私有记忆由调用方决定 */
  clearProfile(): void {
    for (const name of ['profile.json', 'persona.md', 'avatar.png']) {
      rmSync(this.file(name), { force: true });
    }
  }

  /** 只在档案标记有图时返回 avatar.png 路径 */
  avatarPath(): string | null {
    if (!this.profile()?.avatar.imageVersion) return null;
    return readableSecretaryAvatar(this.dir);
  }

  /** 写入 / 删除头像图片（字节已由调用方校验）；没有档案时不接受 */
  setAvatar(image: Uint8Array | null): SecretaryProfile | null {
    const current = this.profile();
    if (!current) return null;
    const file = prepareSecretaryAvatarWrite(this.dir);
    if (!file) return null;
    const previous = readAvatarBytes(file);
    if (image) writeAtomic(file, image);
    else rmSync(file, { force: true });
    const avatar = image
      ? {
          color: current.avatar.color,
          imageVersion: (current.avatar.imageVersion ?? 0) + 1,
          imageHash: imageHash(image),
        }
      : { color: current.avatar.color };
    try {
      return this.saveProfile({
        ...current,
        avatar,
        updatedAt: this.now(),
      });
    } catch (error) {
      // 档案没落盘就回滚图片：字节换了、版本没换时 URL 不变，界面会一直显示旧图
      if (previous) writeAtomic(file, previous);
      else rmSync(file, { force: true });
      throw error;
    }
  }

  dispatch(): SecretaryDispatchFile {
    return structuredClone(this.dispatchView());
  }

  /** 只读视图，与缓存共用同一个对象：调用方不得修改，要改用 dispatch() */
  dispatchView(): Readonly<SecretaryDispatchFile> {
    const mainPath = this.file('dispatch.json');
    const hotPath = this.file('outbox.json');
    const mainSig = fileSignature(mainPath);
    const hotSig = fileSignature(hotPath);
    const sig = mainSig || hotSig ? `${mainSig ?? ''}|${hotSig ?? ''}` : null;
    const hit = dispatchCache.get(mainPath);
    if (sig && hit?.sig === sig) return hit.file;

    const rawMain = readJson(mainPath);
    const rawHot = hotSig ? readJson(hotPath) : null;
    const mergedRaw =
      rawHot && typeof rawHot === 'object' && !Array.isArray(rawHot)
        ? {
            ...(rawMain && typeof rawMain === 'object' && !Array.isArray(rawMain) ? rawMain : {}),
            outbox: (rawHot as Record<string, unknown>).outbox ?? [],
            inflight: (rawHot as Record<string, unknown>).inflight,
          }
        : rawMain;
    const file = parseDispatchFile(mergedRaw);
    if (sig) {
      const { body, hot } = splitDispatch(file);
      dispatchCache.set(mainPath, {
        sig,
        bodyJson: JSON.stringify(body),
        hotJson: JSON.stringify(hot),
        file,
      });
    } else {
      dispatchCache.delete(mainPath);
    }
    return file;
  }

  saveDispatch(file: SecretaryDispatchFile): SecretaryDispatchFile {
    const parsed = parseDispatchFile(file);
    const mainPath = this.file('dispatch.json');
    const hotPath = this.file('outbox.json');
    const { body, hot } = splitDispatch(parsed);
    const bodyJson = JSON.stringify(body);
    const hotJson = JSON.stringify(hot);
    const cached = dispatchCache.get(mainPath);
    const currentMainSig = fileSignature(mainPath);
    const currentHotSig = fileSignature(hotPath);
    const currentSig =
      currentMainSig || currentHotSig ? `${currentMainSig ?? ''}|${currentHotSig ?? ''}` : null;
    const cacheFresh = Boolean(currentSig && cached?.sig === currentSig);

    if (!cacheFresh || !currentMainSig || cached?.bodyJson !== bodyJson) {
      writeJsonAtomic(mainPath, body);
    }
    if (!cacheFresh || !currentHotSig || cached?.hotJson !== hotJson) {
      writeJsonAtomic(hotPath, hot);
    }
    const nextMainSig = fileSignature(mainPath);
    const nextHotSig = fileSignature(hotPath);
    const nextSig = nextMainSig || nextHotSig ? `${nextMainSig ?? ''}|${nextHotSig ?? ''}` : null;
    // 按 JSON 往返存：与重新读盘得到的完全一致（undefined 字段一并去掉）
    if (nextSig) {
      dispatchCache.set(mainPath, {
        sig: nextSig,
        bodyJson,
        hotJson,
        file: JSON.parse(JSON.stringify(parsed)),
      });
    } else {
      dispatchCache.delete(mainPath);
    }
    return parsed;
  }

  todos(): SecretaryTodo[] {
    return parseTodos(readJson(this.file('todos.json')));
  }

  generationState(): SecretaryGenerationState {
    const raw = readJson(this.file('generation.json'));
    return raw ? parseGenerationState(raw) : initialGenerationState();
  }

  saveGenerationState(state: SecretaryGenerationState): SecretaryGenerationState {
    const parsed = parseGenerationState(state);
    writeJsonAtomic(this.file('generation.json'), parsed);
    return parsed;
  }

  saveTodos(todos: SecretaryTodo[]): SecretaryTodo[] {
    const parsed = parseTodos(todos);
    writeJsonAtomic(this.file('todos.json'), parsed);
    return parsed;
  }

  schedules(): SecretarySchedule[] {
    return parseSchedules(readJson(this.file('schedules.json')));
  }

  saveSchedules(schedules: SecretarySchedule[]): SecretarySchedule[] {
    const parsed = parseSchedules(schedules);
    writeJsonAtomic(this.file('schedules.json'), parsed);
    return parsed;
  }

  private file(name: string): string {
    return join(this.dir, name);
  }
}
