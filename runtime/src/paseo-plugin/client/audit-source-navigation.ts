import type { PluginScreenProps, PluginSidebarItemProps } from '@getpaseo/plugin/client';

export interface AuditFileLocation {
  workspaceId: string;
  path: string;
  lineStart: number;
  lineEnd?: number;
}

type AuditSidebarProps = PluginSidebarItemProps & {
  readonly openFileAtRange?: (location: AuditFileLocation) => void;
};

type AuditScreenNavigation = NonNullable<PluginScreenProps['navigation']> & {
  readonly openFileAtRange?: AuditSidebarProps['openFileAtRange'];
};

/** The optional capability is provided by the pinned LTCook web build. */
export function auditSourceNavigation(props: PluginSidebarItemProps | PluginScreenProps) {
  if ('openScreen' in props) return (props as AuditSidebarProps).openFileAtRange;
  return (props.navigation as AuditScreenNavigation | undefined)?.openFileAtRange;
}
