import { z } from 'zod';
import {
  ModelAliasSettingsEditSchema,
  ModelAliasSettingsReadSchema,
  ModelCatalogRequestSchema,
  type ModelCatalogRequest,
  type ModelCatalogResponse,
} from '@ltcook/model-contracts';
import type { ResolvedModel } from '../models/aliases.js';
import type { ModelAliasSettings } from './model-alias-settings.js';

const selectionRequest = ModelCatalogRequestSchema.extend({
  workspaceRoot: z.string().min(1),
  alias: z.string().optional(),
  reasoning: z.string().optional(),
});

export interface ModelSelectionHandlers {
  catalog(input: ModelCatalogRequest): ModelCatalogResponse | Promise<ModelCatalogResponse>;
  resolve(input: z.infer<typeof selectionRequest>): Promise<ResolvedModel>;
}

export const modelSelectionRoutes = {
  '/v1/model/catalog': (body: object, models: ModelSelectionHandlers) =>
    models.catalog(ModelCatalogRequestSchema.parse(body)),
  '/v1/model/resolve': (body: object, models: ModelSelectionHandlers) =>
    models.resolve(selectionRequest.parse(body)),
};

type AliasHandlers = Pick<ModelAliasSettings, 'read' | 'edit'>;

export const modelAliasRoutes = {
  '/v1/model/aliases/read': (body: object, aliases: AliasHandlers) =>
    aliases.read(ModelAliasSettingsReadSchema.parse(body).workspaceRoot),
  '/v1/model/aliases/edit': (body: object, aliases: AliasHandlers) =>
    aliases.edit(ModelAliasSettingsEditSchema.parse(body)),
};
