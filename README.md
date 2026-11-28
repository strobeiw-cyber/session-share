# Session Share for Ableton Live

> Unofficial community project. Not affiliated with or endorsed by Ableton.

Share files between computers running Live. One person creates a session and gets a
7-character code. Up to 10 people can join with that code. Everyone picks a user name and
can then:

- **Drop files on "Everyone"** to send them to the whole session.
- **Drop files on a person** to send them only to that person. Each person's box also lists
  the private files you've swapped with them.
- **Chat** with everyone in the session.
- **Right-click a clip → Share Clip to Session…** to send a clip straight from Live. MIDI
  clips are exported as .mid files. Arrangement audio clips are rendered to audio, without
  the track's effects.

The extension only sends file types that Ableton Live accepts (audio, MIDI, Live Sets, clips,
racks, presets, grooves, packs, video and more; see `extension/src/fileTypes.ts`). The
extension checks this, and so does the server.

Received files download automatically, even while the window is closed. For each one you
can:

- **Add to Set**: puts audio or MIDI on a new track at the start of the Arrangement.
- **Import**: copies the file into the project folder. It then shows up under Current
  Project in Live's browser.
- **Show**: reveals the file in Finder or Explorer, so you can drag it into Live. This works
  for any file type, such as racks, presets and Live Sets.

```
live-session-share/
├── server/      relay server: codes, members, chat, file hand-off (Node + ws)
└── extension/   the Live extension (Extensions SDK 1.0.0-beta.1)
```

## Quick start (one file)

1. Install Node.js 24 LTS from https://nodejs.org if you don't have it.
2. Put the extensions SDK zip next to this folder, or in Downloads, Desktop or Documents.
3. Open Live (the beta) and turn on **Settings → Extensions → Developer Mode**.
4. Double-click **Start Session Share.command** (Mac) or **Start Session Share.cmd** (Windows).

The script checks Node, finds the SDK and copies in its packages, finds your Live beta,
installs everything, starts a local relay server and launches the extension. If it can't
find something, it asks you to drag it into the window. Leave the window open while you
use the extension, and press Ctrl+C to stop.

From a terminal you can also run `node start.mjs`, with these options:

| Option | What it does |
|---|---|
| `--package` | Builds `Session-Share-1.0.0.ablx` to give to other people |
| `--no-relay` | Skips the local relay, for when you use a hosted one |
| `--sdk <path>` | Uses this SDK zip or folder |
| `--live <path>` | Uses this copy of Live |

> **macOS "unidentified developer" warning:** the first time, right-click the .command
> file, choose **Open**, then click **Open** again.

The rest of this README covers the manual steps the script automates.

## Testing with people anywhere (e.g. Discord)

You only need one computer with Live. Double-click **Share Online.command** (Mac) or
**Share Online.cmd** (Windows), or run `node start.mjs --share`. On top of the normal setup,
it:

1. Builds **Session-Share.ablx**, the file testers install, and shows it in Finder.
2. Downloads Cloudflare's free `cloudflared` tool (one time only) and opens a temporary
   [quick tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/).
   That gives your relay a public `https://….trycloudflare.com` address. No account needed.
3. Prints a ready-to-paste Discord message with that address, and saves it to
   `discord-post.txt`.

Testers don't need Node or the SDK. They drop the `.ablx` onto Live's Settings → Extensions
page, enter your address in the Server field, and join with your code. The address only
works while your computer and that window stay on, and it changes each time you run
`--share`. Quick tunnels are meant for testing. For a permanent setup, host `server/`
online.

## How it works

```
 Live (you)                                    Live (friend)
 ┌───────────────────────────┐                ┌───────────────────────────┐
 │ Window (webview)          │                │ Window (webview)          │
 │   ↕ http://localhost      │                │   ↕ http://localhost      │
 │ Extension process         │ ←─ wss/https ─→│ Extension process         │
 │  • keeps the connection   │   Relay server │  • downloads to its own   │
 │  • saves received files   │                │    storage folder         │
 └───────────────────────────┘                └───────────────────────────┘
```

