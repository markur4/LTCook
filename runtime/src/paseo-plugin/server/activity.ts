import path from 'node:path';
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from '@getpaseo/client';
import type { ActivitySnapshot, AgentActivity, ToolCall } from '../shared/activity';
import {
  activeTurnPageLimit,
  activityHistoryLimit,
  listedSkillCommands,
  observeSkillUse,
  recentSkillLoads,
  registeredSkillFiles,
  timelineAnchor,
  timelinePageSize,
  timelineTime,
  type RegisteredSkill,
  type SkillUse,
  type Timeline,
  type TimelineItem,
} from './activity-uses';
import { recordedToolStatus, summarizeToolCall } from './activity-tool-calls';
import { isSkillDocumentCandidate } from './skill-paths';
import { BUG_HUNTER_AGENT_METADATA } from '../shared/bughunter';
import { observePaseoTimeline, type PaseoDiagnosticReporter } from './paseo-diagnostics';

type AgentEvents = Pick<AgentActivity, 'tools' | 'skills'> & {
  epoch?: string;
  generation: number;
  toolsPartial: boolean;
};
type Services = Pick<ActivitySnapshot, 'rag' | 'lastHandoff' | 'bugScan' | 'subagentLifecycle'> & {
  providerSubagents: AgentActivity[];
  task?: string;
};

export const observedTimestamp = timelineTime;

const parentLabel = 'paseo.parent-agent-id';
let revision = 0;

function status(agent: PaseoAgent): AgentActivity['status'] {
  if (agent.providerUnavailable) return 'unknown';
  if (agent.pendingPermissions.length) return 'waiting';
  if (agent.attentionReason === 'finished' || agent.status === 'closed') return 'finished';
  if (agent.status === 'error') return 'failed';
  return agent.status === 'initializing' ? 'waiting' : agent.status;
}

export function nativeActivity(agent: PaseoAgent, events?: AgentEvents): AgentActivity {
  const updatedAt = timelineTime(agent.updatedAt);
  const usedTokens = agent.lastUsage?.contextWindowUsedTokens;
  const budgetTokens = agent.lastUsage?.contextWindowMaxTokens;
  const context =
    typeof usedTokens === 'number' &&
    Number.isSafeInteger(usedTokens) &&
    usedTokens >= 0 &&
    typeof budgetTokens === 'number' &&
    Number.isSafeInteger(budgetTokens) &&
    budgetTokens > 0
      ? { usedTokens, budgetTokens, observedAt: updatedAt }
      : null;
  return {
    id: agent.id,
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    name: agent.title || agent.labels['ltcook.member'] || agent.provider,
    worktree: agent.cwd
      ? {
          id: agent.workspaceId ?? agent.cwd,
          name: path.basename(agent.cwd) || agent.cwd,
          path: agent.cwd,
        }
      : null,
    status: status(agent),
    updatedAt,
    context,
    tools: agent.capabilities?.supportsToolInvocations === false ? null : (events?.tools ?? null),
    ...(events?.epoch ? { timelineEpoch: events.epoch } : {}),
    skills: events?.skills ?? null,
    canOpenConversation: true,
  };
}

class AgentTimeline {
  private epoch?: string;
  private timelineGeneration = 0;
  private loaded = false;
  private toolsPartial = false;
  private readonly calls = new Map<string, { seq: number; call: ToolCall }>();
  private readonly skillUses = new Map<number, SkillUse>();
  private readonly skills = new Map<string, string>();
  private readonly skillFiles = new Map<string, string>();
  private skillFilesKnown = false;
  private skillsKnown = false;
  private pending?: Promise<void>;
  private refetchRequired = true;
  private readonly stop: ReturnType<PaseoAgentHandle['timeline']['subscribe']>;
  subscriptionFailed = false;

  constructor(
    private readonly agent: PaseoAgentHandle,
    private readonly signal: AbortSignal,
    private readonly provider: PaseoAgent['provider'],
    private readonly reportPaseo?: PaseoDiagnosticReporter,
    private readonly internal = false,
    private readonly userFacing = false,
  ) {
    this.stop = agent.timeline.subscribe((update) => {
      const { event } = update;
      switch (event.type) {
        case 'timeline':
          if ('seq' in update && typeof update.seq === 'number') {
            if (update.epoch) {
              if (this.epoch && update.epoch !== this.epoch) this.reset(update.epoch);
              this.epoch = update.epoch;
            }
            this.accept(event.item, update.seq, update.timestamp, event.turnId);
            this.prune();
          }
          break;
        case 'replacement':
          this.reset(event.epoch);
          break;
        case 'subscription_restored':
          this.reset(undefined);
          break;
        case 'error':
          this.subscriptionFailed = true;
          this.reset(this.epoch);
          break;
        case 'turn_completed':
        case 'turn_canceled':
        case 'turn_failed':
          this.refetchRequired = true;
          break;
      }
    });
    void this.stop.ready.catch(() => {});
  }

