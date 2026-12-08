export {
  RuntimeCommandSchema,
  SessionModeSchema,
  RuntimeCommandInputSchema,
  AgentRuntimeCommandSchema,
  AgentRuntimeCommandInputSchema,
  isRuntimeCommand,
} from './commands.js';
import type { ModeGuidanceSource, UserWorkflowGuidanceSource } from '../guidance-api/index.js';
import type { ModeCatalogEntry } from '../mode-api/index.js';
import type { TeamDefinition, TeamMember } from '../team-api/index.js';
import type { GoalRecord } from '../core/goal.js';
import type { QuestionRecord } from './questions.js';
export type {
  QuestionAnswer,
  QuestionDraft,
  QuestionRecord,
  QuestionSubject,
} from './questions.js';
export type { PreparationScope, ScopeChange, ScopeProposal } from './scope.js';
export type { GoalRecord } from '../core/goal.js';
export type { TeamDefinition, TeamMember, TeamPackage, ModelAlias } from '../team-api/index.js';
/** Public, versioned contract shared by native hosts and interchangeable teams. */
export type {
  PassCheckoutIntent,
  PassReviewRequirement,
  PlanPassSpec,
  WorkStatus,
  TaskPhase,
  SessionMode,
  GoalEvidence,
  GoalStrategy,
  RuntimeCommand,
  CreatePassInput,
  UpdatePassInput,
  CreateTaskInput,
  UpdateTaskInput,
  RetryTaskInput,
  CreateStepInput,
  UpdateStepInput,
  CreateAssignmentInput,
  CreateReportInput,
  CreateReviewInput,
  CreateApprovalInput,
} from './commands.js';
import type {
  PassCheckoutIntent,
  PassReviewRequirement,
  PlanPassSpec,
  WorkStatus,
  TaskPhase,
  SessionMode,
  RuntimeCommand,
  CreatePassInput,
  UpdatePassInput,
  CreateTaskInput,
  UpdateTaskInput,
  RetryTaskInput,
  CreateStepInput,
  UpdateStepInput,
  CreateAssignmentInput,
  CreateReportInput,
  CreateReviewInput,
  CreateApprovalInput,
} from './commands.js';
export interface TeamInstance {
  id: string;
  teamId: string;
  workspaceRoot: string;
  createdAt: string;
}
export type TeamSelection = { kind: 'none' } | { kind: 'team'; teamId: string };
export interface TeamChangeRequest {
  nativeAgentId: string;
  targetTeam: TeamSelection;
  expectedRevision: number;
  requestId: string;
}
export interface TeamChangeBlocker {
  reason: string;
  agentId?: string;
  passId?: string;
  taskId?: string;
}
export interface TeamChangeReceipt extends TeamChangeRequest {
  state: 'queued' | 'applying' | 'recovering' | 'applied' | 'cancelled' | 'failed';
  blockers: TeamChangeBlocker[];
  awaitingRelease?: true;
}
export interface SessionTeamBinding {
  applied: TeamSelection;
  revision: number;
  provider: { supported: true } | { supported: false; reason: string };
  change?: TeamChangeReceipt;
}
export interface Session {
  id: string;
  teamId: string | null;
  teamInstanceId: string | null;
  workspaceRoot: string;
  createdAt: string;
}
export interface SessionModeState {
  mode: SessionMode;
  revision: number;
}
export interface ManagedCodexLaunch extends NonNullable<CreateAgentOptions['codex']> {
  /** Agent ID of a fresh launch already owned by the authenticated Paseo creation path. */
  nativeAgentId?: string;
}

export interface NativeWorkflowPolicyRequest {
  nativeAgentId: string;
  workspaceRoot: string;
  operation: 'create' | 'resume' | 'turn';
  admission?:
    | {
        action: 'admit';
        id: string;
        pid: number;
        revision: number;
        workspaceIdentity: string;
        accessKey: string;
        purpose?: 'prompt';
      }
    | { action: 'settle'; id: string }
    | { action: 'acknowledge-documents' | 'acknowledge-questions'; id: string; receipt: string };
}

export interface NativeToolContext {
  cwd: string;
  policyRevision: number;
  accessKey?: string;
  workspaceIdentity?: string;
}

export type NativeAccess =
  | { kind: 'read-only' }
  | { kind: 'full-access' }
  | { kind: 'checkout-write'; assignmentId: string; taskId: string; attempt: number };

