import { useState } from 'react';
import { useComposer, type PluginComposerItemProps } from '@getpaseo/plugin/client';
import { Action, Select } from '@getpaseo/plugin/client/ui';
import { Text, View } from 'react-native';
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
  const profile = provider === 'ltcook';
  const codex = provider === 'codex';
  const showTeam = composer.context !== 'agent' && (profile || provider === 'pi' || codex);
  const catalog = useTeamCatalog(showTeam);
  const [error, setError] = useState<string>();
  if (!showTeam) return null;

  const metadataKey =
    provider === 'pi' || provider === 'codex' ? nativeTeamMetadataKey[provider] : teamMetadataKey;
  const stored = TeamSelectionSchema.safeParse(composer.agent.metadata[metadataKey]);
  const selected = stored.success && !profile ? stored.data : noTeam;
  const installed = catalog.teams.filter((team) => team.status === 'installed');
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
    ...installed
      .filter((team) => !codex || team.codexCreation?.supported)
      .map(({ teamId, selection, name, description }) => ({
        value: profile ? selection : teamId,
        label: name,
        description,
      })),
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
      {codex &&
        installed.map(
          ({ teamId, name, codexCreation }) =>
            codexCreation?.supported === false && (
              <Text key={teamId} style={{ color: theme.colors.foreground }}>
                {name} · {codexCreation.reason}
              </Text>
            ),
        )}
      {catalog.status === 'error' && (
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
