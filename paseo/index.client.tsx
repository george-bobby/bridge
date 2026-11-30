import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ConnectionSettings } from "./client/settings.tsx";
import { mirror } from "./shared/contracts.ts";

export default function contribute(client: PluginClientContext) {
  // Held for as long as the plugin runs on this client: it keeps Bridge's chats mirrored.
  const held = client.subscribe(mirror, {}, () => undefined);
  const remove = client.addSettingsScreen({ id: "connection", title: "Connection", icon: "Cable", Component: ConnectionSettings });
  return () => {
    held();
    remove();
  };
}
