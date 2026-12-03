export type MemoryMessage = {
  seq: number;
  author: 'user' | 'agent' | 'tool' | 'runtime' | 'unknown';
  text: string;
};

export type MemoryTimelineMessage = MemoryMessage & {
  turnId?: string;
  messageId?: string;
  timestamp?: string;
  runtimeAssignment?: true;
  tool?: {
    kind: string;
    name: string;
    status: string;
    exitCode?: number;
    filePath?: string;
  };
};