export type NativeWorkflowPolicy =
  | { managed: false }
  | (SessionModeState & {
      managed: true;
      sessionId: string;
      workspaceRoot: string;
      workspaceIdentity: string;
      access: NativeAccess;
      accessKey: string;
      reason: string;
      guidance: string;
      modeGuidance?: ModeGuidanceSource[];
      userWorkflowGuidance?: UserWorkflowGuidanceSource[];
      documentEdits?: { receipt: string; text: string };
      questionAnswers?: { receipt: string; text: string };
    });

export interface Pass {
  id: string;
  sessionId: string;
  title: string;
  status: WorkStatus;
  revision: number;
  planRef?: string;
  reviewRequirement?: PassReviewRequirement;
  createdAt: string;
}
export interface Task {
  workType: 'design' | 'task.investigate' | 'task.execute';
  id: string;
  sessionId: string;
  passId?: string;
  title: string;
  description: string;
  acceptance: string;
  status: WorkStatus;
  revision: number;
  phase?: TaskPhase;
  requestId?: string;
  blocker?: string;
  report?: string;
  scheduled?: boolean;
  attempt?: number;
  assigneeKey?: string;
  dependencyIds?: string[];
  verificationRequirements?: string[];
  approvalScopes?: ApprovalScope[];
  correctionOfTaskId?: string;
  repositoryRoot?: string;
  reviewBatch?: 'intermediate' | 'final';
}
export interface Step {
  id: string;
  sessionId: string;
  taskId: string;
  title: string;
  position: number;
  status: WorkStatus;
}
export interface Assignment {
  id: string;
  sessionId: string;
  taskId: string;
  memberKey: string;
  nativeAgentId: string;
  status: 'pending' | 'sending' | 'sent' | 'uncertain' | 'reported';
  handoff: string;
  attempt?: number;
  requestId?: string;
}
export interface Report {
  id: string;
  sessionId: string;
  taskId: string;
  assignmentId: string;
  nativeAgentId: string;
  summary: string;
  evidence: string;
  outcome?: 'success' | 'failure';
  verification?: VerificationEntry[];
  revision: number;
}
export interface VerificationEntry {
  requirement: string;
  result: 'passed' | 'failed' | 'inconclusive';
  evidence: string;
  goalObservation?: true;
}
export interface Review {
  id: string;
  sessionId: string;
  passId: string;
  nativeAgentId: string;
  kind: 'independent' | 'self';
  assignmentId?: string;
  verification?: VerificationEntry[];
  outcome: 'accepted' | 'changes-requested';
  summary: string;
  revision: number;
}
export interface ApprovalScope {
  action: string;
  resourceId: string;
  revision: string;
}
export interface Approval {
  id: string;
  sessionId: string;
  scope: ApprovalScope;
  decision: 'approved' | 'rejected';
  source: 'user';
  createdAt: string;
}
export interface NativeBinding {
  sessionId: string;
  teamId: string | null;
  memberKey: string;
  nativeAgentId: string | null;
  workspaceRoot: string;
  state: 'creating' | 'bound' | 'missing' | 'uncertain' | 'closed';
  blocker?: string;
}
export interface NativeAgent {
  id: string;
  status: string;
  workspaceRoot?: string;
}
export type NativeLifecycleObservation =
  | {
      state: 'present' | 'closed';
      id: string;
      parentAgentId: string | null;
      workspaceRoot: string;
      pendingWork: boolean;
      descendants: 'clear' | 'active' | 'unknown';
    }
  | { state: 'archived'; id: string; archivedAt: string }
  | { state: 'missing' | 'unreachable'; id: string };
export interface NativeTurnObservation {
  turnId?: string;
  pendingWork: boolean;
}

export interface CreateAgentOptions {
  passId?: string;
  parentAgentId?: string;
  leaderAgentId?: string;
  member: TeamMember;
  sessionId: string;
  teamInstanceId: string | null;
  teamId: string | null;
  teamBindingRevision?: number;
  workspaceRoot: string;
  codex?: { model?: string };
}
export interface NativeTeamOwner {
  provider: string;
  providerSessionId?: string;
}
export interface NativeTeamTransitions {
  reserve(
    requestId: string,
    agentIds: string[],
  ): Promise<{ status: 'reserved' } | { status: 'busy'; blockers: TeamChangeBlocker[] }>;
  reload(requestId: string, agentId: string, providerSessionId: string): Promise<void>;
  release(requestId: string): Promise<void>;
  archive(requestId: string, agentId: string): Promise<{ archivedAt: string }>;
}
export interface AgentBackend {
  teamTransitions?: NativeTeamTransitions;
  inspectTeamOwner?(id: string): Promise<NativeTeamOwner | undefined>;
  list(): Promise<NativeAgent[]>;
  create(options: CreateAgentOptions): Promise<NativeAgent>;
  inspect(id: string): Promise<NativeAgent | null>;
  inspectLifecycle?(
    id: string,
    options?: { descendants: 'pending-work' },
  ): Promise<NativeLifecycleObservation>;
  subscribeLifecycle?(handler: (agentId: string, turn?: NativeTurnObservation) => void): () => void;
  send(id: string, message: string): Promise<void>;
  close(id: string): Promise<void | { archivedAt: string }>;
}
export interface SubagentHandoff {
  id: string;
  agentId: string;
  summary: string;
}

