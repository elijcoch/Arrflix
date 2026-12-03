import { type ChangeEvent, type FormEvent, useLayoutEffect, useRef, useState } from 'react';
import { Check, Lock, Pencil, Plus, Trash2, Upload, X } from 'lucide-react';
import type { Profile } from '@arrflix/shared';
import { useModalDialog } from '../hooks/useModalDialog';
import { api, ApiError } from '../lib/api';
import { SplashBackdrop, WordmarkLogo } from './BrandMark';

const AVATAR_OPTIONS = [
  { url: '/avatars/crimson.svg', label: 'Crimson' },
  { url: '/avatars/cobalt.svg', label: 'Cobalt' },
  { url: '/avatars/emerald.svg', label: 'Emerald' },
  { url: '/avatars/amber.svg', label: 'Amber' },
  { url: '/avatars/violet.svg', label: 'Violet' },
  { url: '/avatars/kids.svg', label: 'Kids' },
];

const MAX_RAW_AVATAR_BYTES = 15 * 1024 * 1024;
const MAX_AVATAR_DATA_CHARS = 140_000;

async function decodeImageSource(file: File): Promise<{
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => bitmap.close(),
    };
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed'));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

async function compressAvatarImage(file: File): Promise<string> {
  if (file.size > MAX_RAW_AVATAR_BYTES) {
    throw new Error('Choose an image smaller than 15 MB.');
  }
  if (file.type === 'image/svg+xml' || (file.type && !file.type.startsWith('image/'))) {
    throw new Error('Choose a PNG, JPEG, or WebP photo.');
  }

  const decoded = await decodeImageSource(file);
  try {
    const crop = Math.min(decoded.width, decoded.height);
    if (crop <= 0) throw new Error('Image appears to be empty.');
    const sx = Math.floor((decoded.width - crop) / 2);
    const sy = Math.floor((decoded.height - crop) / 2);

    for (const targetSize of [256, 192]) {
      const canvas = document.createElement('canvas');
      canvas.width = targetSize;
      canvas.height = targetSize;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Unable to process image in this browser.');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(decoded.source, sx, sy, crop, crop, 0, 0, targetSize, targetSize);

      for (const quality of [0.86, 0.72]) {
        const webp = canvas.toDataURL('image/webp', quality);
        if (webp.startsWith('data:image/webp;base64,') && webp.length <= MAX_AVATAR_DATA_CHARS) {
          return webp;
        }
      }

      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#141414';
      ctx.fillRect(0, 0, targetSize, targetSize);
      ctx.globalCompositeOperation = 'source-over';
      for (const quality of [0.86, 0.72, 0.55]) {
        const jpeg = canvas.toDataURL('image/jpeg', quality);
        if (jpeg.startsWith('data:image/jpeg;base64,') && jpeg.length <= MAX_AVATAR_DATA_CHARS) {
          return jpeg;
        }
      }
    }

    throw new Error('Image is still too large after compression. Try another photo.');
  } finally {
    decoded.cleanup();
  }
}

interface ProfileGateProps {
  profiles: Profile[];
  userEmail: string;
  initiallyManaging: boolean;
  onSelectProfile: (profile: Profile) => void;
  onProfilesChanged: (profiles: Profile[]) => void;
}