  close(): void {
    this.stop();
  }

  get generation(): number {
    return this.timelineGeneration;
  }

  read(activeTurn: PaseoAgent['activeTurn']): Promise<AgentEvents> {
    if (this.refetchRequired && !this.signal.aborted) {
      this.pending ??= this.refetch(activeTurn).finally(() => {
        this.pending = undefined;
      });
    }
    return (this.pending ?? Promise.resolve()).then(() => ({
      tools: this.loaded ? [...this.calls.values()].map(({ call }) => call) : null,
      skills:
        this.skillsKnown || (this.provider !== 'codex' && this.skillFilesKnown)
          ? recentSkillLoads(this.skillUses)
          : null,
      epoch: this.epoch,
      generation: this.timelineGeneration,
      toolsPartial: this.toolsPartial,
    }));
  }

  private reset(epoch: string | undefined): void {
    if (this.epoch && this.epoch !== epoch) {
      this.skills.clear();
      this.skillFiles.clear();
      this.skillsKnown = false;
      this.skillFilesKnown = false;
    }
    this.epoch = epoch;
    this.timelineGeneration++;
    this.calls.clear();
    this.skillUses.clear();
    this.loaded = false;
    this.toolsPartial = false;
    this.refetchRequired = true;
  }

  private async refetch(activeTurn: PaseoAgent['activeTurn']): Promise<void> {
    this.refetchRequired = false;
    try {
      await this.stop.ready.catch(() => {});
      if (this.signal.aborted || this.subscriptionFailed) return;
      const generation = this.timelineGeneration;
      const diagnostics = { signal: this.signal, internal: this.internal };
      const started = performance.now();
      const tail = await observePaseoTimeline(
        this.agent.timeline,
        { direction: 'tail', projection: 'canonical', limit: timelinePageSize },
        this.reportPaseo,
        diagnostics,
      );
      if (this.signal.aborted || generation !== this.timelineGeneration) return;
      if (tail.error) throw new Error('Timeline unavailable.');
      if (this.userFacing && !this.internal && tail.agent)
        this.reportPaseo?.recordActivityTimeline?.(
          tail.agent.workspaceId,
          performance.now() - started,
        );
      const turn = tail.agent ? tail.agent.activeTurn : activeTurn;
      const startedAt = turn?.startedAt ? timelineTime(turn.startedAt) : 0;
      const finished = new Set<string>();
      const noteFinishedCalls = (entries: Timeline['entries']) => {
        for (const { item, turnId } of entries) {
          if (item.type === 'tool_call' && item.status !== 'running') {
            finished.add(JSON.stringify([turnId ?? null, item.callId]));
          }
        }
      };
      noteFinishedCalls(tail.entries);
      const olderEvents: Timeline['entries'][] = [];
      let page = tail;
      let toolsPartial = tail.gap;
      while (page.hasOlder) {
        const earliest = page.entries[0];
        if (
          finished.size >= activityHistoryLimit &&
          (!turn ||
            (earliest &&
              startedAt &&
              earliest.turnId !== turn.turnId &&
              timelineTime(earliest.timestamp) < startedAt))
        ) {
          break;
        }
        const cursor = page.startCursor;
        if (!cursor || olderEvents.length >= activeTurnPageLimit) {
          toolsPartial = true;
          break;
        }
        const older = await observePaseoTimeline(
          this.agent.timeline,
          { direction: 'before', cursor, projection: 'canonical', limit: timelinePageSize },
          this.reportPaseo,
          diagnostics,
        ).catch(() => undefined);
        if (this.signal.aborted || generation !== this.timelineGeneration) return;
        if (
          !older ||
          older.error ||
          older.epoch !== tail.epoch ||
          older.reset ||
          older.staleCursor ||
          older.gap ||
          (older.startCursor && older.startCursor.seq >= cursor.seq)
        ) {
          toolsPartial = true;
          break;
        }
        // > Retain only entries that can contain an observed skill use or tool event.
        olderEvents.push(
          older.entries.filter(
            ({ item }) => item.type === 'tool_call' || item.type === 'user_message',
          ),
        );
        noteFinishedCalls(older.entries);
        page = older;
      }
      if (this.epoch && this.epoch !== tail.epoch) this.reset(tail.epoch);
      this.epoch = tail.epoch;
      for (const entries of [...olderEvents.reverse(), tail.entries]) {
        for (const entry of entries) {
          this.accept(
            entry.item,
            entry.seqEnd,
            entry.timestamp,
            entry.turnId,
            entry.sourceSeqRanges,
            entry.seqStart,
          );
        }
      }
      this.loaded = true;
      this.toolsPartial = toolsPartial;
      this.prune();
    } catch {
      this.refetchRequired = true;
    }
  }

