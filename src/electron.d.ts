export interface LiveSyncFolderSelection {
  canceled: boolean;
  folderPath?: string;
}

export interface LiveSyncFileRequest {
  folderPath: string;
  relativePath: string;
}

export interface LiveSyncWriteRequest extends LiveSyncFileRequest {
  data: Uint8Array | string;
}

export interface LiveSyncAPI {
  selectFolder(): Promise<LiveSyncFolderSelection>;
  /** Verify a saved directory before writing or deleting files in a new session. */
  verifyFolder(folderPath: string): Promise<boolean>;
  writeFile(request: LiveSyncWriteRequest): Promise<void>;
  deleteFile(request: LiveSyncFileRequest): Promise<void>;
}

declare global {
  interface Window {
    electronAPI?: {
      liveSync: LiveSyncAPI;
    };
  }
}
