// The newest published app version, read from GitHub Releases, for the download buttons on the website.
// The server asks GitHub (not the visitor's browser), at most once every 5 minutes.

const FRESH = 5 * 60_000;
const FILES = { windows: /setup.*\.exe$/i, android: /\.apk$/i, linux: /\.AppImage$|linux.*\.tar\.gz$/i } as const;
export type Platform = keyof typeof FILES;
export interface AppFile { name: string; size: number; url: string }
export interface Release {
  version: string;
  /** When the release was published. */
  releasedAt: string;
  /** When the build finished: its last file arrived on GitHub. */
  builtAt: string;
  files: Partial<Record<Platform, AppFile>>;
}

export class Releases {
  readonly page: string;
  private api: string;
  private last: Release | null = null;
  private askedAt = 0;
  private asking: Promise<void> | null = null;

  constructor(repo: string, apiBase = 'https://api.github.com') {
    this.page = `https://github.com/${repo}/releases`;
    this.api = `${apiBase}/repos/${repo}/releases/latest`;
  }

  /** Null = nothing published yet. When GitHub can't be reached, the last known version stays. */
  async latest(): Promise<Release | null> {
    if (Date.now() - this.askedAt > FRESH) {
      this.asking ??= this.ask().catch((e) => console.warn('[releases]', e.message)).finally(() => { this.askedAt = Date.now(); this.asking = null; });
      await this.asking;
    }
    return this.last;
  }

  private async ask() {
    const r = await fetch(this.api, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'LocalPhone-server' }, signal: AbortSignal.timeout(8000) });
    if (r.status === 404) { this.last = null; return; }
    if (!r.ok) throw new Error(`GitHub: ${r.status}`);
    const j = (await r.json()) as { tag_name: string; published_at: string; assets: { name: string; size: number; created_at: string; browser_download_url: string }[] };
    const files: Release['files'] = {};
    for (const [platform, pattern] of Object.entries(FILES) as [Platform, RegExp][]) {
      const a = j.assets.find((x) => pattern.test(x.name) && x.browser_download_url.startsWith('https://github.com/'));
      if (a) files[platform] = { name: a.name, size: a.size, url: a.browser_download_url };
    }
    const built = j.assets.map((a) => a.created_at).sort().pop() ?? j.published_at;
    this.last = { version: j.tag_name.replace(/^v/, ''), releasedAt: j.published_at, builtAt: built, files };
  }
}
