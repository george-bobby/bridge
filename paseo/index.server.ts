import type { PluginServerContext } from "@getpaseo/plugin/server";
import { connection, mirror } from "./shared/contracts.ts";
import { Bridge } from "./server/bridge.ts";
import { Mirror } from "./server/mirror.ts";
import { createProvider } from "./server/provider.ts";

export default function contribute(server: PluginServerContext) {
  const bridge = new Bridge();
  const sync = new Mirror(bridge);
  const settings = server.registerSettings(connection);
  const apply = (state: Awaited<ReturnType<typeof settings.read>>) => {
    if (state.status !== "ready") return;
    bridge.setUrl(state.values.url);
    sync.schedule(0);
  };
  bridge.setUrl(connection.schema.parse({}).url);
  void settings.read().then(apply);
  const stop = settings.subscribe(apply);

  server.registerProvider(createProvider(bridge));
  server.handle(mirror, (_input, { paseo, push, signal }) => sync.attach(paseo, push, signal));
  return () => stop();
}
