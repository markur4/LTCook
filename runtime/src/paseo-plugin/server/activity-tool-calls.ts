import type { PaseoAgentHandle } from '@getpaseo/client';
import type {
  ActivityAnchor,
  ToolCall,
  ToolCallDetails,
  ToolOutputCompressionDetails,
} from '../shared/activity';
import {
  findActivityOccurrence,
  timelineAnchor,
  timelineTime,
  type TimelineItem,
} from './activity-uses';

type NativeToolCall = Extract<TimelineItem, { type: 'tool_call' }>;
type ToolCallSummary = Pick<ToolCall, 'kind' | 'executable' | 'description' | 'preview'>;
type AvailableDetails = Extract<ToolCallDetails, { kind: 'available' }>;
type ToolCallAddress = { workspaceId: string; agentId: string; occurrence: ActivityAnchor };
export type ToolOutputCompressionLookup = (
  address: ToolCallAddress,
) => ToolOutputCompressionDetails | undefined | Promise<ToolOutputCompressionDetails | undefined>;

const maxCommandLength = 4096;
const maxSummaryLength = 96;
const shellNames = new Set(['bash', 'dash', 'sh', 'zsh']);
const commandWrappers = new Set(['exec', 'nohup', 'time']);
const fileReaders = new Set(['cat', 'head', 'tail']);
const safeSubcommands = new Map<string, ReadonlySet<string>>([
  ['git', new Set(['add', 'branch', 'diff', 'log', 'show', 'status', 'worktree'])],
  ['bun', new Set(['build', 'install', 'run', 'test', 'x'])],
  ['uv', new Set(['build', 'run', 'sync', 'venv'])],
  ['docker', new Set(['build', 'compose', 'ps', 'run'])],
  ['just', new Set(['build', 'check', 'test'])],
]);
const sensitiveName = /(?:auth|credential|passwd|password|secret|token|key|cookie|\.env)/i;

function executableName(word: string): string | undefined {
  const file = word.replace(/^[a-zA-Z]:(?=[\\/])/, '');
  if (/[$~*?{}\[\]:]/.test(file)) return undefined;
  const name = file
    .split(/[\\/]/)
    .at(-1)
    ?.replace(/\.exe$/i, '');
  if (name && /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,47}$/.test(name) && !sensitiveName.test(name)) {
    return name;
  }
}

function filenamePreview(file: string | undefined): string | undefined {
  if (!file || file.startsWith('-') || sensitiveName.test(file)) return undefined;
  const name = file.split(/[\\/]/).at(-1);
  if (name && /^[\w][\w.-]{0,55}\.[a-zA-Z][a-zA-Z0-9]{0,9}$/.test(name)) {
    return name;
  }
}