  async registerSkills(
    agent: PaseoAgent,
    files: () => Promise<RegisteredSkill[] | undefined>,
  ): Promise<void> {
    if (this.signal.aborted) return;
    const generation = this.timelineGeneration;
    if (!this.skillFilesKnown) {
      const resolved = await files().catch(() => undefined);
      if (this.signal.aborted || generation !== this.timelineGeneration) return;
      if (resolved) {
        for (const [file, name] of registeredSkillFiles(resolved)) this.skillFiles.set(file, name);
        this.skillFilesKnown = true;
        this.refetchRequired = true;
      }
    }
    if (this.skillsKnown || agent.providerUnavailable || agent.status === 'initializing') return;
    const commands = await listedSkillCommands(this.agent);
    if (!commands || this.signal.aborted || generation !== this.timelineGeneration) return;
    for (const [name, description] of commands) this.skills.set(name, description);
    this.skillsKnown = true;
    this.refetchRequired = true;
  }

  private accept(
    item: TimelineItem,
    seq: number,
    value: string,
    turnId?: string,
    sourceRanges?: Timeline['entries'][number]['sourceSeqRanges'],
    seqStart = sourceRanges?.[0]?.startSeq ?? seq,
  ): void {
    const at = timelineTime(value);
    const target = timelineAnchor(item, this.epoch, seq, at, turnId);
    const use = observeSkillUse(
      { provider: this.provider, cwd: this.agent.cwd },
      {
        commands: this.skills,
        files: this.skillFiles,
        canReadDocument: (file) => isSkillDocumentCandidate({ cwd: this.agent.cwd ?? '' }, file),
      },
      item,
      at,
      target,
    );
    if (item.type !== 'tool_call') {
      if (use) this.recordSkillUse(seq, use);
      return;
    }

    const key = JSON.stringify([turnId || null, item.callId]);
    const unscopedKey = JSON.stringify([null, item.callId]);
    const unscoped = turnId ? this.calls.get(unscopedKey) : undefined;
    // > A projected row can carry earlier live events for the same native call.
    const sameCall =
      unscoped &&
      (unscoped.seq === seq ||
        sourceRanges?.some(
          ({ startSeq, endSeq }) => startSeq <= unscoped.seq && unscoped.seq <= endSeq,
        ));
    if (sameCall) this.calls.delete(unscopedKey);
    const prior = this.calls.get(key) ?? (sameCall ? unscoped : undefined);
    const firstPosition = Math.min(
      seqStart,
      prior?.call.firstPosition ?? seqStart,
      (sameCall ? unscoped?.call.firstPosition : undefined) ?? seqStart,
    );
    if (prior && prior.seq > seq) {
      const earlierStart = item.status === 'running' && at < prior.call.startedAt;
      if (earlierStart || firstPosition !== prior.call.firstPosition) {
        const { finishedAt } = prior.call;
        this.calls.set(key, {
          ...prior,
          call: {
            ...prior.call,
            firstPosition,
            ...(earlierStart ? { startedAt: at } : {}),
            ...(earlierStart && finishedAt !== undefined
              ? { durationMs: Math.max(0, finishedAt - at) }
              : {}),
          },
        });
      }
      return;
    }
    if (use) {
      if (prior?.call.skillId && prior.seq !== seq) this.skillUses.delete(prior.seq);
      this.recordSkillUse(seq, use);
    }
    const skillId = use?.name ?? prior?.call.skillId;
    const skillDocumentAvailable = use?.documentAvailable ?? prior?.call.skillDocumentAvailable;
    const startedAt = prior?.call.startedAt ?? at;
    const state = recordedToolStatus(item.status);
    const durationMs =
      prior?.call.status === 'running' ? Math.max(0, at - startedAt) : prior?.call.durationMs;
    this.calls.set(key, {
      seq,
      call: {
        id: item.callId,
        name: item.name,
        ...summarizeToolCall(item),
        firstPosition,
        startedAt,
        status: state,
        ...(target ? { target } : {}),
        ...(skillId ? { skillId } : {}),
        ...(skillDocumentAvailable ? { skillDocumentAvailable } : {}),
        ...(state !== 'running'
          ? {
              finishedAt: at,
              ...(durationMs === undefined ? {} : { durationMs }),
            }
          : {}),
      },
    });
  }

