import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { Type } from 'typebox';
import { estimateCharacters } from '@ltcook/model-contracts';
import type { InspectFormat } from '../repository/inspect/adapters.js';
import type { InspectCsvOptions } from '../repository/inspect/csv.js';
import type { InspectOptions, InspectResult } from '../repository/inspect/engine.js';
import { inspectResponseBudget } from '../repository/inspect/response-budget.js';
import { RepositorySourceReader } from '../repository/evidence.js';
import { findRepositoryExecutable } from '../repository/process.js';
import { openRepositoryWorkspace } from '../repository/workspace.js';
import { defineTool } from './types.js';
import { INSPECT_TOOL_NAME } from './workspace-tools.js';

const MAX_WORKERS = 4;
const LARGE_JSON_BYTES = 16 * 1024 * 1024;
const SMALL_INPUT_BYTES = 2 * 1024 * 1024;
const WORKER_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 16_000;
const CURSOR_SPACE = 128;

const formatSchema = Type.Enum(['json', 'toml', 'yaml', 'xml', 'csv', 'markdown'], {
  type: 'string',
});
const selectorsSchema = Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), {
  minItems: 1,
  maxItems: 16,
});
const diagnosticSchema = Type.Object({
  code: Type.String(),
  message: Type.String(),
  path: Type.Optional(Type.String()),
  selector: Type.Optional(Type.String()),
  document: Type.Optional(Type.Integer()),
});

type Diagnostic = { code: string; message: string };
type WorkerReply = { result: InspectResult } | { diagnostic: Diagnostic };

function packagedWorker() {
  const relative = 'repository/inspect/worker.js';
  const locations = ['./' + relative, '../' + relative, '../../dist/' + relative];
  return locations
    .map((location) => fileURLToPath(new URL(location, import.meta.url)))
    .find(existsSync);
}

function inspectFormat(file: string, override?: InspectFormat): InspectFormat {
  if (override) return override;
  switch (path.extname(file).toLowerCase()) {
    case '.json':
      return 'json';
    case '.toml':
      return 'toml';
    case '.yaml':
    case '.yml':
      return 'yaml';
    case '.xml':
      return 'xml';
    case '.csv':
      return 'csv';
    case '.md':
    case '.markdown':
      return 'markdown';
    default:
      throw new Error('Unsupported file extension. Supply options.format for a supported format.');
  }
}