export interface SubagentLifecycleStatus {
  agentId: string;
  name?: string;
  lifetime: 'persistent' | 'one-shot' | 'reusable';
  state: 'available' | 'blocked' | 'archiving' | 'archived' | 'external' | 'uncertain';
  canArchive: boolean;
  canArchiveInBulk: boolean;
  blocker?: string;
}

export interface MemberSnapshot {
  member: TeamMember;
  binding: NativeBinding | null;
  nativeStatus: string | null;
}
export type WorkflowDocumentKind = 'goal' | 'design' | 'plan' | 'tasks';
export interface WorkflowDocumentSelection {
  planId: string;
  passId?: string;
  document: WorkflowDocumentKind;
  tasksScopeId?: string;
}
export interface WorkingWorkflowDocument {
  file: string;
  document: WorkflowDocumentKind;
  id: string;
}
export interface WorkingDocumentSelection extends Omit<WorkflowDocumentSelection, 'planId'> {
  planId?: string;
  goalId?: string;
}
export type UserWorkflowFileRequest =
  | { action: 'status'; file: string }
  | { action: 'review'; file: string; expectedDigest: string }
  | {
      action: 'write';
      file: string;
      expectedDigest: string;
      markdown: string;
      expectedNativeRevision?: string;
    };
type PublishedWorkflowDocument = { kind: 'published'; url: string; parts?: string[] };
type UnavailableWorkflowDocument = { kind: 'unavailable' };
export type WorkflowDocumentResult =
  { kind: 'local'; markdown: string } | PublishedWorkflowDocument | UnavailableWorkflowDocument;
export interface NativeWorkflowSnapshot {
  planId: string;
  mode: 'preparation' | 'execution' | 'complete';
  phase:
    | 'design'
    | 'planning'
    | 'implementation'
    | 'verification'
    | 'review'
    | 'integration'
    | 'cleanup'
    | 'complete'
    | 'blocked'
    | 'abandoned';
  approvalPending: boolean;
  pass?: { id: string; title: string; index: number; total: number };
  progress: { completed: number; total: number };
  blockers: string[];
  documents: Record<Exclude<WorkflowDocumentKind, 'goal'>, NativeWorkflowDocumentLink> & {
    goal?: NativeWorkflowDocumentLink;
  };
  tasksScopeId?: string;
  pullRequest?: string;
  planAnchorPullRequest?: string;
}
export type NativeWorkflowDocumentLink =
  { kind: 'local' } | PublishedWorkflowDocument | UnavailableWorkflowDocument;
export interface SessionSnapshot {
  documentsDirectory: string;
  session: Session;
  definition?: TeamDefinition;
  ownerKey: string;
  members: MemberSnapshot[];
  passes: Pass[];
  tasks: Task[];
  steps: Step[];
  assignments: Assignment[];
  reports: Report[];
  reviews: Review[];
  approvals: Approval[];
  blockers: string[];
  planning: PlanningRecord[];
  decisions: Decision[];
  questions?: QuestionRecord[];
  workflowFollowUps?: {
    id: string;
    event: 'design.finished' | 'plan.presented';
    planId: string;
    revision: string;
    repository?: string;
    status: 'pending' | 'declined' | 'publishing' | 'published' | 'blocked' | 'uncertain';
    detail?: string;
    url?: string;
  }[];
  workflow?: NativeWorkflowSnapshot;
  sessionMode?: SessionModeState;
  modeCatalog?: ModeCatalogEntry[];
  modeSelections?: ModeSelectionOption[];
  modeActions?: ModeLifecycleAction[];
  modeDocument?: {
    document: 'design' | 'plan' | 'goal';
    planId?: string;
    goalId?: string;
  };
  goal?: GoalRecord;
  subagentHandoffs?: SubagentHandoff[];
}
export interface ModeSelectionOption extends ModeCatalogEntry {
  available: boolean;
  preparation?: { id: string; title: string; continuesDesign: boolean }[];
}
export type ModeLifecycleAction = Extract<RuntimeCommand, { type: 'mode.action' }>['action'];
export type RuntimeActor = { kind: 'user' } | { kind: 'agent'; nativeAgentId: string };
export interface RuntimeEvent {
  type: string;
  sessionId: string;
  planId?: string;
  presentationId?: string;
  revision?: string;
  taskId?: string;
  assignmentId?: string;
  memberKey?: string;
}
export type PassWorktreeResolution =
  | { kind: 'original'; path: string }
  | {
      kind: 'assigned';
      path: string;
      identity: string;
      passId: string;
      branch: string;
      repositoryRoot?: string;
    }
  | { kind: 'pending' | 'invalid' | 'ambiguous' | 'unavailable'; reason: string; passId?: string };

