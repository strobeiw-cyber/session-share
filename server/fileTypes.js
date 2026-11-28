// File types Ableton Live accepts. Keep in sync with extension/src/fileTypes.ts.
// Sources: Ableton Knowledge Base – "Supported Audio File Formats",
// "Live specific file types", "Understanding MIDI files", "Supported sample formats".
export const FILE_TYPES = {
  audio: ["wav", "wave", "aif", "aiff", "aifc", "flac", "ogg", "oga", "mp3", "m4a", "aac", "sd2", "rx2", "rex", "rcy"],
  midi: ["mid", "midi", "smf"],
  live: ["als", "alc", "adg", "adv", "agr", "alp", "ams", "amxd", "asd", "ask", "abl", "ablbundle", "ascl"],
  video: ["mov", "mp4"],
  preset: ["fxp", "fxb"],
};

const ALL = new Set(Object.values(FILE_TYPES).flat());

export function extensionOf(name) {
  const m = /\.([^.\\/]+)$/.exec(name);
  return m ? m[1].toLowerCase() : "";
}

export function isAcceptedFile(name) {
  return ALL.has(extensionOf(name));
}
