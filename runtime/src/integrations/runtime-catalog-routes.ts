import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import type { RuntimeActor } from '../workflow-api/index.js';
import {
  catalogDetailRequestSchema,
  catalogSnapshotRequestSchema,
} from '../paseo-plugin/shared/catalog.js';
import type { CatalogService } from '../services/catalog/service.js';

const routes = ['/v1/catalog/snapshot', '/v1/catalog/detail', '/v1/catalog/observe'] as const;
type CatalogRoute = (typeof routes)[number];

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
  return routes.some((route) => route === path);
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
}
