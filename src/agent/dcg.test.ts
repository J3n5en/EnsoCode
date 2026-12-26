import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type CommandGuard,
  createDcgGuard,
  DCG_INVALID_VERDICT_RULE_ID,
  dcgDialect,
  deletesTempRoot,
  isBlockingGuardHit,
  isTempSubpathExemptibleHit,
  mcpCommandDialect,
  parseDcgVerdict,
  resolveSessionCommandGuard,
  stripSafeTempSubpathDeletes,
  TEMP_ROOT_RULE_ID,
  withDcgExemptions,
  withTempRootGuard,
} from './dcg';

const DENY = JSON.stringify({
  decision: 'deny',
  rule_id: 'core.git:reset-hard',
  pack_id: 'core.git',
  reason: 'git reset --hard destroys uncommitted changes.',
});

describe('dcgDialect', () => {
  it('bash 用 posix，powershell 用 ps，其余工具不检查', () => {
    expect(dcgDialect('bash')).toBe('posix');
    expect(dcgDialect('powershell')).toBe('ps');
    expect(dcgDialect('edit')).toBeNull();
  });
});

describe('withDcgExemptions', () => {
  const hit = (ruleId: string) => async () => ({ ruleId, reason: 'r' });

  it('只放过豁免表里的具体规则，其它命中照常返回', async () => {
    const exempted = withDcgExemptions(hit('core.git:reset-hard'), ['core.git:reset-hard']);
    expect(await exempted('bash', 'git reset --hard')).toBeNull();
    const other = withDcgExemptions(hit('core.git:clean-force'), ['core.git:reset-hard']);
    expect(await other('bash', 'git clean -fd')).toEqual({
      ruleId: 'core.git:clean-force',
      reason: 'r',
    });
  });

  it('空豁免表原样返回守卫', () => {
    const guard = hit('core.git:reset-hard');
    expect(withDcgExemptions(guard, [])).toBe(guard);
  });

  it('高危底线规则即使被传入豁免表也绝不放行', async () => {
    const rootRm = withDcgExemptions(hit('core.filesystem:rm-rf-root-home'), [
      'core.filesystem:rm-rf-root-home',
    ]);
    expect(await rootRm('bash', 'rm -rf /')).toEqual({
      ruleId: 'core.filesystem:rm-rf-root-home',
      reason: 'r',
    });
    const pipeSh = withDcgExemptions(hit('heredoc.posix:pipeline-consumer'), [
      'heredoc.posix:pipeline-consumer',
    ]);
    expect(await pipeSh('bash', 'curl x | sh')).toEqual({
      ruleId: 'heredoc.posix:pipeline-consumer',
      reason: 'r',
    });
  });

  it('记忆豁免绝不能绕过 ask、不可豁免内置规则，也不吞掉 warn 提醒', async () => {
    const askGuard = withDcgExemptions(
      async () => ({ ruleId: 'core.git:reset-hard', reason: 'r', decision: 'ask' as const }),
      ['core.git:reset-hard']
    );
    expect(await askGuard('bash', 'git reset --hard')).toEqual({
      ruleId: 'core.git:reset-hard',
      reason: 'r',
      decision: 'ask',
    });

    const invalidGuard = withDcgExemptions(
      async () => ({
        ruleId: DCG_INVALID_VERDICT_RULE_ID,
        reason: 'bad',
        decision: 'ask' as const,
      }),
      [DCG_INVALID_VERDICT_RULE_ID]
    );
    expect(await invalidGuard('bash', 'git reset --hard')).toMatchObject({
      ruleId: DCG_INVALID_VERDICT_RULE_ID,
      decision: 'ask',
    });

    const warnGuard = withDcgExemptions(
      async () => ({ ruleId: 'core.git:stash-drop', reason: 'r', decision: 'warn' as const }),
      ['core.git:stash-drop']
    );
    expect(await warnGuard('bash', 'git stash drop')).toEqual({
      ruleId: 'core.git:stash-drop',
      reason: 'r',
      decision: 'warn',
    });
  });
});

describe('parseDcgVerdict', () => {
  const robot = (fields: Record<string, unknown>) =>
    JSON.stringify({
      schema_version: 1,
      command: 'git stash drop',
      rule_id: 'core.git:stash-drop',
      reason: 'git stash drop deletes a single stash.',
      ...fields,
    });

  it('decision=deny 返回规则、原因与 deny 档', () => {
    expect(parseDcgVerdict(1, DENY)).toEqual({
      ruleId: 'core.git:reset-hard',
      reason: 'git reset --hard destroys uncommitted changes.',
      decision: 'deny',
    });
  });

  it('decision=warn 且退出码 0 也返回 warn 档命中', () => {
    expect(parseDcgVerdict(0, robot({ decision: 'warn', severity: 'medium' }))).toEqual({
      ruleId: 'core.git:stash-drop',
      reason: 'git stash drop deletes a single stash.',
      decision: 'warn',
      severity: 'medium',
    });
  });

  it('decision=ask（策略为 ask）返回 ask 档命中', () => {
    expect(parseDcgVerdict(1, robot({ decision: 'ask', severity: 'critical' }))).toMatchObject({
      ruleId: 'core.git:stash-drop',
      decision: 'ask',
      severity: 'critical',
    });
  });

  it('带出 explanation 与 matched_span 对应的命令片段（按 UTF-8 字节偏移）', () => {
    const hit = parseDcgVerdict(
      1,
      robot({
        decision: 'deny',
        severity: 'high',
        command: 'echo 中 && git stash drop',
        explanation: 'stash entries become unreferenced',
        matched_span: [12, 26],
      })
    );
    expect(hit).toMatchObject({
      severity: 'high',
      explanation: 'stash entries become unreferenced',
      matched: 'git stash drop',
    });
  });

  it('未知 severity、坏 matched_span 不带出，但不影响命中', () => {
    const hit = parseDcgVerdict(
      1,
      robot({ decision: 'deny', severity: 'huge', matched_span: [9, 2] })
    );
    expect(hit).toEqual({
      ruleId: 'core.git:stash-drop',
      reason: 'git stash drop deletes a single stash.',
      decision: 'deny',
    });
  });

  it('仅 exitCode=0 且 decision=allow，或被杀（无退出码）返回 null', () => {
    expect(parseDcgVerdict(0, JSON.stringify({ decision: 'allow' }))).toBeNull();
    expect(parseDcgVerdict(0, robot({ decision: 'allow' }))).toBeNull();
    expect(parseDcgVerdict(null, DENY)).toBeNull();
  });

  it('未知或格式错的 decision、坏 JSON、缺字段或非零退出码一律按拦截/确认处理，绝不默认放行', () => {
    for (const [code, stdout] of [
      [0, robot({ decision: 'block' })],
      [1, robot({ decision: 'confirm' })],
      [0, robot({ decision: 123 })],
      [0, robot({ decision: '' })],
      [1, robot({})],
      [0, 'not json'],
      [1, 'not json'],
      [0, 'null'],
      [0, '[]'],
      [1, ''],
      [1, JSON.stringify({ decision: 'allow' })],
      [2, robot({ decision: 'allow' })],
      [0, robot({ decision: 'warn', reason: '' })],
      [0, JSON.stringify({ decision: 'warn' })],
    ] as const) {
      const hit = parseDcgVerdict(code, stdout);
      expect(hit, `${code}:${stdout}`).not.toBeNull();
      expect(isBlockingGuardHit(hit!), `${code}:${stdout}`).toBe(true);
      expect(hit!.decision, `${code}:${stdout}`).toBe('ask');
    }

    const incompleteDeny = parseDcgVerdict(1, JSON.stringify({ decision: 'deny' }));
    expect(incompleteDeny).toMatchObject({
      ruleId: DCG_INVALID_VERDICT_RULE_ID,
      decision: 'deny',
    });
    const incompleteAsk = parseDcgVerdict(1, JSON.stringify({ decision: 'ask', rule_id: 'r.a:b' }));
    expect(incompleteAsk).toMatchObject({
      ruleId: 'r.a:b',
      decision: 'ask',
    });
    expect(incompleteAsk?.reason).toBeTruthy();
  });
});