function runInspectWorker(
  executable: string,
  worker: string,
  text: string,
  options: InspectOptions,
  csv: InspectCsvOptions | undefined,
  large: boolean,
  signal: AbortSignal,
): Promise<WorkerReply> {
  return new Promise((resolve) => {
    const child = execFile(
      executable,
      [
        large ? '--max-old-space-size=224' : '--max-old-space-size=96',
        '--max-semi-space-size=4',
        '--stack_size=1024',
        worker,
      ],
      {
        cwd: path.dirname(worker),
        env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
        timeout: WORKER_TIMEOUT_MS,
        maxBuffer: MAX_RESPONSE_BYTES + 512,
        killSignal: 'SIGKILL',
        windowsHide: true,
        signal,
      },
      (error, stdout) => {
        if (!error) {
          try {
            resolve(JSON.parse(stdout) as WorkerReply);
            return;
          } catch {
            // > Treat an incomplete worker response as a bounded failure.
          }
        }
        resolve({
          diagnostic: {
            code: 'parser-unavailable',
            message: 'The file parser exceeded a resource limit or could not complete.',
          },
        });
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.write(JSON.stringify({ options, csv }) + '\n');
    child.stdin?.end(text);
  });
}

function pageToken(secret: Buffer, scope: string, offset: number): string {
  const signature = createHmac('sha256', secret).update(scope).update(':').update(String(offset));
  return String(offset) + '.' + signature.digest('base64url');
}

function pageOffset(secret: Buffer, scope: string, cursor?: string): number {
  if (cursor === undefined) return 0;
  const match = /^(\d{1,9})\.[\w-]{43}$/.exec(cursor);
  const offset = Number(match?.[1]);
  const expected = match ? pageToken(secret, scope, offset) : '';
  if (
    !match ||
    expected.length !== cursor.length ||
    !timingSafeEqual(Buffer.from(expected), Buffer.from(cursor))
  ) {
    throw new Error('The cursor is stale or does not match this file and query.');
  }
  return offset;
}

export function createInspectTool(
  configuration: { nodeExecutable?: string; workerPath?: string } = {},
) {
  const secret = randomBytes(32);
  let active = 0;
  let largeActive = false;

  return defineTool({
    name: INSPECT_TOOL_NAME,
    description:
      'Explore JSON, YAML, TOML, XML, CSV, or Markdown by workspace-relative file path. ' +
      'Start with {"file":"data.json"} for structure or {"file":"guide.md"} for headings and line ranges. ' +
      'Read Markdown with {"file":"guide.md","mode":"get","lines":{"start":12,"end":20}}. ' +
      'Retrieve values with {"file":"config.toml","mode":"get","paths":["$.project.version"]}. ' +
      'Select numeric leaves with paths for aggregate.',
    inputSchema: Type.Object(
      {
        file: Type.String({ minLength: 1, maxLength: 1024 }),
        mode: Type.Optional(
          Type.Enum(['auto', 'structure', 'get', 'select', 'find', 'profile', 'aggregate'], {
            type: 'string',
          }),
        ),
        paths: Type.Optional(selectorsSchema),
        lines: Type.Optional(
          Type.Object(
            {
              start: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
              end: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
            },
            { additionalProperties: false },
          ),
        ),
        fields: Type.Optional(selectorsSchema),
        match: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
        depth: Type.Optional(Type.Integer({ minimum: 0, maximum: 6 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
        maxOutputTokens: Type.Optional(Type.Integer({ minimum: 256, maximum: 4000 })),
        cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
        options: Type.Optional(
          Type.Object(
            {
              format: Type.Optional(formatSchema),
              document: Type.Optional(
                Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
              ),
              delimiter: Type.Optional(Type.Enum([',', ';', '\t', '|'], { type: 'string' })),
              header: Type.Optional(Type.Boolean()),
              numericColumns: Type.Optional(selectorsSchema),
            },
            { additionalProperties: false },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    outputSchema: Type.Object({
      file: Type.String(),
      format: formatSchema,
      entries: Type.Array(Type.Record(Type.String(), Type.Unknown())),
      queryComplete: Type.Boolean(),
      outputOmitted: Type.Boolean(),
      sampled: Type.Boolean(),
      totalMatches: Type.Optional(Type.Integer()),
      returnedMatches: Type.Optional(Type.Integer()),
      documentCount: Type.Optional(Type.Integer()),
      columns: Type.Optional(Type.Array(Type.String())),
      diagnostics: Type.Optional(Type.Array(diagnosticSchema)),
      cursor: Type.Optional(Type.String()),
    }),
    async execute(input, context) {
      if (!context.workspaceFileAccess)
        throw new Error('File exploration requires authorized file access.');
      if (active >= MAX_WORKERS) throw new Error('The file explorer is busy. Retry the request.');
      active++;
      let large = false;
      try {
        const workspace =
          context.repositoryWorkspace ?? (await openRepositoryWorkspace(context.workspaceRoot));
        const node =
          configuration.nodeExecutable ??
          process.env.LTCOOK_NODE_EXECUTABLE ??
          (process.versions.bun
            ? findRepositoryExecutable('node', process.env.PATH ?? '', workspace)
            : process.execPath);
        const worker = configuration.workerPath ?? packagedWorker();
        if (!node || !path.isAbsolute(node) || !worker)
          throw new Error('The packaged file explorer is unavailable.');
        const format = inspectFormat(input.file, input.options?.format);
        if (input.lines && format !== 'markdown')
          throw new Error('Line ranges apply only to Markdown get requests.');
        const maxSourceBytes = format === 'json' ? LARGE_JSON_BYTES : SMALL_INPUT_BYTES;
        const reader = new RepositorySourceReader(workspace, {
          preserveLineEndings: true,
          allowEmpty: true,
          maxSourceBytes,
          openSource: context.openWorkspaceFile,
        });
        const snapshot = await reader.readSnapshot(input.file, context.signal);
        if (typeof snapshot === 'string')
          throw new Error(
            `File exploration requires a readable regular UTF-8 file up to ${maxSourceBytes / 1024 ** 2} MiB in the authorized workspace.`,
          );
        const { source, identity } = snapshot;
        if (identity.size > BigInt(SMALL_INPUT_BYTES)) {
          if (largeActive)
            throw new Error('The file explorer is processing a large file. Retry the request.');
          large = largeActive = true;
        }
        const { delimiter, header, numericColumns, document } = input.options ?? {};
        if (format !== 'csv' && (delimiter !== undefined || header !== undefined || numericColumns))
          throw new Error('Delimiter, header, and numeric columns apply only to CSV.');
        if (format !== 'yaml' && document !== undefined)
          throw new Error('Document selection applies only to YAML.');
        if (input.fields && input.mode !== 'select' && input.mode !== 'profile')
          throw new Error('Fields apply to select and profile.');
        if ((input.mode === 'find') !== (input.match !== undefined))
          throw new Error('Supply a literal match for find.');
        const csv = format === 'csv' ? { delimiter, header } : undefined;
        const limits = {
          budgetBytes: MAX_RESPONSE_BYTES,
          budgetCharacters: estimateCharacters(input.maxOutputTokens ?? 1000),
        };
        const options: InspectOptions = {
          file: source.path,
          format,
          mode: input.mode ?? 'auto',
          paths: input.paths,
          lines: input.lines,
          document,
          fields: input.fields,
          match: input.match,
          numericColumns,
          depth: input.depth,
          limit: input.limit,
          budgetBytes: limits.budgetBytes - CURSOR_SPACE,
          budgetCharacters: limits.budgetCharacters - CURSOR_SPACE,
        };
        const scope = JSON.stringify([
          workspace.root,
          workspace.identity,
          identity.dev.toString(),
          identity.ino.toString(),
          identity.mtimeNs.toString(),
          identity.ctimeNs.toString(),
          createHash('sha256').update(source.text).digest('base64url'),
          options,
          csv,
        ]);
        const offset = pageOffset(secret, scope, input.cursor);
        const reply = await runInspectWorker(
          node,
          worker,
          source.text,
          { ...options, offset },
          csv,
          large,
          context.signal,
        );
        context.signal.throwIfAborted();
        await workspace.assertUnchanged();
        if (typeof (await reader.readSnapshot(input.file, context.signal)) === 'string')
          throw new Error('The file changed during exploration. Try again.');

        const output =
          'result' in reply
            ? (() => {
                const { nextOffset, ...result } = reply.result;
                return {
                  ...result,
                  ...(nextOffset === undefined
                    ? {}
                    : { cursor: pageToken(secret, scope, nextOffset) }),
                };
              })()
            : {
                file: source.path,
                format,
                entries: [],
                queryComplete: false,
                outputOmitted: true,
                sampled: false,
                diagnostics: [reply.diagnostic],
              };
        if (!inspectResponseBudget(limits).accepts(output))
          throw new Error('The file exploration result exceeds the requested budget.');
        return output;
      } finally {
        if (large) largeActive = false;
        active--;
      }
    },
  });
}
