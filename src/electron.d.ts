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

export interface ExternalEditorOpenRequest {
  sessionId: string;
  fileName: string;
  pngBytes: Uint8Array;
  preferredAppPath?: string;
}

export interface ExternalEditorFileUpdate {
  sessionId: string;
  pngBytes: Uint8Array;
}

export interface ExternalEditorAPI {
  /** A session ID must be stopped before it can be reused. */
  openTexture(request: ExternalEditorOpenRequest): Promise<void>;
  /** Omit sessionId to close all external edits owned by this renderer. */
  stopWatching(request?: { sessionId?: string }): Promise<void>;
  notifySelfWrite(request: { sessionId: string }): Promise<void>;
  onFileUpdated(callback: (update: ExternalEditorFileUpdate) => void): () => void;
}

declare global {
  interface Window {
    electronAPI?: {
      liveSync: LiveSyncAPI;
      externalEditor?: ExternalEditorAPI;
    };
  }
}
