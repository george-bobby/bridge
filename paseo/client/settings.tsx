import { useCallback, useMemo, useState } from "react";
import { Text } from "react-native";
import { useSettings, useSubscription, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { connection, mirror, type MirrorStatus } from "../shared/contracts.ts";

const STATES: Record<MirrorStatus["state"], string> = {
  connecting: "Connecting…",
  connected: "Connected",
  offline: "Can't reach Bridge",
};

export function ConnectionSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(connection);
  const [status, setStatus] = useState<MirrorStatus | null>(null);
  useSubscription(mirror, {}, setStatus);
  const [draft, setDraft] = useState<string | null>(null);
  const muted = useMemo(() => ({ color: theme.colors.foregroundMuted }), [theme]);
  const text = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  const save = useCallback(async () => {
    if (settings.status !== "ready" || draft === null) return;
    if (await settings.save({ ...settings.values, url: draft }, settings.revision)) setDraft(null);
  }, [settings, draft]);

  if (settings.status === "loading") return <Text style={muted}>Loading…</Text>;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Bridge">
        <Text style={text}>{settings.error}</Text>
        <SettingsAction label="Restore the default address" actionLabel="Reset" onPress={settings.reset} />
      </SettingsSection>
    );
  }
  const detail = status
    ? status.error || (status.state === "connected" ? `${status.sessions} chat${status.sessions === 1 ? "" : "s"} mirrored` : "")
    : "";
  return (
    <SettingsSection title="Bridge">
      <SettingsCard>
        <SettingsRow label="Status" hint={detail}>
          <Text style={text}>{status ? STATES[status.state] : STATES.connecting}</Text>
        </SettingsRow>
        <SettingsInput
          label="Bridge's address"
          hint="Where Bridge's server listens on the Mac this host runs on."
          initialValue={settings.values.url}
          placeholder="http://127.0.0.1:4319"
          onChangeText={setDraft}
          disabled={settings.saving}
          error={settings.saveError}
        />
        <SettingsAction
          label="Use this address"
          actionLabel="Save"
          disabled={settings.saving || draft === null || draft.trim() === settings.values.url}
          onPress={save}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
