import { createHash } from 'node:crypto';
import { z } from 'zod';

const lifecycleDefinitions = {
  preparing: ['2f81f7', 'Settled Design and active Pass-Preparation'],
  planned: ['a371f7', 'Complete Plan awaiting approval'],
  'in-progress': ['1a7f37', 'Authorized Pass execution'],
  'failed-implementation': ['d1242f', 'Execution cannot currently complete'],
  'failed-integration': ['bc4c00', 'Target integration cannot currently complete'],
  abandoned: ['6e7781', 'Explicitly discontinued work'],
} as const;

export type DeliverLifecycleLabel = keyof typeof lifecycleDefinitions;
export type DeliverDocument = 'goal' | 'design' | 'plan' | 'tasks' | 'report';
type FixedDeliverDocument = Extract<DeliverDocument, 'goal' | 'plan'>;
export interface DeliverDocumentContent {
  markdown: string;
  revision?: string;
  requirePrivateRepository?: true;
}
export type DeliverPublicationRequest =
  | ({ kind: 'document'; document: DeliverDocument } & DeliverDocumentContent)
  | { kind: 'index'; markdown: string }
  | { kind: 'lifecycle'; label: DeliverLifecycleLabel | null }
  | { kind: 'abandon' };

export interface PublishedPart {
  id: number;
  url: string;
  digest: string;
}

export interface PublishedDocument {
  revision?: string;
  parts: PublishedPart[];
}

export interface PublishedDocumentRevision extends PublishedDocument {
  document: FixedDeliverDocument;
  revision: string;
  digest: string;
  complete: boolean;
  actorId?: number;
}

export interface DeliverPublicationState {
  pullRequest: number;
  url: string;
  documents?: Partial<Record<DeliverDocument, PublishedDocument>>;
  documentRevision?: PublishedDocumentRevision;
  indexDigest?: string;
  lifecycle?: DeliverLifecycleLabel | null;
}

type BoundPullRequest = {
  number: number;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
};

interface PublicationIo {
  actor(): Promise<number>;
  acknowledge?(state: DeliverPublicationState): void | Promise<void>;
  read(endpoint: string): Promise<unknown>;
  pages(endpoint: string, filter: string): Promise<unknown[]>;
  write(
    endpoint: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    data: Record<string, unknown> | undefined,
    previous: DeliverPublicationState,
  ): Promise<unknown>;
  pullRequest(): Promise<BoundPullRequest | undefined>;
}

const markerPrefix = '<!-- ltcook-deliver-managed:';
const indexStart = `${markerPrefix}index:start -->`;
const indexEnd = `${markerPrefix}index:end -->`;
const partBytes = 12_000;
const maxDocumentBytes = 256 * 1024;
const knownLabels = Object.keys(lifecycleDefinitions) as DeliverLifecycleLabel[];
const labelName = z.object({ name: z.string() });
export const deliverGithubActor = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
const remoteComment = z.object({
  id: z.number().int().positive(),
  html_url: z.string(),
  body: z.string(),
  user: deliverGithubActor.nullish(),
});
type RemoteComment = z.infer<typeof remoteComment>;

export function publicationDigest(body: string) {
  return createHash('sha256').update(body).digest('hex');
}

function publicationResult(
  status: 'success' | 'pending' | 'unknown' | 'blocked',
  publication: DeliverPublicationState,
  code?: string,
) {
  return { status, publication, ...(code && { code }) };
}

function pending(state: DeliverPublicationState) {
  return publicationResult('pending', state, 'REMOTE_PUBLICATION_PENDING');
}

function conflict(state: DeliverPublicationState) {
  return publicationResult('blocked', state, 'REMOTE_PUBLICATION_CONFLICT');
}

function safeMarkdown(body: string, bytes: number) {
  return (
    !body.includes('\0') &&
    !body.includes(markerPrefix) &&
    Buffer.byteLength(body, 'utf8') <= bytes &&
    Buffer.from(body, 'utf8').toString('utf8') === body
  );
}

function splitMarkdown(markdown: string) {
  const parts: string[] = [];
  let buffer = '';
  let bytes = 0;
  for (const character of markdown) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > partBytes) {
      const breakAt = buffer.lastIndexOf('\n') + 1;
      if (breakAt >= buffer.length / 2) {
        parts.push(buffer.slice(0, breakAt));
        buffer = buffer.slice(breakAt);
        bytes = Buffer.byteLength(buffer, 'utf8');
      } else {
        parts.push(buffer);
        buffer = '';
        bytes = 0;
      }
    }
    buffer += character;
    bytes += size;
  }
  parts.push(buffer);
  return parts;
}

