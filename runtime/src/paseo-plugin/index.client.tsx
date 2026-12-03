import { useState } from 'react';
import { useWindowDimensions } from 'react-native';
import { Icon, ScrollView, SidebarRow } from '@getpaseo/plugin/client/ui';
import { type PluginClientContext, type PluginSidebarItemProps } from '@getpaseo/plugin/client';
import { TeamsBrowser } from './client/screens/TeamsBrowser';
import { ModelAliases } from './client/screens/ModelAliases';
import { Catalog, CATALOG_SCREEN } from './client/screens/Catalog';
import { TeamStatus } from './client/screens/TeamStatus';
import { TurnSkills } from './client/components/TurnSkills';
import { TURN_SKILLS_TIMELINE_KIND, TurnSkillsTimelineSchema } from './shared/activity';
import { createActivityPanel } from './client/screens/ActivityPanel';
import {
  clearPendingToolCalls,
  TOOL_CALL_PANEL_ID,
  ToolCallDetails,
} from './client/screens/ToolCallDetails';
import { BUG_HUNTER_SCREEN, BugHunter } from './client/screens/BugHunter';
import {
  clearPendingRepositoryQueries,
  REPOSITORY_QUERY_PANEL_ID,
  WORKSPACE_QUERY_PANEL_ID,
  RepositoryQuery,
  WorkspaceRepositoryQuery,
} from './client/screens/RepositoryQuery';
import { WorkspaceServices } from './client/components/WorkspaceServices';
import { ActivityButton, ActivityText } from './client/components/ActivityCard';
import {
  INSTRUCTION_AUDIT_REPORT_SCREEN,
  GlobalInstructionAudit,
} from './client/components/InstructionAudit';
import { InstructionAuditReportScreen } from './client/screens/Diagnostics';
import {
  clearPendingSkillDocuments,
  SKILL_DOCUMENT_PANEL_ID,
  SkillDocument,
} from './client/screens/SkillDocument';
import {
  clearPendingWorkflowDocuments,
  WORKFLOW_DOCUMENT_PANEL_ID,
  WorkflowDocument,
} from './client/screens/WorkflowDocument';
import {
  ACTIVITY_PANEL_ID,
  TASKS_PANEL_ID,
  TEAM_PANEL_ID,
  createActivityDefault,
} from './client/explorer-panels';
import { ModeComposerItem } from './client/components/ModeComposerItem';
import { TeamComposerItem } from './client/components/TeamComposerItem';
import { ModelComposerItem } from './client/components/ModelComposerItem';
import { PastedTextComposerItem } from './client/components/PastedTextComposerItem';
import { pastedTextSource } from './shared/pasted-text';

const workspaceServicesPanelId = 'workspace-services';
const MODEL_ALIASES_SCREEN = 'model-aliases';

function loadedWebBuild(): string | undefined {
  const { document } = globalThis as {
    document?: { querySelector(selector: string): { content?: string } | null };
  };
  const build = document?.querySelector('meta[name="ltcook-web-build"]')?.content;
  return build && /^[a-f0-9]{64}$/.test(build) ? build.slice(0, 12) : undefined;
}

function ServicesSidebar(props: PluginSidebarItemProps) {
  const { theme, layout } = props;
  const [open, setOpen] = useState(false);
  const { height } = useWindowDimensions();
  return (
    <>
      <SidebarRow
        icon={open ? 'ChevronDown' : 'ChevronRight'}
        onPress={() => setOpen((value) => !value)}
      />
      {open && (
        <ScrollView
          testID="ltcook-sidebar-workspace-services"
          style={layout.compact ? { maxHeight: Math.floor(height * 0.4) } : undefined}
          nestedScrollEnabled
        >
          <ActivityButton
            theme={theme}
            label="Open BugHunter"
            onPress={() => props.openScreen({ screenId: BUG_HUNTER_SCREEN })}
            header
          >
            <Icon name="Bug" size={15} color={theme.colors.accent} />
            <ActivityText theme={theme} strong>
              BugHunter
            </ActivityText>
          </ActivityButton>
          <WorkspaceServices theme={theme} />
          <GlobalInstructionAudit key={props.host.id} theme={theme} />
        </ScrollView>
      )}
    </>
  );
}

