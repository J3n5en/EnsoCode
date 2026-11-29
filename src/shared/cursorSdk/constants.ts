export const CURSOR_SDK_API_ID = 'cursor-sdk' as const;
export const CURSOR_SDK_BASE_URL = 'https://api.cursor.com' as const;
export const CURSOR_SDK_VERSION = '1.5.2' as const;
export const CURSOR_SDK_DIR_NAME = 'cursor-sdk' as const;

export interface CursorSdkPackageSpec {
  readonly name: string;
  readonly tarballPath: string;
  readonly integrity: string;
}

const COMMON_PACKAGES: readonly CursorSdkPackageSpec[] = [
  {
    name: '@cursor/sdk',
    tarballPath: '/@cursor/sdk/-/sdk-1.5.2.tgz',
    integrity:
      'sha512-cJVKICD9Rj+WeBt/bZ7+6j4UnkRFHFOXDQHoQLgaF8PU1ybneJBYizSSU6dCvob9RwoXTFGEAfWjBSxXKdRDxQ==',
  },
  {
    name: '@statsig/js-client',
    tarballPath: '/@statsig/js-client/-/js-client-3.31.0.tgz',
    integrity:
      'sha512-LFa5E0LjT6sTfZv3sNGoyRLSZ1078+agdgOA+Vm1ecjG+KbSOfBLTW7hMwimrJ29slRwbYDzbtKaPJo/R37N2g==',
  },
  {
    name: '@statsig/client-core',
    tarballPath: '/@statsig/client-core/-/client-core-3.31.0.tgz',
    integrity:
      'sha512-SuxQD6TmVszPG7FoMKwTk/uyBuVFk7XnxI3T/E0uyb7PL7GNjONtfsoh+NqBBVUJVse0CUeSFfgJPoZy1ZOslQ==',
  },
  {
    name: 'zod',
    tarballPath: '/zod/-/zod-4.4.3.tgz',
    integrity:
      'sha512-ytENFjIJFl2UwYglde2jchW2Hwm4GJFLDiSXWdTrJQBIN9Fcyp7n4DhxJEiWNAJMV1/BqWfW/kkg71UDcHJyTQ==',
  },
];

const PLATFORM_PACKAGES: Readonly<Record<string, CursorSdkPackageSpec>> = {
  'darwin-arm64': {
    name: '@cursor/sdk-darwin-arm64',
    tarballPath: '/@cursor/sdk-darwin-arm64/-/sdk-darwin-arm64-1.5.2.tgz',
    integrity:
      'sha512-j5ffFDbpJeM0Ea4JFOU5TJFMlj6EpB1yXh/POMXvyh4z4VscPQao2rc/nbhHKZg9B0CcqKtW682FiK/gvjIklQ==',
  },
  'darwin-x64': {
    name: '@cursor/sdk-darwin-x64',
    tarballPath: '/@cursor/sdk-darwin-x64/-/sdk-darwin-x64-1.5.2.tgz',
    integrity:
      'sha512-OWRw1ya6bjasiVhLNfbiCHpD6UUciJTUSvKZuuDAuZo8RpjiFqD9VhaA4TwjqdMVZIgwMTkXWQhn3ZxfZsVupQ==',
  },
  'linux-arm64': {
    name: '@cursor/sdk-linux-arm64',
    tarballPath: '/@cursor/sdk-linux-arm64/-/sdk-linux-arm64-1.5.2.tgz',
    integrity:
      'sha512-ggM4g82XAlxqBo6v8BMAn+WsSNlb4Fx5+iUAZ5fUPe2Nvv+NXMqL/eQtX8is/L8muYwYlILVf8BRxD01T9bN1g==',
  },
  'linux-x64': {
    name: '@cursor/sdk-linux-x64',
    tarballPath: '/@cursor/sdk-linux-x64/-/sdk-linux-x64-1.5.2.tgz',
    integrity:
      'sha512-XdOFdMUuKQptHiPbhxMJ0fApoAiByqvt/kaTxLZ0fllWVv6XBY3AH4mTq5doyn/PZlUmMqsvP0xeMusUmn5/5w==',
  },
  'win32-x64': {
    name: '@cursor/sdk-win32-x64',
    tarballPath: '/@cursor/sdk-win32-x64/-/sdk-win32-x64-1.5.2.tgz',
    integrity:
      'sha512-rA1i+VxKkiUn80jKJRqmEpTOURxcP6R9seksjPO2OSD1KYxuLTRf0k3of6anIeNKrrTNP1bVO8L1t5ku5szaDg==',
  },
};

export const CURSOR_SDK_PACKAGES = {
  version: CURSOR_SDK_VERSION,
  common: COMMON_PACKAGES,
  platforms: PLATFORM_PACKAGES,
} as const;

export function cursorSdkPlatformPackage(
  platform: string,
  arch: string
): CursorSdkPackageSpec | null {
  if (platform === 'win32' && arch === 'arm64') {
    return PLATFORM_PACKAGES['win32-x64'] ?? null;
  }
  return PLATFORM_PACKAGES[`${platform}-${arch}`] ?? null;
}
