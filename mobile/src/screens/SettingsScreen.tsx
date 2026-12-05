import Constants from "expo-constants";
import { useCallback, useEffect, useState } from "react";
import { showDialog } from "../ui/dialog";
import { AppState, Linking, ScrollView, StyleSheet, Switch, View } from "react-native";
import { downloadModel, LANGS, langLabel, onDeviceStatus, recognitionAvailable, setVoicePrefs, useVoicePrefs, type OnDeviceStatus } from "../lib/speech";
import { permissionState, requestPermission, syncPushToken } from "../lib/push";
import { api } from "../lib/api";
import { useStore } from "../lib/store";
import { usePairing, useSession, LOCK_AFTER_MS } from "../lib/session";
import { serverName } from "../lib/vault";
import { Button, Card, Screen, Segmented, T } from "../ui/kit";
import { usePalette } from "../ui/theme";

export function SettingsScreen() {
  const p = usePalette();
  const pairing = usePairing();
  const { lock, forget, servers } = useSession();
  const [notif, setNotif] = useState<"granted" | "ask" | "denied" | null>(null);

  const check = useCallback(() => { permissionState().then(setNotif, () => setNotif(null)); }, []);
  useEffect(() => {
    check();
    const sub = AppState.addEventListener("change", (s) => { if (s === "active") { check(); syncPushToken(); } });
    return () => sub.remove();
  }, [check]);

  const enableNotifications = async () => {
    if (notif === "denied") {
      Linking.openSettings().catch(() => {});
      return;
    }
    const ok = await requestPermission().catch(() => false);
    check();
    if (ok) syncPushToken();
  };

  const confirmForget = () =>
    showDialog(
      servers.length > 1 ? `Forget ${serverName(pairing)}?` : "Forget this device?",
      `Asks agentbox to remove this phone, then deletes its key and pairing here.${servers.length > 1 ? " Your other agentboxes stay paired." : ""} To pair again you'll need a new code from the portal. If agentbox can't be reached, revoke this phone on the portal's Devices page.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Forget", style: "destructive", onPress: () => { forget(); } },
      ],
    );

  const rows: [string, string][] = [
    ["agentbox", serverName(pairing)],
    ["Device name", pairing.deviceName],
    ["Fingerprint", pairing.fingerprint],
    ["Gateway", pairing.gateway],
    ["Device id", pairing.deviceId],
    ["Key protection", pairing.keyMode === "biometric" ? "Android Keystore, released only after strong biometrics" : "Android Keystore; screen-lock check enforced by the app (no strong biometrics on this phone)"],
    ["Auto-lock", `After ${LOCK_AFTER_MS / 60000} minutes in the background`],
    ["App version", Constants.expoConfig?.version ?? "?"],
  ];

  return (
    <Screen>
      <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }}>
        <Card style={{ gap: 12 }}>
          {rows.map(([k, v]) => (
            <View key={k} style={[st.row, { borderColor: p.border }]}>
              <T muted size={13}>{k}</T>
              <T selectable style={k === "Fingerprint" ? st.mono : undefined}>{v}</T>
            </View>
          ))}
        </Card>
        <Card style={{ gap: 8 }}>
          <T muted size={13}>Notifications</T>
          <T>{notif === "granted" ? "On" : notif === null ? "…" : "Off"}</T>
          <T muted size={13}>
            Only when an agent needs your input or a decision, a task is blocked (failed or stuck), or your task is done. No details are shown; opening one still asks you to unlock.
          </T>
          {notif !== "granted" && notif !== null && (
            <Button small label={notif === "denied" ? "Open Android settings" : "Turn on notifications"} onPress={enableNotifications} style={{ alignSelf: "flex-start" }} />
          )}
        </Card>
        <WorkListCard />
        <VoiceCard />
        <Button label="Lock now" onPress={lock} />
        <Button variant="danger" label={servers.length > 1 ? `Forget ${serverName(pairing)}` : "Forget this device"} onPress={confirmForget} />
        <T muted size={13}>Screenshots and screen recording are blocked in this app.</T>
      </ScrollView>
    </Screen>
  );
}

/** The owner's setting (shared with the portal) for listing group workspaces in Work. */
function WorkListCard() {
  const p = usePalette();
  const { showGroupWorkspaces, settingsFailed, applyShowGroupWorkspaces } = useStore();
  const [busy, setBusy] = useState(false);
  // Shown while saving; the saved value then goes straight into the store (no flip back before settings.updated).
  const [pending, setPending] = useState<boolean | null>(null);
  const change = async (value: boolean) => {
    setBusy(true);
    setPending(value);
    try {
      const saved = await api.saveSettings({ show_group_workspaces: value });
      applyShowGroupWorkspaces(saved.show_group_workspaces);
    } catch (e) {
      showDialog("Couldn't save", e instanceof Error ? e.message : "Try again.");
    } finally {
      setPending(null);
      setBusy(false);
    }
  };
  const loaded = showGroupWorkspaces !== null;
  return (
    <Card style={{ gap: 10 }}>
      <T muted size={13}>Work list</T>
      <View style={[st.switchRow, { minHeight: 44 }]}>
        <T style={{ flex: 1 }}>Show group workspaces</T>
        <Switch value={pending ?? showGroupWorkspaces ?? true} disabled={!loaded || busy} onValueChange={change}
          accessibilityLabel="Show group workspaces in Work" trackColor={{ true: p.accent, false: p.border }} />
      </View>
      {!loaded && settingsFailed && <T muted size={13}>Couldn't load. Pull down on Work to retry.</T>}
      <T muted size={13}>Workspaces a group launches are listed in Work next to your own tasks. Off: reach them from the group instead. Ones waiting on you stay listed. Same setting as the portal.</T>
    </Card>
  );
}

/** Voice settings: language, and whether speech may leave the phone. */
function VoiceCard() {
  const p = usePalette();
  const prefs = useVoicePrefs();
  const [status, setStatus] = useState<OnDeviceStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const available = recognitionAvailable();

  const check = useCallback(() => {
    setStatus(null);
    onDeviceStatus(prefs.lang).then(setStatus, () => setStatus("unknown"));
  }, [prefs.lang]);
  useEffect(() => {
    check();
    const sub = AppState.addEventListener("change", (s) => { if (s === "active") check(); });
    return () => sub.remove();
  }, [check]);

  const download = async () => {
    setBusy(true);
    const msg = await downloadModel(prefs.lang).catch(() => "Couldn't start the download.");
    setBusy(false);
    showDialog("Offline model", msg);
    check();
  };

  const where = status === "installed"
    ? `On-device: the ${langLabel(prefs.lang)} model is installed, so your speech stays on this phone.`
    : status === "unsupported"
      ? "This phone can't recognise speech on-device (needs Android 13 or later with on-device recognition)."
      : status === "missing"
        ? `The on-device model for ${langLabel(prefs.lang)} isn't installed.`
        : status === "unknown" ? "Couldn't check for an on-device model." : "Checking…";
  const fallback = prefs.onDeviceOnly
    ? "On-device only is on: if the model isn't there, voice won't start."
    : "Without the on-device model, speech goes to Google's online recognition. The listening bar shows which one is in use.";

  return (
    <Card style={{ gap: 10 }}>
      <T muted size={13}>Voice</T>
      {!available && (
        <T size={13} style={{ color: p.bad }}>No speech recognition service found. Install or enable Google's speech services (or the Google app).</T>
      )}
      <Segmented value={prefs.lang} options={LANGS.map((l) => ({ key: l.key, label: l.short }))}
        onChange={(lang) => { setVoicePrefs({ lang }).catch(() => {}); }} />
      <View style={st.switchRow}>
        <T style={{ flex: 1 }}>On-device only</T>
        <Switch value={prefs.onDeviceOnly} onValueChange={(v) => { setVoicePrefs({ onDeviceOnly: v }).catch(() => {}); }}
          accessibilityLabel="Voice: on-device only" trackColor={{ true: p.accent, false: p.border }} />
      </View>
      <T muted size={13}>{where} {fallback}</T>
      {(status === "missing" || status === "unknown") && (
        <Button small label="Download offline model" busy={busy} disabled={busy} onPress={download} style={{ alignSelf: "flex-start" }} />
      )}
      <T muted size={13}>Only the recognised text is sent to agentbox to tidy up. It goes in the box for you to check; nothing is sent until you tap Send.</T>
    </Card>
  );
}

const st = StyleSheet.create({
  switchRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  row: { gap: 2 },
  mono: { fontFamily: "monospace", fontSize: 17, letterSpacing: 1 },
});