function partReference(pr: BoundPullRequest, comment: RemoteComment): PublishedPart {
  if (
    !Number.isSafeInteger(comment.id) ||
    comment.html_url.toLowerCase() !== `${pr.url.toLowerCase()}#issuecomment-${comment.id}`
  )
    throw new Error('GitHub returned an unrelated managed comment.');
  return { id: comment.id, url: comment.html_url, digest: publicationDigest(comment.body) };
}

export function fixedDocumentRevision(
  request: Extract<DeliverPublicationRequest, { kind: 'document' }>,
): { document: FixedDeliverDocument; revision: string } | undefined {
  const { document, revision } = request;
  if ((document === 'goal' || document === 'plan') && revision) return { document, revision };
}

async function document(
  pr: BoundPullRequest,
  request: Extract<DeliverPublicationRequest, { kind: 'document' }>,
  state: DeliverPublicationState,
  io: PublicationIo,
  observeOnly: boolean,
) {
  const { document, markdown, revision } = request;
  if (
    !safeMarkdown(markdown, maxDocumentBytes) ||
    ((revision !== undefined || document === 'goal') && !/^[\w.-]{1,120}$/.test(revision ?? ''))
  )
    return publicationResult('blocked', state, 'REMOTE_PUBLICATION_INVALID_CONTENT');
  const fixed = fixedDocumentRevision(request);
  const current = state.documents?.[document];
  const receipt = state.documentRevision;
  const exact =
    fixed && receipt?.document === fixed.document && receipt.revision === fixed.revision
      ? receipt
      : undefined;
  const contentDigest = fixed ? publicationDigest(markdown) : undefined;
  if (exact && exact.digest !== contentDigest) return conflict(state);
  const currentParts = current?.revision === revision ? current?.parts : undefined;
  const known = exact?.parts ?? currentParts ?? [];
  const complete = exact?.complete ?? Boolean(fixed && currentParts);
  let actorId = exact?.actorId;
  let actor: Promise<number> | undefined;
  const authenticatedActor = () => (actor ??= io.actor());
  if (fixed && !actorId && !complete) actorId = await authenticatedActor();
  const identifier = `${markerPrefix}document:${document}:${revision ?? 'current'}:`;
  const commentsPath = `issues/${pr.number}/comments`;
  const chunks = splitMarkdown(markdown);
  if (fixed && (known.length > chunks.length || (complete && known.length !== chunks.length)))
    return conflict(state);
  while (chunks.length < known.length) chunks.push('');
  const heading = {
    goal: 'Goal',
    design: 'Design',
    plan: 'Plan',
    tasks: 'Tasks',
    report: 'Pass report',
  }[document];
  const summary =
    document === 'goal' || document === 'design' || document === 'plan'
      ? markdown
          .split('\n')
          .map((line) => line.trim())
          .find((line) => line.length > 0 && line.length <= 240 && /^[\p{L}\p{N}]/u.test(line))
      : undefined;
  const expected = chunks.map((chunk, index) => {
    const marker = `${identifier}${index + 1} -->`;
    const section = chunks.length > 1 ? ` · Part ${index + 1} of ${chunks.length}` : '';
    const title = `${heading}${section}`;
    const reference = revision ? `Revision \`${revision}\`\n\n` : '';
    const details =
      document === 'tasks' && chunks.length === 1
        ? chunk
        : `<details>\n<summary>${title}</summary>\n\n${chunk}\n\n</details>`;
    const overview = summary && index === 0 ? `${summary}\n\n` : '';
    return { marker, body: `${marker}\n\n## ${title}\n\n${reference}${overview}${details}` };
  });
  const list = async () =>
    z
      .array(remoteComment)
      .parse(
        await io.pages(
          commentsPath,
          `[.[] | select((.body // "") | startswith(${JSON.stringify(identifier)})) | ` +
            `{id, html_url, body, user: (if .user then {id: .user.id} else null end)}]`,
        ),
      );
  const firstLine = (comment: RemoteComment) => comment.body.split('\n', 1)[0];
  const observed = await list();
  const byMarker = new Map<string, RemoteComment>();
  const validMarkers = new Set(expected.map(({ marker }) => marker));
  const observedIds = new Set<number>();
  for (const comment of observed) {
    const marker = firstLine(comment);
    if (!marker || !validMarkers.has(marker) || byMarker.has(marker) || observedIds.has(comment.id))
      return conflict(state);
    if (actorId !== undefined && comment.user?.id !== actorId) return conflict(state);
    partReference(pr, comment);
    observedIds.add(comment.id);
    byMarker.set(marker, comment);
  }
  // > Validate the entire known record before making the first write.
  for (const [index, desired] of expected.entries()) {
    const existing = byMarker.get(desired.marker);
    const previous = known[index];
    if (
      previous &&
      (!existing ||
        existing.id !== previous.id ||
        existing.html_url.toLowerCase() !== previous.url.toLowerCase())
    )
      return conflict(state);
    if (fixed && previous && existing && publicationDigest(existing.body) !== previous.digest)
      return conflict(state);
    if (
      existing &&
      existing.body !== desired.body &&
      (fixed || !previous || publicationDigest(existing.body) !== previous.digest)
    )
      return conflict(state);
  }
  const parts = [...known];
  // > A historical replay keeps the latest document and reports its own exact receipt.
  const snapshot = (finished = false): DeliverPublicationState => {
    const published = { ...(revision && { revision }), parts: [...parts] };
    return {
      ...state,
      ...((!fixed || (finished && (!complete || !current))) && {
        documents: { ...state.documents, [document]: published },
      }),
      ...(fixed &&
        contentDigest && {
          documentRevision: {
            ...fixed,
            digest: contentDigest,
            parts: published.parts,
            complete: finished || complete,
            ...(actorId !== undefined && { actorId }),
          },
        }),
    };
  };
  for (const [index, desired] of expected.entries()) {
    const existing = byMarker.get(desired.marker);
    let readback = existing;
    if (existing?.body !== desired.body) {
      if (observeOnly) return pending(snapshot());
      if (fixed && actorId !== (await authenticatedActor())) return conflict(snapshot());
      const route = existing ? `issues/comments/${existing.id}` : commentsPath;
      const response = remoteComment.safeParse(
        await io.write(route, existing ? 'PATCH' : 'POST', { body: desired.body }, snapshot()),
      );
      if (response.success) {
        const acknowledged = partReference(pr, response.data);
        if (existing && acknowledged.id !== existing.id) return conflict(snapshot());
      }
      const id = existing?.id ?? (response.success ? response.data.id : undefined);
      if (id !== undefined) {
        readback = remoteComment.parse(await io.read(`issues/comments/${id}`));
        if (readback.id !== id) return conflict(snapshot());
      } else {
        const matches = (await list()).filter((comment) => firstLine(comment) === desired.marker);
        if (matches.length > 1) return conflict(snapshot());
        readback = matches[0];
      }
    }
    if (readback?.body !== desired.body)
      return publicationResult('unknown', snapshot(), 'REMOTE_PUBLICATION_UNCONFIRMED');
    if (actorId !== undefined && readback.user?.id !== actorId) return conflict(snapshot());
    parts[index] = partReference(pr, readback);
    if (fixed && !known[index]) await io.acknowledge?.(snapshot());
  }
  return publicationResult('success', snapshot(true));
}