export function ProfileGate({
  profiles,
  userEmail,
  initiallyManaging,
  onSelectProfile,
  onProfilesChanged,
}: ProfileGateProps) {
  const [managing, setManaging] = useState(initiallyManaging);
  const [editingProfile, setEditingProfile] = useState<Profile | null>(null);
  const [creating, setCreating] = useState(false);

  const [formName, setFormName] = useState('');
  const [formAvatar, setFormAvatar] = useState(AVATAR_OPTIONS[0]!.url);
  const [customAvatar, setCustomAvatar] = useState<string | null>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [formKids, setFormKids] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [currentPin, setCurrentPin] = useState('');
  const [editPin, setEditPin] = useState('');
  const [nextPin, setNextPin] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinStatus, setPinStatus] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => { headingRef.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => {
    if (confirmingDelete) cancelDeleteRef.current?.focus();
  }, [confirmingDelete]);

  const closeModal = () => {
    setConfirmingDelete(false);
    setCreating(false);
    setEditingProfile(null);
    setCustomAvatar(null);
    setUploadingAvatar(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
    setFormError(null);
    setEditPin('');
    setCurrentPin('');
    setNextPin('');
    setPinError(null);
    setPinStatus(null);
  };

  useModalDialog(dialogRef, creating || editingProfile !== null, closeModal, !saving);

  const cancelDelete = () => {
    setConfirmingDelete(false);
    setFormError(null);
    window.requestAnimationFrame(() => deleteTriggerRef.current?.focus());
  };

  const openCreateModal = () => {
    setEditingProfile(null);
    setFormName('');
    setCustomAvatar(null);
    setFormAvatar(AVATAR_OPTIONS[profiles.length % AVATAR_OPTIONS.length]!.url);
    setFormKids(false);
    setFormError(null);
    setCreating(true);
  };

  const openEditModal = (profile: Profile) => {
    setCreating(false);
    setEditingProfile(profile);
    setFormName(profile.name);
    const isPreset = AVATAR_OPTIONS.some((opt) => opt.url === profile.avatarUrl);
    setCustomAvatar(isPreset ? null : profile.avatarUrl);
    setFormAvatar(profile.avatarUrl);
    setFormKids(profile.isKids);
    setFormError(null);
    setEditPin('');
  };

  const handleAvatarUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;

    setUploadingAvatar(true);
    setFormError(null);
    try {
      const encoded = await compressAvatarImage(file);
      setCustomAvatar(encoded);
      setFormAvatar(encoded);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not use that image. Try a PNG, JPEG, or WebP photo.');
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleRemoveCustomAvatar = () => {
    if (fileInputRef.current) fileInputRef.current.value = '';
    setFormError(null);
    const removedUrl = customAvatar;
    setCustomAvatar(null);
    if (removedUrl && formAvatar === removedUrl) {
      const existingPreset =
        editingProfile && AVATAR_OPTIONS.some((opt) => opt.url === editingProfile.avatarUrl)
          ? editingProfile.avatarUrl
          : null;
      setFormAvatar(
        existingPreset ?? (formKids ? AVATAR_OPTIONS[5]!.url : AVATAR_OPTIONS[0]!.url),
      );
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || confirmingDelete) return;
    const cleaned = formName.trim();
    if (!cleaned) {
      setFormError('Please enter a profile name.');
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      if (editingProfile) {
        const res = await api.updateProfile(editingProfile.id, {
          name: cleaned,
          avatarUrl: formAvatar,
          isKids: formKids,
          currentPin: editingProfile.has_pin ? editPin : undefined,
        });
        onProfilesChanged(
          profiles.map((p) => (p.id === editingProfile.id ? res.profile : p)),
        );
      } else {
        const res = await api.createProfile({
          name: cleaned,
          avatarUrl: formAvatar,
          isKids: formKids,
        });
        onProfilesChanged([...profiles, res.profile]);
      }
      closeModal();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : 'Failed to save profile.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!editingProfile || !confirmingDelete || saving) return;
    setSaving(true);
    setFormError(null);
    try {
      await api.deleteProfile(editingProfile.id);
      onProfilesChanged(profiles.filter((p) => p.id !== editingProfile.id));
      closeModal();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : 'Could not delete profile.');
    } finally {
      setSaving(false);
    }
  };

  const handleSavePin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editingProfile || saving) return;
    const remove = ((event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null)?.value === 'remove';
    setSaving(true);
    setPinError(null);
    setPinStatus(null);
    try {
      const { profile } = await api.updateProfilePin(editingProfile.id, {
        pin: remove ? null : nextPin,
        currentPin: editingProfile.has_pin ? currentPin : undefined,
      });
      onProfilesChanged(profiles.map((entry) => entry.id === profile.id ? profile : entry));
      setEditingProfile((entry) => entry?.id === profile.id ? profile : entry);
      setCurrentPin('');
      setNextPin('');
      setPinStatus(remove ? 'PIN removed.' : 'PIN saved.');
    } catch (err) {
      setPinError(err instanceof ApiError ? err.message : 'Could not save the profile PIN.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="gate-screen relative isolate flex min-h-dvh flex-col items-center justify-center">
      <SplashBackdrop />

      <div className="mb-10">
        <WordmarkLogo className="h-10 w-auto sm:h-12" />
      </div>

      <h1 ref={headingRef} tabIndex={-1} className="text-center text-3xl font-medium tracking-tight text-white sm:text-5xl">
        {managing && profiles.length > 0 ? 'Manage Profiles' : "Who's watching?"}
      </h1>

      {profiles.length === 0 && (
        <p className="mt-3 text-center text-sm text-[#B3B3B3]">
          Create a profile to get started.
        </p>
      )}

      <ul className="mt-10 flex max-w-4xl flex-wrap items-center justify-center gap-6 sm:gap-8">
        {profiles.map((profile) => (
          <li key={profile.id}>
            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                if (managing) openEditModal(profile);
                else onSelectProfile(profile);
              }}
              aria-label={`${managing ? 'Edit ' : ''}${profile.name}${profile.has_pin ? ' (PIN protected)' : ''}`}
              className="group flex flex-col items-center gap-3 text-center focus-visible:outline-none"
            >
              <div className="relative h-24 w-24 overflow-hidden rounded-xl transition duration-200 group-hover:scale-105 sm:h-32 sm:w-32">
                <img
                  src={profile.avatarUrl}
                  alt={profile.name}
                  className={`h-full w-full object-cover transition ${
                    managing ? 'brightness-50' : ''
                  }`}
                />
                {managing && (
                  <span className="absolute inset-0 flex items-center justify-center">
                    <span className="flex h-10 w-10 items-center justify-center rounded-full border border-white/70 bg-black/60 text-white">
                      <Pencil className="h-4 w-4" aria-hidden="true" />
                    </span>
                  </span>
                )}
                {profile.has_pin && (
                  <span className="absolute bottom-2 left-2 rounded-full bg-black/65 p-1.5 text-white/90">
                    <Lock className="size-3" aria-hidden="true" />
                  </span>
                )}
                {profile.isKids && (
                  <span className="absolute right-2 bottom-2 rounded bg-amber-400 px-1.5 py-0.5 text-[10px] font-black uppercase text-black">
                    Kids
                  </span>
                )}
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 rounded-[inherit] border-2 border-transparent transition group-hover:border-white group-focus-visible:border-white"
                />
              </div>
              <span className="max-w-[8rem] truncate text-sm font-medium text-[#B3B3B3] transition group-hover:text-white sm:text-base">
                {profile.name}
              </span>
            </button>
          </li>
        ))}

        {profiles.length < 6 && (
          <li>
            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                openCreateModal();
              }}
              className="group flex flex-col items-center gap-3 text-center focus-visible:outline-none"
            >
              <span className="flex h-24 w-24 items-center justify-center rounded-xl border-2 border-dashed border-white/20 bg-white/5 text-[#B3B3B3] transition duration-200 group-hover:scale-105 group-hover:border-white group-hover:bg-white/10 group-hover:text-white group-focus-visible:border-white sm:h-32 sm:w-32">
                <Plus className="h-10 w-10" aria-hidden="true" />
              </span>
              <span className="text-sm font-medium text-[#B3B3B3] transition group-hover:text-white sm:text-base">
                Add Profile
              </span>
            </button>
          </li>
        )}
      </ul>

      <div className="mt-12 flex flex-col items-center gap-4">
        {profiles.length > 0 && (
          <button
            type="button"
            onClick={() => setManaging((m) => !m)}
            className={`border px-6 py-2.5 text-sm font-medium uppercase tracking-[0.18em] transition ${
              managing
                ? 'border-white bg-white text-black hover:bg-white/90'
                : 'border-[#808080] text-[#B3B3B3] hover:border-white hover:text-white'
            }`}
          >
            {managing ? 'Done' : 'Manage Profiles'}
          </button>
        )}
        <p className="text-xs text-[#B3B3B3]/70">Signed in as {userEmail}</p>
      </div>

      <dialog
        ref={dialogRef}
        {...({ closedby: saving ? 'closerequest' : 'any' } as Record<string, string>)}
        aria-labelledby="profile-modal-title"
        onCancel={(event) => {
          if (confirmingDelete && !saving) {
            event.preventDefault();
            cancelDelete();
          }
        }}
        className="w-full overflow-y-auto rounded-lg sm:w-md"
      >
        <div className="border border-white/10 bg-[#181818] p-6 shadow-2xl sm:p-8">
          <div className="flex items-center justify-between">
            <h1 id="profile-modal-title" className="text-xl font-bold text-white">
              {editingProfile ? 'Edit Profile' : 'Add Profile'}
            </h1>
            <button
              type="button"
              onClick={() => dialogRef.current?.close()}
              disabled={saving}
              aria-label="Close profile dialog"
              className="grid size-11 place-items-center rounded-full text-[#B3B3B3] transition hover:bg-white/10 hover:text-white"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>

          <form onSubmit={handleSave} className="mt-6 space-y-5">
            <div>
              <label htmlFor="profile-name-input" className="block text-xs font-semibold uppercase tracking-wider text-[#B3B3B3]">
                Profile Name
              </label>
              <input
                id="profile-name-input"
                name="name"
                type="text"
                maxLength={30}
                required
                data-dialog-autofocus
                readOnly={editingProfile?.is_admin_profile}
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                placeholder="e.g. Alex"
                className="mt-2 w-full rounded border border-white/20 bg-[#141414] px-4 py-3 text-base text-white outline-none placeholder:text-white/35 focus:border-white focus:ring-1 focus:ring-white focus-visible:outline-none"
              />
            </div>

            <div>
              <span className="block text-xs font-semibold uppercase tracking-wider text-[#B3B3B3]">
                Choose Avatar
              </span>
              <div className="mt-2 grid grid-cols-[repeat(auto-fit,minmax(44px,1fr))] gap-2.5">
                {[
                  ...AVATAR_OPTIONS.map((opt) => ({ ...opt, removable: false })),
                  ...(customAvatar ? [{ url: customAvatar, label: 'Custom photo', removable: true }] : []),
                ].map((opt) => {
                  const selected = formAvatar === opt.url;
                  const tileButton = (
                    <button
                      type="button"
                      onClick={() => setFormAvatar(opt.url)}
                      aria-label={`Select ${opt.label} avatar`}
                      aria-pressed={selected}
                      className={`group relative overflow-hidden rounded-lg transition focus-visible:outline-none ${
                        opt.removable ? 'block h-full w-full' : 'aspect-square min-h-11 min-w-11'
                      } ${
                        selected ? 'scale-105 opacity-100' : 'opacity-70 hover:opacity-100 focus-visible:opacity-100'
                      }`}
                    >
                      <img src={opt.url} alt="" className="h-full w-full object-cover" />
                      {selected && (
                        <span className="absolute right-0.5 bottom-0.5 z-10 rounded-full bg-white p-0.5 text-black">
                          <Check className="h-2.5 w-2.5" aria-hidden="true" />
                        </span>
                      )}
                      <span
                        aria-hidden="true"
                        className={`pointer-events-none absolute inset-0 rounded-[inherit] border-2 transition ${
                          selected ? 'border-white' : 'border-transparent group-focus-visible:border-white'
                        }`}
                      />
                    </button>
                  );

                  if (!opt.removable) {
                    return <div key={opt.url} className="contents">{tileButton}</div>;
                  }

                  return (
                    <div key="custom-avatar" className="relative aspect-square min-h-11 min-w-11">
                      {tileButton}
                      <button
                        type="button"
                        disabled={saving || uploadingAvatar}
                        onClick={handleRemoveCustomAvatar}
                        aria-label="Remove custom profile picture"
                        title="Remove custom profile picture"
                        className="absolute -top-1.5 -right-1.5 z-20 grid size-6 place-items-center rounded-full border border-white/50 bg-[#141414] text-white shadow transition hover:border-[#E50914] hover:bg-[#E50914] disabled:opacity-50"
                      >
                        <X className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
                <button
                  type="button"
                  disabled={saving || uploadingAvatar}
                  onClick={() => fileInputRef.current?.click()}
                  aria-label="Upload custom profile picture"
                  title="Upload custom profile picture"
                  className="flex aspect-square min-h-11 min-w-11 items-center justify-center rounded-lg border-2 border-dashed border-white/25 bg-[#141414] text-[#B3B3B3] transition hover:border-white hover:text-white focus-visible:border-white focus-visible:outline-none disabled:opacity-50"
                >
                  <Upload className="size-4" aria-hidden="true" />
                </button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/*"
                aria-label="Upload custom profile picture file"
                onChange={handleAvatarUpload}
                className="hidden"
              />
            </div>

            <div className="flex items-center gap-3 pt-1">
              <input
                id="profile-kids-toggle"
                name="isKids"
                type="checkbox"
                checked={formKids}
                onChange={(e) => setFormKids(e.target.checked)}
                className="h-5 w-5 accent-[#E50914]"
              />
              <label htmlFor="profile-kids-toggle" className="cursor-pointer text-sm text-white">
                Kid-friendly profile (filter mature titles)
              </label>
            </div>

            {editingProfile?.has_pin && (
              <label className="block text-sm text-[#B3B3B3]">
                Enter this profile's PIN to save changes
                <input
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  pattern="[0-9]{4}"
                  maxLength={4}
                  required
                  value={editPin}
                  onChange={(event) => setEditPin(event.target.value.replace(/[^0-9]/g, ''))}
                  className="mt-1 block w-full rounded border border-white/20 bg-[#141414] px-3 py-2 text-base text-white"
                />
              </label>
            )}

            {formError && (
              <p role="alert" className="rounded bg-[#E50914]/15 px-3 py-2 text-sm text-[#ff8b8f]">
                {formError}
              </p>
            )}

            {confirmingDelete && editingProfile && (
              <section aria-labelledby="confirm-profile-delete" className="rounded-md border border-[#E50914]/55 bg-[#E50914]/10 p-4">
                <h2 id="confirm-profile-delete" className="font-semibold">Delete {editingProfile.name}?</h2>
                <p className="mt-1 text-sm text-[#E5E5E5]">This permanently removes this profile, its watch history, and its saved titles.</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button ref={cancelDeleteRef} type="button" disabled={saving} onClick={cancelDelete} className="min-h-11 rounded border border-white/40 px-4 text-sm font-semibold hover:border-white">Cancel</button>
                  <button type="button" disabled={saving} onClick={handleDelete} className="brand-action min-h-11 rounded px-4 text-sm font-semibold">{saving ? 'Deleting…' : 'Delete profile'}</button>
                </div>
              </section>
            )}

            {!confirmingDelete && (
              <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                {editingProfile && profiles.length > 1 && !editingProfile.is_admin_profile && !editingProfile.has_pin ? (
                  <button
                    type="button"
                    ref={deleteTriggerRef}
                    onClick={() => { setFormError(null); setConfirmingDelete(true); }}
                    disabled={saving}
                    className="inline-flex min-h-11 items-center gap-2 rounded border border-white/20 px-4 text-sm font-medium text-[#ff8b8f] transition hover:border-[#E50914] hover:bg-[#E50914]/15"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                    Delete
                  </button>
                ) : (
                  <span />
                )}

                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => dialogRef.current?.close()}
                    disabled={saving}
                    className="rounded border border-white/25 px-5 py-2.5 text-sm font-medium text-[#B3B3B3] transition hover:border-white hover:text-white"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving || uploadingAvatar}
                    className="rounded bg-white px-5 py-2.5 text-sm font-bold text-black transition hover:bg-white/90 disabled:opacity-60"
                  >
                    {saving ? 'Saving…' : 'Save'}
                  </button>
                </div>
              </div>
            )}
          </form>

          {editingProfile && !confirmingDelete && (
            <form onSubmit={handleSavePin} className="mt-6 space-y-3 border-t border-white/10 pt-5">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
                <Lock className="size-4" aria-hidden="true" />
                Profile PIN
              </h2>
              {editingProfile.has_pin && (
                <label className="block text-sm text-[#B3B3B3]">
                  Current PIN
                  <input
                    type="password"
                    inputMode="numeric"
                    autoComplete="off"
                    pattern="[0-9]{4}"
                    maxLength={4}
                    required
                    value={currentPin}
                    onChange={(event) => setCurrentPin(event.target.value.replace(/[^0-9]/g, ''))}
                    className="mt-1 block w-full rounded border border-white/20 bg-[#141414] px-3 py-2 text-base text-white"
                  />
                </label>
              )}
              <label className="block text-sm text-[#B3B3B3]">
                New 4-digit PIN
                <input
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  pattern="[0-9]{4}"
                  maxLength={4}
                  required
                  value={nextPin}
                  onChange={(event) => setNextPin(event.target.value.replace(/[^0-9]/g, ''))}
                  className="mt-1 block w-full rounded border border-white/20 bg-[#141414] px-3 py-2 text-base text-white"
                />
              </label>
              {pinError && <p role="alert" className="text-sm text-[#ff8b8f]">{pinError}</p>}
              {pinStatus && <p role="status" className="text-sm text-[#B3B3B3]">{pinStatus}</p>}
              <div className="flex flex-wrap gap-3">
                <button
                  type="submit"
                  disabled={saving || nextPin.length !== 4 || (editingProfile.has_pin && currentPin.length !== 4)}
                  className="rounded bg-white px-4 py-2 text-sm font-bold text-black hover:bg-white/90 disabled:opacity-55"
                >
                  {editingProfile.has_pin ? 'Change PIN' : 'Set PIN'}
                </button>
                {editingProfile.has_pin && (
                  <button
                    type="submit"
                    value="remove"
                    formNoValidate
                    disabled={saving || currentPin.length !== 4}
                    className="rounded border border-white/25 px-4 py-2 text-sm text-white hover:border-white disabled:opacity-55"
                  >
                    Remove PIN
                  </button>
                )}
              </div>
            </form>
          )}
        </div>
      </dialog>
    </main>
  );
}
