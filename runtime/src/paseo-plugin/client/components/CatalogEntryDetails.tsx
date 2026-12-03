import { Text, View } from 'react-native';
import { Markdown } from '@getpaseo/plugin/client/ui';
import type {
  CatalogCategory,
  CatalogDetail,
  CatalogScope,
  CatalogScopeOption,
} from '@ltcook/inspection-contracts/catalog';
import { Action, Card, Label } from './PanelChrome';
import type { Theme } from './PanelChrome';

type SourceTarget = NonNullable<CatalogDetail['sourceTarget']>;
// The pinned renderer rewrites HTML before resolving Markdown images.
const activeMarkdown = /!\s*\[|</;

function scopeLabel(scope: CatalogScope): string {
  switch (scope.kind) {
    case 'global':
      return 'Global';
    case 'harness':
      return `Harness · ${scope.harness}`;
    case 'workspace':
      return `Workspace · ${scope.workspaceId}`;
    case 'team':
      return `Team · ${scope.teamId}`;
    case 'role':
      return `Role · ${scope.teamId} · ${scope.role}`;
    case 'agent':
      return `Agent · ${scope.agentId}`;
  }
}

function sourcePath(detail: CatalogDetail): string | undefined {
  if (detail.supportingFile) return detail.supportingFile;
  return detail.sourceTarget?.path.split(/[\\/]/).pop();
}

function observationLabel(entry: CatalogDetail['entry'], historical: boolean): string[] {
  return entry.observations.map(
    ({ claim, state, freshness, reason }) =>
      `${claim}: ${state} · ${historical && freshness === 'current' ? 'current at capture' : freshness}${reason ? ` · ${reason}` : ''}`,
  );
}

function metadataLines(
  category: CatalogCategory,
  detail: CatalogDetail,
  options: readonly CatalogScopeOption[],
): string[] {
  const { entry } = detail;
  const scopeNames = new Map(options.map(({ scope, label }) => [JSON.stringify(scope), label]));
  const lines = entry.scopes.map(
    (scope) => scopeNames.get(JSON.stringify(scope)) ?? scopeLabel(scope),
  );
  return [
    `Source · ${entry.source}`,
    `Scopes · ${lines.length ? lines.join(', ') : 'Not specified'}`,
    ...(entry.namespace ? [`Namespace · ${entry.namespace}`] : []),
    ...(entry.transport ? [`Transport · ${entry.transport}`] : []),
    ...(entry.instructionOrder !== undefined
      ? [`Instruction order · ${entry.instructionOrder}`]
      : []),
    ...(entry.precedence?.length ? [`Precedence · ${entry.precedence.join(', ')}`] : []),
    ...(category === 'skills' && detail.supportingFile
      ? [`Supporting file · ${detail.supportingFile}`]
      : []),
  ];
}

export function CatalogEntryDetails({
  theme,
  detail,
  loading,
  error,
  historical = false,
  scopeOptions,
  sourceNavigationAvailable,
  onBack,
  onOpenSource,
  onSelectSupportingFile,
}: {
  theme: Theme;
  detail?: CatalogDetail;
  loading: boolean;
  error?: string;
  historical?: boolean;
  scopeOptions: readonly CatalogScopeOption[];
  sourceNavigationAvailable: boolean;
  onBack: () => void;
  onOpenSource: (target: SourceTarget) => void;
  onSelectSupportingFile: (path: string) => void;
}) {
  if (!detail) {
    return (
      <View testID="ltcook-catalog-detail" style={{ gap: 8 }}>
        <Action theme={theme} title="Back to Catalog" onPress={onBack} />
        <Card theme={theme}>
          <Label theme={theme}>
            {loading ? 'Loading entry…' : (error ?? 'Entry unavailable.')}
          </Label>
        </Card>
      </View>
    );
  }

  const { entry } = detail;
  const fileLabel = sourcePath(detail);
  const lineEnd = detail.sourceTarget?.lineEnd ?? detail.sourceTarget?.lineStart;
  const parameters = entry.parameters && JSON.stringify(entry.parameters, null, 2);

  return (
    <View testID="ltcook-catalog-detail" style={{ gap: 8 }}>
      <View testID="ltcook-catalog-detail-back">
        <Action theme={theme} title="Back to Catalog" onPress={onBack} />
      </View>
      <Card theme={theme}>
        <Label theme={theme} heading>
          {entry.name}
        </Label>
        <Label theme={theme} muted>
          ID · {entry.id}
        </Label>
        {entry.description && <Label theme={theme}>{entry.description}</Label>}
        <Label theme={theme} muted>
          {entry.source} · {entry.category}
        </Label>
        {detail.supportingFile && (
          <Label theme={theme} muted>
            Supporting file · {detail.supportingFile}
          </Label>
        )}
        {entry.provenance.map((source, index) => (
          <Label key={`${source.origin}-${index}`} theme={theme} muted>
            {source.origin}
            {source.path ? ` · ${source.path}` : ''}
            {source.mechanism ? ` · ${source.mechanism}` : ''}
          </Label>
        ))}
        {metadataLines(entry.category, detail, scopeOptions).map((line, index) => (
          <Label key={`${entry.id}-metadata-${index}`} theme={theme} muted>
            {line}
          </Label>
        ))}
        {observationLabel(entry, historical).map((observation, index) => (
          <Label key={`${entry.id}-observation-${index}`} theme={theme} muted>
            {observation}
          </Label>
        ))}
        {entry.restrictions?.map((restriction, index) => (
          <Label key={`${entry.id}-restriction-${index}`} theme={theme} muted>
            Restriction · {restriction}
          </Label>
        ))}
        {entry.dependencies?.map((dependency, index) => (
          <Label key={`${entry.id}-dependency-${index}`} theme={theme} muted>
            Dependency · {dependency}
          </Label>
        ))}
        {detail.contentStatus && (
          <Label theme={theme} muted>
            Source content · {detail.contentStatus}
            {detail.reason ? ` · ${detail.reason}` : ''}
          </Label>
        )}
      </Card>

      {entry.category === 'tools' && parameters && (
        <Card theme={theme}>
          <Label theme={theme} heading>
            Parameter schema
          </Label>
          <Text selectable style={{ color: theme.colors.foreground, fontFamily: 'monospace' }}>
            {parameters}
          </Text>
        </Card>
      )}

      {entry.category !== 'tools' && detail.content && (
        <Card theme={theme}>
          <Label theme={theme} heading>
            {entry.category === 'skills' && detail.supportingFile
              ? detail.supportingFile
              : entry.category === 'skills'
                ? 'SKILL.md'
                : 'Instruction content'}
          </Label>
          <View testID="ltcook-catalog-markdown">
            {activeMarkdown.test(detail.content) ? (
              <>
                <Label theme={theme} muted>
                  Plain-text preview for a source with HTML or image markup.
                </Label>
                <Label theme={theme}>{detail.content}</Label>
              </>
            ) : (
              <Markdown>{detail.content}</Markdown>
            )}
          </View>
        </Card>
      )}

      {detail.contentStatus === 'available' && !detail.content && (
        <Card theme={theme}>
          <Label theme={theme} muted>
            This source is available, but it does not have a text preview.
          </Label>
        </Card>
      )}

      {entry.category === 'skills' && entry.supportingFiles?.length ? (
        <Card theme={theme}>
          <Label theme={theme} heading>
            Supporting files
          </Label>
          {entry.supportingFiles.map((file) => (
            <View key={file} testID={`ltcook-catalog-supporting-file-${file}`}>
              <Action
                theme={theme}
                title={`Open supporting file · ${file}`}
                selected={detail.supportingFile === file}
                disabled={loading}
                onPress={() => onSelectSupportingFile(file)}
              />
            </View>
          ))}
        </Card>
      ) : null}

      {detail.sourceTarget && (
        <View testID="ltcook-catalog-source-navigation">
          <Action
            theme={theme}
            title={`Open source · ${fileLabel ?? 'source'}:${detail.sourceTarget.lineStart}${lineEnd !== detail.sourceTarget.lineStart ? `–${lineEnd}` : ''}`}
            disabled={!sourceNavigationAvailable}
            onPress={() => onOpenSource(detail.sourceTarget!)}
          />
        </View>
      )}
      {detail.sourceTarget && !sourceNavigationAvailable && (
        <Label theme={theme} muted>
          Source navigation is unavailable on this Paseo client.
        </Label>
      )}
    </View>
  );
}
