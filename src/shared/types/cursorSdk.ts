export interface CursorSdkStatus {
  supported: boolean;
  installed: boolean;
  version: string;
}

export interface CursorSdkActionResult {
  ok: boolean;
  status: CursorSdkStatus;
  error?: string;
}
