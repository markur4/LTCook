import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import type { RuntimeActor } from '../workflow-api/index.js';
import {
  catalogDetailRequestSchema,
  catalogSnapshotRequestSchema,
} from '@ltcook/inspection-contracts/catalog';
import { CatalogSelectionError, type CatalogService } from '../services/catalog/service.js';

const routes = {
  '/v1/catalog/snapshot': { method: 'POST', authority: 'user' },
  '/v1/catalog/detail': { method: 'POST', authority: 'user' },
  '/v1/catalog/observe': { method: 'POST', authority: 'agent' },
} as const;
type CatalogRoute = keyof typeof routes;

export function catalogRoutePolicy(route: CatalogRoute) {
  return routes[route];
}

const observationRequest = z.strictObject({
  sessionId: z.string().min(1).max(256),
  nativeAgentId: z.string().min(1).max(256),
  observation: z.unknown(),
});

export type AcceptCatalogObservation = (
  sessionId: string,
  nativeAgentId: string,
  observation: unknown,
) => Promise<boolean>;

export function isCatalogRoute(path: string | undefined): path is CatalogRoute {
  return path !== undefined && Object.hasOwn(routes, path);
}

export async function handleCatalogRoute(
  route: CatalogRoute,
  body: unknown,
  response: ServerResponse,
  actor: RuntimeActor,
  service: CatalogService,
  acceptObservation?: AcceptCatalogObservation,
): Promise<void> {
  if (route === '/v1/catalog/observe') {
    if (actor.kind !== 'agent' || !acceptObservation) {
      response.writeHead(403).end('{}');
      return;
    }
    const request = observationRequest.parse(body);
    const accepted =
      actor.nativeAgentId === request.nativeAgentId &&
      (await acceptObservation(request.sessionId, actor.nativeAgentId, request.observation));
    response.writeHead(accepted ? 204 : 403).end();
    return;
  }
  if (actor.kind !== 'user') {
    response.writeHead(403).end('{}');
    return;
  }
  response.setHeader('cache-control', 'no-store');
  try {
    if (route === '/v1/catalog/snapshot') {
      const { scope, refresh, snapshotId } = catalogSnapshotRequestSchema.parse(body);
      const snapshot = snapshotId
        ? await service.retainedSnapshot(scope, snapshotId)
        : await service.snapshot(scope, refresh);
      response.writeHead(200).end(JSON.stringify(snapshot));
      return;
    }
    const { snapshotId, entryId, supportingFile } = catalogDetailRequestSchema.parse(body);
    response
      .writeHead(200)
      .end(JSON.stringify(await service.detail(snapshotId, entryId, supportingFile)));
  } catch (error) {
    if (!(error instanceof CatalogSelectionError)) throw error;
    const status = { forbidden: 403, stale: 409, unavailable: 503 }[error.kind];
    response.writeHead(status).end(JSON.stringify({ error: error.message }));
  }
}