export interface RuntimeController {
  readToolOutputEvidence(sessionId: string, key: string): unknown;
  recordToolOutputEvidence(sessionId: string, key: string, value: unknown): void;
  managedCodexAgent?(nativeAgentId: string, workspaceRoot: string): boolean;
  nativeWorkflowPolicy?(input: NativeWorkflowPolicyRequest): NativeWorkflowPolicy;
  managedSessionForAgent(nativeAgentId: string): string | undefined;
  sessionForConversation(nativeAgentId: string): string | undefined;
  historicalTeamMembers(sessionId: string): import('../core/session-team.js').FormerTeamMember[];
  scopedTeamMembers(sessionId: string): Array<Pick<MemberSnapshot, 'member' | 'binding'>>;
  teamBinding(sessionId: string): Promise<SessionTeamBinding>;
  teamBindingRevision(nativeAgentId: string): number | undefined;
  teamPreparing(sessionId: string): boolean;
  changeTeam(request: TeamChangeRequest): Promise<SessionTeamBinding>;
  cancelTeamChange(
    nativeAgentId: string,
    requestId: string,
    revision: number,
  ): Promise<SessionTeamBinding>;
  teamPreparation(
    sessionId: string,
    nativeAgentId: string,
    requestId: string,
  ): ReturnType<import('../core/session-team.js').SessionTeamChanges['preparation']>;
  teamLoaded(
    sessionId: string,
    nativeAgentId: string,
    requestId: string,
    providerSessionId: string,
    teamId: string | null,
  ): void;
  isAgentBound(sessionId: string, nativeAgentId: string): boolean;
  resolvePassWorktree(
    sessionId: string,
    nativeAgentId: string,
    signal?: AbortSignal,
  ): Promise<PassWorktreeResolution>;
  openSession(options: {
    id?: string;
    workspaceRoot: string;
    teamSelection?: string | TeamSelection;
    leaderAgentId?: string;
    codex?: ManagedCodexLaunch;
  }): Promise<SessionSnapshot>;
  teamCatalog(): import('../integrations/team-loader.js').TeamCatalogEntry[];
  listSessions(workspaceRoot: string, teamSelection?: string): Session[];
  snapshot(sessionId: string): SessionSnapshot;
  workflowDocument(sessionId: string, selection: WorkflowDocumentSelection): WorkflowDocumentResult;
  workingWorkflowDocument?(
    sessionId: string,
    selection: WorkingDocumentSelection,
  ): WorkingWorkflowDocument | undefined;
  userWorkflowFile?(
    request: UserWorkflowFileRequest,
  ): Promise<import('../core/workflow-document-edits.js').UserWorkflowFileResult>;
  ried(
    sessionId: string,
    request: import('../repository/requests.js').RiedRequest,
    nativeAgentId?: string,
  ): Promise<unknown>;
  execute(sessionId: string, actor: RuntimeActor, command: RuntimeCommand): Promise<unknown>;
  activitySubagents(
    parentAgentId: string,
    action?: { agents?: readonly string[] },
  ): Promise<SubagentLifecycleStatus[]>;
  authorizeTool(
    sessionId: string,
    nativeAgentId: string,
    toolName: string,
    input: Record<string, unknown>,
    nativeContext?: NativeToolContext,
  ): ToolAuthorization;
  authorizeWorkspaceTool(
    sessionId: string,
    nativeAgentId: string,
    toolName: string,
    input: Record<string, unknown>,
  ): WorkspaceToolAuthorization;
  bindDecisionPresentation(input: DecisionPresentation): void;
  resolveDecisionPresentation(input: {
    sessionId: string;
    nativeAgentId: string;
    requestId: string;
    answer?: string;
    cancelled?: boolean;
  }): Promise<void>;
  close(): Promise<void>;
}
/** Storage operations are synchronous and owned by the single runtime, never agent processes. */
export interface CoordinationApi {
  createSession(input: { id?: string; teamId: string | null; workspaceRoot: string }): Session;
  getSession(sessionId: string): Session;
  listSessions(): Session[];
  createPass(sessionId: string, input: CreatePassInput): Pass;
  updatePass(sessionId: string, input: UpdatePassInput): Pass;
  getPass(sessionId: string, passId: string): Pass;
  listPasses(sessionId: string): Pass[];
  createTask(sessionId: string, input: CreateTaskInput): Task;
  getTask(sessionId: string, taskId: string): Task;
  listTasks(sessionId: string): Task[];
  updateTask(sessionId: string, input: UpdateTaskInput): Task;
  retryTask(sessionId: string, input: RetryTaskInput): Task;
  setTaskAssignee(sessionId: string, taskId: string, memberKey: string): Task;
  createStep(sessionId: string, input: CreateStepInput): Step;
  getStep(sessionId: string, stepId: string): Step;
  listSteps(sessionId: string): Step[];
  updateStep(sessionId: string, input: UpdateStepInput): Step;
  createAssignment(
    sessionId: string,
    input: CreateAssignmentInput & { nativeAgentId: string; memberKey: string },
  ): Assignment;
  getAssignment(sessionId: string, assignmentId: string): Assignment;
  listAssignments(sessionId: string): Assignment[];
  updateAssignment(
    sessionId: string,
    assignmentId: string,
    status: Assignment['status'],
  ): Assignment;
  createReport(sessionId: string, input: CreateReportInput & { nativeAgentId: string }): Report;
  listReports(sessionId: string): Report[];
  createReview(
    sessionId: string,
    input: CreateReviewInput & { nativeAgentId: string; kind: Review['kind'] },
  ): Review;
  listReviews(sessionId: string): Review[];
  createApproval(sessionId: string, input: CreateApprovalInput): Approval;
  listApprovals(sessionId: string): Approval[];
  putBinding(binding: NativeBinding): NativeBinding;
  listBindings(sessionId: string): NativeBinding[];
}

