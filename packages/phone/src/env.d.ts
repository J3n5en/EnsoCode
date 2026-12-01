/// <reference types="vite/client" />

export {};

declare global {
  /** 构建时注入的 git commit 短哈希（vite define，见 vite.config.ts） */
  const __COMMIT__: string;
}
