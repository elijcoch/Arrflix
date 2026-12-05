import type { LiveAddon } from '@arrflix/shared';
import { Loader2, Plus, Radio, Trash2 } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';

/** Admin: the Stremio-compatible addons that provide Live TV channels. */
export function LiveAddonsAdmin({ profileId }: { profileId: string }) {
  const [addons, setAddons] = useState<LiveAddon[] | null>(null);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(() => {
    api.listLiveAddons(profileId)
      .then(({ addons: list }) => setAddons(list))
      .catch((failure) => setError(failure instanceof ApiError ? failure.message : 'Couldn’t load live TV sources.'));
  }, [profileId]);
  useEffect(load, [load]);

  const run = async (key: string, action: () => Promise<unknown>, done: string) => {
    setBusy(key);
    setError('');
    setNotice('');
    try {
      await action();
      setNotice(done);
      load();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : 'That didn’t work. Try again.');
    } finally {
      setBusy(null);
    }
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    if (!url.trim()) return;
    void run('add', async () => {
      await api.addLiveAddon(profileId, url.trim());
      setUrl('');
    }, 'Live TV source added. Its channels now appear under Live TV.');
  };

  return (
    <section aria-labelledby="admin-live-heading" className="rounded-lg border border-white/10 bg-[#181818] p-6">
      <div className="flex items-center gap-2">
        <Radio className="h-5 w-5 text-[#E50914]" aria-hidden="true" />
        <div>
          <h2 id="admin-live-heading" className="text-lg font-bold text-white">Live TV</h2>
          <p className="text-xs text-[#B3B3B3]">
            Add any Stremio addon that offers TV channels (for example Pluto TV, or an IPTV addon set up with your own M3U or Xtream subscription). Paste its manifest URL.
          </p>
        </div>
      </div>

      <form onSubmit={add} className="mt-4 flex flex-col gap-2 sm:flex-row">
        <label className="flex-1">
          <span className="sr-only">Addon manifest URL</span>
          <input
            type="url"
            inputMode="url"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://example.com/manifest.json"
            className="min-h-11 w-full rounded border border-white/15 bg-black/40 px-3 text-sm text-white placeholder:text-[#8C8C8C] focus:border-white focus:outline-none"
          />
        </label>
        <button type="submit" disabled={busy === 'add' || !url.trim()} className="inline-flex min-h-11 items-center justify-center gap-2 rounded bg-white px-4 text-sm font-semibold text-black hover:bg-white/85 disabled:opacity-50">
          {busy === 'add' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Plus className="h-4 w-4" aria-hidden="true" />}
          Add source
        </button>
      </form>
      {error ? <p role="alert" className="mt-2 text-sm text-[#FF8A8A]">{error}</p> : null}
      {notice ? <p role="status" className="mt-2 text-sm text-[#B9EDC5]">{notice}</p> : null}

      <ul className="mt-4 divide-y divide-white/10">
        {addons === null ? (
          <li className="py-3 text-sm text-[#B3B3B3]">Loading…</li>
        ) : addons.length === 0 ? (
          <li className="py-3 text-sm text-[#B3B3B3]">No live TV sources yet.</li>
        ) : addons.map((addon) => (
          <li key={addon.id} className="flex flex-wrap items-center gap-3 py-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-white">{addon.name}</p>
              <p className="truncate text-xs text-[#8C8C8C]">{addon.manifestUrl}</p>
            </div>
            {addon.builtIn ? (
              <span className="text-xs text-[#8C8C8C]">From LIVE_TV_ADDONS</span>
            ) : (
              <>
                <label className="flex min-h-11 items-center gap-2 text-xs text-[#E5E5E5]">
                  <input
                    type="checkbox"
                    checked={addon.enabled}
                    disabled={busy === addon.id}
                    onChange={(event) => void run(addon.id, () => api.setLiveAddonEnabled(profileId, addon.id, event.target.checked), event.target.checked ? `${addon.name} turned on.` : `${addon.name} turned off.`)}
                    className="h-4 w-4 accent-[#E50914]"
                  />
                  On
                </label>
                <button
                  type="button"
                  onClick={() => void run(addon.id, () => api.removeLiveAddon(profileId, addon.id), `${addon.name} removed.`)}
                  disabled={busy === addon.id}
                  aria-label={`Remove ${addon.name}`}
                  className="flex h-11 w-11 items-center justify-center rounded text-[#B3B3B3] hover:bg-white/10 hover:text-white disabled:opacity-50"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
