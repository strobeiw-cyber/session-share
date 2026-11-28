// File types Ableton Live accepts. Keep in sync with server/fileTypes.js.
// Sources: Ableton Knowledge Base – "Supported Audio File Formats",
// "Live specific file types", "Understanding MIDI files", "Supported sample formats".
export const FILE_TYPES = {
  audio: ["wav", "wave", "aif", "aiff", "aifc", "flac", "ogg", "oga", "mp3", "m4a", "aac", "sd2", "rx2", "rex", "rcy"],
  midi: ["mid", "midi", "smf"],
  live: ["als", "alc", "adg", "adv", "agr", "alp", "ams", "amxd", "asd", "ask", "abl", "ablbundle", "ascl"],
  video: ["mov", "mp4"],
  preset: ["fxp", "fxb"],
} as const;

export type FileKind = keyof typeof FILE_TYPES;

export function extensionOf(name: string): string {
  const m = /\.([^.\\/]+)$/.exec(name);
  return m ? m[1].toLowerCase() : "";
}

export function kindOf(name: string): FileKind | null {
  const ext = extensionOf(name);
  for (const [kind, exts] of Object.entries(FILE_TYPES)) {
    if ((exts as readonly string[]).includes(ext)) return kind as FileKind;
  }
  return null;
}

export const isAcceptedFile = (name: string) => kindOf(name) !== null;

/** Audio formats that can be placed on an audio track with createAudioClip. */
export const CLIP_AUDIO = new Set(["wav", "wave", "aif", "aiff", "aifc", "flac", "ogg", "oga", "mp3", "m4a", "aac"]);
