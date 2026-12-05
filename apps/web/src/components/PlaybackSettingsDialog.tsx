import { useRef, useState, type FormEvent } from 'react';
import { SlidersHorizontal, X } from 'lucide-react';
import {
  PREFERENCE_LANGUAGES,
  QUALITY_TIERS,
  type PlaybackPreferences,
  type Profile,
  type QualityTier,
  type SubtitleMode,
} from '@arrflix/shared';
import { useModalDialog } from '../hooks/useModalDialog';
import { api, ApiError } from '../lib/api';

interface PlaybackSettingsDialogProps {
  profile: Profile;
  onClose: () => void;
  onSaved: (profile: Profile) => void;
}

const LANGUAGE_OPTIONS = Object.entries(PREFERENCE_LANGUAGES).sort((a, b) => a[1].localeCompare(b[1]));
const QUALITY_LABELS: Record<QualityTier, string> = {
  '2160p': '4K (2160p)',
  '1080p': 'Full HD (1080p)',
  '720p': 'HD (720p)',
  '480p': 'SD (480p)',
};
const BITRATE_OPTIONS = [
  { value: 10, label: '10 Mbps — slow connections' },
  { value: 25, label: '25 Mbps — most home internet' },
  { value: 40, label: '40 Mbps — recommended' },
  { value: 80, label: '80 Mbps — fast connections' },
  { value: 0, label: 'No limit' },
];

const fieldClass = 'mt-1 block w-full rounded border border-white/20 bg-[#141414] px-3 py-2 text-base text-white';

function LanguageSelect({ id, label, value, onChange, allowNone }: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  allowNone?: boolean;
}) {
  return (
    <label htmlFor={id} className="block text-sm text-[#B3B3B3]">
      {label}
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)} className={fieldClass}>
        {allowNone && <option value="">None</option>}
        {LANGUAGE_OPTIONS.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
      </select>
    </label>
  );
}

