// Everything that touches the Live Set: importing received files, adding them to
// the Set, and turning clips into shareable files.
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import midiPkg from "@tonejs/midi";
import {
  AudioClip,
  AudioTrack,
  MidiClip,
  type ExtensionContext,
  type Handle,
  type NoteDescription,
} from "@ableton-extensions/sdk";
import { CLIP_AUDIO, extensionOf } from "./fileTypes.js";
import type { SessionManager } from "./session.js";

const { Midi } = midiPkg;
type Ctx = ExtensionContext<"1.0.0">;

const baseName = (name: string) => path.basename(name, path.extname(name));
const safeName = (name: string) => name.replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").trim() || "Clip";

export class LiveBridge {
  constructor(private context: Ctx, private session: SessionManager) {}

  /** Copies a received file into the Live project folder (shows up under Current Project in the browser). */
  async importFile(fileId: string) {
    const f = this.session.readyFile(fileId);
    const imported = await this.context.resources.importIntoProject(f.localPath);
    this.session.markFile(fileId, { imported: true });
    return imported;
  }

  /** Puts a received audio or MIDI file on a new track at the start of the Arrangement. */
  async addToSet(fileId: string) {
    const f = this.session.readyFile(fileId);
    const ext = extensionOf(f.name);
    const song = this.context.application.song;

    if (f.kind === "audio" && CLIP_AUDIO.has(ext)) {
      const imported = await this.context.resources.importIntoProject(f.localPath);
      const track = await song.createAudioTrack();
      track.name = baseName(f.name);
      await track.createAudioClip({ filePath: imported, startTime: 0 });
    } else if (f.kind === "midi") {
      const { notes, lengthBeats } = parseMidi(await fsp.readFile(f.localPath));
      const track = await song.createMidiTrack();
      track.name = baseName(f.name);
      const clip = await track.createMidiClip(0, lengthBeats);
      clip.name = baseName(f.name);
      clip.notes = notes;
    } else {
      throw new Error("Only audio and MIDI files can be added to the Set directly. Use Show File and drag it into Live.");
    }
    this.session.markFile(fileId, { added: true, imported: true });
  }

  /** Reveals the received-files folder (or one file) in Finder / Explorer. */
  reveal(fileId?: string) {
    const target = fileId ? this.session.readyFile(fileId).localPath : this.session.receivedFolder;
    const [cmd, args] =
      process.platform === "darwin" ? ["open", fileId ? ["-R", target] : [target]]
      : process.platform === "win32" ? ["explorer", [fileId ? `/select,${target}` : target]]
      : ["xdg-open", [fileId ? path.dirname(target) : target]];
    spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
  }

  /** Right-click → Share Clip: writes the clip to a file and stages it in the window. */
  async stageClip(handle: Handle) {
    const tmp = this.session.tempDirectory;
    await fsp.mkdir(tmp, { recursive: true });

    // Try MIDI first, then audio. getObjectFromHandle throws on a type mismatch.
    let midi: MidiClip<"1.0.0"> | null = null;
    try { midi = this.context.getObjectFromHandle(handle, MidiClip); } catch { /* not MIDI */ }
    if (midi) {
      const name = `${safeName(midi.name || "MIDI Clip")}.mid`;
      const out = path.join(tmp, `${Date.now()}-${name}`);
      await fsp.writeFile(out, buildMidi(midi.notes, this.context.application.song.tempo));
      return this.session.stage(out, name);
    }

    const audio = this.context.getObjectFromHandle(handle, AudioClip);
    const parent = audio.parent;
    if (!(parent instanceof AudioTrack)) {
      throw new Error(
        "Only Arrangement audio clips can be shared from Live right now. For Session clips, drag the sample in from Finder or Explorer.",
      );
    }
    // Renders what the clip plays (warping, clip gain) without the track's effects.
    const rendered = await this.context.ui.withinProgressDialog("Rendering clip…", { progress: 10 }, async () =>
      this.context.resources.renderPreFxAudio(parent, audio.startTime, audio.endTime),
    ) as string;
    const name = `${safeName(audio.name || "Audio Clip")}${path.extname(rendered) || ".wav"}`;
    const out = path.join(tmp, `${Date.now()}-${name}`);
    await fsp.rename(rendered, out).catch(async () => { await fsp.copyFile(rendered, out); });
    return this.session.stage(out, name);
  }
}

// ---------- MIDI helpers ----------

const PPQ = 480;

export function buildMidi(notes: NoteDescription[], bpm: number): Buffer {
  const midi = new Midi();
  midi.header.setTempo(bpm);
  const track = midi.addTrack();
  for (const n of notes) {
    if (n.muted) continue;
    track.addNote({
      midi: n.pitch,
      ticks: Math.max(0, Math.round(n.startTime * PPQ)),
      durationTicks: Math.max(1, Math.round(n.duration * PPQ)),
      velocity: Math.min(1, Math.max(0, (n.velocity ?? 100) / 127)),
    });
  }
  return Buffer.from(midi.toArray());
}

export function parseMidi(data: Buffer): { notes: NoteDescription[]; lengthBeats: number } {
  const midi = new Midi(data);
  const ppq = midi.header.ppq || PPQ;
  const notes: NoteDescription[] = [];
  let end = 0;
  for (const t of midi.tracks) {
    for (const n of t.notes) {
      const startTime = n.ticks / ppq;
      const duration = Math.max(n.durationTicks / ppq, 1 / 64);
      notes.push({ pitch: n.midi, startTime, duration, velocity: Math.max(1, Math.round(n.velocity * 127)) });
      end = Math.max(end, startTime + duration);
    }
  }
  if (!notes.length) throw new Error("That MIDI file has no notes");
  // Round the clip up to a whole 4/4 bar.
  return { notes, lengthBeats: Math.max(4, Math.ceil(end / 4) * 4) };
}