function indexRange(body: string) {
  const begin = body.indexOf(indexStart);
  const end = body.indexOf(indexEnd);
  if (begin === -1 && end === -1) return;
  if (
    begin === -1 ||
    end < begin ||
    body.indexOf(indexStart, begin + indexStart.length) !== -1 ||
    body.indexOf(indexEnd, end + indexEnd.length) !== -1
  )
    throw new Error('GitHub returned an ambiguous managed description index.');
  return { begin, end: end + indexEnd.length };
}

async function index(
  pr: BoundPullRequest,
  markdown: string,
  state: DeliverPublicationState,
  io: PublicationIo,
  observeOnly: boolean,
) {
  if (!safeMarkdown(markdown, partBytes))
    return publicationResult('blocked', state, 'REMOTE_PUBLICATION_INVALID_CONTENT');
  const endpoint = `pulls/${pr.number}`;
  const section = `${indexStart}\n${markdown}\n${indexEnd}`;
  const next = { ...state, indexDigest: publicationDigest(section) };
  const schema = z.object({ body: z.string().nullable() });
  const body = schema.parse(await io.read(endpoint)).body ?? '';
  let range: ReturnType<typeof indexRange>;
  try {
    range = indexRange(body);
  } catch {
    return conflict(state);
  }
  const current = range && body.slice(range.begin, range.end);
  if (current === section) return publicationResult('success', next);
  if (
    (current && publicationDigest(current) !== state.indexDigest) ||
    (!range && state.indexDigest)
  )
    return conflict(state);
  if (observeOnly) return pending(state);
  const changed = range
    ? body.slice(0, range.begin) + section + body.slice(range.end)
    : [body, section].filter(Boolean).join('\n\n');
  await io.write(endpoint, 'PATCH', { body: changed }, state);
  const confirmed = schema.parse(await io.read(endpoint)).body ?? '';
  const confirmedRange = indexRange(confirmed);
  return confirmedRange && confirmed.slice(confirmedRange.begin, confirmedRange.end) === section
    ? publicationResult('success', next)
    : publicationResult('unknown', state, 'REMOTE_PUBLICATION_UNCONFIRMED');
}

