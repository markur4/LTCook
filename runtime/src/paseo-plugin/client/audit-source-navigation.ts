import type { PluginSidebarItemProps } from '@getpaseo/plugin/client';

export interface AuditFileLocation {
  workspaceId: string;
  path: string;
  lineStart: number;
  lineEnd?: number;
}

type AuditSidebarProps = PluginSidebarItemProps & {
  readonly openFileAtRange?: (location: AuditFileLocation) => void;
};

/** The optional capability is provided by the pinned LTCook web build. */
export function auditSourceNavigation(props: PluginSidebarItemProps) {
  return (props as AuditSidebarProps).openFileAtRange;
}
