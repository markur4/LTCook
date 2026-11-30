import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import { auditCommandSchema } from '../paseo-plugin/shared/instruction-audit.js';
import type { InstructionAuditService } from '../services/instruction-audit/service.js';

const scope = z.strictObject({ workspaceId: z.string().min(1).max(256) });
const routes = [
  '/v1/instruction-audit/command',
  '/v1/instruction-audit/report',
  '/v1/instruction-audit/source',
  '/v1/instruction-audit/observe',
] as const;
type AuditRoute = (typeof routes)[number];

export function isAuditRoute(path: string | undefined): path is AuditRoute {
  return routes.some((route) => route === path);
}

function respond(response: ServerResponse, value: unknown) {
  response.writeHead(200).end(JSON.stringify(value));
}

export async function handleAuditRoute(
  path: AuditRoute,
  body: unknown,
  response: ServerResponse,
  service: InstructionAuditService,
) {
  switch (path) {
    case '/v1/instruction-audit/command':
      respond(response, await service.command(auditCommandSchema.parse(body)));
      return;
    case '/v1/instruction-audit/report': {
      const { workspaceId, runId } = scope.extend({ runId: z.uuid() }).parse(body);
      respond(response, await service.report(workspaceId, runId));
      return;
    }
    case '/v1/instruction-audit/source': {
      const { workspaceId, sourceId } = scope.extend({ sourceId: z.string().min(1) }).parse(body);
      respond(response, await service.source(workspaceId, sourceId));
      return;
    }
    case '/v1/instruction-audit/observe': {
      const { workspaceId } = scope.parse(body);
      const status = () => service.command({ action: 'status', workspaceId });
      const initial = await status();
      if (response.destroyed) return;
      response.writeHead(200, {
        'content-type': 'application/x-ndjson',
        'cache-control': 'no-store',
      });
      response.write(JSON.stringify(initial) + '\n');
      let dirty = false;
      let sending = false;
      const flush = async () => {
        sending = true;
        try {
          while (dirty && !response.destroyed) {
            dirty = false;
            const value = await status();
            if (response.destroyed) break;
            if (!response.write(JSON.stringify(value) + '\n')) {
              // > End an overrun stream. Paseo can reconnect for the latest snapshot.
              response.end();
              break;
            }
          }
        } catch {
          response.end();
        } finally {
          sending = false;
        }
      };
      const release = service.observe((id) => {
        if (id === undefined) {
          response.end();
          return;
        }
        if (id !== workspaceId) return;
        dirty = true;
        if (!sending) void flush();
      });
      response.once('close', release);
      return;
    }
  }
}
