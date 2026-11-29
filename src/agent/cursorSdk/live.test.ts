// 真机核对：CURSOR_SDK_LIVE_KEY=grok_... pnpm vitest run src/agent/cursorSdk/live.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CURSOR_SDK_API_ID } from '@shared/cursorSdk/constants';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
import { describe, expect, it } from 'vitest';
import { cursorSdkStatus, installCursorSdk } from '../../main/services/cursorSdkInstall';
import { streamCursorSdk } from './provider';
import { loadCursorSdkModule } from './sdkLoader';
import { attachCursorSdkBridgeToSession } from './sessionBridge';

const liveKey = process.env.CURSOR_SDK_LIVE_KEY?.trim() ?? '';

describe.skipIf(!liveKey)('cursorSdk live multi-vendor verification', () => {
  it('installs real @cursor/sdk and runs autonomous EnsoCode tool calls across two vendor models', async () => {
    if (process.env.HTTP_PROXY || process.env.HTTPS_PROXY) {
      setGlobalDispatcher(
        new EnvHttpProxyAgent({
          httpProxy: process.env.HTTP_PROXY,
          httpsProxy: process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY,
          headersTimeout: 0,
          bodyTimeout: 0,
        })
      );
    }

    const cacheRoot = path.join(os.tmpdir(), 'enso-cursor-sdk-live-cache');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-cursor-sdk-live-'));
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'secret.txt'), 'LIVE_TOKEN=COBALT-99\n', 'utf8');

    try {
      if (!cursorSdkStatus(cacheRoot).installed) {
        fs.mkdirSync(cacheRoot, { recursive: true });
        await installCursorSdk({
          agentDataDir: cacheRoot,
          fetch: (url) => fetch(url),
        });
      }
      expect(cursorSdkStatus(cacheRoot).installed).toBe(true);

      const sdk = await loadCursorSdkModule(cacheRoot);
      const allModels = await sdk.Cursor.models.list({ apiKey: liveKey });
      const nonMaxModels = allModels.filter(
        (m) => !m.variants || m.variants.length === 0 || m.variants.some((v) => !v.isMaxMode)
      );
      console.log(
        '[live] non-max models:',
        nonMaxModels.map((m) => m.id)
      );

      const runWithModel = async (modelId: string, tag: string) => {
        const messages: Array<Record<string, unknown>> = [];
        const listeners = new Set<(ev: Record<string, unknown>) => void>();
        const appended: unknown[] = [];
        let toolCallsExecuted = 0;

        const tools = [
          {
            name: 'read',
            description: 'Read file content from workspace',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string', description: 'Relative file path' } },
              required: ['path'],
            },
            execute: async (_id: string, params: Record<string, unknown>) => {
              toolCallsExecuted += 1;
              const content = fs.readFileSync(path.join(workspace, String(params.path)), 'utf8');
              return { content: [{ type: 'text', text: content }] };
            },
          },
        ];

        const emit = (ev: Record<string, unknown>) => {
          for (const l of listeners) l(ev);
        };

        const session = {
          agent: {
            state: { messages, tools },
            streamFunction: (m: unknown, c: unknown, o: unknown) =>
              streamCursorSdk(m as never, c as never, o as never),
            steer: () => {},
          },
          messages,
          thinkingLevel: 'medium',
          _emit: emit,
          subscribe: (l: (ev: Record<string, unknown>) => void) => {
            listeners.add(l);
            return () => listeners.delete(l);
          },
          dispose: () => {},
          sessionManager: {
            appendMessage: (m: unknown) => appended.push(m),
          },
        };

        attachCursorSdkBridgeToSession(session as never, {
          ensoSessionId: `live-${tag}`,
          cwd: workspace,
          sessionDir: root,
          agentDataDir: cacheRoot,
          planActive: () => false,
        });

        messages.push({
          role: 'user',
          content: [
            {
              type: 'text',
              text: '请调用 read 工具读取 secret.txt，并只回复里面的 LIVE_TOKEN 值。',
            },
          ],
        });

        const stream = session.agent.streamFunction(
          { id: modelId, name: modelId, provider: 'cursor-live', api: CURSOR_SDK_API_ID },
          { messages: [...messages] },
          { apiKey: liveKey, convertToLlm: (x: unknown) => x }
        );
        const final = await stream.result();
        messages.push(final as unknown as Record<string, unknown>);
        emit({ type: 'message_end', message: final });
        return { final, toolCallsExecuted, appendedCount: appended.length };
      };

      // Vendor 1: Cursor Composer
      const v1 = await runWithModel('composer-2.5', 'composer');
      console.log('[live] vendor 1 composer-2.5:', v1.final.stopReason, v1.final.content);
      expect(v1.final.stopReason).toBe('stop');
      expect(v1.toolCallsExecuted).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(v1.final.content)).toContain('COBALT-99');

      // Vendor 2: Prioritize distinct vendors (GLM / DeepSeek / OpenAI / Google / Anthropic)
      const preferredSecond = [
        'gpt-5.4-mini',
        'gemini-3.8-flash',
        'claude-haiku-4-5',
        'glm-5p3-flash',
        'deepseek-v41-flash-1017',
      ].filter((id) => nonMaxModels.some((m) => m.id === id));
      let secondSucceeded: string | undefined;
      for (const cand of preferredSecond) {
        const v2 = await runWithModel(cand, `v2-${cand}`);
        console.log(
          `[live] vendor 2 candidate ${cand}:`,
          v2.final.stopReason,
          v2.final.errorMessage,
          v2.final.content
        );
        if (v2.final.stopReason === 'stop' && v2.toolCallsExecuted >= 1) {
          expect(JSON.stringify(v2.final.content)).toContain('COBALT-99');
          secondSucceeded = cand;
          break;
        }
      }
      console.log('[live] verified second vendor model:', secondSucceeded);
      expect(secondSucceeded).toBeTruthy();
    } finally {
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Windows 工作目录句柄延迟释放时不阻断测试收尾
      }
    }
  }, 240_000);
});