// > Recognize words and single pipes only. Shell control syntax and substitutions are ambiguous.
function shellWords(command: string): string[][] | undefined {
  if (command.length > maxCommandLength || /[\r\n]/.test(command)) return undefined;
  const token =
    /[ \t]+|\||(?:'[^']*'|"(?:[^"\x60\\$]|\\.|[$](?!\())*"|\\[ \t'"\\|;&<>]|[^\s"'\\|;&<>()\x60#$]|[$](?!\())+/gy;
  const segments: string[][] = [[]];
  let index = 0;
  let next: RegExpExecArray | null;
  while ((next = token.exec(command))) {
    const word = next[0];
    index = token.lastIndex;
    if (word === '|') {
      segments.push([]);
    } else if (!/^[ \t]/.test(word)) {
      segments
        .at(-1)
        ?.push(
          word.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g, (_, single, double, escaped) =>
            typeof double === 'string'
              ? double.replace(/\\(["\\$\x60])/g, '$1')
              : (single ?? escaped),
          ),
        );
    }
  }
  if (index === command.length && segments.every((segment) => segment.length)) return segments;
}

type ShellOperation = { executable: string; preview?: string };

function shellPreview(executable: string, args: string[]): string | undefined {
  const first = args[0];
  if (first && safeSubcommands.get(executable)?.has(first)) return first;
  if (
    fileReaders.has(executable) &&
    args.every((arg) => !arg.startsWith('-') || /^-(?:-|\d+|[nAbEestTuv]+)$/.test(arg))
  ) {
    return filenamePreview(args.at(-1));
  }
  if (executable === 'jq') {
    const filterIndex = args.findIndex((arg) => !/^-[crRsSMejn]+$/.test(arg));
    if (
      filterIndex >= 0 &&
      args.length > filterIndex + 1 &&
      args.slice(filterIndex).every((arg) => !arg.startsWith('-'))
    ) {
      return filenamePreview(args.at(-1));
    }
  }
}

function shellOperations(command: string, depth = 0): ShellOperation[] | undefined {
  if (depth >= 4) return undefined;
  const segments = shellWords(command);
  if (!segments) return undefined;
  const operations: ShellOperation[] = [];
  for (const words of segments) {
    let index = 0;
    let executable: string | undefined;
    while (index < words.length) {
      const word = words[index++]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
      executable = executableName(word);
      if (!executable) return undefined;
      if (executable === 'env') {
        if (words[index] === '-i' || words[index] === '--ignore-environment') index++;
      } else if (executable === 'sudo') {
        if (words[index] === '-n' || words[index] === '--non-interactive') index++;
      } else if (executable === 'command') {
        if (words[index] === '-p') index++;
      } else if (!commandWrappers.has(executable)) {
        break;
      }
      if (words[index] === '--') index++;
      executable = undefined;
    }
    if (!executable) return undefined;
    const args = words.slice(index);
    if (shellNames.has(executable) && /^-(?:lc|c)$/.test(args[0] ?? '')) {
      const nested = args.length === 2 ? shellOperations(args[1]!, depth + 1) : undefined;
      if (!nested) return undefined;
      operations.push(...nested);
      continue;
    }
    operations.push({ executable, preview: shellPreview(executable, args) });
  }
  return operations;
}

/** Project searchable descriptions using native detail kinds and selected structural fields. */
export function summarizeToolCall({ detail }: NativeToolCall): ToolCallSummary {
  switch (detail.type) {
    case 'shell': {
      const operations = shellOperations(detail.command);
      if (!operations) return { kind: 'shell', description: 'Shell command' };
      const executable = operations.map((operation) => operation.executable).join(' | ');
      if (!executable || executable.length > maxSummaryLength) {
        return { kind: 'shell', description: 'Shell command' };
      }
      const preview = operations
        .map((operation) => operation.preview)
        .filter(Boolean)
        .join(' · ');
      return {
        kind: 'shell',
        executable,
        description: operations.length === 1 ? 'Shell command' : 'Shell pipeline',
        ...(preview ? { preview: preview.slice(0, maxSummaryLength) } : {}),
      };
    }
    case 'read':
    case 'edit':
    case 'write': {
      const description = { read: 'Read file', edit: 'Edit file', write: 'Write file' }[
        detail.type
      ];
      const preview = filenamePreview(detail.filePath);
      return { kind: 'tool', description, ...(preview ? { preview } : {}) };
    }
    case 'search':
      return {
        kind: 'tool',
        description: detail.toolName === 'web_search' ? 'Search the web' : 'Search files',
        ...(detail.numMatches === undefined ? {} : { preview: `${detail.numMatches} matches` }),
      };
    case 'fetch':
      return { kind: 'tool', description: 'Fetch resource' };
    case 'worktree_setup':
      return { kind: 'tool', description: 'Set up worktree' };
    case 'sub_agent':
      return { kind: 'tool', description: 'Subagent task' };
    case 'plan':
      return { kind: 'tool', description: 'Plan' };
    case 'plain_text':
    case 'unknown':
      return { kind: 'tool' };
  }
}

export function recordedToolStatus(status: NativeToolCall['status']): ToolCall['status'] {
  if (status === 'completed') return 'success';
  return status === 'canceled' ? 'cancelled' : status;
}

function outputLanguage(text: string): 'json' | 'text' {
  if (/^\s*[\[{]/.test(text)) {
    try {
      JSON.parse(text);
      return 'json';
    } catch {
      // > Partial JSON and mixed terminal output stay readable as plain text.
    }
  }
  return 'text';
}

function describeToolCall(item: NativeToolCall, target: ActivityAnchor): AvailableDetails {
  const { detail } = item;
  let outputUnavailable = false;
  const sections: AvailableDetails['sections'] = [];
  const add = (
    title: string,
    text: string | undefined,
    language: AvailableDetails['sections'][number]['language'] = 'text',
  ) => {
    if (text !== undefined) sections.push({ title, text, language });
  };
  const addValue = (title: string, value: unknown) => {
    if (value == null) return;
    if (typeof value === 'string') {
      add(title, value, outputLanguage(value));
    } else {
      const text = JSON.stringify(value, null, 2);
      if (text !== undefined) sections.push({ title, text, language: 'json' });
    }
  };
  switch (detail.type) {
    case 'shell':
      if (detail.command) add('Command', detail.command, 'bash');
      if (detail.output === undefined) outputUnavailable = true;
      else add('Output', detail.output, outputLanguage(detail.output));
      break;
    case 'write':
      add('File', detail.filePath);
      add('Content', detail.content);
      break;
    case 'read':
      add('File', detail.filePath);
      add('Content', detail.content);
      outputUnavailable = detail.content === undefined;
      break;
    case 'edit':
      add('File', detail.filePath);
      if (detail.unifiedDiff !== undefined) {
        add('Diff', detail.unifiedDiff, 'diff');
      } else {
        add('Before', detail.oldString);
        add('After', detail.newString);
        outputUnavailable = detail.oldString === undefined && detail.newString === undefined;
      }
      break;
    case 'search':
      add('Query', detail.query);
      add('Matches', detail.content);
      add('Files', detail.filePaths?.join('\n'));
      addValue('Web results', detail.webResults);
      add('Annotations', detail.annotations?.join('\n'));
      outputUnavailable =
        detail.content === undefined &&
        detail.filePaths === undefined &&
        detail.webResults === undefined &&
        detail.numMatches === undefined;
      break;
    case 'fetch':
      add('URL', detail.url);
      add('Prompt', detail.prompt);
      add('Result', detail.result);
      outputUnavailable = detail.result === undefined;
      break;
    case 'worktree_setup':
      add('Worktree', detail.worktreePath);
      add('Branch', detail.branchName);
      add('Log', detail.log);
      addValue('Commands', detail.commands);
      break;
    case 'sub_agent':
      add('Description', detail.description);
      add('Log', detail.log);
      addValue('Actions', detail.actions);
      break;
    case 'plain_text':
      add(detail.label || 'Text', detail.text);
      break;
    case 'plan':
      add('Plan', detail.text);
      break;
    case 'unknown':
      addValue('Input', detail.input);
      addValue('Output', detail.output);
      outputUnavailable = detail.output === undefined;
      break;
  }
  addValue('Error', item.error);
  // > Native diff previews can shorten a hunk or omit additional files.
  const truncatedDiff = /^\.\.\.\[(?:truncated(?: \d+ chars)?|\d+ more files omitted)\]$/m;
  // > Paseo caps stored timeline strings using this marker in addition to typed truncation flags.
  const incomplete =
    ((detail.type === 'search' || detail.type === 'worktree_setup') && detail.truncated) ||
    (detail.type === 'edit' && truncatedDiff.test(detail.unifiedDiff ?? '')) ||
    sections.some(({ text }) => /…\[truncated(?: \d+(?:\.\d+)? (?:B|KB|MB))?\]/.test(text));
  const exitCode = detail.type === 'shell' ? detail.exitCode : undefined;
  return {
    kind: 'available',
    name: item.name || 'Tool call',
    status: recordedToolStatus(item.status),
    target,
    ...(detail.type === 'shell' && detail.cwd !== undefined ? { cwd: detail.cwd } : {}),
    ...(typeof exitCode === 'number' && Number.isInteger(exitCode) ? { exitCode } : {}),
    ...(incomplete ? { incomplete: true } : {}),
    ...(outputUnavailable ? { outputUnavailable: true } : {}),
    sections,
  };
}

/** Resolve one native call while its agent and exact occurrence are still available. */
export async function readToolCallDetails(
  handle: PaseoAgentHandle,
  { workspaceId, agentId, occurrence }: ToolCallAddress,
  lookupCompression?: ToolOutputCompressionLookup,
): Promise<ToolCallDetails> {
  const unavailable = { kind: 'unavailable' } as const;
  if (occurrence.kind !== 'tool') return unavailable;
  const agent = (await handle.refresh().catch(() => undefined))?.agent;
  if (!agent || agent.archivedAt || agent.id !== agentId || agent.workspaceId !== workspaceId) {
    return unavailable;
  }
  const entry = await findActivityOccurrence(handle, agent, occurrence, true);
  if (entry?.item.type !== 'tool_call') return unavailable;
  const target = timelineAnchor(
    entry.item,
    occurrence.epoch,
    entry.seqEnd,
    timelineTime(entry.timestamp),
    entry.turnId,
  );
  if (!target) return unavailable;
  const details = describeToolCall(entry.item, target);
  if (!lookupCompression) return details;
  try {
    const compression = await lookupCompression({ workspaceId, agentId, occurrence: target });
    return compression ? { ...details, compression } : details;
  } catch {
    return details;
  }
}
