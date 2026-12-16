import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listProjectSkills } from './menuSkills';
import { readSkillsRoot } from './skills';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-skills-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeSkill(root: string, dir: string, frontmatter: string | null, body = '正文') {
  const skillDir = path.join(root, dir);
  fs.mkdirSync(skillDir, { recursive: true });
  const content = frontmatter === null ? body : `---\n${frontmatter}\n---\n\n${body}`;
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content);
  return skillDir;
}

describe('readSkillsRoot', () => {
  it('从 frontmatter 读取名称与描述', () => {
    writeSkill(tmp, 'cloudflare', 'name: cloudflare\ndescription: Cloudflare 平台技能');
    const [skill] = readSkillsRoot(tmp, 'Claude Code');
    expect(skill.name).toBe('cloudflare');
    expect(skill.description).toBe('Cloudflare 平台技能');
    expect(skill.groupName).toBe('Claude Code');
    expect(skill.path).toBe(path.join(tmp, 'cloudflare'));
  });

  it('frontmatter 缺 name 时回退到目录名', () => {
    writeSkill(tmp, 'my-skill', 'description: 只有描述');
    expect(readSkillsRoot(tmp, 'x')[0].name).toBe('my-skill');
  });

  it('完全没有 frontmatter 也能读出目录名', () => {
    writeSkill(tmp, 'plain', null);
    const [skill] = readSkillsRoot(tmp, 'x');
    expect(skill.name).toBe('plain');
    expect(skill.description).toBe('');
  });

  it('frontmatter 是坏 YAML 时不抛错，回退目录名', () => {
    writeSkill(tmp, 'broken', 'name: [unclosed\n  bad: : :');
    const [skill] = readSkillsRoot(tmp, 'x');
    expect(skill.name).toBe('broken');
  });

  it('跳过没有 SKILL.md 的目录', () => {
    fs.mkdirSync(path.join(tmp, 'not-a-skill'));
    writeSkill(tmp, 'real', 'name: real');
    const skills = readSkillsRoot(tmp, 'x');
    expect(skills.map((s) => s.name)).toEqual(['real']);
  });

  it('跳过根目录下的散文件', () => {
    fs.writeFileSync(path.join(tmp, 'README.md'), '# 不是技能');
    expect(readSkillsRoot(tmp, 'x')).toEqual([]);
  });

  it('目录不存在时返回空数组', () => {
    expect(readSkillsRoot(path.join(tmp, 'nope'), 'x')).toEqual([]);
  });

  it('跟随指向技能目录的符号链接', () => {
    const real = writeSkill(
      path.join(tmp, 'origin'),
      'surge',
      'name: Surge\ndescription: surge-cli'
    );
    const root = path.join(tmp, 'skills');
    fs.mkdirSync(root);
    const linked = path.join(root, 'surge');
    fs.symlinkSync(real, linked);
    expect(readSkillsRoot(root, 'Claude Code')).toEqual([
      {
        name: 'Surge',
        description: 'surge-cli',
        path: linked,
        groupName: 'Claude Code',
      },
    ]);
  });

  it('跳过悬空符号链接和指向文件的符号链接', () => {
    const root = path.join(tmp, 'skills');
    fs.mkdirSync(root);
    fs.symlinkSync(path.join(tmp, 'missing'), path.join(root, 'dangling'));
    fs.writeFileSync(path.join(tmp, 'plain.txt'), 'not a skill');
    fs.symlinkSync(path.join(tmp, 'plain.txt'), path.join(root, 'filelink'));
    expect(readSkillsRoot(root, 'x')).toEqual([]);
  });

  const paths = (root: string) =>
    readSkillsRoot(root, 'x')
      .map((s) => s.path)
      .sort();

  it('发现合集里的技能 root/<collection>/<skill>', () => {
    writeSkill(tmp, 'mattpocock/tdd', 'name: tdd\ndescription: 测试驱动');
    expect(readSkillsRoot(tmp, 'Claude Code')).toEqual([
      {
        name: 'tdd',
        description: '测试驱动',
        path: path.join(tmp, 'mattpocock', 'tdd'),
        groupName: 'Claude Code',
      },
    ]);
  });

  it('一个根下多个合集与平铺技能各列一次', () => {
    writeSkill(tmp, 'alpha/one', 'name: one');
    writeSkill(tmp, 'alpha/two', 'name: two');
    writeSkill(tmp, 'beta/three', 'name: three');
    writeSkill(tmp, 'solo', 'name: solo');
    expect(paths(tmp)).toEqual(
      [
        path.join(tmp, 'alpha', 'one'),
        path.join(tmp, 'alpha', 'two'),
        path.join(tmp, 'beta', 'three'),
        path.join(tmp, 'solo'),
      ].sort()
    );
  });

  it('技能自己的子目录不算独立技能', () => {
    const skillDir = writeSkill(tmp, 'big', 'name: big');
    fs.mkdirSync(path.join(skillDir, 'agents'));
    fs.writeFileSync(path.join(skillDir, 'agents', 'openai.yaml'), 'model: x');
    fs.mkdirSync(path.join(skillDir, 'scripts'));
    fs.writeFileSync(path.join(skillDir, 'scripts', 'x.sh'), 'echo hi');
    writeSkill(skillDir, 'docs/inner', 'name: inner');
    expect(readSkillsRoot(tmp, 'x').map((s) => s.name)).toEqual(['big']);
  });

  it('同一技能经 symlink 可达两次时只列一次，路径按名字序取第一个到达的', () => {
    const real = writeSkill(tmp, 'collection/skill', 'name: skill');
    fs.symlinkSync(real, path.join(tmp, 'alias'));
    fs.mkdirSync(path.join(tmp, 'other'));
    fs.symlinkSync(real, path.join(tmp, 'other', 'link'));
    expect(paths(tmp)).toEqual([path.join(tmp, 'alias')]);
  });

  it('symlink 成环时能结束，技能按不经环的路径列出', () => {
    writeSkill(tmp, 'skill', 'name: skill');
    // a-loop 按名字排在 skill 前：没有环检测时技能会先经 a-loop/a-loop/... 到达
    fs.symlinkSync(tmp, path.join(tmp, 'a-loop'));
    fs.mkdirSync(path.join(tmp, 'ping'));
    fs.mkdirSync(path.join(tmp, 'pong'));
    fs.symlinkSync(path.join(tmp, 'pong'), path.join(tmp, 'ping', 'to-pong'));
    fs.symlinkSync(path.join(tmp, 'ping'), path.join(tmp, 'pong', 'to-ping'));
    expect(paths(tmp)).toEqual([path.join(tmp, 'skill')]);
  });

  it('与 pi 一致不限制下钻层数：第 5 层及更深的技能也能找到', () => {
    writeSkill(tmp, 'l1/l2/l3/deep4', 'name: deep4');
    writeSkill(tmp, 'm1/m2/m3/m4/deep5', 'name: deep5');
    writeSkill(tmp, 'n1/n2/n3/n4/n5/n6/deep7', 'name: deep7');
    expect(readSkillsRoot(tmp, 'x').map((s) => s.name)).toEqual(['deep4', 'deep5', 'deep7']);
  });

  it('与 pi 一致：根目录本身有 SKILL.md 时它就是唯一技能，不再下钻', () => {
    writeSkill(tmp, '', 'name: root-skill\ndescription: 根目录技能');
    writeSkill(tmp, 'child', 'name: child\ndescription: 子目录技能');
    expect(readSkillsRoot(tmp, 'Claude Code')).toEqual([
      {
        name: 'root-skill',
        description: '根目录技能',
        path: tmp,
        groupName: 'Claude Code',
      },
    ]);
  });

  it('两个目录的 SKILL.md 指向同一个真实文件时只列一次（pi 按 SKILL.md 真实路径去重）', () => {
    const real = writeSkill(tmp, 'collection/real', 'name: shared\ndescription: d');
    fs.mkdirSync(path.join(tmp, 'copy'));
    fs.symlinkSync(path.join(real, 'SKILL.md'), path.join(tmp, 'copy', 'SKILL.md'));
    expect(paths(tmp)).toEqual([path.join(tmp, 'collection', 'real')]);
  });

  it('与 pi 一致：跳过隐藏目录和 node_modules', () => {
    writeSkill(tmp, '.hidden', 'name: hidden');
    writeSkill(tmp, 'col/.cache/skill', 'name: cached');
    writeSkill(tmp, 'node_modules/pkg', 'name: pkg');
    writeSkill(tmp, 'visible', 'name: visible');
    expect(readSkillsRoot(tmp, 'x').map((s) => s.name)).toEqual(['visible']);
  });

  it.skipIf(process.getuid?.() === 0)('读不了的目录被跳过，不中断扫描', () => {
    writeSkill(tmp, 'locked/inner', 'name: inner');
    writeSkill(tmp, 'open', 'name: open');
    const locked = path.join(tmp, 'locked');
    fs.chmodSync(locked, 0o000);
    try {
      expect(readSkillsRoot(tmp, 'x').map((s) => s.name)).toEqual(['open']);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });
});

describe('listProjectSkills', () => {
  // 与 worker 同一套 pi 发现规则：agentDir 是 Enso 自己的 pi-agent 目录，HOME 决定 ~/.agents/skills
  const setup = () => {
    const cwd = path.join(tmp, 'proj');
    const home = path.join(tmp, 'home');
    const agentDir = path.join(tmp, 'pi-agent');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    vi.stubEnv('HOME', home);
    return { cwd, home, agentDir };
  };
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const names = async (cwd: string, options: Parameters<typeof listProjectSkills>[1]) =>
    (await listProjectSkills(cwd, options)).map((skill) => skill.name).sort();

  it('覆盖 worker 实际加载的根：项目 .agents/.pi、~/.agents 与 Enso 的 agentDir，不含 ~/.pi/agent', async () => {
    const { cwd, home, agentDir } = setup();
    writeSkill(path.join(cwd, '.agents', 'skills'), 'proj-a', 'name: proj-a\ndescription: p');
    writeSkill(path.join(cwd, '.pi', 'skills'), 'proj-b', 'name: proj-b\ndescription: p');
    writeSkill(path.join(home, '.agents', 'skills'), 'global-a', 'name: global-a\ndescription: g');
    writeSkill(path.join(agentDir, 'skills'), 'enso-a', 'name: enso-a\ndescription: e');
    writeSkill(path.join(home, '.pi', 'agent', 'skills'), 'ghost', 'name: ghost\ndescription: x');
    expect(await names(cwd, { agentDir })).toEqual(['enso-a', 'global-a', 'proj-a', 'proj-b']);
  });

  it('缺 description 的 skill 与 worker 一样不列出', async () => {
    const { cwd, agentDir } = setup();
    writeSkill(path.join(cwd, '.agents', 'skills'), 'no-desc', 'name: no-desc');
    expect(await names(cwd, { agentDir })).toEqual([]);
  });

  it('列出 pi settings 里 skills 条目指向的目录', async () => {
    const { cwd, agentDir } = setup();
    const extra = path.join(tmp, 'extra-skills');
    writeSkill(extra, 'from-settings', 'name: from-settings\ndescription: s');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ skills: [extra] }));
    expect(await names(cwd, { agentDir })).toEqual(['from-settings']);
  });

  it('同名 skill 项目优先,全局根不重复上报', async () => {
    const { cwd, home, agentDir } = setup();
    writeSkill(path.join(cwd, '.agents', 'skills'), 'dup', 'name: dup\ndescription: project');
    writeSkill(path.join(home, '.agents', 'skills'), 'dup', 'name: dup\ndescription: global');
    expect(await listProjectSkills(cwd, { agentDir })).toEqual([
      { name: 'dup', description: 'project' },
    ]);
  });
});

