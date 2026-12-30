/** 所有路径都是当前对话工作目录内的相对路径，目录分隔符统一为 /。 */
export type WorkspaceEntry = { kind: 'directory' | 'file'; path: string };

export interface WorkspaceFileMethods {
  'workspace.files': {
    params: { threadId: string; path?: string; query?: string; offset?: number };
    result: { entries: WorkspaceEntry[]; nextOffset?: number; limited: boolean };
  };
  'workspace.preview': {
    params: { threadId: string; path: string };
    result: { path: string; bytes: number } & (
      | { kind: 'text'; text: string; redacted: boolean }
      | { kind: 'binary' | 'large' }
    );
  };
}