  private recordSkillUse(seq: number, use: SkillUse): void {
    if (this.skillUses.get(seq)?.anchor?.turnId && !use.anchor?.turnId) return;
    const { name, description, documentAvailable, at, anchor } = use;
    this.skillUses.set(seq, { name, description, documentAvailable, at, anchor });
  }

  private prune(): void {
    const finished = [...this.calls.entries()].filter(([, { call }]) => call.status !== 'running');
    finished.sort((left, right) => right[1].seq - left[1].seq);
    for (const [id] of finished.slice(activityHistoryLimit)) this.calls.delete(id);
    const occurrences = [...this.skillUses.keys()].sort((left, right) => right - left);
    for (const seq of occurrences.slice(activityHistoryLimit)) this.skillUses.delete(seq);
  }
}

export async function observeActivity(
  paseo: PaseoApi,
  agentId: string,
  signal: AbortSignal,
  push: (value: ActivitySnapshot) => Promise<void>,
  services: (agent: PaseoAgent, signal: AbortSignal, epoch?: string) => Promise<Services>,
  registeredSkills: (
    agent: PaseoAgent,
    signal: AbortSignal,
  ) => Promise<RegisteredSkill[] | undefined>,
  reportPaseo?: PaseoDiagnosticReporter,
): Promise<void> {
  const observations = new Map<string, AgentTimeline>();
  const close = () => {
    for (const observation of observations.values()) observation.close();
    observations.clear();
  };
  signal.addEventListener('abort', close, { once: true });
  const selected = paseo.agents.ref(agentId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = async (): Promise<void> => {
    if (signal.aborted) return;
    const entry = await selected.refresh();
    if (!entry || entry.agent.archivedAt)
      throw new Error('The Activity conversation is unavailable.');
    if (signal.aborted) return;
    const list = await paseo.agents.list({
      filter: { labels: { [parentLabel]: agentId } },
      signal,
    });
    const direct = list.entries
      .map(({ agent }) => agent)
      .filter((agent) => agent.labels[parentLabel] === agentId && !agent.archivedAt);
    const visible = [entry.agent, ...direct];
    for (const [id, observation] of observations) {
      if (visible.some((agent) => agent.id === id)) continue;
      observation.close();
      observations.delete(id);
    }
    if (signal.aborted) return;
    const snapshots = visible.map(async (agent) => {
      let observation = observations.get(agent.id);
      if (!observation || observation.subscriptionFailed) {
        observation?.close();
        observation = new AgentTimeline(
          paseo.agents.ref(agent),
          signal,
          agent.provider,
          reportPaseo,
          agent.metadata?.[BUG_HUNTER_AGENT_METADATA] === true,
          agent.id === agentId,
        );
        observations.set(agent.id, observation);
      }
      if (['pi', 'ltcook', 'codex'].includes(agent.provider))
        await observation.registerSkills(agent, () => registeredSkills(agent, signal));
      const events = await observation.read(agent.activeTurn);
      return { activity: nativeActivity(agent, events), events };
    });
    const [selectedSnapshot, ...children] = snapshots;
    const [items, state] = await Promise.all([
      Promise.all(children),
      selectedSnapshot!.then(({ events }) =>
        signal.aborted ? undefined : services(entry.agent, signal, events.epoch),
      ),
    ]);
    const selectedActivity = await selectedSnapshot!;
    if (
      signal.aborted ||
      !state ||
      observations.get(agentId)?.generation !== selectedActivity.events.generation
    ) {
      return;
    }
    const { providerSubagents, task, ...servicesState } = state;
    await push({
      selectedAgentId: agentId,
      revision: ++revision,
      capturedAt: Date.now(),
      agent: { ...selectedActivity.activity, ...(task ? { task } : {}) },
      subagents: [
        ...items.map(({ activity }) => activity),
        ...providerSubagents.filter((child) => !visible.some((agent) => agent.id === child.id)),
      ],
      ...servicesState,
      activityScopeLabel: [selectedActivity, ...items].some(({ events }) => events.toolsPartial)
        ? 'Recent conversation activity · Some tool calls may be missing'
        : 'Recent conversation activity',
    });
  };

  try {
    while (!signal.aborted) {
      const started = performance.now();
      await refresh();
      if (signal.aborted) break;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        };
        signal.addEventListener('abort', done, { once: true });
        timer = setTimeout(done, Math.max(0, 1000 - (performance.now() - started)));
      });
    }
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