export type PlanCoverage = NonNullable<
  Extract<RuntimeCommand, { type: 'planning.submit' }>['coverage']
>[number];
export type PlanTopic = PlanCoverage['topic'];
export interface DocumentReference {
  id: string;
  kind: 'design' | 'plan' | 'goal';
  path: string;
  createdAt: string;
  timezone: string;
}
export interface PlanningRecord {
  id: string;
  sessionId: string;
  design: DocumentReference;
  plan: DocumentReference;
  title: string;
  stage:
    | 'preparing'
    | 'prefill'
    | 'finalize'
    | 'awaiting-approval'
    | 'approved'
    | 'rejected'
    | 'abandoned';
  taskId?: string;
  assignmentId?: string;
  passId?: string;
  coverage: PlanCoverage[];
  checkout?: PassCheckoutIntent;
  preparationCheckout?: PassCheckoutIntent;
  preparationOnly?: boolean;
  scopeRequired?: true;
  preparationBlocker?: string;
  planningAttempt?: number;
  reviewFeedback?: string;
  validationPaths?: string[];
  documentCheckout?: string;
  revision?: string;
  passSpecs?: PlanPassSpec[];
  passIds?: string[];
  presented?: PlanPresentation;
  presentationId?: string;
}
export interface PlanPresentation {
  id?: string;
  revision: string;
  markdown: string;
  passSpecs: PlanPassSpec[];
  goal?: { id: string; revision: string };
  scope?: { revision: string; questionId: string; tree: string };
  proposerNativeId?: string;
}
export interface Decision {
  id: string;
  sessionId: string;
  planId: string;
  category: 'intent' | 'breaking-changes' | 'verification' | 'other';
  prompt: string;
  blocking: boolean;
  answer?: string;
  answeredAt?: string;
}
export interface DecisionPresentation {
  sessionId: string;
  planId: string;
  decisionId: string;
  nativeAgentId: string;
  requestId: string;
  kind?: 'question' | 'approval';
  revision?: string;
  presentationId?: string;
}
export interface ToolAuthorization {
  workspaceRoot?: string;
  allowed: boolean;
  reason: string;
}
export type WorkspaceToolAuthorization =
  | { allowed: true; reason: string; workspaceRoot: string; workspaceIdentity?: string }
  | { allowed: false; reason: string; unbound?: boolean };
