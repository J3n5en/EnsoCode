import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createAppWindow: vi.fn(),
  attachAppCloseConfirm: vi.fn(),
  refreshRemoteLeadership: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
}));
vi.mock('./createAppWindow', () => ({
  createAppWindow: mocks.createAppWindow,
  getWindowWebContents: vi.fn(),
  sendToWindow: vi.fn(),
}));
vi.mock('../services/appCloseConfirm', () => ({
  attachAppCloseConfirm: mocks.attachAppCloseConfirm,
}));
vi.mock('../services/nodeRemote', () => ({
  switchNode: vi.fn(),
}));
vi.mock('../services/remoteRenderer/senders', () => ({
  isRemoteMainSender: vi.fn(() => false),
}));
vi.mock('../services/remoteRenderer', () => ({
  refreshRemoteLeadership: mocks.refreshRemoteLeadership,
}));
vi.mock('./verifyLaunch', () => ({
  presentWindow: vi.fn(),
}));

import { createMainWindow } from './MainWindow';

describe('createMainWindow', () => {
  beforeEach(() => {
    mocks.createAppWindow.mockReset().mockReturnValue({
      on: vi.fn(),
      isDestroyed: () => false,
    });
    mocks.attachAppCloseConfirm.mockReset();
    mocks.refreshRemoteLeadership.mockReset();
  });

  it('passes minWidth 400 and minHeight 600 to createAppWindow', () => {
    createMainWindow();
    expect(mocks.createAppWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        entry: 'index',
        minWidth: 400,
        minHeight: 600,
      })
    );
  });
});
