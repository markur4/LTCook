import { useCallback, useEffect, useRef, useState } from 'react';
import { defineRpc } from '@getpaseo/plugin';
import { usePaseo, useRpc, type PluginScreenProps } from '@getpaseo/plugin/client';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { Select } from '@getpaseo/plugin/client/ui';
import { z } from 'zod';
import {
  ModelAliasSettingsEditSchema,
  ModelAliasSettingsResponseSchema,
  type ModelAliasSettingsResponse,
} from '@ltcook/model-contracts';
import { Action, Card } from '../components/PanelChrome';

const screenReadRequest = z.object({ workspaceId: z.string().optional() });

const readSettingsRpc = defineRpc({
  name: 'ltcook.model-aliases.read',
  input: screenReadRequest,
  output: ModelAliasSettingsResponseSchema,
});

const editSettingsRpc = defineRpc({
  name: 'ltcook.model-aliases.edit',
  input: ModelAliasSettingsEditSchema,
  output: ModelAliasSettingsResponseSchema,
});

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function sourceLabel(source: ModelAliasSettingsResponse['groups'][number]['source']) {
  switch (source) {
    case 'default':
      return 'Built-in default';
    case 'user':
      return 'User default';
    case 'workspace':
      return 'AppRC workspace override';
    case 'shell':
      return 'Shell override';
    case 'dotenv':
      return 'AppRC dotenv';
  }
}

function reasoningLabel(preset: string | undefined) {
  if (!preset) return 'Provider default';
  return preset === 'none' ? 'Off' : preset === 'xhigh' ? 'Xhigh' : preset;
}

