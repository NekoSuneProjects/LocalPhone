// Optional voicemail transcription with a local Whisper CLI (whisper.cpp, faster-whisper, openai-whisper...).
// LOCALPHONE_WHISPER_CMD is a command template; {file} is replaced with the audio path. No shell is used.
//   whisper.cpp:  whisper-cli -m /opt/models/ggml-base.en.bin -nt -np -f {file}
import { execFile } from 'node:child_process';

export function splitArgs(template: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(template))) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

export function transcribe(template: string, file: string, timeoutMs = 120_000): Promise<string | null> {
  const [cmd, ...args] = splitArgs(template).map((a) => a.replaceAll('{file}', file));
  if (!cmd) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) {
        console.warn('[whisper] transcription failed:', err.message);
        return resolve(null);
      }
      // Strip whisper.cpp style timestamps "[00:00.000 --> 00:02.000]" if present.
      const text = stdout.replace(/\[[\d:.\s\->]+\]/g, ' ').replace(/\s+/g, ' ').trim();
      resolve(text || null);
    });
  });
}
