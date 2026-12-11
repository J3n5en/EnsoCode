import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PRIVACY_MASK_SETTINGS, type PrivacyMaskSettings } from './settings';
import { MaskReportBuilder, PrivacyVault } from './vault';

const digest = (data: string) => new Uint8Array(createHmac('sha256', 'k').update(data).digest());
const settings = (patch: Partial<PrivacyMaskSettings> = {}): PrivacyMaskSettings => ({
  ...DEFAULT_PRIVACY_MASK_SETTINGS,
  enabled: true,
  secrets: { enabled: true, action: 'mask', shape: false },
  personal: { enabled: true, action: 'mask', kinds: ['email', 'phone'] },
  ...patch,
});
const vault = (patch?: Partial<PrivacyMaskSettings>) => {
  const v = new PrivacyVault({ digest });
  v.configure(settings(patch));
  return v;
};
const KEY = 'sk-proj-AbCdEfGh1234567890IjKlMnOp';

describe('privacy vault', () => {
  it('produces stable placeholders and round-trips', () => {
    const v = vault();
    const r = new MaskReportBuilder();
    const a = v.mask(`use ${KEY} and bob@corp.io`, 'user', r);
    expect(a).toMatch(/^use \{\{API_KEY_[a-z2-7]{8}\}\} and \{\{EMAIL_[a-z2-7]{8}\}\}$/);
    expect(v.mask(`again ${KEY}`, 'user', r)).toBe(`again ${a.split(' ')[1]}`);
    expect(v.restore(a)).toBe(`use ${KEY} and bob@corp.io`);
    expect(v.mask(a, 'user', r)).toBe(a);
  });

  it('is stable across instances with the same key', () => {
    expect(vault().mask(KEY, 'user', new MaskReportBuilder())).toBe(
      vault().mask(KEY, 'user', new MaskReportBuilder())
    );
  });

  it('restores tolerant placeholder spellings', () => {
    const v = vault();
    const p = v.mask(KEY, 'user', new MaskReportBuilder());
    const [, kind, hash] = /\{\{(.+)_(\w{8})\}\}/.exec(p) ?? [];
    for (const variant of [
      `{{ ${kind}_${hash} }}`,
      `{${kind}_${hash}}`,
      `{{${kind}_${hash}}`,
      `${kind}_${hash.toUpperCase()}`,
      `{{${kind.toLowerCase()}_${hash}}}`,
    ])
      expect(v.restore(`x ${variant} y`)).toBe(`x ${KEY} y`);
    expect(v.restore(`{k:{${kind}_${hash}}}`)).toBe(`{k:${KEY}}`);
    expect(v.restore(`x {{${kind}_zzzzzzzz} y`)).toBe(`x {{${kind}_zzzzzzzz} y`);
    expect(v.restore('SOME_abcdefgh {{API_KEY_zzzzzzzz}}')).toBe(
      'SOME_abcdefgh {{API_KEY_zzzzzzzz}}'
    );
  });

  it('re-masks known values even without rule context', () => {
    const v = vault();
    const r = new MaskReportBuilder();
    const p = v.mask('password="Zx9kq77abc"', 'user', r);
    expect(v.maskKnown('thinking about Zx9kq77abc')).toBe(
      `thinking about ${p.slice('password="'.length, -1)}`
    );
    expect(v.mask('it was Zx9kq77abc', 'assistant', r)).toContain('{{PASSWORD_');
  });

  describe('issue 3: known value protections', () => {
    it('does not retroactively rewrite historical sent texts when a secret is learned later', () => {
      const v = vault();
      const r = new MaskReportBuilder();
      const turn1ToolResult = 'fixture note: Zx9kq77abc appears in docs';
      expect(v.mask(turn1ToolResult, 'tool_result', r)).toBe(turn1ToolResult);
      expect(v.mask('password="Zx9kq77abc"', 'user', r)).toMatch(
        /^password="\{\{PASSWORD_[a-z2-7]{8}\}\}"$/
      );
      expect(
        v.mask(turn1ToolResult, 'tool_result', r, { allowBlock: false, freezeHistory: true })
      ).toBe(turn1ToolResult);
      expect(v.mask('later mention Zx9kq77abc', 'user', r)).toMatch(
        /^later mention \{\{PASSWORD_[a-z2-7]{8}\}\}$/
      );
    });

    it('does not pollute sentKnown when a transaction is discarded or a fresh text upgrades to masked', () => {
      const v = vault();
      const r = new MaskReportBuilder();
      const tx = v.beginSentFreeze();
      expect(v.mask('note Zx9kq77abc', 'user', r, { scopeKey: 'm:0:p:0' })).toBe('note Zx9kq77abc');
      tx.discard();

      expect(v.mask('password="Zx9kq77abc"', 'user', r, { scopeKey: 'm:0:p:1' })).toMatch(
        /\{\{PASSWORD_/
      );
      const tx2 = v.beginSentFreeze();
      const masked = v.mask('note Zx9kq77abc', 'user', r, { scopeKey: 'm:0:p:0' });
      expect(masked).toMatch(/^note \{\{PASSWORD_[a-z2-7]{8}\}\}$/);
      tx2.commit();

      expect(
        v.mask('note Zx9kq77abc', 'user', r, {
          allowBlock: false,
          freezeHistory: true,
          scopeKey: 'm:0:p:0',
        })
      ).toBe(masked);

      const v2 = vault();
      expect(v2.mask('note Zx9kq77abc', 'user', new MaskReportBuilder())).toBe('note Zx9kq77abc');
      v2.mask('password="Zx9kq77abc"', 'user', new MaskReportBuilder());
      const maskedFresh = v2.mask('note Zx9kq77abc', 'user', new MaskReportBuilder());
      expect(maskedFresh).toMatch(/^note \{\{PASSWORD_[a-z2-7]{8}\}\}$/);
      expect(
        v2.mask('note Zx9kq77abc', 'user', new MaskReportBuilder(), {
          allowBlock: false,
          freezeHistory: true,
        })
      ).toBe(maskedFresh);
    });

    it('does not cascade newly learned secrets within the same mask() call', () => {
      const v = vault();
      const r = new MaskReportBuilder();
      const text = 'password="Zx9kq77abc"\nplain Zx9kq77abc';
      const first = v.mask(text, 'user', r);
      expect(first).toMatch(/^password="\{\{PASSWORD_[a-z2-7]{8}\}\}"\nplain Zx9kq77abc$/);
      expect(v.mask(text, 'user', r, { allowBlock: false, freezeHistory: true })).toBe(first);
    });

    it('never replaces known values inside identifiers, code positions, placeholders, or UUIDs', () => {
      const v = vault();
      const r = new MaskReportBuilder();
      const maskedPw = v.mask('password="Zx9kq77abc"', 'user', r);
      const placeholder = maskedPw.slice('password="'.length, -1);

      const codeSnippets = [
        'const my_Zx9kq77abc_var = 1;',
        'Zx9kq77abc(arg1, arg2)',
        'cfg.Zx9kq77abc',
        'Zx9kq77abc.value',
        'const o = { Zx9kq77abc: 1 };',
        'const j = { "Zx9kq77abc": 1 };',
        'const Zx9kq77abc = 42;',
        'run(Zx9kq77abc)',
        `existing ${placeholder} stays intact`,
      ];
      for (const snippet of codeSnippets) {
        expect(v.mask(snippet, 'tool_result', r)).toBe(snippet);
        expect(v.maskKnown(snippet)).toBe(snippet);
      }

      const uuidPart = '44665544000a';
      expect(v.mask(`secret="${uuidPart}"`, 'user', r)).toMatch(/\{\{SECRET_/);
      expect(v.maskKnown(`bare ${uuidPart}`)).toMatch(/\{\{SECRET_/);
      const uuidText = 'id 550e8400-e29b-41d4-a716-44665544000a';
      expect(v.mask(uuidText, 'tool_result', r)).toBe(uuidText);
      expect(v.maskKnown(uuidText)).toBe(uuidText);

      const hexDigest = 'deadbeef12345678';
      expect(v.mask(`secret="${hexDigest}"`, 'user', r)).toMatch(/\{\{SECRET_/);
      const exactHex = `commit ${hexDigest}`;
      expect(v.mask(exactHex, 'tool_result', r)).toBe(exactHex);
      expect(v.maskKnown(exactHex)).toBe(exactHex);
    });

    it('does not admit personal data or custom rules into known', () => {
      const v = vault({
        personal: {
          enabled: true,
          action: 'mask',
          kinds: ['email', 'phone', 'bankCard', 'ip', 'idCard'],
        },
        custom: {
          words: ['InternalCodename'],
          rules: ['corp_'],
          action: 'mask',
        },
      });
      const r = new MaskReportBuilder();
      v.mask(
        'bob@corp.io 13800138000 4111-1111-1111-1111 10.20.30.40 11010519491231002X InternalCodename corp_9f8e7d6c',
        'user',
        r
      );
      const probe =
        'bob@corp.io 13800138000 4111-1111-1111-1111 10.20.30.40 11010519491231002X InternalCodename corp_9f8e7d6c';
      expect(v.maskKnown(probe)).toBe(probe);
    });

    it('does not double-mask generated shape fakes', () => {
      const v = vault({ secrets: { enabled: true, action: 'mask', shape: true } });
      const fake = v.mask(KEY, 'user', new MaskReportBuilder());
      expect(fake).not.toBe(KEY);
      expect(v.mask(`already ${fake}`, 'assistant', new MaskReportBuilder())).toBe(
        `already ${fake}`
      );
      expect(v.maskKnown(`already ${fake}`)).toBe(`already ${fake}`);
    });
  });

  it('evicts least-recently-used entries instead of active placeholders', () => {
    const v = new PrivacyVault({ digest, maxValues: 2 });
    v.configure(settings());
    const key1 = 'sk-proj-FirstKey11111111111111111111';
    const key2 = 'sk-proj-SecondKey2222222222222222222';
    const key3 = 'sk-proj-ThirdKey33333333333333333333';
    const p1 = v.mask(key1, 'user', new MaskReportBuilder());
    const p2 = v.mask(key2, 'user', new MaskReportBuilder());
    expect(v.restore(p1)).toBe(key1);
    const p3 = v.mask(key3, 'user', new MaskReportBuilder());
    expect(v.restore(p1)).toBe(key1);
    expect(v.restore(p3)).toBe(key3);
    expect(v.restore(p2)).toBe(p2);
  });

  it('warn leaves text and records; block records once then masks', () => {
    const v = vault({ personal: { enabled: true, action: 'warn', kinds: ['email'] } });
    const r = new MaskReportBuilder();
    expect(v.mask('bob@corp.io', 'tool_result', r)).toBe('bob@corp.io');
    expect(r.build().hits).toMatchObject([{ kind: 'EMAIL', action: 'warn', where: 'tool_result' }]);

    const b = vault({ secrets: { enabled: true, action: 'block', shape: false } });
    const r1 = new MaskReportBuilder();
    expect(b.mask(KEY, 'tool_result', r1)).not.toContain(KEY);
    expect(r1.build().blocked).toBe(true);
    const r2 = new MaskReportBuilder();
    b.mask(KEY, 'tool_result', r2);
    expect(r2.build()).toMatchObject({ blocked: false, hits: [{ action: 'mask' }] });
  });

  it('does not block values that were already sent masked', () => {
    const v = vault();
    v.mask(KEY, 'user', new MaskReportBuilder());
    v.configure(settings({ secrets: { enabled: true, action: 'block', shape: false } }));
    const r = new MaskReportBuilder();
    expect(v.mask(`again ${KEY}`, 'user', r)).not.toContain(KEY);
    expect(r.build()).toMatchObject({ blocked: false, hits: [{ action: 'mask' }] });
  });

  it('never leaks raw values into reports', () => {
    const v = vault();
    const r = new MaskReportBuilder();
    for (let i = 0; i < 20; i++) {
      const key = `sk-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
      v.mask(`k ${key}`, 'user', r);
      expect(JSON.stringify(r.build())).not.toContain(key.slice(3));
    }
    expect(r.build().hits[0]).toMatchObject({ preview: expect.stringMatching(/^sk-…\(\d+\)$/) });
  });

  it('aggregates hits by kind, rule, action, where and token', () => {
    const v = vault();
    const r = new MaskReportBuilder();
    v.mask(`${KEY} ${KEY}`, 'user', r);
    v.mask(KEY, 'user', r);
    expect(r.build().hits).toHaveLength(1);
    expect(r.build().hits[0].count).toBe(3);
  });

  describe('shape', () => {
    const shaped = () => vault({ secrets: { enabled: true, action: 'mask', shape: true } });

    it('keeps prefix, length, separators and char classes', () => {
      const v = shaped();
      const fake = v.mask(KEY, 'user', new MaskReportBuilder());
      expect(fake).not.toBe(KEY);
      expect(fake.startsWith('sk-proj-')).toBe(true);
      expect(fake).toHaveLength(KEY.length);
      const cls = (c: string) =>
        /[A-Z]/.test(c) ? 'A' : /[a-z]/.test(c) ? 'a' : /\d/.test(c) ? '0' : c;
      expect([...fake].map(cls)).toEqual([...KEY].map(cls));
      expect(v.restore(`x ${fake} y`)).toBe(`x ${KEY} y`);
      expect(shaped().mask(KEY, 'user', new MaskReportBuilder())).toBe(fake);
    });

    it('falls back to placeholder for non-shapeable values', () => {
      const v = shaped();
      expect(v.mask('password="hunter2 hunter2"', 'user', new MaskReportBuilder())).toMatch(
        /\{\{PASSWORD_/
      );
    });
  });

  describe('holdLength', () => {
    it('holds partial placeholders and known fake prefixes only', () => {
      const v = vault({ secrets: { enabled: true, action: 'mask', shape: true } });
      const fake = v.mask(KEY, 'user', new MaskReportBuilder());
      expect(v.holdLength('hello {{API_KE')).toBe('{{API_KE'.length);
      expect(v.holdLength('hello {')).toBe(1);
      expect(v.holdLength('hello {{API_KEY_abcdefgh}}')).toBe(0);
      expect(v.holdLength('hello {{ not a placeholder')).toBe(0);
      expect(v.holdLength(`token ${fake.slice(0, 12)}`)).toBe(12);
      expect(v.holdLength(`obj.${fake.slice(0, 12)}`)).toBe(12);
      expect(v.holdLength(`token ${fake}`)).toBe(fake.length);
      expect(v.holdLength(`token ${fake}\n`)).toBe(0);
      expect(v.holdLength(`token ${fake}X`)).toBe(0);
      expect(v.holdLength('token skx')).toBe(0);
    });

    it('holds long (>48 char) shape fake prefixes and bare placeholder tails', () => {
      const v = vault({ secrets: { enabled: true, action: 'mask', shape: true } });
      const longKey = `pypi-${'Ab12Cd34Ef'.repeat(6)}`;
      const longFake = v.mask(longKey, 'user', new MaskReportBuilder());
      expect(longFake.length).toBeGreaterThan(48);
      expect(v.holdLength(`k=${longFake.slice(0, 55)}`)).toBe(55);
      expect(v.holdLength(`k=${longFake}`)).toBe(longFake.length);
      expect(v.holdLength(`k=${longFake} `)).toBe(0);

      const pv = vault();
      const placeholder = pv.mask(KEY, 'user', new MaskReportBuilder());
      const bare = placeholder.slice(2, -2);
      expect(pv.holdLength(`use ${bare.slice(0, 12)}`)).toBe(12);
      expect(pv.holdLength(`use ${bare}`)).toBe(bare.length);
      expect(pv.holdLength(`use ${bare} `)).toBe(0);
      expect(pv.holdLength(`use ${bare}X`)).toBe(0);
    });
  });
});