/** 派出会话部署完清理临时文件时被 temp-root-delete 误拦的原始命令（会话 10cb0eab） */
const DEPLOY_CLEANUP_COMMANDS = [
  String.raw`sleep 15; ssh -o BatchMode=yes ali 'pm2 jlist | python3 -c "import json,sys; [print(p[\"name\"],p[\"pm2_env\"][\"status\"],p[\"pm2_env\"][\"restart_time\"]) for p in json.load(sys.stdin) if p[\"name\"]==\"enso-relay\"]"; curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8787/healthz; rm -rf /tmp/enso-relay-upload-59dc0c2; ls -d /tmp/enso-relay-upload* 2>/dev/null; ls /opt/enso-relay | grep -c "\.new$"'; rm -rf /tmp/ali-deploy /tmp/ali-deploy-build.log; git checkout -- packages/relay-go/frontend && git clean -fdq packages/relay-go/frontend -e desk-bundle; rm -rf packages/relay-go/frontend/desk-bundle; git status --short; git rev-parse HEAD`,
  String.raw`sleep 15; ssh -o BatchMode=yes ali 'pm2 jlist | python3 -c "import json,sys; [print(p[\"name\"],p[\"pm2_env\"][\"status\"],p[\"pm2_env\"][\"restart_time\"]) for p in json.load(sys.stdin) if p[\"name\"]==\"enso-relay\"]"; curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8787/healthz; cd /tmp/enso-relay-upload-59dc0c2 && rm -f part-* enso-relay-linux-amd64 check.sh && cd / && rmdir /tmp/enso-relay-upload-59dc0c2; ls -d /tmp/enso-relay-upload* 2>/dev/null; echo remaining-new=$(ls /opt/enso-relay | grep -c "\.new$")'`,
  String.raw`ssh -o BatchMode=yes ali 'pm2 jlist | python3 -c "import json,sys; [print(p[\"name\"],p[\"pm2_env\"][\"status\"],p[\"pm2_env\"][\"restart_time\"]) for p in json.load(sys.stdin) if p[\"name\"]==\"enso-relay\"]"; curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8787/healthz; cd /tmp/enso-relay-upload-59dc0c2 && rm -f part-* enso-relay-linux-amd64 check.sh && cd .. && rmdir enso-relay-upload-59dc0c2; ls -d /tmp/enso-relay-upload* 2>/dev/null; echo remaining-new=$(ls /opt/enso-relay | grep -c "\.new$")'`,
];