Extension windows can only be modal dialogs, and the page can only send data back to the
extension when it closes. To get around that, the extension runs a small web server on
`localhost`, and the window loads its page from there. The SDK supports this: it accepts
`http://localhost` URLs. The connection to the relay lives in the extension process, so
closing the window doesn't take you out of the session.

## 1. Run the relay server

Testing on one machine:

```bash
cd server
npm install
npm start            # listens on http://localhost:8787
```

For people on different computers, deploy `server/` anywhere that runs a long-lived Node
process with WebSockets and HTTPS. A `Dockerfile` is included. Render, Railway and Fly.io
all work, as does a small VPS. Serverless platforms won't work, because the server keeps
sessions in memory.

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | Port to listen on |
| `MAX_FILE_MB` | `500` | Largest file you can send |
| `SESSION_IDLE_MIN` | `60` | Ends a session this many minutes after the last person goes offline |
| `SESSION_MAX_HOURS` | `24` | Ends any session after this long |
| `DATA_DIR` | `./data` | Where files are held until the session ends |

Files sit on the server only until their session ends, and the folder is cleared when the
server restarts.

## 2. Set up the extension

Requirements: Live Suite with Extensions support (12.4.5 beta or later), and Node.js
24.14.1 or newer.

1. Copy the two packages from your SDK zip into `extension/vendor/`:
   - `ableton-extensions-sdk-1.0.0-beta.1.tgz`
   - `ableton-extensions-cli-1.0.0-beta.1.tgz`

   They aren't included here, because the SDK license doesn't allow passing them on.
2. Point the CLI at your copy of Live:
   ```bash
   cd extension
   cp .env.example .env     # then edit EXTENSION_HOST_PATH
   ```
   `EXTENSION_HOST_PATH` can be the Live `.app` on macOS or the `.exe` on Windows.
3. In Live, go to **Settings → Extensions** and turn on **Developer Mode**.
4. Run:
   ```bash
   npm install
   npm start
   ```
5. Right-click any track, clip, clip slot or scene and choose **Session Share…**.
6. In the window, set **Server** to your relay's address. Use `http://localhost:8787` for
   local testing, or `https://your-relay.example.com` for the deployed server.

To make an installable file for friends, run `npm run package`. That builds
`session-share.ablx`, which people install by dropping it onto Live's **Settings →
Extensions** page.

## Status: beta, things to check in Live

The window opens and loads inside Live's 13 beta. Relay, chat and file transfer are tested
end to end, including in a sandbox that matches Live's limited JavaScript environment.
These still need confirming in Live:

1. **Sending and receiving inside Live.** Creating or joining a session, chat, and file
   transfer haven't been confirmed in Live yet.
2. **Dragging from Live into the window.** While the window is open, Live is probably
   blocked, and it's unclear whether drags from Live's browser deliver files to a webview.
   Dragging from Finder or Explorer is the reliable route. Right-click → **Share Clip to
   Session…** is the built-in way to send from Live.
3. **Import for non-audio types.** The SDK describes `importIntoProject` for audio. For
   other types, use **Show** and drag the file into Live.
4. **Live 13 beta.** The SDK docs only mention 12.4.5. Check that Settings → Extensions
   exists in your build.

## Known limits

- You find out about new files when you open the window. The SDK has no way to show a
  notification while the window is closed.
- Right-click sharing only works for Arrangement audio clips. The SDK can only render audio
  from the Arrangement. For Session clips, drag the sample in from Finder.
- Anyone with the code can join. The code is hard to guess (31⁷ ≈ 27 billion combinations,
  and join attempts are rate-limited). Still, use HTTPS for the relay, and don't share
  anything sensitive.

## License

The code in this repository is released under the [MIT License](LICENSE).

The Ableton Extensions SDK is **not** covered by that license and isn't included here. It's
licensed separately by Ableton, and each person downloads it themselves.