export function PlaybackSettingsDialog({ profile, onClose, onSaved }: PlaybackSettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [prefs, setPrefs] = useState<PlaybackPreferences>(profile.preferences);
  const [pin, setPin] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useModalDialog(dialogRef, true, onClose, !saving);

  const set = <K extends keyof PlaybackPreferences>(key: K, value: PlaybackPreferences[K]) =>
    setPrefs((current) => ({ ...current, [key]: value }));
  const setLanguage = (key: 'audioLanguages' | 'subtitleLanguages', index: number, code: string) =>
    setPrefs((current) => {
      const list = [...current[key]];
      if (code) list[index] = code; else list.splice(index, 1);
      return { ...current, [key]: [...new Set(list.filter(Boolean))] };
    });

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const { profile: saved } = await api.updateProfile(profile.id, {
        preferences: prefs,
        currentPin: pin.length === 4 ? pin : undefined,
      });
      onSaved(saved);
      dialogRef.current?.close();
    } catch (err) {
      setError(err instanceof ApiError
        ? err.code === 'PROFILE_LOCKED' ? 'Enter this profile’s PIN to save changes.' : err.message
        : 'Could not save playback settings.');
    } finally {
      setSaving(false);
    }
  };

  const qualityIndex = (tier: QualityTier) => QUALITY_TIERS.indexOf(tier);

  return (
    <dialog ref={dialogRef} {...({ closedby: 'any' } as Record<string, string>)} aria-labelledby="playback-settings-title" className="w-full sm:w-[34rem]">
      <form onSubmit={save} className="relative max-h-[90dvh] overflow-y-auto rounded-lg border border-white/15 bg-[#181818] p-6 shadow-2xl">
        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          aria-label="Close playback settings"
          className="absolute top-2 right-2 grid size-11 place-items-center rounded-full text-[#B3B3B3] hover:bg-white/10 hover:text-white"
        >
          <X className="size-5" aria-hidden="true" />
        </button>
        <h2 id="playback-settings-title" className="flex items-center gap-2 text-xl font-bold">
          <SlidersHorizontal className="size-5 text-[#B3B3B3]" aria-hidden="true" />
          Playback settings
        </h2>
        <p className="mt-1 text-sm text-[#B3B3B3]">For {profile.name}. Arrflix uses these to choose releases, audio tracks, and subtitles.</p>

        <fieldset className="mt-6 space-y-3">
          <legend className="text-sm font-semibold text-white">Audio</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <LanguageSelect id="audio-1" label="Preferred language" value={prefs.audioLanguages[0] ?? 'en'} onChange={(code) => setLanguage('audioLanguages', 0, code || 'en')} />
            <LanguageSelect id="audio-2" label="Second choice" allowNone value={prefs.audioLanguages[1] ?? ''} onChange={(code) => setLanguage('audioLanguages', 1, code)} />
          </div>
          <label className="flex items-start gap-3 text-sm text-white">
            <input type="checkbox" checked={prefs.preferOriginalAudio} onChange={(event) => set('preferOriginalAudio', event.target.checked)} className="mt-0.5 h-5 w-5 accent-[#E50914]" />
            <span>Prefer original audio<span className="block text-[#B3B3B3]">Play foreign films and shows in their original language (with subtitles) instead of a dub.</span></span>
          </label>
        </fieldset>

        <fieldset className="mt-6 space-y-3">
          <legend className="text-sm font-semibold text-white">Subtitles</legend>
          <label htmlFor="subtitle-mode" className="block text-sm text-[#B3B3B3]">
            Show subtitles
            <select id="subtitle-mode" value={prefs.subtitleMode} onChange={(event) => set('subtitleMode', event.target.value as SubtitleMode)} className={fieldClass}>
              <option value="foreign">When the audio isn’t in my language</option>
              <option value="always">Always</option>
              <option value="off">Off (I’ll turn them on)</option>
            </select>
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <LanguageSelect id="subs-1" label="Subtitle language" value={prefs.subtitleLanguages[0] ?? 'en'} onChange={(code) => setLanguage('subtitleLanguages', 0, code || 'en')} />
            <LanguageSelect id="subs-2" label="Second choice" allowNone value={prefs.subtitleLanguages[1] ?? ''} onChange={(code) => setLanguage('subtitleLanguages', 1, code)} />
          </div>
        </fieldset>

        <fieldset className="mt-6 space-y-3">
          <legend className="text-sm font-semibold text-white">Video quality</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <label htmlFor="preferred-quality" className="block text-sm text-[#B3B3B3]">
              Preferred
              <select
                id="preferred-quality"
                value={prefs.preferredQuality}
                onChange={(event) => {
                  const tier = event.target.value as QualityTier;
                  setPrefs((current) => ({
                    ...current,
                    preferredQuality: tier,
                    maxQuality: qualityIndex(current.maxQuality) > qualityIndex(tier) ? tier : current.maxQuality,
                  }));
                }}
                className={fieldClass}
              >
                {QUALITY_TIERS.map((tier) => <option key={tier} value={tier}>{QUALITY_LABELS[tier]}</option>)}
              </select>
            </label>
            <label htmlFor="max-quality" className="block text-sm text-[#B3B3B3]">
              Never above
              <select
                id="max-quality"
                value={prefs.maxQuality}
                onChange={(event) => {
                  const tier = event.target.value as QualityTier;
                  setPrefs((current) => ({
                    ...current,
                    maxQuality: tier,
                    preferredQuality: qualityIndex(current.preferredQuality) < qualityIndex(tier) ? tier : current.preferredQuality,
                  }));
                }}
                className={fieldClass}
              >
                {QUALITY_TIERS.map((tier) => <option key={tier} value={tier}>{QUALITY_LABELS[tier]}</option>)}
              </select>
            </label>
          </div>
          <label htmlFor="max-bitrate" className="block text-sm text-[#B3B3B3]">
            Streaming bandwidth limit
            <select id="max-bitrate" value={prefs.maxBitrateMbps} onChange={(event) => set('maxBitrateMbps', Number(event.target.value))} className={fieldClass}>
              {BITRATE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          <label className="flex items-start gap-3 text-sm text-white">
            <input type="checkbox" checked={prefs.dynamicRangeCompression} onChange={(event) => set('dynamicRangeCompression', event.target.checked)} className="mt-0.5 h-5 w-5 accent-[#E50914]" />
            <span>Reduce loud sounds<span className="block text-[#B3B3B3]">Evens out the volume: quiet dialogue comes up, explosions and music come down.</span></span>
          </label>
          <label className="flex items-start gap-3 text-sm text-white">
            <input type="checkbox" checked={prefs.allowHdr} onChange={(event) => set('allowHdr', event.target.checked)} className="mt-0.5 h-5 w-5 accent-[#E50914]" />
            <span>Allow HDR<span className="block text-[#B3B3B3]">Turn off if HDR looks washed out on your screen.</span></span>
          </label>
          <label className="flex items-start gap-3 text-sm text-white">
            <input type="checkbox" checked={prefs.allowDolbyVision} onChange={(event) => set('allowDolbyVision', event.target.checked)} className="mt-0.5 h-5 w-5 accent-[#E50914]" />
            <span>Allow Dolby Vision-only releases<span className="block text-[#B3B3B3]">Only if your device supports Dolby Vision; elsewhere colors look green or purple.</span></span>
          </label>
        </fieldset>

        {profile.has_pin && (
          <label className="mt-6 block text-sm text-[#B3B3B3]">
            Profile PIN (needed unless this profile is unlocked)
            <input
              type="password"
              inputMode="numeric"
              autoComplete="off"
              pattern="[0-9]{4}"
              maxLength={4}
              value={pin}
              onChange={(event) => setPin(event.target.value.replace(/[^0-9]/g, ''))}
              className={fieldClass}
            />
          </label>
        )}

        {error && <p role="alert" className="mt-4 rounded bg-[#E50914]/15 px-3 py-2 text-sm text-[#ff8b8f]">{error}</p>}
        <div className="mt-6 flex justify-end gap-3">
          <button type="button" onClick={() => dialogRef.current?.close()} disabled={saving} className="rounded border border-white/25 px-5 py-2.5 text-sm font-medium text-[#B3B3B3] hover:border-white hover:text-white">
            Cancel
          </button>
          <button type="submit" disabled={saving} className="rounded bg-white px-5 py-2.5 text-sm font-bold text-black hover:bg-white/90 disabled:opacity-60">
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