describe('deletesTempRoot', () => {
  it('删除系统 Temp 根或根下通配视为命中', () => {
    for (const command of [
      'Remove-Item $env:TEMP\\* -Recurse -Force',
      'Remove-Item -Recurse -Force "$env:TEMP\\*"',
      'Remove-Item $env:TMP -Recurse',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: PowerShell 的 ${env:TEMP} 写法
      'Remove-Item "${env:TEMP}/*.*" -Force',
      'rm -r -fo $env:TEMP/*',
      'Get-ChildItem $env:TEMP | Remove-Item -Recurse -Force',
      'Get-ChildItem -Path $env:TEMP -Recurse | ForEach-Object { Remove-Item $_.FullName }',
      'cmd /c del /s /q %TEMP%\\*',
      'cmd /c rd /s /q "%LOCALAPPDATA%\\Temp"',
      'Remove-Item "$env:LOCALAPPDATA\\Temp\\*" -Recurse',
      "Remove-Item 'C:\\Users\\alice\\AppData\\Local\\Temp\\*' -Recurse -Force",
      'Remove-Item ([System.IO.Path]::GetTempPath() + "*") -Recurse',
      'Remove-Item (Join-Path $env:TEMP "*") -Recurse',
      'Remove-Item ~\\AppData\\Local\\Temp\\* -Recurse',
      'Clear-RecycleBin; ri $env:temp\\* -r',
      // 根下按通配删一批：会连带删掉别的程序的同类文件
      'Remove-Item $env:TEMP\\*.tmp -Force',
      'Remove-Item "$env:TEMP\\tmp*" -Recurse',
      'cmd /c "del /q %TEMP%\\*"',
      // macOS / Linux 的 Temp 根同样只读不删
      'rm -rf /tmp/*',
      'rm -rf /tmp',
      'rm -rf /private/tmp/*',
      'rm -rf /var/tmp/*',
      'rm -rf $TMPDIR/*',
      // 过短、点/横线开头、泛用临时前缀、变量混入或混合宽通配仍拦截
      'rm -f /tmp/a*',
      'rm -f /tmp/ab*',
      'rm -f /tmp/ab-*',
      'rm -f /tmp/.*',
      'rm -f /tmp/.env*',
      'rm -f /tmp/-*',
      'rm -f /tmp/tmp-*',
      'rm -f /tmp/temp_*',
      'rm -f /tmp/TEMP_*.log',
      'rm -f /tmp/com.*',
      'rm -f /tmp/emily_*.cjs /tmp/*.tmp',
      'rm -f /tmp/emily_{a,../b}',
      'rm -f /tmp/emily_$X*',
      'rm -rf /tmp/*.tmp/sub',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell 的 ${TMPDIR} 写法
      'rm -rf "${TMPDIR}"*',
      // 切进 Temp 根再删当前目录 / 宽通配
      'cd /tmp && rm -rf *',
      'cd /tmp && rm -f *.tmp',
      'cd /tmp && rm -f tmp*',
      'cd /tmp && rm -f ab*',
      'cd "$TMPDIR"; rm -rf .',
      'Set-Location $env:TEMP; Remove-Item * -Recurse',
      // 路径穿越回 Temp 根、find 删除 Temp 根、shell heredoc 删 Temp 根
      'rm -rf /tmp/foo/..',
      'rm -rf /tmp/foo/../*',
      'find /tmp -maxdepth 1 -delete',
      'find "$TMPDIR" -exec rm -rf {} +',
      "sh <<'EOF'\nrm -rf /tmp/*\nEOF",
      '(cd /tmp && rm -rf *)',
      '/bin/sh <<EOF\nrm -rf /tmp/*\nEOF',
      'echo "<<EOF"\nrm -rf /tmp/*\nEOF',
      'cd /tmp && rm -rf $(ls)',
      'cd "$TMPDIR" && rm -rf "$PWD"/*',
      'cd /tmp && rm -rf ~+/*',
      'cd /tmp && find -delete',
      'rm -rf /tmp/{,}',
      'rm -rf /private/tmp/',
      'rm -rf "$TMPDIR"',
      // 根下一层完全由变量展开决定：变量为空即退化成删 Temp 根
      'rm -rf /tmp/$X',
      'rm -rf "$TMPDIR/$name"',
      // 子 shell 脚本里切进 Temp 根再删
      'bash -c "cd /tmp && rm -rf *"',
      // 远端按 POSIX 语义判：远端的 /tmp 同样是共享 Temp 根
      "ssh ali 'rm -rf /tmp/*'",
      "ssh -o BatchMode=yes -p 22 ali 'cd /tmp && rm -rf *'",
      'ssh ali rm -rf /tmp',
      'cd /tmp && bash -c "rm -rf *"',
      `sh -c 'rm -rf "$1"' _ /tmp`,
    ]) {
      expect(deletesTempRoot(command), command).toBe(true);
    }
  });

  it('路径段经花括号或点通配展开成 ..、或夹 . 段/空引号时仍按回到 Temp 根拦截', () => {
    for (const command of [
      // 明确前缀通配后接能展开成 .. 的段：bash 3.2 下 abcd*/{..,}/* 即 Temp 根全部内容
      'cd /tmp && rm -rf abcd*/{..,}/*',
      'cd /tmp && rm -rf abcd{x,y}/{..,}/*',
      'cd /tmp && rm -rf abcd*/.?/*',
      'rm -rf /tmp/abcd*/{..,}/*',
      'rm -rf /tmp/abcd*/.[.]/*',
      'rm -rf /tmp/x/{..,}/*',
      'cd /tmp && rm -rf x/{..,}/*',
      // . 段不改变层级
      'rm -rf /tmp/./*',
      'rm -rf /tmp//./*',
      'rm -rf /tmp/./.',
      'cd /tmp && rm -rf ././*',
      // 空引号拆开的路径段
      'rm -rf /tmp/abc""/../*',
      "rm -rf /tmp/''/*",
    ]) {
      expect(deletesTempRoot(command), command).toBe(true);
    }
    for (const command of [
      'rm -rf /tmp/abcd/.[!.]*',
      'rm -rf /tmp/abcd/..?*',
      'rm -rf /tmp/./emily_*.cjs',
      'cd /tmp && rm -rf ./emily_{a,b}/cache',
    ]) {
      expect(deletesTempRoot(command), command).toBe(false);
    }
  });

  it('会话子目录内删除、只读访问与无关命令放行', () => {
    for (const command of [
      'Remove-Item $env:TEMP\\enso\\abc -Recurse -Force',
      'Remove-Item "C:\\Users\\alice\\AppData\\Local\\Temp\\enso\\abc\\run.ps1"',
      'rm -r -fo "$env:TEMP/enso/abc/*"',
      'Get-ChildItem $env:TEMP',
      'New-Item -ItemType Directory $env:TEMP\\enso\\x',
      'Set-Content $env:TEMP\\enso\\x\\a.txt hi',
      'Remove-Item .\\build -Recurse',
      'rm -rf /tmp/x',
      'rm -rf "$TMPDIR/enso-x"',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell 的 ${TMPDIR} 具体子目录写法
      'rm -rf "${TMPDIR}/sub/dir"',
      'rm -rf ./tmp/*',
      'rm -rf build/tmp/*',
      'ls /tmp',
      'Write-Output "remove temp files"',
      // 跨语句无关引用：前句删具体子目录、后句切到 /tmp 运行脚本（真实误伤场景）
      'rm -rf /tmp/ohg-old && mkdir -p /tmp/ohg-old/dist\ncd /tmp && node probe-old.mjs',
      'rm -rf ./build && ls /tmp',
      // 切到 /tmp 后只删明确的具体子目录（无通配、非 . / ..）
      'cd /tmp && rm -rf ohg-old',
      // 非 shell 的 heredoc 正文或注释里出现 rm 和 /tmp 不误判
      "python3 - <<'PY'\n# rm something\np = '/tmp/'\nPY",
      "cat <<'EOF' > /tmp/verify.mjs\n// rm old files\nconst dir = '/tmp';\nEOF",
      // 注释里的 rm 不算删除动词
      '# rm old files\nls /tmp',
      // find 只作用于具体子目录
      'find /tmp/my-run -delete',
      // 只删明确子路径；同一段远端/子 shell 脚本里别的命令带根下通配不算删根
      ...DEPLOY_CLEANUP_COMMANDS,
      'rm -rf /tmp/ali-deploy /tmp/ali-deploy-build.log',
      "ssh ali 'rm -rf /tmp/enso-relay-upload-59dc0c2'",
      "bash -c 'rm -rf /tmp/a; ls -d /tmp/a*'",
      // 远端命令不继承本机 cwd
      'cd /tmp && ssh ali "rm -rf old-build"',
      // 带明确字面前缀的根下通配放行
      'rm -f /tmp/emily_*.cjs',
      'rm -rf /private/tmp/enso-*',
      'rm -rf /tmp/enso-relay-upload*',
      'rm -f /tmp/emily_{verify,apply}.cjs',
      'rm -f /tmp/tmp_emily_*.cjs',
      'rm -rf /tmp/emily_*/cache',
      'cd /tmp && rm -f emily_*.cjs',
      'cd /tmp && rm -f ./emily_*.cjs',
      'Remove-Item $env:TEMP\\emily_*.cjs -Force',
      "ssh ali 'rm -f /tmp/emily_*.cjs'",
    ]) {
      expect(deletesTempRoot(command), command).toBe(false);
    }
  });

  it('本机 Temp 根的绝对路径只对本机命令生效，不套用到 ssh 远端命令', () => {
    const tmpDir = '/var/folders/ab/cd/T';
    expect(deletesTempRoot(`rm -rf ${tmpDir}`, { tmpDir })).toBe(true);
    expect(deletesTempRoot(`ssh ali 'rm -rf ${tmpDir}'`, { tmpDir })).toBe(false);
  });

  /* biome-ignore-start lint/suspicious/noTemplateCurlyInString: shell 参数展开写法 */
  it('参数展开带默认值或修饰的 Temp 根按 Temp 根判', () => {
    for (const command of [
      'rm -rf ${TMPDIR:-/tmp}/*',
      'rm -rf "${TMPDIR:-/tmp}"/*',
      'rm -rf ${TMPDIR:-/tmp}',
      'rm -rf ${TMPDIR%/}/*',
      'rm -rf ${TMP_ROOT:-/tmp}/*',
      'rm -rf "${D:=/var/tmp/}"*',
      'cd ${TMPDIR:-/tmp} && rm -rf *',
      'cd ${TMPDIR} && rm -rf *',
      '(cd ${TMPDIR:-/tmp} && rm -rf *)',
    ]) {
      expect(deletesTempRoot(command), command).toBe(true);
    }
    for (const command of [
      'rm -f ${TMPDIR:-/tmp}/emily_*.cjs',
      'rm -rf "${TMPDIR:-/tmp}/enso-x"',
      'rm -rf ${OUT:-./tmp}/*',
      'rm -rf ${OUT:-build/tmp}/*',
    ]) {
      expect(deletesTempRoot(command), command).toBe(false);
    }
  });
  /* biome-ignore-end lint/suspicious/noTemplateCurlyInString: shell 参数展开写法 */

  it('extglob 模式视为宽通配，点开头的 extglob 段可能展开成 ..', () => {
    for (const command of [
      'shopt -s extglob; rm -rf /tmp/!(x)',
      'rm -rf /tmp/@(a|b)',
      'rm -rf /tmp/+(x)',
      'rm -rf "/tmp/"!(keep)',
      'rm -f /tmp/emily_@(a|b).cjs',
      'rm -rf /tmp/x/.@(.)/*',
      'rm -rf /tmp/x/.!(x)/*',
      'cd /tmp && rm -rf !(keep)',
    ]) {
      expect(deletesTempRoot(command), command).toBe(true);
    }
    for (const command of ['rm -rf /tmp/emily/!(keep)', 'rm -rf ./tmp/!(keep)']) {
      expect(deletesTempRoot(command), command).toBe(false);
    }
  });

  it('在 Temp 根里用管道 / xargs 喂删除目标视为删根', () => {
    for (const command of [
      'cd /tmp && ls | xargs rm',
      'cd /tmp && ls | xargs rm -rf',
      'cd /tmp; ls -A | xargs -0 rm -f',
      'Set-Location $env:TEMP; Get-ChildItem | Remove-Item -Recurse',
    ]) {
      expect(deletesTempRoot(command), command).toBe(true);
    }
    for (const command of [
      'ls | xargs rm',
      'cd ./tmp && ls | xargs rm',
      'cd /tmp/my-run && ls | xargs rm',
      'cd /tmp && ls | grep emily',
    ]) {
      expect(deletesTempRoot(command), command).toBe(false);
    }
  });

  it('cd 目标按 . / .. 规范化后再判是否落在 Temp 根', () => {
    for (const command of [
      'cd /tmp/./ && rm -rf *',
      'cd /tmp/x/.. && rm -rf *',
      'cd /tmp/x/../ && rm -rf .',
      'cd "$TMPDIR/x/.." && rm -rf *',
      'pushd /tmp/./ && rm -rf *',
      'cd /tmp/x && cd .. && rm -rf *',
      'cd /tmp/x && rm -rf ../*',
      'cd /tmp/$X && rm -rf *',
      'cd /tmp/.. && rm -rf *',
    ]) {
      expect(deletesTempRoot(command), command).toBe(true);
    }
    for (const command of [
      'cd /tmp/x && rm -rf *',
      'cd /tmp/x/y/.. && rm -rf *',
      'cd /tmp && cd my-run && rm -rf *',
      'cd /tmp/x && rm -rf ./build',
      'cd ./tmp/.. && rm -rf *',
      'cd /tmp.bak && rm -rf *',
    ]) {
      expect(deletesTempRoot(command), command).toBe(false);
    }
  });

  it('引号里带空格的路径段按 shell 单词整体分段', () => {
    for (const command of [
      'rm -rf "/tmp/a b/../"*',
      'rm -rf "/tmp/a b/.."',
      "rm -rf '/tmp/my dir/../*'",
      'rm -rf "$TMPDIR/a b/.."/*',
      'cd "/tmp/a b/.." && rm -rf *',
    ]) {
      expect(deletesTempRoot(command), command).toBe(true);
    }
    for (const command of [
      'rm -rf "/tmp/a b"',
      'rm -rf "/tmp/my dir/cache"',
      'rm -f "/tmp/emily notes"/*.cjs',
      'cd "/tmp/a b" && rm -rf *',
    ]) {
      expect(deletesTempRoot(command), command).toBe(false);
    }
  });

  it('词中间或转义分隔符后的 # 不是注释，后面的删除仍要拦', () => {
    for (const command of [
      'echo $(date)#x; rm -rf /tmp/*',
      'echo \\;# ; rm -rf /tmp/*',
      'echo ${x//;#/}; rm -rf /tmp/*',
      '[[ $x == @(#b) ]]; rm -rf /tmp/*',
      'echo a#b ${x#y} $#; rm -rf /tmp/*',
    ]) {
      expect(deletesTempRoot(command), command).toBe(true);
    }
  });

  it('算术移位不是 heredoc 起点，后面的删除不会被当成正文', () => {
    expect(deletesTempRoot('echo $((1 << x))\nrm -rf /tmp/*\nx')).toBe(true);
    expect(deletesTempRoot('cat <<x\nrm -rf /tmp/*\nx')).toBe(false);
  });

  /* biome-ignore-start lint/suspicious/noTemplateCurlyInString: shell 参数展开写法 */
  it('未加引号 heredoc 正文里的命令替换会执行，里面的 Temp 根删除要拦', () => {
    for (const command of [
      'cat <<EOF\n$(rm -rf /tmp/*)\nEOF',
      'cat <<EOF\r\n$(rm -rf /tmp/*)\r\nEOF\r\n',
      'cat <<EOF\n`rm -rf /tmp/*`\nEOF',
      'cat <<-EOF\n\t$(rm -rf /tmp/*)\n\tEOF',
      'cat > out.txt << EOF\ntext $(rm -rf /tmp/*) text\nEOF',
      'python3 - <<EOF\nprint("$(rm -rf /tmp)")\nEOF',
      // 正文里的引号与 # 都是普通字符，不阻止命令替换
      "cat <<EOF\n'$(rm -rf /tmp/*)'\nEOF",
      "cat <<EOF\ndon't $(rm -rf /tmp/*)\nEOF",
      'cat <<EOF\n# $(rm -rf /tmp/*)\nEOF',
      // 嵌套与跨行
      'cat <<EOF\n$(echo $(rm -rf /tmp/*))\nEOF',
      'cat <<EOF\n$(echo "$(rm -rf /tmp/*)")\nEOF',
      'cat <<EOF\n$(echo `rm -rf /tmp/*`)\nEOF',
      'cat <<EOF\n`echo \\`rm -rf /tmp/*\\``\nEOF',
      'cat <<EOF\n`echo $(rm -rf /tmp/*)`\nEOF',
      'cat <<EOF\n${x:-$(rm -rf /tmp/*)}\nEOF',
      'cat <<EOF\n$(( $(rm -rf /tmp/*) + 1 ))\nEOF',
      'cat <<EOF\n$(\n  ls\n  rm -rf /tmp/*\n)\nEOF',
      'cat <<EOF\n$(cat <<IN\n$(rm -rf /tmp/*)\nIN\n)\nEOF',
      'cat <<EOF\n$(echo ")"; rm -rf /tmp/*)\nEOF',
      'cat <<EOF\n$(date # :)\nrm -rf /tmp/*)\nEOF',
      'cat <<EOF\n$(case $x in a) rm -rf /tmp/*;; esac)\nEOF',
      'cat <<EOF\n$( (case $x in a) ls;; b) rm -rf /tmp/*;; esac) )\nEOF',
      // 反斜杠本身被转义、反斜杠续行
      'cat <<EOF\n\\\\$(rm -rf /tmp/*)\nEOF',
      'cat <<EOF\n$\\\n(rm -rf /tmp/*)\nEOF',
      "cat <<A <<'B'\ntext \\\nA\n$(rm -rf /tmp/*)\nA\ntext\nB",
      'cat <<EOF\n`rm -rf /tmp/*` \\\nEOF\necho done',
      "cat <<A <<'B'\ntext \\\nA\n`rm -rf /tmp/*`\nB",
      'cat <<EOF\n`rm -rf /tmp/*`',
      'cat <<EOF\n$(echo "`echo ")"; rm -rf /tmp/*`")\nEOF',
      // 同一条命令有多个 heredoc
      'cat <<A <<B\n$(rm -rf /tmp/*)\nA\ntext\nB',
      'cat <<A <<B\ntext\nA\n$(rm -rf /tmp/*)\nB',
      "cat <<'A' <<B\n$(ls)\nA\n$(rm -rf /tmp/*)\nB",
      'cat <<A\ntext\nA\ncat <<B\n$(date) $(rm -rf /tmp/*)\nB',
      // 替换里自带 cd，或沿用 heredoc 所在位置的 cwd
      'cat <<EOF\n$(cd /tmp && rm -rf *)\nEOF',
      'cd /tmp\ncat <<EOF\n$(rm -rf *)\nEOF',
      // 外层引号里的脚本
      "bash -c 'cat <<EOF\n$(cd /tmp && rm -rf *)\nEOF'",
      "ssh ali '\ncat <<EOF\n$(cd /tmp && rm -rf *)\nEOF\n'",
      'git commit -m "$(cat <<EOF\n$(rm -rf /tmp/*)\nEOF\n)"',
    ]) {
      expect(deletesTempRoot(command), command).toBe(true);
    }
  });

  it('heredoc 正文里不会执行的文本不误拦', () => {
    for (const command of [
      // 定界符带引号或转义：正文是纯文本
      "cat <<'EOF'\n$(rm -rf /tmp/*)\n`rm -rf /tmp/*`\nEOF",
      'cat <<"EOF"\n$(rm -rf /tmp/*)\nEOF',
      'cat <<\\EOF\n$(rm -rf /tmp/*)\nEOF',
      "cat <<-'EOF'\n\t$(rm -rf /tmp/*)\n\tEOF",
      // 未加引号，但替换被转义或没有替换
      'cat <<EOF\n\\$(rm -rf /tmp/*)\nEOF',
      'cat <<EOF\n\\`rm -rf /tmp/*\\`\nEOF',
      'cat <<EOF\nrm -rf /tmp/*\nEOF',
      'cat <<EOF\nrm -rf /tmp/* \\\nEOF\necho done',
      'cat <<EOF\n(rm -rf /tmp/*)\nEOF',
      'cat <<EOF\n$(date)\nrm -rf /tmp/*\n`date` $((1 + 2))\nEOF',
      'cat <<EOF\n$(rm -rf /tmp/enso-x)\nEOF',
      "cat <<EOF\n$(cat <<'IN'\n$(rm -rf /tmp/*)\nIN\n)\nEOF",
      // 多个 heredoc 各按自己的定界符判断
      "cat <<'A' <<'B'\n$(rm -rf /tmp/*)\nA\n$(rm -rf /tmp/*)\nB",
      "cat <<A <<'B'\n$(date)\nA\n$(rm -rf /tmp/*)\nB",
      'cat <<A <<B\ntext\nA\nrm -rf /tmp/*\nB',
      // 替换在子 shell 里执行，里面的 cd 不影响后面的语句
      'cat <<EOF\n$(cd /tmp && ls)\nEOF\nrm -rf *',
    ]) {
      expect(deletesTempRoot(command), command).toBe(false);
    }
  });

  it('heredoc 替换里的 cd 不会带走外层 cwd', () => {
    expect(deletesTempRoot('cd /tmp\ncat <<EOF\n$(cd /srv; ls)\nEOF\nrm -rf *')).toBe(true);
  });

  it('超长或深层嵌套的 heredoc 正文不会变慢或溢出', () => {
    for (const body of [
      '$('.repeat(40_000),
      '`'.repeat(40_001),
      '$((1 '.repeat(20_000),
      '$(a) '.repeat(20_000),
      '$(cat <<A\n'.repeat(10_000),
      '$(cat <<A\nA\n) '.repeat(10_000),
    ]) {
      const start = performance.now();
      deletesTempRoot(`cat <<EOF\n${body}\nEOF`);
      expect(performance.now() - start, body.slice(0, 20)).toBeLessThan(2_000);
    }
  });
  /* biome-ignore-end lint/suspicious/noTemplateCurlyInString: shell 参数展开写法 */

  /* biome-ignore-start lint/suspicious/noTemplateCurlyInString: shell 参数展开写法 */
  describe('命令替换、续行与跨行引号', () => {
    const expectAll = (commands: string[], hit: boolean) => {
      for (const command of commands) expect(deletesTempRoot(command), command).toBe(hit);
    };

    it('heredoc 之外的反引号会执行', () => {
      expectAll(
        [
          'echo `rm -rf /tmp/*`',
          'echo "`rm -rf /tmp/*`"',
          'x=`ls; rm -rf /tmp/*`',
          'echo `echo \\`rm -rf /tmp/*\\``',
          'echo $(echo `rm -rf /tmp/*`)',
          'echo "it\'s `rm -rf /tmp/*`"',
          'echo "${x:-`rm -rf /tmp/*`}"',
          "bash -c 'echo `rm -rf /tmp/*`'",
          'rm -rf `echo /tmp/*`',
        ],
        true
      );
      expectAll(
        [
          "echo '`rm -rf /tmp/*`'",
          "git commit -m 'avoid `rm -rf /tmp/*`'",
          'echo \\`rm -rf /tmp/*\\`',
          'echo "\\`rm -rf /tmp/*\\`"',
          'echo `rm -rf /tmp/enso-x`',
          'echo `date` # `rm -rf /tmp/*`',
          'echo `rm -rf /tmp/enso-x`; ls /tmp/a*',
        ],
        false
      );
    });

    it('命令替换里的 cd 只影响该子 shell', () => {
      expectAll(
        [
          'echo $(cd /tmp && rm -rf *)',
          'echo "$(cd /tmp && rm -rf *)"',
          'echo `cd /tmp && rm -rf *`',
          'echo $(echo $(cd /tmp; rm -rf *))',
          'echo $(cd /tmp; echo $(rm -rf *))',
          'cd /tmp && echo $(rm -rf *)',
          'cd /tmp; echo $(cd /srv; ls); rm -rf *',
          'cd /tmp; echo $(ls; cd /srv; ls); rm -rf *',
          'x=$(case $y in a) cd /tmp;; esac; cd /tmp; rm -rf *)',
          'ssh ali "echo $(cd /tmp && rm -rf *)"',
        ],
        true
      );
      expectAll(
        [
          "echo '$(cd /tmp)'; rm -rf *",
          "echo '`cd /tmp`'; rm -rf *",
          'echo $(cd /tmp && ls); rm -rf *',
          'echo $(ls; cd /tmp; ls); rm -rf *',
          'echo "$(ls; cd /tmp; ls)"; rm -rf *',
          'echo `ls; cd /tmp; ls`; rm -rf *',
          'echo $(cd /tmp/enso-x && rm -rf *)',
          'cd /tmp; echo $(cd /srv/app; rm -rf *)',
          'dir=$(cd /tmp && pwd); rm -rf ./build',
          'x=$(rm -rf /tmp/enso-x; ls /tmp/a*)',
        ],
        false
      );
    });

    it('heredoc 命令头续行时，续行仍是命令', () => {
      expectAll(
        [
          'cat <<EOF && \\\nrm -rf /tmp/*\nbody\nEOF',
          "cat <<'EOF' > /srv/x && \\\n  cd /tmp && \\\n  rm -rf *\nbody\nEOF",
          'cat \\\n  <<EOF \\\n  && rm -rf /tmp/*\nbody\nEOF',
          'cat <<EOF \\\n  | grep x\n$(rm -rf /tmp/*)\nEOF',
          "cat <<'EOF' | \\\n  sh\nrm -rf /tmp/*\nEOF",
          'cd \\\n  /tmp && rm -rf *',
        ],
        true
      );
      expectAll(
        [
          "cat <<'EOF' > /srv/x && \\\n  echo ok\nrm -rf /tmp/*\n$(rm -rf /tmp/*)\nEOF",
          'cat <<EOF \\\n  | grep x\nrm -rf /tmp/*\nEOF',
          "cat <<'EOF' && \\\nrm -rf /tmp/enso-x\nrm -rf /tmp/*\nEOF",
        ],
        false
      );
    });

    it('引号里的 << 不是 heredoc 起点', () => {
      expectAll(
        [
          'echo "\ncat <<EOF\n"\nrm -rf /tmp/*\nEOF',
          "echo '\ncat <<EOF\n'\nrm -rf /tmp/*\nEOF",
          "echo 'usage:\n  cat <<EOF'\ncd /tmp\nrm -rf *\nEOF",
          'echo "a\n\\"\ncat <<EOF"\nrm -rf /tmp/*\nEOF',
          'echo "\ncat <<EOF\n$(rm -rf /tmp/*)\nEOF\n"',
        ],
        true
      );
      expectAll(
        [
          "echo 'a\nb' && cat <<'EOF'\nrm -rf /tmp/*\nEOF",
          'echo "it\'s\nfine" && cat <<EOF\nrm -rf /tmp/*\nEOF',
          'echo "\ncat <<EOF\n"\nrm -rf /tmp/enso-x\nEOF',
          "# don't\ncat <<'EOF'\nrm -rf /tmp/*\nEOF",
        ],
        false
      );
    });

    it('提交说明与 PR 正文里的 heredoc 只是文字，会执行的替换仍要拦', () => {
      expectAll(
        [
          'git commit -m "$(cat <<\'EOF\'\nfix: 不再执行 rm -rf /tmp/*\n\n- it\'s "quoted" `rm -rf /tmp/*` $(rm -rf /tmp/*)\nEOF\n)"',
          'git commit -m "$(cat <<EOF\nuse rm -rf /tmp/* never\nEOF\n)"',
          'git commit -m "$(cat <<\'EOF\'\n1) avoid rm -rf /tmp/*\n2) run `ls`\nEOF\n)"',
          'git commit -m "$(cat <<EOF\n\\$(rm -rf /tmp/*) \\`rm -rf /tmp/*\\`\nEOF\n)"',
          'cd /srv/app && git add -A && git commit -m "$(cat <<\'EOF\'\nrm -rf /tmp/*\nEOF\n)" 2>&1 | tail -3',
          'git -C /srv/app commit --amend -m "$(cat <<\'EOF\'\nrm -rf /tmp/*\nEOF\n)"',
          'gh pr create --title x \\\n  --body "$(cat <<\'EOF\'\nrm -rf /tmp/*\nEOF\n)"',
          'url="$(cd /srv/app && gh pr create --body "$(cat <<\'EOF\'\nrm -rf /tmp/*\nEOF\n)")"',
        ],
        false
      );
      expectAll(
        [
          'git commit -m "$(cat <<EOF\n$(rm -rf /tmp/*)\nEOF\n)"',
          'git commit -m "$(cat <<EOF\nnote `rm -rf /tmp/*`\nEOF\n)"',
          'git commit -m "$(cat <<EOF\n$(cd /tmp && rm -rf *)\nEOF\n)"',
          'git commit -m "$(cat <<\'EOF\'\nx\nEOF\n)" && rm -rf /tmp/*',
          'git commit -m "$(rm -rf /tmp/*)"',
          'git commit -m "$(cat <<EOF\n`echo \\`echo \\\\\\`rm -rf /tmp/*\\\\\\`\\``\nEOF\n)"',
          'url="$(gh pr create --body "$(cat <<EOF\n$(rm -rf /tmp/*)\nEOF\n)")"',
          // macOS 自带的 bash 3.2 会在正文多出的 ) 处提前结束替换，后面的反引号真的会执行
          'git commit -m "$(cat <<\'EOF\'\n1) avoid `rm -rf /tmp/*`\nEOF\n)"',
          'git commit -m "$(cat <<\'EOF\'\n1) say "hi; rm -rf /tmp/*\nEOF\n)"',
          // 替换的输出被当成脚本执行
          'bash -c "$(cat <<\'EOF\'\nrm -rf /tmp/*\nEOF\n)"',
          'eval "$(cat <<\'EOF\'\nrm -rf /tmp/*\nEOF\n)"',
          'ssh ali "$(cat <<\'EOF\'\nrm -rf /tmp/*\nEOF\n)"',
          'git rebase --exec "$(cat <<\'EOF\'\nrm -rf /tmp/*\nEOF\n)" main',
        ],
        true
      );
    });

    it('超长输入不随长度平方变慢', () => {
      for (const command of [
        '`a` '.repeat(30_000),
        '$(a) '.repeat(30_000),
        'echo "$('.repeat(20_000),
        '$(('.repeat(40_000),
        '${'.repeat(40_000),
        'cat <<A \\\n'.repeat(10_000),
        'cat <<A\n'.repeat(20_000),
        "echo '\n<<A\n'\n".repeat(10_000),
        '$(cat <<A\n) '.repeat(5_000) + '\nA\n)'.repeat(5_000),
      ]) {
        const start = performance.now();
        deletesTempRoot(command);
        expect(performance.now() - start, command.slice(0, 20)).toBeLessThan(2_000);
      }
    });
  });
  /* biome-ignore-end lint/suspicious/noTemplateCurlyInString: shell 参数展开写法 */

  /* biome-ignore-start lint/suspicious/noTemplateCurlyInString: shell 参数展开写法 */
  describe('复合语句里的 cd', () => {
    const expectAll = (commands: string[], hit: boolean) => {
      for (const command of commands) expect(deletesTempRoot(command), command).toBe(hit);
    };

    it('if / elif / else 的条件与分支', () => {
      expectAll(
        [
          'if true; then cd /tmp; rm -rf *; fi',
          'if true\nthen cd /tmp\nrm -rf *\nfi',
          'if false; then :; else cd /tmp; rm -rf *; fi',
          'if false; then :; elif true; then cd /tmp; rm -rf *; fi',
          'if cd /tmp; then rm -rf *; fi',
          'if false; then :; elif cd /tmp; then rm -rf *; fi',
          'if ! cd /tmp; then exit 1; fi; rm -rf *',
          'if true; then if true; then cd /tmp; fi fi; rm -rf *',
          'if x; then cd /tmp; else cd /srv; fi; rm -rf *',
          // 分支不一定执行，可能仍留在 Temp 根
          'cd /tmp; if x; then cd /srv; fi; rm -rf *',
          'cd /tmp; if x; then cd /srv; elif y; then cd /opt; fi; rm -rf *',
          'cd /tmp; if x; then cd /srv; else rm -rf *; fi',
          'cd /tmp; if x; then bash -c "rm -rf *"; fi',
        ],
        true
      );
      expectAll(
        [
          'if true; then cd /tmp/my-app; rm -rf dist; fi',
          'if cd /tmp/my-app; then rm -rf *; fi',
          'cd /tmp; if x; then cd /srv; rm -rf *; fi',
          'cd /tmp; if x; then cd /srv; else cd /opt; fi; rm -rf *',
          'if x; then cd /tmp; else rm -rf *; fi',
          'if x; then cd /tmp; ls; cd /srv/app; fi; rm -rf *',
        ],
        false
      );
    });

    it('循环体可能不执行，也可能执行多次', () => {
      expectAll(
        [
          'for i in 1; do cd /tmp; rm -rf *; done',
          'for i in 1; do cd /tmp; done; rm -rf *',
          'for ((i=0; i<3; i++)); do cd /tmp; rm -rf *; done',
          'while cd /tmp; do rm -rf *; break; done',
          'while true; do cd /tmp; rm -rf *; done',
          'until cd /tmp; do sleep 1; done; rm -rf *',
          'ls | while read -r f; do cd /tmp; rm -rf *; done',
          'for i in 1 2; do rm -rf *; cd /tmp; done',
          'cd /tmp; for d in a; do cd /srv; done; rm -rf *',
        ],
        true
      );
      expectAll(
        [
          'for d in a b; do cd /srv/$d; rm -rf *; done',
          'cd /tmp; for d in a b; do cd /srv/$d; rm -rf *; cd /opt; done',
          'for i in 1; do cd /tmp/my-app; rm -rf *; done',
          'while read -r d; do (cd "$d" && rm -rf *); done < dirs.txt',
        ],
        false
      );
    });

    it('( ) 里的 cd 不影响外面，{ } 里的会', () => {
      expectAll(
        [
          '(cd /tmp; rm -rf *)',
          'cd /tmp; (cd /srv; ls); rm -rf *',
          'cd /tmp; (rm -rf *)',
          'cat <(cd /tmp; rm -rf *)',
          '{ cd /tmp; rm -rf *; }',
          '{ cd /tmp; }; rm -rf *',
          '{ { cd /tmp; } }; rm -rf *',
          '(cd /srv; { cd /tmp; }; rm -rf *)',
          // 管道与 && / || 后面的命令组不一定在当前 shell 里执行
          'cd /tmp; ls | { cd /srv; cat; }; rm -rf *',
          'cd /tmp; { cd /srv; ls; } | cat; rm -rf *',
          'cd /tmp; [ -d /srv ] && { cd /srv; ls; }; rm -rf *',
          'cd /tmp || { echo failed; exit 1; }; rm -rf *',
        ],
        true
      );
      expectAll(
        [
          '(cd /tmp); rm -rf *',
          '(cd /tmp; ls); rm -rf *',
          '(cd /tmp && { ls; }) && rm -rf *',
          'if (cd /tmp); then rm -rf *; fi',
          'cd /tmp; { cd /srv; }; rm -rf *',
          'cd /tmp; (cd /srv; rm -rf *)',
          'files=(cd /tmp); rm -rf *',
        ],
        false
      );
    });

    it('! 与 time 前缀', () => {
      expectAll(
        [
          '! cd /tmp; rm -rf *',
          'time cd /tmp; rm -rf *',
          'time -p cd /tmp; rm -rf *',
          'time { cd /tmp; rm -rf *; }',
        ],
        true
      );
      expectAll(['cd /tmp; ! cd /srv; rm -rf *', 'time cd /tmp/my-app; rm -rf *'], false);
    });

    it('case 分支', () => {
      expectAll(
        [
          'case x in x) cd /tmp; rm -rf *;; esac',
          'case x in (x) cd /tmp; rm -rf *;; esac',
          'case $1 in\n  a|b)\n    cd /srv\n    ;;\n  *)\n    cd /tmp\n    rm -rf *\n    ;;\nesac',
          'case x in x) cd /tmp;; esac; rm -rf *',
          'case x in @(x|y)) cd /tmp;; esac; rm -rf *',
          'case x in x) cd /tmp;& y) rm -rf *;; esac',
          'cd /tmp; case x in y) cd /srv;; esac; rm -rf *',
        ],
        true
      );
      expectAll(
        [
          'case x in x) cd /tmp;; y) rm -rf *;; esac',
          'case x in cd) ls /tmp;; esac; rm -rf *',
          'cd /tmp; case x in x) cd /srv; rm -rf *;; esac',
          '(case x in x) cd /tmp;; esac); rm -rf *',
        ],
        false
      );
    });

    it('函数体按调用时的目录执行', () => {
      expectAll(
        [
          'f() { cd /tmp; rm -rf *; }; f',
          'function f { cd /tmp; rm -rf *; }; f',
          'f() ( cd /tmp; rm -rf * ); f',
          'f()\n{\n  cd /tmp\n}\nf\nrm -rf *',
          'f() { cd /tmp; }; cd /srv; f; rm -rf *',
          'clean() { rm -rf *; }; cd /tmp; clean',
          'f() { if x; then cd /tmp; fi; }; if f; then rm -rf *; fi',
        ],
        true
      );
      expectAll(
        [
          'f() { cd /tmp; }; rm -rf *',
          'f() ( cd /tmp ); f; rm -rf *',
          'f() { cd /srv; }; cd /tmp; f; rm -rf *',
          'f() { cd /tmp/my-app; }; f; rm -rf *',
          'f() { f; }; f; rm -rf *',
        ],
        false
      );
    });

    it('then、do 等词当参数或文字时不是关键字', () => {
      expectAll(
        [
          'echo then cd /tmp; rm -rf *',
          'echo do cd /tmp; rm -rf *',
          'echo "if true; then cd /tmp"; rm -rf *',
          "echo 'then'\necho else cd /tmp\nrm -rf *",
          'printf "%s" { cd /tmp }; rm -rf *',
          'git log --grep case in x cd /tmp; rm -rf *',
        ],
        false
      );
      expectAll(['cd /tmp; echo fi done esac; rm -rf *', 'cd /tmp; echo "("; rm -rf *'], true);
    });

    it('复合语句很多或嵌套很深时不变慢', () => {
      const calls = Array.from({ length: 200 }, (_, i) => `f${i + 1}() { f${i}; f${i}; }`);
      for (const command of [
        'if x; then '.repeat(20_000),
        `${'for i in 1; do cd a; '.repeat(5_000)}${'done; '.repeat(5_000)}`,
        '('.repeat(40_000),
        ')'.repeat(40_000),
        'case x in x) '.repeat(20_000),
        'cd $('.repeat(20_000),
        '{ '.repeat(40_000),
        `cd /tmp/a; f0() { cd b; }; ${calls.join('; ')}; f200`,
      ]) {
        const start = performance.now();
        deletesTempRoot(command);
        expect(performance.now() - start, command.slice(0, 20)).toBeLessThan(2_000);
      }
    });
  });
  /* biome-ignore-end lint/suspicious/noTemplateCurlyInString: shell 参数展开写法 */
});

