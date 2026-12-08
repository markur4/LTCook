import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  deliverGithubActor,
  reconcileDeliverPublication,
  type DeliverPublicationRequest,
  type DeliverPublicationState,
} from './deliver-publication.js';
import type {
  OperationalCommandInput,
  OperationalCommandResult,
  OperationalCommandRunner,
} from './process.js';

export type {
  DeliverDocument,
  DeliverDocumentContent,
  DeliverLifecycleLabel,
  DeliverPublicationRequest,
  DeliverPublicationState,
} from './deliver-publication.js';

class PrivatePublicationRequired extends Error {}
class PublicLinkRequired extends Error {}

export interface DeliverRemoteScope {
  cwd: string;
  remote: string;
  repository: string;
  branch: string;
  targetBranch: string;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  gitDirectory?: string;
  repositoryRoot?: string;
}

export interface DeliverIntegrationIntent {
  head: string;
  target: string;
  tree: string;
  pullRequest: number;
  mode: 'direct' | 'queue';
}

interface PullRequestRequest {
  title?: string;
  body?: string;
  comment?: string;
  operationId: string;
  preserveDraft?: boolean;
}

export type DeliverRemoteMutation = 'push' | 'pr' | 'fetch' | 'integrate' | 'cleanup' | 'publish';
export class DeliverTransportBlocked extends Error {
  constructor(
    readonly code:
      | 'DELIVERY_TRANSPORT_UNAVAILABLE'
      | 'DELIVERY_GITHUB_AUTH_REQUIRED'
      | 'DELIVERY_GIT_HOOK_UNSUPPORTED',
    message: string,
  ) {
    super(message);
  }
}
type RemoteMutationDetails = {
  remoteHead?: string | null;
  comment?: true;
  titleDigest?: string;
  publication?: DeliverPublicationState;
};

export interface DeliverRemoteResult {
  status: 'success' | 'partial' | 'pending' | 'blocked' | 'unknown';
  code?: string;
  remoteHead?: string;
  remoteTarget?: string;
  upstream?: string;
  pullRequest?: number;
  prHead?: string;
  pullRequestState?: 'OPEN' | 'CLOSED' | 'MERGED';
  url?: string;
  draft?: boolean;
  next?: 'update-pr-title';
  integration?: { revision: string; head: string; target: string; tree: string };
  publication?: DeliverPublicationState;
  observedMerge?: { revision: string; head?: string; target?: string; tree: string };
  privateRepository?: boolean;
}

interface RemoteOptions {
  run: OperationalCommandRunner;
  transport?(
    scope: DeliverRemoteScope,
    input: OperationalCommandInput,
  ): Promise<OperationalCommandResult>;
  beforeMutation(
    scope: DeliverRemoteScope,
    action: DeliverRemoteMutation,
    details?: RemoteMutationDetails,
  ): void | Promise<void>;
  acknowledgePublication?(
    scope: DeliverRemoteScope,
    state: DeliverPublicationState,
  ): void | Promise<void>;
  /** Optional provider route for explicitly selected ordinary integration behavior. */
  integrate?(
    scope: DeliverRemoteScope,
    intent: DeliverIntegrationIntent,
  ): Promise<'submitted' | 'queued' | 'rejected'>;
  /** Observes a queue entry for this exact review intent. */
  queued?(scope: DeliverRemoteScope, intent: DeliverIntegrationIntent): Promise<boolean>;
}

const oid = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const pullRequest = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  headRefOid: oid,
  headRefName: z.string(),
  baseRefName: z.string(),
  isDraft: z.boolean(),
  isCrossRepository: z.boolean(),
  mergeCommit: z.object({ oid }).nullable(),
});
type PullRequest = z.infer<typeof pullRequest>;
const comments = z.array(z.object({ body: z.string() }));
const commit = z.object({
  sha: oid,
  parents: z.array(z.object({ sha: oid })).max(2),
  commit: z.object({ tree: z.object({ sha: oid }) }),
});

function branchName(value: string) {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/.test(value) ||
    value.includes('..') ||
    value.endsWith('.') ||
    value.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
  )
    throw new Error('Deliver requires a valid bound Git branch.');
  return value;
}

