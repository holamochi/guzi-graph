/** A file of a cloud workspace, without its content. */
export interface StoredFile {
  id: string;
  workspaceId: string;
  workspaceName: string;
  /** Folders and file name, separated by "/". */
  path: string;
  kind: "canvas" | "presentation";
  revision: number;
  size: number;
  updatedAt: number;
}

export interface StoredWorkspace {
  id: string;
  name: string;
  folders: string[];
  files: StoredFile[];
}

/**
 * The files of the user a call was made for. The engine never learns who that
 * is: the service answers these requests for the user of the call.
 */
export interface Store {
  list(): Promise<StoredWorkspace[]>;
  read(input: { id: string }): Promise<StoredFile & { content: string }>;
  create(input: {
    workspaceId?: string;
    path: string;
    content: string;
  }): Promise<StoredFile>;
  write(input: {
    id: string;
    baseRevision: number;
    content: string;
  }): Promise<StoredFile>;
}