describe('listProjectSkills · harness 根', () => {
  const setup = () => {
    const cwd = path.join(tmp, 'proj');
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    vi.stubEnv('HOME', home);
    return { cwd, agentDir: path.join(tmp, 'pi-agent') };
  };
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('includeHarness 时追加项目内 .claude/.codex/.cursor 的 skills；缺省不含', async () => {
    const { cwd, agentDir } = setup();
    writeSkill(path.join(cwd, '.claude', 'skills'), 'cc-only', 'name: cc-only\ndescription: c');
    writeSkill(path.join(cwd, '.cursor', 'skills'), 'cur-only', 'name: cur-only\ndescription: u');
    expect(await listProjectSkills(cwd, { agentDir })).toEqual([]);
    const names = (await listProjectSkills(cwd, { agentDir, includeHarness: true }))
      .map((s) => s.name)
      .sort();
    expect(names).toEqual(['cc-only', 'cur-only']);
  });

  it('harness 根里的同名 skill 不覆盖 .agents/skills 的', async () => {
    const { cwd, agentDir } = setup();
    writeSkill(path.join(cwd, '.agents', 'skills'), 'dup', 'name: dup\ndescription: agents');
    writeSkill(path.join(cwd, '.claude', 'skills'), 'dup', 'name: dup\ndescription: claude');
    expect(await listProjectSkills(cwd, { agentDir, includeHarness: true })).toEqual([
      { name: 'dup', description: 'agents' },
    ]);
  });
});
