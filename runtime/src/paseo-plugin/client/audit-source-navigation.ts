import type {
  PluginScreenProps,
  PluginSidebarItemProps,
  PluginWorkspacePanelProps,
} from '@getpaseo/plugin/client';

export interface AuditFileLocation {
  workspaceId: string;
  path: string;
  lineStart: number;
  lineEnd?: number;
}

type AuditSidebarProps = PluginSidebarItemProps & {
  readonly openFileAtRange?: (location: AuditFileLocation) => void;
};

type AuditHostNavigation = NonNullable<PluginScreenProps['navigation']> & {
  readonly openFileAtRange?: AuditSidebarProps['openFileAtRange'];
};

/** The optional capability is provided by the pinned LTCook web build. */
export function auditSourceNavigation(
  props: PluginSidebarItemProps | PluginScreenProps | PluginWorkspacePanelProps,
) {
  if ('openScreen' in props) return (props as AuditSidebarProps).openFileAtRange;
  return (props.navigation as AuditHostNavigation | undefined)?.openFileAtRange;
}
