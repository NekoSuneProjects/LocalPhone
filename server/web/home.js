// Download section of the homepage: newest version, and how long ago it was built and released.
const $ = (id) => document.getElementById(id);
const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
let release = null;

function ago(iso) {
  const s = Math.min(0, (Date.parse(iso) - Date.now()) / 1000);
  if (s > -60) return 'just now';
  for (const [unit, len] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (-s >= len) return rtf.format(Math.ceil(s / len), unit);
  }
}
function when(id, iso) {
  $(id).textContent = ago(iso);
  $(id).dateTime = iso;
  $(id).title = new Date(iso).toLocaleString();
}
function draw() {
  $('dlInfo').hidden = !release;
  $('dlNone').hidden = !!release;
  for (const a of document.querySelectorAll('[data-file]')) {
    const file = release?.files[a.dataset.file];
    a.hidden = !file;
    if (file) a.querySelector('small').textContent = `${Math.round(file.size / 1048576)} MB`;
  }
  if (!release) return;
  $('dlVersion').textContent = release.version;
  $('dlNew').hidden = Date.now() - Date.parse(release.releasedAt) > 7 * 86400_000;
  when('dlReleased', release.releasedAt);
  when('dlBuilt', release.builtAt);
}
async function load() {
  try {
    const r = await fetch('/api/releases/latest');
    if (!r.ok) return;
    release = (await r.json()).release;
    draw();
  } catch { /* offline: keep what is there */ }
}
load();
setInterval(() => { if (!document.hidden) load(); }, 5 * 60_000);
setInterval(() => { if (release) draw(); }, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