export function ModelAliases(props: PluginScreenProps) {
  const { theme, layout } = props;
  const paseo = usePaseo();
  const readSettings = useRpc(readSettingsRpc);
  const editSettings = useRpc(editSettingsRpc);
  const [workspaces, setWorkspaces] = useState<{ id: string; label: string }[]>([]);
  const [workspaceId, setWorkspaceId] = useState(props.params.workspaceId ?? '');
  const [data, setData] = useState<ModelAliasSettingsResponse>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<string>();
  const [editing, setEditing] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const requestRevision = useRef(0);
  const selectedWorkspaceId = useRef(workspaceId);
  selectedWorkspaceId.current = workspaceId;

  useEffect(() => {
    let active = true;
    void paseo.workspaces.list().then(
      (result) => {
        if (!active) return;
        const scopes = new Map<string, string>();
        for (const workspace of result.entries) {
          const directory = workspace.workspaceDirectory || workspace.projectRootPath;
          if (!directory || workspace.internal || workspace.archivingAt || scopes.has(directory))
            continue;
          scopes.set(directory, workspace.id);
        }
        setWorkspaces([...scopes].map(([label, id]) => ({ id, label })));
      },
      (failure: unknown) => {
        if (active) setError(errorMessage(failure));
      },
    );
    return () => {
      active = false;
    };
  }, [paseo]);

  const refresh = useCallback(async () => {
    const revision = ++requestRevision.current;
    setLoading(true);
    setError(undefined);
    try {
      const result = ModelAliasSettingsResponseSchema.parse(
        await readSettings({ ...(workspaceId ? { workspaceId } : {}) }),
      );
      if (requestRevision.current !== revision) return;
      setData(result);
      setDrafts(
        Object.fromEntries(
          result.groups.map((group) => [
            group.setting,
            group.savedValue ?? group.effectiveValue ?? '',
          ]),
        ),
      );
    } catch (failure) {
      if (requestRevision.current !== revision) return;
      setError(errorMessage(failure));
    } finally {
      if (requestRevision.current === revision) setLoading(false);
    }
  }, [readSettings, workspaceId]);

  useEffect(() => {
    void refresh();
    return () => {
      requestRevision.current++;
    };
  }, [refresh]);

  const save = async (
    group: ModelAliasSettingsResponse['groups'][number],
    value: string | null,
  ) => {
    if (workspaceId || saving) return;
    const requestedWorkspaceId = workspaceId;
    const alias = group.aliases[0]?.alias;
    if (!alias) return;
    setSaving(group.setting);
    setError(undefined);
    setNotice(undefined);
    try {
      const result = ModelAliasSettingsResponseSchema.parse(
        await editSettings({ alias, value, expectedSavedValue: group.savedValue }),
      );
      if (selectedWorkspaceId.current !== requestedWorkspaceId) return;
      setData(result);
      setEditing(undefined);
      setDrafts(
        Object.fromEntries(
          result.groups.map((item) => [item.setting, item.savedValue ?? item.effectiveValue ?? '']),
        ),
      );
      setNotice(value === null ? 'User override reset.' : 'Model mapping saved for new Sessions.');
    } catch (failure) {
      if (selectedWorkspaceId.current === requestedWorkspaceId) setError(errorMessage(failure));
    } finally {
      setSaving(undefined);
    }
  };

  const textColor = theme.colors.foreground;
  const mutedColor = theme.colors.foregroundMuted;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 12 : 24, gap: 12 }}
    >
      <Text accessibilityRole="header" style={{ color: textColor, fontSize: 24 }}>
        Model aliases
      </Text>
      <Text style={{ color: mutedColor }}>
        Review the models behind LTCook aliases. Editing a shared mapping affects every alias listed
        in that group.
      </Text>
      <View style={{ gap: 6 }}>
        <Text style={{ color: textColor }}>Settings view</Text>
        <Select
          title="Settings view"
          icon="Settings2"
          value={workspaceId}
          options={[
            { value: '', label: 'User defaults' },
            ...workspaces.map((workspace) => ({ value: workspace.id, label: workspace.label })),
          ]}
          onValueChange={({ value }) => setWorkspaceId(value)}
        />
      </View>
      {loading && <Text style={{ color: mutedColor }}>Loading model aliases…</Text>}
      {error && (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
          {error}
        </Text>
      )}
      {notice && (
        <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.foreground }}>
          {notice}
        </Text>
      )}
      {data?.groups.map((group) => (
        <Card key={group.setting} theme={theme}>
          <Text accessibilityRole="header" style={{ color: textColor, fontSize: 17 }}>
            {group.aliases.map((item) => `@${item.alias}`).join(' · ')}
          </Text>
          <Text style={{ color: mutedColor }}>
            {group.aliases
              .map((item) => `@${item.alias}: ${reasoningLabel(item.preset)}`)
              .join(' · ')}
          </Text>
          <Text style={{ color: textColor }}>
            Effective model:{' '}
            {group.provider && group.model
              ? `${group.provider}/${group.model}`
              : (group.effectiveValue ?? 'Not configured')}
          </Text>
          <Text style={{ color: mutedColor }}>
            {group.savedValue !== group.effectiveValue
              ? `Saved user default: ${group.savedValue ?? 'Built-in default'} · ${sourceLabel(group.source)} is active`
              : sourceLabel(group.source)}
          </Text>
          {group.error && (
            <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
              {group.error}
            </Text>
          )}
          {!workspaceId && (
            <>
              {editing === group.setting ? (
                <>
                  <TextInput
                    accessibilityLabel={`Model ID for ${group.aliases.map((item) => `@${item.alias}`).join(' and ')}`}
                    value={drafts[group.setting] ?? ''}
                    onChangeText={(value) =>
                      setDrafts((current) => ({ ...current, [group.setting]: value }))
                    }
                    placeholder="provider/model or Ollama model ID"
                    placeholderTextColor={mutedColor}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={{
                      minHeight: 42,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      borderRadius: 6,
                      paddingHorizontal: 10,
                      color: textColor,
                      backgroundColor: theme.colors.surface0,
                    }}
                  />
                  <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                    <Action
                      theme={theme}
                      title={`Save ${group.aliases.map((item) => `@${item.alias}`).join(' and ')}`}
                      disabled={Boolean(saving) || loading}
                      onPress={() => void save(group, drafts[group.setting]?.trim() ?? '')}
                    />
                    <Action
                      theme={theme}
                      title="Cancel"
                      disabled={Boolean(saving)}
                      onPress={() => setEditing(undefined)}
                    />
                    {group.savedValue !== null && (
                      <Action
                        theme={theme}
                        title="Reset to inherited value"
                        disabled={Boolean(saving) || loading}
                        onPress={() => void save(group, null)}
                      />
                    )}
                  </View>
                </>
              ) : (
                <Action
                  theme={theme}
                  title={`Edit ${group.aliases.map((item) => `@${item.alias}`).join(' and ')}`}
                  disabled={Boolean(saving) || loading}
                  onPress={() => setEditing(group.setting)}
                />
              )}
            </>
          )}
        </Card>
      ))}
      <Action
        theme={theme}
        title="Refresh"
        disabled={loading || Boolean(saving)}
        onPress={() => void refresh()}
      />
    </ScrollView>
  );
}
