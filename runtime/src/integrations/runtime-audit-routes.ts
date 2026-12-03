import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import { globalInstructionAuditRpc } from '../paseo-plugin/shared/instruction-audit.js';
import {
  auditCommandSchema,
  auditScopeSchema,
} from '@ltcook/inspection-contracts/instruction-audit';
import {
  auditScopeKey,
  type InstructionAuditService,
} from '../services/instruction-audit/service.js';
const routes = [
  '/v1/instruction-audit/command',
  '/v1/instruction-audit/global',
  '/v1/instruction-audit/report',
  '/v1/instruction-audit/source',
  '/v1/instruction-audit/observe',
] as const;
type AuditRoute = (typeof routes)[number];

export function isAuditRoute(path: string | undefined): path is AuditRoute {
  return routes.some((route) => route === path);
}

function respond(response: ServerResponse, value: unknown) {
  response.setHeader('cache-control', 'no-store');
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
    case '/v1/instruction-audit/global':
      globalInstructionAuditRpc.input.parse(body);
      respond(response, await service.checkGlobal());
      return;
    case '/v1/instruction-audit/report': {
      const { workspaceId, agentId, runId } = auditScopeSchema
        .extend({ runId: z.uuid() })
        .parse(body);
      respond(response, await service.report(workspaceId, runId, agentId));
      return;
    }
    case '/v1/instruction-audit/source': {
      const { workspaceId, agentId, sourceId } = auditScopeSchema
        .extend({ sourceId: z.string().min(1) })
        .parse(body);
      respond(response, await service.source(workspaceId, sourceId, agentId));
      return;
    }
    case '/v1/instruction-audit/observe': {
      const { workspaceId, agentId } = auditScopeSchema.parse(body);
      const key = auditScopeKey(workspaceId, agentId);
      const status = () => service.command({ action: 'status', workspaceId, agentId });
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
        if (id !== key) return;
        dirty = true;
        if (!sending) void flush();
      });
      response.once('close', release);
      return;
    }
  }
}
