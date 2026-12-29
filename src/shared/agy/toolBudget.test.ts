import { describe, expect, it } from 'vitest';
import {
  AGY_FUNCTION_NAME_MAX,
  AGY_TOOL_NAME_MAX,
  agyToolTokens,
  fitAgyTools,
  sanitizeAgyToolSchema,
  shortenAgyToolNames,
} from './toolBudget';

describe('sanitizeAgyToolSchema', () => {
  it('inlines local $ref and allOf, normalizes const/oneOf, adds array items, and downgrades non-RE2 patterns', () => {
    const raw = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      $defs: {
        Target: {
          type: 'object',
          properties: {
            file: { type: 'string', pattern: '^(?!\\.git/).+$' },
          },
          required: ['file'],
        },
      },
      allOf: [{ $ref: '#/$defs/Target' }],
      properties: {
        tags: { type: 'array' },
        mode: { const: 'strict' },
        emptyConst: { const: '' },
        choice: {
          oneOf: [
            { type: 'object', properties: { url: { type: 'string' } } },
            { type: 'object', properties: { id: { type: 'number' } } },
          ],
        },
      },
      required: ['file', 'tags', 'missingProp'],
    };

    const cleaned = sanitizeAgyToolSchema(raw);
    expect(cleaned).not.toHaveProperty('$schema');
    expect(cleaned).not.toHaveProperty('$defs');
    expect(cleaned).not.toHaveProperty('allOf');

    const props = cleaned.properties as Record<string, Record<string, unknown>>;
    expect(props.file?.type).toBe('string');
    // 非 RE2 的负向先行断言 (?!...) 被移入 description，不再留 pattern 触发后端 400
    expect(props.file).not.toHaveProperty('pattern');
    expect(String(props.file?.description)).toContain('Pattern: ^(?!\\.git/).+$');

    // 无 items 的 array 自动补齐 items: {}
    expect(props.tags).toEqual({ type: 'array', items: {} });

    // 非空 const 转单元素 enum，空字符串 const 退化为无 enum
    expect(props.mode?.enum).toEqual(['strict']);
    expect(props.emptyConst).not.toHaveProperty('enum');

    // oneOf 转为 anyOf 并在 description 中补充 Variants 契约提示
    expect(Array.isArray(props.choice?.anyOf)).toBe(true);
    expect(String(props.choice?.description)).toContain('Variants: {url} | {id}');

    // 悬空的 missingProp 从 required 中剔除
    expect(cleaned.required).toEqual(['file', 'tags']);
  });
});

describe('shortenAgyToolNames', () => {
  it('shortens names exceeding 55 chars deterministically without collisions and leaves shorter names intact', () => {
    const longA = 'mcp__plugin_enterprise_suite_github_actions__trigger_deployment_workflow_alpha';
    const longB = 'mcp__plugin_enterprise_suite_github_actions__trigger_deployment_workflow_beta1';
    const mapped = shortenAgyToolNames([
      { name: 'subagent', description: 'Run subagent' },
      { name: longA, description: 'Alpha deploy' },
      { name: longB, description: 'Beta deploy' },
    ]);

    expect(mapped.tools[0]?.name).toBe('subagent');
    const shortA = mapped.tools[1]!.name;
    const shortB = mapped.tools[2]!.name;
    expect(shortA.length).toBeLessThanOrEqual(AGY_TOOL_NAME_MAX);
    expect(`mcp_enso_${shortA}`.length).toBeLessThanOrEqual(AGY_FUNCTION_NAME_MAX);
    expect(shortA).not.toBe(shortB);
    expect(mapped.tools[1]?.description).toContain(`Original tool name: ${longA}.`);
    expect(mapped.toOriginal.get(shortA)).toBe(longA);
    expect(mapped.toOriginal.get(shortB)).toBe(longB);
    expect(mapped.toOriginal.get('subagent')).toBe('subagent');
  });
});

describe('fitAgyTools', () => {
  it('preserves every tool name and schema structure while trimming descriptions to fit the token budget', () => {
    const verboseTools = Array.from({ length: 8 }, (_, idx) => ({
      name: `tool_${idx}`,
      description: `${`Detailed tool ${idx} explanation. `.repeat(40)}\nExamples:\n- foo\n- bar`,
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        title: 'DecorativeTitle',
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'A user property actually named title that must stay. '.repeat(20),
          },
          payload: {
            type: 'object',
            description: 'Variants: {a} | {b}. Critical open-object contract details. '.repeat(15),
          },
        },
        required: ['title'],
      },
    }));

    const budget = 900;
    const fitted = fitAgyTools(verboseTools, budget);
    expect(fitted).toHaveLength(8);
    const totalTokens = fitted.reduce((sum, t) => sum + agyToolTokens(JSON.stringify(t)), 0);
    expect(totalTokens).toBeLessThanOrEqual(budget);

    for (let i = 0; i < fitted.length; i += 1) {
      const item = fitted[i]!;
      expect(item.name).toBe(`tool_${i}`);
      expect(item.inputSchema).not.toHaveProperty('$schema');
      expect(item.inputSchema).not.toHaveProperty('title');
      const props = item.inputSchema.properties as Record<string, Record<string, unknown>>;
      // 名为 title 的业务参数本身绝不被当装饰键误删
      expect(props.title?.type).toBe('string');
      expect(item.inputSchema.required).toEqual(['title']);
      // 契约型属性（11x 权重）保留完整度显著高于普通属性
      expect(String(props.payload?.description ?? '').length).toBeGreaterThan(30);
    }
  });
});
