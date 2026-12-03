import { z } from 'zod';
import type { ServerResponse } from 'node:http';
import type { RuntimeActor, RuntimeController } from '../workflow-api/index.js';
import type { ConversationRecords } from '../session-memory/conversation.js';
import type { MemoryScope, MemoryTaskContext } from '../session-memory/units.js';
import type { PastedDocuments } from '../session-memory/pasted-documents.js';

interface MemoryServices {
  records?: Pick<ConversationRecords, 'agentClosed' | 'observe' | 'turn'>;
  context?: (
    nativeAgentId: string,
  ) => { scope?: MemoryScope; task?: MemoryTaskContext } | undefined;
  documents?: Pick<PastedDocuments, 'discard' | 'draft'>;
  runtime?: Pick<RuntimeController, 'isAgentBound'>;
}

const pasteRequest = z.union([
  z.object({ text: z.string().min(1).max(262_144) }),
  z.object({ discard: z.uuid() }),
]);

export async function pasteSessionDocument(
  body: object,
  response: ServerResponse,
  documents: MemoryServices['documents'],
) {
  const input = pasteRequest.parse(body);
  if (!documents) {
    response.writeHead(503).end('{}');
    return;
  }
  if ('discard' in input) {
    await documents.discard(input.discard);
    response.writeHead(200).end('{}');
  } else {
    response.writeHead(200).end(JSON.stringify(await documents.draft(input.text)));
  }
}

export function observeSessionMemory(
  body: object,
  response: ServerResponse,
  actor: RuntimeActor,
  { records, context, runtime }: MemoryServices,
) {
  const { nativeAgentId, sessionId, outcome, turnId, force, closed } = body as {
    nativeAgentId?: string;
    sessionId?: string;
    outcome?: unknown;
    turnId?: unknown;
    force?: unknown;
    closed?: unknown;
  };
  if (
    typeof nativeAgentId !== 'string' ||
    !nativeAgentId ||
    (actor.kind !== 'user' && (!sessionId || !runtime?.isAgentBound(sessionId, nativeAgentId)))
  ) {
    response.writeHead(403).end('{}');
    return;
  }
  if (actor.kind === 'user' && closed === true) {
    records?.agentClosed(nativeAgentId);
  } else if (
    actor.kind === 'user' &&
    typeof turnId === 'string' &&
    turnId &&
    (outcome === 'running' ||
      outcome === 'completed' ||
      outcome === 'failed' ||
      outcome === 'canceled')
  ) {
    records?.turn(nativeAgentId, { turnId, outcome, ...context?.(nativeAgentId) });
  } else {
    records?.observe(nativeAgentId, actor.kind === 'user' && force === true);
  }
  response.writeHead(202).end('{}');
}