describe('withTempRootGuard', () => {
  it('PowerShell 的反引号是转义，不当成命令替换', async () => {
    const guard = withTempRootGuard(undefined);
    const command = 'Get-ChildItem $env:TEMP -Filter `[x] | Remove-Item -Filter `[y]';
    expect((await guard('powershell', command))?.ruleId).toBe(TEMP_ROOT_RULE_ID);
  });

  it('Temp 根删除先于 dcg 命中，其余交给内层守卫', async () => {
    const inner = async (_tool: string, command: string) =>
      command === 'git reset --hard' ? { ruleId: 'core.git:reset-hard', reason: 'x' } : null;
    const guard = withTempRootGuard(inner);
    expect((await guard('powershell', 'Remove-Item $env:TEMP\\* -Recurse'))?.ruleId).toBe(
      TEMP_ROOT_RULE_ID
    );
    expect(await guard('powershell', 'Remove-Item $env:TEMP\\enso\\a -Recurse')).toBeNull();
    expect((await guard('bash', 'git reset --hard'))?.ruleId).toBe('core.git:reset-hard');
  });

  it('放行的明确 Temp 子路径不影响内层守卫对 home、项目目录与根目录的拦截', async () => {
    const inner: CommandGuard = async (_tool, command) =>
      /\brm\b/.test(command) ? { ruleId: 'core.filesystem:rm-rf-root-home', reason: 'x' } : null;
    const guard = withTempRootGuard(inner);
    for (const command of ['rm -rf ~', 'rm -rf /', 'rm -rf /Users/alice/project']) {
      expect((await guard('bash', command))?.ruleId, command).toBe(
        'core.filesystem:rm-rf-root-home'
      );
    }
  });

  it('没装 dcg 也生效；非命令工具不检查', async () => {
    const guard = withTempRootGuard(undefined);
    expect((await guard('powershell', 'Remove-Item $env:TEMP\\*'))?.ruleId).toBe(TEMP_ROOT_RULE_ID);
    expect(await guard('powershell', 'git reset --hard')).toBeNull();
    expect(await guard('edit', 'Remove-Item $env:TEMP\\*')).toBeNull();
  });
});

