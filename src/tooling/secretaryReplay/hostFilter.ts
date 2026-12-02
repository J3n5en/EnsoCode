import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HostFilter } from './types';

export const identityFilter: HostFilter = (turn) => turn;

export interface LoadedHostFilter {
  name: string | null;
  filter: HostFilter;
}

/**
 * --host-filter <module>：模块默认导出（或具名导出 hostFilter）一个 (turn, history) => InboundTurn | null；
 * null 表示事件在源头被宿主过滤，不投给秘书。未给时为恒等。
 */
export async function loadHostFilter(
  spec: string | undefined,
  cwd = process.cwd()
): Promise<LoadedHostFilter> {
  if (!spec) return { name: null, filter: identityFilter };
  const file = path.resolve(cwd, spec);
  const mod = (await import(pathToFileURL(file).href)) as {
    default?: unknown;
    hostFilter?: unknown;
  };
  const candidate =
    typeof mod.hostFilter === 'function'
      ? mod.hostFilter
      : typeof mod.default === 'function'
        ? mod.default
        : typeof (mod.default as { default?: unknown } | undefined)?.default === 'function'
          ? (mod.default as { default: unknown }).default
          : null;
  if (typeof candidate !== 'function')
    throw new Error(`host filter ${spec} must export a function (default or hostFilter)`);
  return { name: path.relative(cwd, file) || spec, filter: candidate as HostFilter };
}
