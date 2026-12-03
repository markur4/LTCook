import { defineRpc } from '@getpaseo/plugin';
import {
  catalogDetailRequestSchema,
  catalogDetailSchema,
  catalogSnapshotRequestSchema,
  catalogSnapshotSchema,
} from '@ltcook/inspection-contracts/catalog';

export const catalogSnapshotRpc = defineRpc({
  name: 'ltcook.catalog.snapshot',
  input: catalogSnapshotRequestSchema,
  output: catalogSnapshotSchema,
});
export const catalogDetailRpc = defineRpc({
  name: 'ltcook.catalog.detail',
  input: catalogDetailRequestSchema,
  output: catalogDetailSchema.nullable(),
});