function repositoryName(scope: DeliverRemoteScope) {
  if (!/^[\w-]+\/[\w.-]+$/.test(scope.repository) || /\/\.{1,2}$/.test(scope.repository))
    throw new Error('Deliver requires a bound GitHub repository.');
  return scope.repository;
}

function remoteName(scope: DeliverRemoteScope) {
  if (!/^[a-zA-Z0-9][\w.-]{0,79}$/.test(scope.remote))
    throw new Error('Deliver requires a named Git remote.');
  return scope.remote;
}

function ref(branch: string) {
  return `refs/heads/${branchName(branch)}`;
}

function describe(pr: PullRequest) {
  return {
    pullRequest: pr.number,
    pullRequestState: pr.state,
    url: pr.url,
    draft: pr.isDraft,
  };
}

function unknown(code: string): DeliverRemoteResult {
  return { status: 'unknown', code };
}

function blocked(code: string): DeliverRemoteResult {
  return { status: 'blocked', code };
}

function titleDigest(title: string) {
  return createHash('sha256').update(title).digest('hex');
}

function titleChangePending() {
  return {
    status: 'partial' as const,
    code: 'REMOTE_PR_TITLE_CHANGE_REQUIRES_USER',
    next: 'update-pr-title' as const,
  };
}

function pushRejected(result?: OperationalCommandResult) {
  return Boolean(result?.code && /^!\t.*\t\[(?:rejected|remote rejected)\]/m.test(result.stdout));
}