async function lifecycle(
  pr: BoundPullRequest,
  label: DeliverLifecycleLabel | null,
  state: DeliverPublicationState,
  io: PublicationIo,
  observeOnly: boolean,
) {
  if ((label !== null && !knownLabels.includes(label)) || (pr.state === 'MERGED' && label !== null))
    return publicationResult('blocked', state, 'REMOTE_LIFECYCLE_INVALID');
  const endpoint = `issues/${pr.number}/labels`;
  const readLabels = async (path: string) =>
    new Set(
      z
        .array(labelName)
        .parse(await io.pages(path, '[.[] | {name}]'))
        .map(({ name }) => name.toLowerCase()),
    );
  const matches = (names: Set<string>) =>
    knownLabels.every((existing) => names.has(existing) === (existing === label));
  const existing = await readLabels(endpoint);
  if (observeOnly)
    return matches(existing)
      ? publicationResult('success', { ...state, lifecycle: label })
      : pending(state);
  if (label !== null) {
    const available = await readLabels('labels');
    for (const name of knownLabels) {
      if (available.has(name)) continue;
      const [color, description] = lifecycleDefinitions[name];
      await io.write('labels', 'POST', { name, color, description }, state);
    }
    if (knownLabels.some((name) => !available.has(name))) {
      const provisioned = await readLabels('labels');
      if (knownLabels.some((name) => !provisioned.has(name)))
        return publicationResult('unknown', state, 'REMOTE_LIFECYCLE_LABELS_UNCONFIRMED');
    }
  }
  if (matches(existing)) return publicationResult('success', { ...state, lifecycle: label });
  for (const name of knownLabels)
    if (name !== label && existing.has(name))
      await io.write(`${endpoint}/${encodeURIComponent(name)}`, 'DELETE', undefined, state);
  if (label !== null && !existing.has(label))
    await io.write(endpoint, 'POST', { labels: [label] }, state);
  return matches(await readLabels(endpoint))
    ? publicationResult('success', { ...state, lifecycle: label })
    : publicationResult('unknown', state, 'REMOTE_PUBLICATION_UNCONFIRMED');
}

export async function reconcileDeliverPublication(
  pr: BoundPullRequest,
  request: DeliverPublicationRequest,
  previous: DeliverPublicationState | undefined,
  io: PublicationIo,
  observeOnly: boolean,
) {
  const state = previous ?? { pullRequest: pr.number, url: pr.url };
  if (state.pullRequest !== pr.number || state.url.toLowerCase() !== pr.url.toLowerCase())
    return conflict(state);
  switch (request.kind) {
    case 'document':
      return document(pr, request, state, io, observeOnly);
    case 'index':
      return index(pr, request.markdown, state, io, observeOnly);
    case 'lifecycle':
      return lifecycle(pr, request.label, state, io, observeOnly);
    case 'abandon': {
      if (pr.state === 'MERGED')
        return publicationResult('blocked', state, 'REMOTE_PR_ALREADY_MERGED');
      const labeled = await lifecycle(pr, 'abandoned', state, io, observeOnly);
      if (labeled.status !== 'success' || pr.state === 'CLOSED') return labeled;
      if (observeOnly) return pending(labeled.publication);
      const current = await io.pullRequest();
      if (current?.number !== pr.number || current.state === 'MERGED')
        return conflict(labeled.publication);
      if (current.state === 'OPEN')
        await io.write(`pulls/${pr.number}`, 'PATCH', { state: 'closed' }, labeled.publication);
      const confirmed = await io.pullRequest();
      return confirmed?.number === pr.number && confirmed.state === 'CLOSED'
        ? labeled
        : publicationResult('unknown', labeled.publication, 'REMOTE_ABANDONMENT_UNCONFIRMED');
    }
  }
}
