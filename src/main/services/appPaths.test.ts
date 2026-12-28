import { describe, expect, it, vi } from 'vitest';
import { leaveInstallDirCwd } from './appPaths';

describe('leaveInstallDirCwd', () => {
  const execPath = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\enso-code\\EnsoCode.exe';
  const targetDir = 'C:\\Users\\Alice\\AppData\\Roaming\\enso-code';

  it('switches cwd to userData when packaged on Windows and cwd is the install dir', () => {
    const mkdir = vi.fn();
    const chdir = vi.fn();

    const moved = leaveInstallDirCwd({
      platform: 'win32',
      isPackaged: true,
      execPath,
      targetDir,
      cwd: () => 'C:\\Users\\Alice\\AppData\\Local\\Programs\\ENSO-CODE\\',
      mkdir,
      chdir,
    });

    expect(moved).toBe(true);
    expect(mkdir).toHaveBeenCalledWith(targetDir);
    expect(chdir).toHaveBeenCalledWith(targetDir);
  });

  it('switches cwd when cwd is a subdirectory inside the install dir', () => {
    const mkdir = vi.fn();
    const chdir = vi.fn();

    const moved = leaveInstallDirCwd({
      platform: 'win32',
      isPackaged: true,
      execPath,
      targetDir,
      cwd: () => 'C:\\Users\\Alice\\AppData\\Local\\Programs\\enso-code\\resources\\bin',
      mkdir,
      chdir,
    });

    expect(moved).toBe(true);
    expect(chdir).toHaveBeenCalledWith(targetDir);
  });

  it('does not touch cwd for a sibling directory sharing the same prefix or another folder', () => {
    const chdir = vi.fn();

    expect(
      leaveInstallDirCwd({
        platform: 'win32',
        isPackaged: true,
        execPath,
        targetDir,
        cwd: () => 'C:\\Users\\Alice\\AppData\\Local\\Programs\\enso-code-other',
        mkdir: vi.fn(),
        chdir,
      })
    ).toBe(false);

    expect(
      leaveInstallDirCwd({
        platform: 'win32',
        isPackaged: true,
        execPath,
        targetDir,
        cwd: () => 'D:\\Projects\\repo',
        mkdir: vi.fn(),
        chdir,
      })
    ).toBe(false);

    expect(chdir).not.toHaveBeenCalled();
  });

  it('is a no-op outside packaged Windows builds', () => {
    const chdir = vi.fn();

    expect(
      leaveInstallDirCwd({
        platform: 'darwin',
        isPackaged: true,
        execPath,
        targetDir,
        cwd: () => 'C:\\Users\\Alice\\AppData\\Local\\Programs\\enso-code',
        mkdir: vi.fn(),
        chdir,
      })
    ).toBe(false);

    expect(
      leaveInstallDirCwd({
        platform: 'win32',
        isPackaged: false,
        execPath,
        targetDir,
        cwd: () => 'C:\\Users\\Alice\\AppData\\Local\\Programs\\enso-code',
        mkdir: vi.fn(),
        chdir,
      })
    ).toBe(false);

    expect(chdir).not.toHaveBeenCalled();
  });

  it('logs and returns false without throwing when chdir fails', () => {
    const warn = vi.fn();
    const err = new Error('EACCES');

    const moved = leaveInstallDirCwd({
      platform: 'win32',
      isPackaged: true,
      execPath,
      targetDir,
      cwd: () => 'C:\\Users\\Alice\\AppData\\Local\\Programs\\enso-code',
      mkdir: vi.fn(),
      chdir: () => {
        throw err;
      },
      warn,
    });

    expect(moved).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('failed to leave install dir cwd'),
      err
    );
  });
});
