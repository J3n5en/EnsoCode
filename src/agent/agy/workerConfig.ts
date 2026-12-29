import type { AgyModelOption } from '@shared/agy/types';

export interface AgyWorkerConfig {
  binaryPath: string;
  skipPermissions: boolean;
  takeoverTools: boolean;
  models: AgyModelOption[];
}

export type AgyWorkerConfigInput = Omit<AgyWorkerConfig, 'takeoverTools'> & {
  takeoverTools?: boolean;
};

const EMPTY: AgyWorkerConfig = {
  binaryPath: '',
  skipPermissions: false,
  takeoverTools: false,
  models: [],
};

let current: AgyWorkerConfig = EMPTY;

export function getAgyWorkerConfig(): AgyWorkerConfig {
  return current;
}

export function setAgyWorkerConfig(next: AgyWorkerConfigInput): void {
  current = {
    binaryPath: next.binaryPath.trim(),
    skipPermissions: next.skipPermissions === true,
    takeoverTools: next.takeoverTools === true,
    models: next.models.filter((model) => model.id),
  };
}
