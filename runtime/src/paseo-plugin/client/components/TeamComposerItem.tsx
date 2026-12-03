import { useState } from 'react';
import { useComposer, type PluginComposerItemProps } from '@getpaseo/plugin/client';
import { Action, Select } from '@getpaseo/plugin/client/ui';
import { Text, View } from 'react-native';
import { codexCreationMetadataKey, piCreationMetadataKey } from '../../shared/workflow';
import {
  TeamSelectionSchema,
  nativeTeamMetadataKey,
  teamMetadataKey,
} from '../../shared/team-catalog';
import { useTeamCatalog } from '../use-team-catalog';

const noTeam = { kind: 'none' } as const;

export function TeamComposerItem({ theme }: PluginComposerItemProps) {
  const composer = useComposer();
  const provider = composer.agent.provider?.split('/')[0];
  const managementKey = provider === 'codex' ? codexCreationMetadataKey : piCreationMetadataKey;
  const profile = provider === 'ltcook';
  const showTeam =
    composer.context !== 'agent' && (profile || provider === 'pi' || provider === 'codex');
  const unmanaged = !profile && composer.agent.metadata[managementKey] === 'unmanaged';
  const catalog = useTeamCatalog(showTeam && !unmanaged && provider !== 'codex');
  const [error, setError] = useState<string>();
  if (!showTeam) return null;

  const metadataKey =
    provider === 'pi' || provider === 'codex' ? nativeTeamMetadataKey[provider] : teamMetadataKey;
  const stored = TeamSelectionSchema.safeParse(composer.agent.metadata[metadataKey]);
  const selected = stored.success && provider === 'pi' && !unmanaged ? stored.data : noTeam;
  const options = [
    ...(!profile
      ? [
          {
            value: 'none',
            label: 'No Team',
            description: 'No Team instructions, roles or automation',
          },
        ]
      : []),
    ...(provider !== 'codex' && !unmanaged
      ? catalog.teams
          .filter((team) => team.status === 'installed')
          .map(({ teamId, selection, name, description }) => ({
            value: profile ? selection : teamId,
            label: name,
            description,
          }))
      : []),
  ];
  const profileSelection = composer.agent.metadata[teamMetadataKey];
  const value =
    profile && typeof profileSelection === 'string'
      ? profileSelection
      : selected.kind === 'none'
        ? 'none'
        : selected.teamId;

  return (
    <View style={{ gap: 4 }}>
      <Select
        title="Team"
        icon="Users"
        disabled={unmanaged}
        options={options}
        value={value}
        onValueChange={async ({ value: selectedValue }) => {
          try {
            await composer.setMetadata({
              [metadataKey]: profile
                ? selectedValue
                : selectedValue === 'none'
                  ? noTeam
                  : { kind: 'team', teamId: selectedValue },
            });
            setError(undefined);
          } catch (failure) {
            setError(failure instanceof Error ? failure.message : String(failure));
          }
        }}
      />
      {provider === 'codex' && !unmanaged && (
        <Text style={{ color: theme.colors.foreground }}>
          Stock Codex Team-resource support is unavailable for new conversations.
        </Text>
      )}
      {!unmanaged && catalog.status === 'error' && (
        <Action title="Retry Teams" icon="RefreshCw" onPress={catalog.refresh} />
      )}
      {error && (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
          Could not save Team selection. {error}
        </Text>
      )}
    </View>
  );
}
