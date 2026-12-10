import { pluginError } from './process';

export const DEFAULT_COMMAND_ROUTE_PRIORITY = 0;
export const DEFAULT_COMMAND_ROUTE_SCOPE = 'global';

export interface RouteDeclinedMarker {
  handled: false;
  reason?: string;
}

export interface CommandRouteRegistration<TContext = unknown, TResult = unknown> {
  pluginId: string;
  route: string;
  scope?: string;
  /** 路由优先级，数值越大优先级越高，默认 0 */
  priority?: number;
  handler: (ctx: TContext) => Promise<TResult> | TResult;
}

export interface RegisteredCommandRoute<TContext = unknown, TResult = unknown> {
  pluginId: string;
  route: string;
  scope: string;
  priority: number;
  handler: (ctx: TContext) => Promise<TResult> | TResult;
}

function isDeclinedResult(value: unknown): value is RouteDeclinedMarker {
  return (
    typeof value === 'object' &&
    value !== null &&
    'handled' in value &&
    (value as { handled?: unknown }).handled === false
  );
}

function normalizeScope(scope?: string): string {
  if (scope === undefined) return DEFAULT_COMMAND_ROUTE_SCOPE;
  const trimmed = scope.trim();
  if (!trimmed || trimmed.length > 64) {
    throw pluginError('INVALID_ARGS', `路由 scope 不合法：${String(scope)}`);
  }
  return trimmed;
}

function normalizeRoute(route: string): string {
  const trimmed = route.trim();
  if (!trimmed || trimmed.length > 128) {
    throw pluginError('INVALID_ARGS', `路由名称不合法：${String(route)}`);
  }
  return trimmed;
}

export function normalizeRoutePriority(priority?: unknown): number {
  if (priority === undefined) return DEFAULT_COMMAND_ROUTE_PRIORITY;
  if (typeof priority !== 'number' || !Number.isSafeInteger(priority)) {
    throw pluginError('INVALID_ARGS', `路由 priority 必须是安全整数：${String(priority)}`);
  }
  return priority;
}

function routeKey(scope: string, route: string): string {
  return `${scope}\u0000${route}`;
}

/**
 * 插件命令/路由优先级派发器：
 * - 显式优先级语义（默认 0，数值越大优先级越高）
 * - 同作用域 + 同路由 + 同优先级重复注册直接显式报错，绝不依赖加载顺序静默覆盖
 * - 派发仅命中唯一最高优先级 handler；高优先级失败或拒收时绝不静默降级给低优先级 handler
 */
export class PluginCommandRouter<TContext = unknown, TResult = unknown> {
  private readonly routes = new Map<string, RegisteredCommandRoute<TContext, TResult>[]>();

  register(entry: CommandRouteRegistration<TContext, TResult>): () => void {
    const scope = normalizeScope(entry.scope);
    const route = normalizeRoute(entry.route);
    const priority = normalizeRoutePriority(entry.priority);
    const key = routeKey(scope, route);

    const bucket = this.routes.get(key) ?? [];
    const conflict = bucket.find((item) => item.priority === priority);
    if (conflict) {
      throw pluginError(
        'ROUTE_PRIORITY_CONFLICT',
        `路由冲突：scope="${scope}" route="${route}" priority=${priority} 已被插件 "${conflict.pluginId}" 注册，拒绝 "${entry.pluginId}" 覆盖`
      );
    }

    const record: RegisteredCommandRoute<TContext, TResult> = {
      pluginId: entry.pluginId,
      route,
      scope,
      priority,
      handler: entry.handler,
    };
    const nextBucket = [...bucket, record].sort((a, b) => b.priority - a.priority);
    this.routes.set(key, nextBucket);

    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const current = this.routes.get(key);
      if (!current) return;
      const filtered = current.filter((item) => item !== record);
      if (filtered.length === 0) this.routes.delete(key);
      else this.routes.set(key, filtered);
    };
  }

  unregister(pluginId: string, route?: string, scope?: string): boolean {
    let removed = false;
    const normalizedRoute = route !== undefined ? route.trim() : undefined;
    const normalizedScope = scope !== undefined ? scope.trim() : undefined;
    for (const [key, bucket] of [...this.routes.entries()]) {
      const next = bucket.filter((item) => {
        if (item.pluginId !== pluginId) return true;
        if (normalizedRoute !== undefined && item.route !== normalizedRoute) return true;
        if (normalizedScope !== undefined && item.scope !== normalizedScope) return true;
        return false;
      });
      if (next.length !== bucket.length) {
        removed = true;
        if (next.length === 0) this.routes.delete(key);
        else this.routes.set(key, next);
      }
    }
    return removed;
  }

  clear(pluginId: string): boolean {
    return this.unregister(pluginId);
  }

  resolve(
    route: string,
    scope = DEFAULT_COMMAND_ROUTE_SCOPE
  ): RegisteredCommandRoute<TContext, TResult> | undefined {
    const key = routeKey(normalizeScope(scope), normalizeRoute(route));
    return this.routes.get(key)?.[0];
  }

  list(scope?: string): RegisteredCommandRoute<TContext, TResult>[] {
    const normalizedScope = scope !== undefined ? normalizeScope(scope) : undefined;
    const out: RegisteredCommandRoute<TContext, TResult>[] = [];
    for (const bucket of this.routes.values()) {
      for (const item of bucket) {
        if (normalizedScope === undefined || item.scope === normalizedScope) {
          out.push(item);
        }
      }
    }
    return out;
  }

  /**
   * 严格优先级派发：仅调用最高优先级 handler。
   * 若最高优先级 handler 抛出异常或返回 `{ handled: false }` 拒收，立即报错，绝不降级给低优先级 handler。
   */
  async dispatch(route: string, ctx: TContext, options?: { scope?: string }): Promise<TResult> {
    const scope = normalizeScope(options?.scope);
    const normalizedRoute = normalizeRoute(route);
    const winner = this.resolve(normalizedRoute, scope);
    if (!winner) {
      throw pluginError(
        'ROUTE_NOT_FOUND',
        `未找到路由处理器：scope="${scope}" route="${normalizedRoute}"`
      );
    }

    const result = await winner.handler(ctx);
    if (isDeclinedResult(result)) {
      throw pluginError(
        'ROUTE_DECLINED',
        `高优先级路由处理器拒绝处理（不降级）：scope="${scope}" route="${normalizedRoute}" plugin="${winner.pluginId}" priority=${winner.priority}${result.reason ? ` (${result.reason})` : ''}`
      );
    }
    return result;
  }
}