export function createDeliverRemote(options: RemoteOptions) {
  const invoke = (
    scope: DeliverRemoteScope,
    command: 'git' | 'gh',
    args: string[],
    env = scope.env,
    maxOutputBytes = 512 * 1024,
  ) => {
    const input = {
      command,
      args,
      cwd: scope.cwd,
      signal: scope.signal,
      env,
      timeout: 30_000,
      maxOutputBytes,
    };
    if (
      options.transport &&
      (command === 'gh' || ['ls-remote', 'push', 'fetch'].includes(args[0] ?? ''))
    )
      return options.transport(scope, input);
    return options.run(input);
  };

  async function mutate(
    scope: DeliverRemoteScope,
    action: DeliverRemoteMutation,
    command: 'git' | 'gh',
    args: string[],
    details?: RemoteMutationDetails,
  ) {
    scope.signal.throwIfAborted();
    await options.beforeMutation(scope, action, details);
    scope.signal.throwIfAborted();
    return invoke(scope, command, args).catch((error: unknown) => {
      if (error instanceof DeliverTransportBlocked) throw error;
      return undefined;
    });
  }

  async function json(scope: DeliverRemoteScope, args: string[]): Promise<unknown> {
    const reply = await invoke(scope, 'gh', args);
    if (reply.code !== 0) throw new Error('The GitHub observation failed.');
    return JSON.parse(reply.stdout) as unknown;
  }

  const repoApi = (scope: DeliverRemoteScope, endpoint: string) => [
    'api',
    '--hostname',
    'github.com',
    `repos/${repositoryName(scope)}${endpoint ? `/${endpoint}` : ''}`,
  ];

  async function projectedPages(scope: DeliverRemoteScope, endpoint: string, filter: string) {
    const reply = await invoke(
      scope,
      'gh',
      [...repoApi(scope, endpoint), '--paginate', '--jq', `(${filter}) | tojson`],
      scope.env,
      2 * 1024 * 1024,
    );
    if (reply.code !== 0) throw new Error('GitHub pagination failed.');
    return reply.stdout
      .trim()
      .split('\n')
      .flatMap((page) => {
        const rows: unknown = JSON.parse(page);
        if (!Array.isArray(rows)) throw new Error('GitHub returned an incomplete page.');
        return rows;
      });
  }

  async function withPublicationPayload<T>(data: unknown, send: (file: string) => Promise<T>) {
    const directory = await mkdtemp(path.join(tmpdir(), 'ltcook-deliver-'));
    try {
      const payload = path.join(directory, 'publication.json');
      await writeFile(payload, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
      return await send(payload);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async function remoteRef(scope: DeliverRemoteScope, branch: string) {
    const expected = ref(branch);
    const reply = await invoke(scope, 'git', [
      'ls-remote',
      '--exit-code',
      '--refs',
      '--',
      remoteName(scope),
      expected,
    ]);
    if (reply.code === 2 && reply.stdout.trim() === '') return undefined;
    if (reply.code !== 0) throw new Error('The remote branch could not be observed.');
    const [sha, name, extra] = reply.stdout.trimEnd().split('\t');
    if (name !== expected || extra !== undefined)
      throw new Error('Git returned an unexpected remote reference.');
    return oid.parse(sha);
  }

  async function readPullRequest(scope: DeliverRemoteScope): Promise<PullRequest | undefined> {
    if (scope.branch === scope.targetBranch)
      throw new Error('The Pass branch must differ from its target.');
    const rows = z
      .array(pullRequest)
      .max(1)
      .parse(
        await json(scope, [
          'pr',
          'list',
          '--repo',
          `github.com/${repositoryName(scope)}`,
          '--state',
          'all',
          '--head',
          branchName(scope.branch),
          '--base',
          branchName(scope.targetBranch),
          '--limit',
          '2',
          '--json',
          'number,title,url,state,headRefOid,headRefName,baseRefName,isDraft,isCrossRepository,mergeCommit',
        ]),
      );
    const row = rows[0];
    if (
      row &&
      (row.headRefName !== scope.branch ||
        row.baseRefName !== scope.targetBranch ||
        row.isCrossRepository ||
        row.url.toLowerCase() !==
          `https://github.com/${scope.repository.toLowerCase()}/pull/${row.number}`)
    )
      throw new Error('GitHub returned an unrelated pull request.');
    return row;
  }

  async function hasComment(
    scope: DeliverRemoteScope,
    number: number,
    marker: string,
    expected?: string,
  ) {
    const rows = comments
      .max(100)
      .parse(await json(scope, repoApi(scope, `issues/${number}/comments?per_page=100`)));
    const matches = rows.filter(({ body }) => body.split('\n').includes(marker));
    if (matches.length) {
      if (matches.length === 1 && (expected === undefined || matches[0]?.body === expected))
        return true;
      throw new Error('The managed comment identifier collides with existing content.');
    }
    if (rows.length === 100) throw new Error('The GitHub comment observation is incomplete.');
    return false;
  }

  async function repositoryVisibility(scope: DeliverRemoteScope): Promise<boolean | undefined> {
    try {
      return z.object({ private: z.boolean() }).parse(await json(scope, repoApi(scope, '')))
        .private;
    } catch (error) {
      if (error instanceof DeliverTransportBlocked) throw error;
      return undefined;
    }
  }

  async function featureRequest(
    scope: DeliverRemoteScope,
    request: { id: string; title: string; markdown: string },
  ): Promise<DeliverRemoteResult> {
    if (
      !/^[a-f0-9]{64}$/.test(request.id) ||
      !request.title.trim() ||
      request.title.length > 256 ||
      /[\r\n\0]/.test(request.title) ||
      request.markdown.length > 60_000 ||
      /<!--\s*ltcook-feature-request:/.test(request.markdown)
    )
      return blocked('REMOTE_ISSUE_INVALID_REQUEST');
    const marker = `<!-- ltcook-feature-request:${request.id} -->`;
    const observe = async () => {
      const matches = z
        .array(z.number().int().positive())
        .parse(
          await projectedPages(
            scope,
            'issues?state=all&per_page=100',
            `[.[] | select(.pull_request == null and ((.body // "") | split("\\n") | map(rtrimstr("\\r")) | index(${JSON.stringify(marker)}))) | .number]`,
          ),
        );
      if (matches.length > 1) throw new Error('The publication marker identifies several issues.');
      return matches[0]
        ? `https://github.com/${repositoryName(scope)}/issues/${matches[0]}`
        : undefined;
    };
    const existing = await observe().catch(() => null);
    if (existing === null) return unknown('REMOTE_ISSUE_LOOKUP_UNAVAILABLE');
    if (existing) return { status: 'success', url: existing };
    await withPublicationPayload(
      { title: request.title, body: `${marker}\n\n${request.markdown}` },
      (file) =>
        mutate(scope, 'publish', 'gh', [
          ...repoApi(scope, 'issues'),
          '--method',
          'POST',
          '--input',
          file,
        ]),
    );
    const url = await observe().catch(() => undefined);
    return url ? { status: 'success', url } : unknown('REMOTE_ISSUE_CREATION_UNCONFIRMED');
  }

  async function status(scope: DeliverRemoteScope): Promise<DeliverRemoteResult> {
    try {
      const [remoteHead, remoteTarget, pr] = await Promise.all([
        remoteRef(scope, scope.branch),
        remoteRef(scope, scope.targetBranch),
        readPullRequest(scope),
      ]);
      const observedMerge = pr?.state === 'MERGED' ? await readMerge(scope, pr) : undefined;
      const access = pr ? await repositoryVisibility(scope).catch(() => undefined) : undefined;
      return {
        status: 'success',
        remoteHead,
        remoteTarget,
        ...(pr && { ...describe(pr), prHead: pr.headRefOid }),
        ...(observedMerge && { observedMerge }),
        ...(access !== undefined && { privateRepository: access }),
      };
    } catch {
      return unknown('REMOTE_STATUS_UNAVAILABLE');
    }
  }

  async function readMerge(scope: DeliverRemoteScope, pr: PullRequest) {
    const revision = pr.mergeCommit?.oid;
    if (!revision) return undefined;
    const merge = commit.parse(await json(scope, repoApi(scope, `commits/${revision}`)));
    if (merge.sha !== revision) throw new Error('GitHub returned an unrelated merge commit.');
    return {
      revision,
      target: merge.parents[0]?.sha,
      head: merge.parents[1]?.sha,
      tree: merge.commit.tree.sha,
    };
  }

  async function verifyHead(scope: DeliverRemoteScope, head: string) {
    oid.parse(head);
    if (scope.branch === scope.targetBranch)
      throw new Error('The Pass branch must differ from its target.');
    return remoteRef(scope, scope.branch);
  }

  async function observePr(
    scope: DeliverRemoteScope,
    head: string,
    operationId?: string,
    expectedTitle?: string,
  ): Promise<DeliverRemoteResult> {
    try {
      oid.parse(head);
      if (operationId !== undefined && !/^[\w-]{1,120}$/.test(operationId))
        return blocked('REMOTE_PR_INVALID_REQUEST');
      const pr = await readPullRequest(scope);
      if (!pr)
        return (await verifyHead(scope, head)) === head
          ? blocked('REMOTE_PR_ABSENT_AT_CONFIRMED_HEAD')
          : blocked('REMOTE_PR_HEAD_UNCONFIRMED');
      if (pr.headRefOid !== head || pr.state !== 'OPEN') return blocked('REMOTE_PR_NOT_OBSERVED');
      const result = describe(pr);
      if (
        operationId &&
        !(await hasComment(scope, pr.number, `<!-- ltcook-deliver:${operationId} -->`))
      )
        return { ...result, status: 'partial', code: 'REMOTE_PR_COMMENT_UNCONFIRMED' };
      if (expectedTitle && titleDigest(pr.title) !== expectedTitle)
        return { ...result, ...titleChangePending() };
      return { status: 'success', ...result };
    } catch {
      return unknown('REMOTE_PR_LOOKUP_UNAVAILABLE');
    }
  }

  async function pushed(
    scope: DeliverRemoteScope,
    head: string,
    setUpstream: boolean,
    previous: string | null,
  ) {
    const confirmed: DeliverRemoteResult = { status: 'success', remoteHead: head };
    if (!setUpstream) return confirmed;
    const remote = remoteName(scope);
    const branch = branchName(scope.branch);
    const upstream = `refs/remotes/${remote}/${branch}`;
    const read = async () => {
      const state = await invoke(scope, 'git', [
        'for-each-ref',
        '--format=%(upstream)',
        ref(branch),
      ]);
      if (state.code !== 0 || !state.stdout.endsWith('\n'))
        throw new Error('The local Pass branch configuration is unavailable.');
      return state.stdout.trim();
    };
    try {
      const existing = await read();
      if (existing === upstream) return { ...confirmed, upstream };
      if (existing) return { ...confirmed, status: 'partial' as const, code: 'UPSTREAM_CHANGED' };
      try {
        await options.beforeMutation(scope, 'push', { remoteHead: previous });
      } catch {
        return { ...confirmed, status: 'partial' as const, code: 'UPSTREAM_DENIED' };
      }
      scope.signal.throwIfAborted();
      if (await read())
        return { ...confirmed, status: 'partial' as const, code: 'UPSTREAM_CHANGED' };
      const configured = await invoke(scope, 'git', [
        'branch',
        `--set-upstream-to=${upstream}`,
        '--',
        branch,
      ]);
      if (configured.code === 0 && (await read()) === upstream) return { ...confirmed, upstream };
    } catch {
      // > Local configuration is independently authorized after remote success.
    }
    return { ...confirmed, status: 'partial' as const, code: 'UPSTREAM_UNCONFIRMED' };
  }

  async function push(
    scope: DeliverRemoteScope,
    head: string,
    { setUpstream = false }: { setUpstream?: boolean } = {},
  ): Promise<DeliverRemoteResult> {
    const observed = await verifyHead(scope, head).catch(() => null);
    if (observed === null) return unknown('REMOTE_HEAD_UNAVAILABLE');
    if (observed === head) return pushed(scope, head, setUpstream, observed);
    if (observed) {
      const ancestry = await invoke(
        scope,
        'git',
        ['--no-replace-objects', 'merge-base', '--is-ancestor', observed, head],
        { ...scope.env, GIT_GRAFT_FILE: process.platform === 'win32' ? 'NUL' : '/dev/null' },
      ).catch(() => undefined);
      if (ancestry?.code !== 0) return blocked('REMOTE_FAST_FORWARD_UNPROVEN');
    }
    const destination = ref(scope.branch);
    const reply = await mutate(
      scope,
      'push',
      'git',
      ['push', '--porcelain', '--', remoteName(scope), `${head}:${destination}`],
      { remoteHead: observed ?? null },
    );
    const current = await verifyHead(scope, head).catch(() => null);
    if (current === head) return pushed(scope, head, setUpstream, observed ?? null);
    if (pushRejected(reply)) return blocked('REMOTE_PUSH_REJECTED');
    return unknown('REMOTE_PUSH_UNCONFIRMED');
  }

  async function pr(
    scope: DeliverRemoteScope,
    head: string,
    request: PullRequestRequest,
  ): Promise<DeliverRemoteResult> {
    const { title, body, comment, operationId, preserveDraft } = request;
    if (
      !/^[\w-]{1,120}$/.test(operationId) ||
      (title !== undefined && (!title.trim() || title.length > 256 || /[\r\n\0]/.test(title))) ||
      (body?.length ?? 0) > 16_000 ||
      (comment?.length ?? 0) > 16_000 ||
      comment?.includes('<!-- ltcook-deliver:')
    )
      return blocked('REMOTE_PR_INVALID_REQUEST');
    if ((await verifyHead(scope, head).catch(() => null)) !== head)
      return blocked('REMOTE_PR_HEAD_UNCONFIRMED');
    let existing = await readPullRequest(scope).catch(() => null);
    if (existing === null) return unknown('REMOTE_PR_LOOKUP_UNAVAILABLE');
    const titleDetails = title === undefined ? undefined : { titleDigest: titleDigest(title) };
    if (!existing) {
      await mutate(
        scope,
        'pr',
        'gh',
        [
          ...repoApi(scope, 'pulls'),
          '--method',
          'POST',
          '-f',
          `head=${scope.branch}`,
          '-f',
          `base=${scope.targetBranch}`,
          '-f',
          `title=${title ?? scope.branch}`,
          '-f',
          `body=${body ?? ''}`,
          '-F',
          'draft=true',
        ],
        titleDetails,
      );
      existing = await readPullRequest(scope).catch(() => null);
      if (!existing) return unknown('REMOTE_PR_CREATION_UNCONFIRMED');
    }
    const result = describe(existing);
    if (
      existing.headRefOid !== head ||
      existing.state !== 'OPEN' ||
      (preserveDraft && !existing.isDraft)
    )
      return { ...result, ...blocked('REMOTE_PR_CHANGED') };
    const needsTitleChange = !preserveDraft && title !== undefined && title !== existing.title;
    const managedComment = needsTitleChange
      ? `Requested pull request title: ${title}${comment ? `\n\n${comment}` : ''}`
      : comment;
    if (managedComment) {
      const marker = `<!-- ltcook-deliver:${operationId} -->`;
      const expected = `${marker}\n\n${managedComment}`;
      const present = await hasComment(scope, existing.number, marker, expected).catch(() => null);
      if (present === null)
        return { ...result, status: 'partial', code: 'REMOTE_PR_COMMENT_LOOKUP_UNAVAILABLE' };
      if (!present) {
        await mutate(
          scope,
          'pr',
          'gh',
          [
            ...repoApi(scope, `issues/${existing.number}/comments`),
            '--method',
            'POST',
            '-f',
            `body=${expected}`,
          ],
          { ...titleDetails, comment: true },
        );
        if (!(await hasComment(scope, existing.number, marker, expected).catch(() => false)))
          return { ...result, status: 'partial', code: 'REMOTE_PR_COMMENT_UNCONFIRMED' };
      }
    }
    if (needsTitleChange) return { ...result, ...titleChangePending() };
    return { status: 'success', ...result };
  }

  async function fetch(scope: DeliverRemoteScope): Promise<DeliverRemoteResult> {
    const branch = branchName(scope.targetBranch);
    const remote = remoteName(scope);
    const reply = await mutate(scope, 'fetch', 'git', [
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--no-write-fetch-head',
      '--',
      remote,
      `${ref(branch)}:refs/remotes/${remote}/${branch}`,
    ]);
    if (reply?.code !== 0) return unknown('REMOTE_FETCH_UNCONFIRMED');
    const remoteTarget = await remoteRef(scope, scope.targetBranch).catch(() => undefined);
    const tracked = await invoke(scope, 'git', [
      'rev-parse',
      '--verify',
      `refs/remotes/${remote}/${branch}`,
    ]).catch(() => undefined);
    if (!remoteTarget || tracked?.code !== 0 || tracked.stdout.trim() !== remoteTarget)
      return unknown('REMOTE_FETCH_TARGET_CHANGED');
    return { status: 'success', remoteTarget };
  }

  async function publication(
    scope: DeliverRemoteScope,
    request: DeliverPublicationRequest,
    previous: DeliverPublicationState | undefined,
    observeOnly: boolean,
  ): Promise<DeliverRemoteResult> {
    let acknowledged = previous;
    const linkedRepositories = new Set(
      request.kind === 'index'
        ? [...request.markdown.matchAll(/https:\/\/github\.com\/([\w-]+\/[\w.-]+)/gi)]
            .map((match) => match[1]!.toLowerCase())
            .filter((name) => name !== scope.repository.toLowerCase() && !/\/\.{1,2}$/.test(name))
        : [],
    );
    const requireAudience = async () => {
      if (
        request.kind === 'document' &&
        request.requirePrivateRepository &&
        (await repositoryVisibility(scope)) !== true
      )
        throw new PrivatePublicationRequired();
      for (const repository of linkedRepositories) {
        if ((await repositoryVisibility({ ...scope, repository })) !== false)
          throw new PublicLinkRequired();
      }
    };
    try {
      if (!observeOnly || request.kind !== 'index') await requireAudience();
      const pr = await readPullRequest(scope);
      if (!pr) return blocked('REMOTE_PR_NOT_OBSERVED');
      const result = await reconcileDeliverPublication(
        pr,
        request,
        previous,
        {
          async actor() {
            return deliverGithubActor.parse(
              await json(scope, ['api', '--hostname', 'github.com', 'user']),
            ).id;
          },
          async acknowledge(state) {
            acknowledged = state;
            await options.acknowledgePublication?.(scope, state);
          },
          read: (endpoint) => json(scope, repoApi(scope, endpoint)),
          pages: (endpoint, filter) => projectedPages(scope, `${endpoint}?per_page=100`, filter),
          async write(endpoint, method, data, state) {
            const args = [...repoApi(scope, endpoint), '--method', method];
            const send = async (input: string[]) => {
              await requireAudience();
              const reply = await mutate(scope, 'publish', 'gh', input, { publication: state });
              if (reply?.code === 0 && reply.stdout) return JSON.parse(reply.stdout) as unknown;
            };
            if (!data) return send(args);
            return withPublicationPayload(data, (file) => send([...args, '--input', file]));
          },
          pullRequest: () => readPullRequest(scope),
        },
        observeOnly,
      );
      if (observeOnly && request.kind === 'index' && result.status === 'pending') {
        for (const repository of linkedRepositories) {
          if ((await repositoryVisibility({ ...scope, repository })) === true)
            return {
              ...describe(pr),
              ...result,
              status: 'blocked',
              code: 'REMOTE_PUBLICATION_PUBLIC_LINK_NOT_WRITTEN',
            };
        }
      }
      return {
        ...describe(pr),
        ...result,
        ...(request.kind === 'abandon' &&
          result.status === 'success' && { pullRequestState: 'CLOSED' }),
      };
    } catch (error) {
      if (error instanceof DeliverTransportBlocked) throw error;
      return {
        ...(error instanceof PrivatePublicationRequired
          ? blocked('REMOTE_PUBLICATION_PRIVATE_REPOSITORY_REQUIRED')
          : error instanceof PublicLinkRequired
            ? blocked('REMOTE_PUBLICATION_PUBLIC_LINK_REQUIRED')
            : unknown('REMOTE_PUBLICATION_UNCONFIRMED')),
        ...(acknowledged && { publication: acknowledged }),
      };
    }
  }

  async function integration(
    scope: DeliverRemoteScope,
    intent: DeliverIntegrationIntent,
  ): Promise<DeliverRemoteResult> {
    try {
      for (const revision of [intent.head, intent.target, intent.tree]) oid.parse(revision);
      if (!Number.isSafeInteger(intent.pullRequest) || intent.pullRequest < 1)
        return blocked('REMOTE_INTEGRATION_INVALID_INTENT');
      const pr = await readPullRequest(scope);
      if (!pr || pr.number !== intent.pullRequest || pr.headRefOid !== intent.head)
        return blocked('REMOTE_INTEGRATION_PR_CHANGED');
      const result = describe(pr);
      if (pr.state === 'OPEN')
        return intent.mode === 'queue' && (await options.queued?.(scope, intent))
          ? { ...result, status: 'pending', code: 'MERGE_QUEUED' }
          : { ...result, ...blocked('REMOTE_INTEGRATION_NOT_MERGED') };
      if (pr.state !== 'MERGED' || !pr.mergeCommit)
        return { ...result, ...blocked('REMOTE_INTEGRATION_PR_CLOSED') };
      const observedMerge = await readMerge(scope, pr);
      if (!observedMerge) return { ...result, ...unknown('REMOTE_INTEGRATION_UNCONFIRMED') };
      const { revision } = observedMerge;
      if (
        observedMerge.target !== intent.target ||
        observedMerge.head !== intent.head ||
        observedMerge.tree !== intent.tree
      )
        return { ...result, ...blocked('REMOTE_INTEGRATION_REVISION_MISMATCH'), observedMerge };
      const current = await remoteRef(scope, scope.targetBranch);
      if (!current) return { ...result, ...unknown('REMOTE_INTEGRATION_TARGET_UNAVAILABLE') };
      if (current !== revision) {
        const compare = z
          .object({ merge_base_commit: z.object({ sha: oid }) })
          .parse(await json(scope, repoApi(scope, `compare/${revision}...${current}?per_page=1`)));
        if (compare.merge_base_commit.sha !== revision)
          return { ...result, ...blocked('REMOTE_INTEGRATION_NOT_ON_TARGET') };
      }
      return {
        ...result,
        status: 'success',
        integration: { revision, head: intent.head, target: intent.target, tree: intent.tree },
      };
    } catch {
      return unknown('REMOTE_INTEGRATION_UNCONFIRMED');
    }
  }

  async function integrate(
    scope: DeliverRemoteScope,
    intent: DeliverIntegrationIntent,
  ): Promise<DeliverRemoteResult> {
    const observed = await integration(scope, intent);
    if (observed.code !== 'REMOTE_INTEGRATION_NOT_MERGED') return observed;
    const targetProblem = async (pullRequest: DeliverRemoteResult) => {
      const current = await remoteRef(scope, scope.targetBranch).catch(() => undefined);
      if (current === intent.target) return;
      return {
        ...pullRequest,
        ...(current
          ? blocked('REMOTE_INTEGRATION_TARGET_CHANGED')
          : unknown('REMOTE_INTEGRATION_TARGET_UNAVAILABLE')),
      };
    };
    let submitted: 'submitted' | 'queued' | 'rejected' | undefined;
    if (options.integrate) {
      const changed = await targetProblem(observed);
      if (changed) return changed;
      scope.signal.throwIfAborted();
      await options.beforeMutation(scope, 'integrate');
      scope.signal.throwIfAborted();
      submitted = await options.integrate(scope, intent).catch(() => undefined);
    } else {
      let candidate = observed;
      if (observed.draft) {
        const changed = await targetProblem(observed);
        if (changed) return changed;
        await mutate(scope, 'integrate', 'gh', [
          'pr',
          'ready',
          String(intent.pullRequest),
          '--repo',
          `github.com/${repositoryName(scope)}`,
        ]);
        const ready = await integration(scope, intent);
        if (ready.code !== 'REMOTE_INTEGRATION_NOT_MERGED') return ready;
        if (ready.draft) return { ...ready, ...unknown('REMOTE_PR_READINESS_UNCONFIRMED') };
        candidate = ready;
      }
      scope.signal.throwIfAborted();
      await options.beforeMutation(scope, 'integrate');
      const changed = await targetProblem(candidate);
      if (changed) return changed;
      scope.signal.throwIfAborted();
      // > GitHub matches the reviewed head and enforces the repository's merge policy.
      const reply = await invoke(scope, 'gh', [
        ...repoApi(scope, `pulls/${intent.pullRequest}/merge`),
        '--method',
        'PUT',
        '-f',
        `sha=${intent.head}`,
        '-f',
        'merge_method=merge',
      ]).catch((error: unknown) => {
        if (error instanceof DeliverTransportBlocked) throw error;
        return undefined;
      });
      if (reply) {
        const rejected = /\bHTTP (?:403|404|405|409|422)\b/.test(reply.stderr);
        submitted = reply.code === 0 ? 'submitted' : rejected ? 'rejected' : undefined;
      }
    }
    const verified = await integration(scope, intent);
    if (verified.code !== 'REMOTE_INTEGRATION_NOT_MERGED') return verified;
    if (submitted === 'queued' && intent.mode === 'queue')
      return { ...verified, status: 'pending', code: 'MERGE_QUEUED' };
    if (submitted === 'rejected') return { ...verified, ...blocked('REMOTE_INTEGRATION_REJECTED') };
    if (observed.draft === true && verified.draft === false)
      return { ...verified, status: 'partial', code: 'REMOTE_PR_READY_INTEGRATION_UNCONFIRMED' };
    return { ...verified, ...unknown('REMOTE_INTEGRATION_UNCONFIRMED') };
  }

  async function cleanup(scope: DeliverRemoteScope, head: string): Promise<DeliverRemoteResult> {
    const observed = await verifyHead(scope, head).catch(() => null);
    if (observed === null) return unknown('REMOTE_HEAD_UNAVAILABLE');
    if (observed === undefined) return { status: 'success' };
    if (observed !== head) return blocked('REMOTE_CLEANUP_BRANCH_CHANGED');
    const destination = ref(scope.branch);
    const reply = await mutate(
      scope,
      'cleanup',
      'git',
      [
        'push',
        '--porcelain',
        `--force-with-lease=${destination}:${head}`,
        '--',
        remoteName(scope),
        `:${destination}`,
      ],
      { remoteHead: observed },
    );
    const current = await verifyHead(scope, head).catch(() => null);
    if (current === undefined) return { status: 'success' };
    if (pushRejected(reply)) return blocked('REMOTE_CLEANUP_REJECTED');
    return unknown('REMOTE_CLEANUP_UNCONFIRMED');
  }

  return {
    status,
    remoteRef,
    readPullRequest,
    repositoryVisibility,
    featureRequest,
    observePr,
    push,
    pr,
    publish: (
      scope: DeliverRemoteScope,
      request: DeliverPublicationRequest,
      previous?: DeliverPublicationState,
    ) => publication(scope, request, previous, false),
    observePublication: (
      scope: DeliverRemoteScope,
      request: DeliverPublicationRequest,
      previous?: DeliverPublicationState,
    ) => publication(scope, request, previous, true),
    fetch,
    integration,
    integrate,
    cleanup,
  };
}