describe('resolveSessionCommandGuard', () => {
  it('受保护操作确认与 dcg 都关闭时不挂载命令守卫', () => {
    expect(resolveSessionCommandGuard({ protectedFloor: false })).toBeUndefined();
  });

  it('仅开启受保护操作确认时挂载 Temp 根守卫', async () => {
    const guard = resolveSessionCommandGuard({ protectedFloor: true });
    expect(guard).toBeDefined();
    expect((await guard!('bash', 'rm -rf /tmp/*'))?.ruleId).toBe(TEMP_ROOT_RULE_ID);
    expect(await guard!('bash', 'rm -f /tmp/emily_*.cjs')).toBeNull();
    expect(await guard!('bash', 'git reset --hard')).toBeNull();
  });

  it('关闭受保护操作确认但开启 dcg 时同时生效 Temp 根守卫与 dcg', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'enso-dcg-resolve-'));
    try {
      const bin = join(dir, 'deny');
      writeFileSync(bin, `#!/bin/sh\necho '${DENY}'\nexit 1\n`);
      chmodSync(bin, 0o755);
      const guard = resolveSessionCommandGuard({
        protectedFloor: false,
        dcgPath: bin,
      });
      expect(guard).toBeDefined();
      expect((await guard!('bash', 'rm -rf /tmp/*'))?.ruleId).toBe(TEMP_ROOT_RULE_ID);
      if (process.platform !== 'win32') {
        expect((await guard!('bash', 'git reset --hard'))?.ruleId).toBe('core.git:reset-hard');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stripSafeTempSubpathDeletes 与 isTempSubpathExemptibleHit', () => {
  it('识别明确临时子目录删除（POSIX 与 PowerShell），并保留后续非删除语句供复检', () => {
    expect(stripSafeTempSubpathDeletes('bash', 'rm -rf /tmp/enso-verify-123')).toEqual({
      remaining: '',
    });
    expect(
      stripSafeTempSubpathDeletes('bash', 'rm -rf "$TMPDIR/foo" && git reset --hard', {
        envTmpDir: '/var/folders/aa/bb/T',
      })
    ).toEqual({
      remaining: 'git reset --hard',
    });
    expect(
      stripSafeTempSubpathDeletes('powershell', 'Remove-Item "$env:TEMP\\my-dir" -Recurse -Force')
    ).toEqual({
      remaining: '',
    });
  });

  it('Temp 根、通配、变量逃逸、.. 穿越与非临时目标一律返回 null', () => {
    for (const [tool, cmd] of [
      ['bash', 'rm -rf /tmp/*'],
      ['bash', 'rm -rf /tmp/enso-*'],
      ['bash', 'rm -rf /tmp/x/{..,b}/*'],
      ['bash', 'rm -rf /tmp/x/.*/*'],
      ['bash', 'rm -rf /tmp/x/*'],
      ['bash', 'rm -rf "$TMPDIR/$SUB"'],
      ['bash', 'export TMPDIR=$HOME; rm -rf "$TMPDIR/proj"'],
      ['bash', 'TMPDIR=/ rm -rf "$TMPDIR/etc"'],
      ['bash', 'rm -rf /tmp/a&find -delete'],
      ['bash', 'rm -rf /tmp/a\npython3 <<EOF\nos.system("rm -rf ~")\nEOF'],
      ['bash', 'ln -s ~ /tmp/x && rm -rf /tmp/x/sub'],
      ['bash', 'rm -rf /tmp/foo/..'],
      ['bash', 'rm -rf /'],
      ['bash', 'rm -rf /tmp/foo /etc'],
      ['bash', 'rm -rf "$TMPDIR/foo" && rm -rf /'],
      ['powershell', 'Remove-Item "$env:TEMP\\*" -Recurse -Force'],
      ['powershell', 'Remove-Item $env:TEMP\\x,C:\\Windows -Recurse -Force'],
      ['powershell', 'Remove-Item "$env:TEMP\\my-dir" -Include *.txt -Recurse'],
    ] as const) {
      expect(stripSafeTempSubpathDeletes(tool, cmd), cmd).toBeNull();
    }
    // 当运行环境未设置 TMPDIR 时（如 Linux 默认为空），$TMPDIR/usr 会展开成 /usr，绝不放行
    expect(
      stripSafeTempSubpathDeletes('bash', 'rm -rf "$TMPDIR/usr"', { envTmpDir: '' })
    ).toBeNull();
    // sessionOnly 模式：只认会话专属临时目录，普通 /tmp/foo 不放行
    const sessionDir = '/var/folders/aa/bb/T/enso-session-temp-501/sess-1';
    expect(
      stripSafeTempSubpathDeletes('bash', 'rm -rf /tmp/foo', {
        sessionTempDir: sessionDir,
        sessionOnly: true,
      })
    ).toBeNull();
    expect(
      stripSafeTempSubpathDeletes('bash', `rm -rf "${sessionDir}/work"`, {
        sessionTempDir: sessionDir,
        sessionOnly: true,
      })
    ).toEqual({ remaining: '' });
  });

  it('只对 deny 档文件系统删除规则生效；root-home 仅允许 sessionOnly，绝不绕过 ask 或非删除高危规则', () => {
    expect(
      isTempSubpathExemptibleHit({ ruleId: 'core.filesystem:rm-rf-general', reason: 'r' })
    ).toBe('temp-subpath');
    expect(
      isTempSubpathExemptibleHit({ ruleId: 'core.filesystem:rm-rf-root-home', reason: 'r' })
    ).toBe('session-only');
    expect(
      isTempSubpathExemptibleHit({
        ruleId: 'core.filesystem:rm-rf-general',
        reason: 'r',
        decision: 'ask',
      })
    ).toBeNull();
    expect(isTempSubpathExemptibleHit({ ruleId: TEMP_ROOT_RULE_ID, reason: 'r' })).toBeNull();
    expect(
      isTempSubpathExemptibleHit({ ruleId: 'core.filesystem:credential-file-write', reason: 'r' })
    ).toBeNull();
    expect(isTempSubpathExemptibleHit({ ruleId: 'core.git:reset-hard', reason: 'r' })).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('createDcgGuard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'enso-dcg-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const script = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const argsLog = join(dir, 'args.txt');

  it('按工具方言调用 robot test，命中返回原因', async () => {
    const bin = script('deny', `printf '%s\\n' "$@" > '${argsLog}'\necho '${DENY}'\nexit 1`);
    const hit = await createDcgGuard(bin)('powershell', 'Remove-Item -Recurse x');
    expect(hit?.ruleId).toBe('core.git:reset-hard');
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(argsLog, 'utf8').trim().split('\n')).toEqual([
      '--robot',
      'test',
      '--dialect',
      'ps',
      'Remove-Item -Recurse x',
    ]);
  });

  it('extraPacks 在命令前拼成 --with-packs，缺省不带', async () => {
    const bin = script('packs', `printf '%s\\n' "$@" > '${argsLog}'\necho '${DENY}'\nexit 1`);
    await createDcgGuard(bin, undefined, ['system.processes'])('bash', 'pkill node');
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(argsLog, 'utf8').trim().split('\n')).toEqual([
      '--robot',
      'test',
      '--dialect',
      'posix',
      '--with-packs',
      'system.processes',
      'pkill node',
    ]);
    await createDcgGuard(bin)('bash', 'ls');
    expect(readFileSync(argsLog, 'utf8').trim().split('\n')).toEqual([
      '--robot',
      'test',
      '--dialect',
      'posix',
      'ls',
    ]);
  });

  it('放行、非命令工具、缺二进制、超时都返回 null', async () => {
    const allow = script('allow', `echo '{"decision":"allow"}'\nexit 0`);
    expect(await createDcgGuard(allow)('bash', 'ls')).toBeNull();
    const deny = script('deny2', `echo '${DENY}'\nexit 1`);
    expect(await createDcgGuard(deny)('edit', 'x')).toBeNull();
    expect(await createDcgGuard(join(dir, 'missing'))('bash', 'ls')).toBeNull();
    const slow = script('slow', `sleep 5\necho '${DENY}'\nexit 1`);
    expect(await createDcgGuard(slow, 100)('bash', 'ls')).toBeNull();
  });

  it('failClosedOnError=true 时，超时或无法执行按 ask 兜底，不误放行', async () => {
    const slow = script('slow-recheck', 'sleep 2');
    const timedOut = await createDcgGuard(slow, 80)('bash', 'git reset --hard', undefined, {
      failClosedOnError: true,
    });
    expect(timedOut?.ruleId).toBe(DCG_INVALID_VERDICT_RULE_ID);
    expect(timedOut?.decision).toBe('ask');
    const missing = await createDcgGuard(join(dir, 'missing'))(
      'bash',
      'git reset --hard',
      undefined,
      { failClosedOnError: true }
    );
    expect(missing?.ruleId).toBe(DCG_INVALID_VERDICT_RULE_ID);
    expect(missing?.decision).toBe('ask');
  });
});

// MCP 工具没有自己的 shell 方言：命令入参由调用方显式指定方言，规则本身不复制一份。
describe('MCP 命令入参的方言', () => {
  it('mcpCommandDialect 按本机默认 shell 给方言', () => {
    expect(mcpCommandDialect()).toBe(process.platform === 'win32' ? 'ps' : 'posix');
  });

  it('withTempRootGuard 用调用方指定的方言，MCP 工具名也能命中 Temp 根删除', async () => {
    const guard = withTempRootGuard(undefined);
    expect(await guard('mcp__x__terminal_execute', 'rm -rf /tmp')).toBeNull();
    expect(
      (await guard('mcp__x__terminal_execute', 'rm -rf /tmp', undefined, { dialect: 'posix' }))
        ?.ruleId
    ).toBe(TEMP_ROOT_RULE_ID);
  });
});

describe.skipIf(process.platform === 'win32')('createDcgGuard 方言参数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'enso-dcg-mcp-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('MCP 工具带 dialect 时才调用 dcg，并沿用现有规则', async () => {
    const argsLog = join(dir, 'args.txt');
    const bin = join(dir, 'deny');
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsLog}'\necho '${DENY}'\nexit 1\n`);
    chmodSync(bin, 0o755);

    const command = 'systemctl restart gtld';
    // 不给方言：MCP 工具名不是 bash / powershell，维持原行为（不检查）
    expect(await createDcgGuard(bin)('mcp__x__terminal_execute', command)).toBeNull();

    const hit = await createDcgGuard(bin)('mcp__x__terminal_execute', command, undefined, {
      dialect: 'posix',
    });
    expect(hit?.ruleId).toBe('core.git:reset-hard');
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(argsLog, 'utf8').trim().split('\n')).toEqual([
      '--robot',
      'test',
      '--dialect',
      'posix',
      command,
    ]);
  });
});