export default function contribute(client: PluginClientContext) {
  const ActivityDefault = createActivityDefault(client);
  const cleanup = [
    client.addScreen({
      id: CATALOG_SCREEN,
      title: 'Catalog',
      Component: (props) => (
        <Catalog {...props} openCatalogScreen={(input) => client.openScreen(input)} />
      ),
    }),
    client.addSidebarHeaderItem({
      id: 'catalog',
      title: 'Catalog',
      Component: (props) => (
        <SidebarRow
          icon="BookOpen"
          active={props.currentScreen?.screenId === CATALOG_SCREEN}
          onPress={() =>
            props.openScreen({
              screenId: CATALOG_SCREEN,
              params: { scope: JSON.stringify({ kind: 'global' }) },
            })
          }
        />
      ),
    }),
    client.addScreen({ id: 'teams-browser', title: 'Teams', Component: TeamsBrowser }),
    client.addScreen({ id: MODEL_ALIASES_SCREEN, title: 'Model aliases', Component: ModelAliases }),
    client.addSidebarHeaderItem({
      id: MODEL_ALIASES_SCREEN,
      title: 'Model aliases',
      Component: ({ currentScreen, openScreen }) => (
        <SidebarRow
          icon="Cpu"
          active={currentScreen?.screenId === MODEL_ALIASES_SCREEN}
          onPress={() => openScreen({ screenId: MODEL_ALIASES_SCREEN })}
        />
      ),
    }),
    client.addSidebarHeaderItem({
      id: 'teams-browser',
      title: 'Teams',
      Component: ({ currentScreen, openScreen }) => (
        <SidebarRow
          icon="Users"
          active={currentScreen?.screenId === 'teams-browser'}
          onPress={() => openScreen({ screenId: 'teams-browser' })}
        />
      ),
    }),
    client.addScreen({
      id: INSTRUCTION_AUDIT_REPORT_SCREEN,
      title: 'Instruction Audit report',
      Component: (props) => (
        <InstructionAuditReportScreen
          {...props}
          openCatalogScreen={(input) => client.openScreen(input)}
        />
      ),
    }),
    client.addSidebarHeaderItem({
      id: 'services',
      title: 'Services',
      Component: ServicesSidebar,
    }),
    client.addCommandCenterItem({
      id: 'browse-workspace-teams',
      title: 'Browse Teams',
      icon: 'Users',
      context: 'workspace',
      onSelect({ workspace, openScreen }) {
        openScreen({ screenId: 'teams-browser', params: { workspaceId: workspace.id } });
      },
    }),
    client.addWorkspacePanel({
      id: TEAM_PANEL_ID,
      title: 'Team',
      icon: 'Users',
      locations: ['explorer'],
      Component: (props) => <TeamStatus {...props} client={client} mode="team" />,
    }),
    client.addWorkspacePanel({
      id: TASKS_PANEL_ID,
      title: 'Tasks',
      icon: 'ListChecks',
      locations: ['explorer'],
      Component: (props) => <TeamStatus {...props} client={client} mode="tasks" />,
    }),
    client.addWorkspacePanel({
      id: ACTIVITY_PANEL_ID,
      title: 'Activity',
      icon: 'Activity',
      locations: ['explorer'],
      Component: createActivityPanel(client),
    }),
    client.addScreen({
      id: BUG_HUNTER_SCREEN,
      title: 'BugHunter',
      Component: BugHunter,
    }),
    client.addWorkspacePanel({
      id: workspaceServicesPanelId,
      title: 'Workspace Services',
      icon: 'Tags',
      locations: ['explorer'],
      Component: ({ theme, layout }) => {
        const build = layout.platform === 'web' ? loadedWebBuild() : undefined;
        return (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 5 }}>
            <WorkspaceServices theme={theme} />
            {build && (
              <ActivityText theme={theme} tone="muted">
                Loaded web build {build}
              </ActivityText>
            )}
          </ScrollView>
        );
      },
    }),
    client.addWorkspacePanel({
      id: WORKSPACE_QUERY_PANEL_ID,
      title: 'Query Repo',
      icon: 'Search',
      locations: ['workspace'],
      Component: (props) => <WorkspaceRepositoryQuery {...props} key={props.workspaceId} />,
    }),
    client.addAgentPanel({
      id: REPOSITORY_QUERY_PANEL_ID,
      title: 'Query Repo',
      icon: 'Search',
      locations: ['workspace'],
      Component: RepositoryQuery,
    }),
    client.addAgentPanel({
      id: TOOL_CALL_PANEL_ID,
      title: 'Tool Call',
      icon: 'Terminal',
      locations: ['workspace'],
      Component: ToolCallDetails,
    }),
    client.addAgentPanel({
      id: SKILL_DOCUMENT_PANEL_ID,
      title: 'Skill',
      icon: 'BookOpen',
      locations: ['workspace'],
      Component: SkillDocument,
    }),
    client.addAgentPanel({
      id: WORKFLOW_DOCUMENT_PANEL_ID,
      title: 'Workflow Document',
      icon: 'BookOpen',
      locations: ['workspace'],
      Component: WorkflowDocument,
    }),
    client.addTimelineRenderer({
      kind: TURN_SKILLS_TIMELINE_KIND,
      version: 1,
      schema: TurnSkillsTimelineSchema,
      Component: (props) => <TurnSkills {...props} client={client} />,
    }),
    client.addCommandCenterItem({
      id: 'open-activity-panel',
      title: 'Open Activity panel',
      icon: 'Activity',
      context: 'workspace',
      onSelect({ openPanel }) {
        openPanel(ACTIVITY_PANEL_ID, { location: 'explorer' });
      },
    }),
    client.addCommandCenterItem({
      id: 'open-workspace-services',
      title: 'Open Workspace Services',
      icon: 'Tags',
      context: 'workspace',
      onSelect({ openPanel }) {
        openPanel(workspaceServicesPanelId, { location: 'explorer' });
      },
    }),
    client.addComposerItem({
      id: 'activity-default',
      Component: ({ host, layout }) => (layout.compact ? null : <ActivityDefault host={host} />),
    }),
    client.addComposerItem({
      id: 'workflow-mode',
      Component: (props) => <ModeComposerItem {...props} client={client} />,
    }),
    client.addComposerItem({ id: 'team-selector', Component: TeamComposerItem }),
    client.addComposerItem({
      id: 'model-selector',
      Component: (props) => (
        <ModelComposerItem
          {...props}
          onManageAliases={() => client.openScreen({ screenId: MODEL_ALIASES_SCREEN })}
        />
      ),
    }),
    client.addAttachmentSource(pastedTextSource),
    client.addComposerItem({ id: 'paste-text', Component: PastedTextComposerItem }),
    client.addCommandCenterItem({
      id: 'open-team-panel',
      title: 'Open Team panel',
      icon: 'Users',
      context: 'workspace',
      onSelect({ openPanel }) {
        openPanel(TEAM_PANEL_ID, { location: 'explorer' });
      },
    }),
    client.addCommandCenterItem({
      id: 'open-tasks-panel',
      title: 'Open Tasks panel',
      icon: 'ListChecks',
      context: 'workspace',
      onSelect({ openPanel }) {
        openPanel(TASKS_PANEL_ID, { location: 'explorer' });
      },
    }),
  ];
  return () => {
    clearPendingSkillDocuments();
    clearPendingWorkflowDocuments();
    clearPendingToolCalls();
    clearPendingRepositoryQueries();
    cleanup.forEach((dispose) => dispose());
  };
}
