import os from "node:os";
import path from "node:path";
import { initialize, type ActivationContext, type ContextMenuScope, type Handle } from "@ableton-extensions/sdk";
import { SessionManager } from "./session.js";
import { LiveBridge } from "./live.js";
import { LocalServer } from "./localServer.js";
// esbuild inlines this file as a string.
import pageHtml from "../ui/interface.html";

const WINDOW_WIDTH = 980;
const WINDOW_HEIGHT = 680;

export function activate(activation: ActivationContext) {
  const context = initialize(activation, "1.0.0");
  const storage = context.environment.storageDirectory ?? path.join(os.tmpdir(), "session-share", "storage");
  const temp = context.environment.tempDirectory ?? path.join(os.tmpdir(), "session-share", "temp");

  const session = new SessionManager(storage, temp);
  const live = new LiveBridge(context, session);
  const server = new LocalServer(session, live, pageHtml);
  const ready = server.start().then(() => session.init());
  ready.catch((e) => console.error("Session Share failed to start", e));

  let windowOpen = false;
  const openWindow = async () => {
    if (windowOpen) return;
    windowOpen = true;
    try {
      await ready;
      await context.ui.showModalDialog(server.url, WINDOW_WIDTH, WINDOW_HEIGHT);
    } catch (e) {
      console.error("Couldn't open the Session Share window", e);
    } finally {
      windowOpen = false;
    }
  };

  // Open the window from (almost) anywhere you can right-click.
  context.commands.registerCommand("session-share.open", () => void openWindow());
  const openScopes: ContextMenuScope<"1.0.0">[] = ["AudioTrack", "MidiTrack", "ClipSlot", "Scene", "AudioClip", "MidiClip"];
  for (const scope of openScopes) {
    void context.ui.registerContextMenuAction(scope, "Session Share…", "session-share.open");
  }

  // Right-click a clip → Share Clip: renders/exports it and opens the window with it ready to drop.
  context.commands.registerCommand("session-share.share-clip", async (handle) => {
    try {
      await ready;
      await live.stageClip(handle as Handle);
    } catch (e) {
      session.error = (e as Error).message;
      session.changed();
    }
    void openWindow();
  });
  void context.ui.registerContextMenuAction("MidiClip", "Share Clip to Session…", "session-share.share-clip");
  void context.ui.registerContextMenuAction("AudioClip", "Share Clip to Session…", "session-share.share-clip");
}
