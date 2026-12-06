import { LIVE_COUNTRIES, type LiveChannel, type LiveLanguage, type LiveMinQuality, type PlaybackPreferences } from '@arrflix/shared';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LiveGuide } from '../../components/LiveGuide';
import { Button, Icon, IconButton, Screen, colors, tap, text } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { setLiveChannelList } from '../../lib/live';
import { useArrflix, useSession } from '../../lib/session';

export default function LiveScreen() {
  const api = useArrflix();
  const { profile } = useSession();
  const router = useRouter();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const minQuality = profile?.preferences.liveMinQuality ?? '1080p';
  const country = LIVE_COUNTRIES[profile?.preferences.liveCountry ?? 'us'];

  const play = useCallback((channel: LiveChannel, list: LiveChannel[]) => {
    tap();
    setLiveChannelList(api, list);
    router.push({ pathname: '/live/[id]', params: { id: channel.id } });
  }, [api, router]);

  return (
    <Screen>
      <View style={styles.header}>
        <View style={styles.headingRow}>
          <View style={styles.headerIcon}><Icon name="radio-outline" size={21} color="#FF6C75" /></View>
          <View style={styles.headingText}>
            <Text style={styles.title} accessibilityRole="header">Live TV</Text>
            <Text numberOfLines={1} style={styles.lineupLabel}>{country} · {minQuality === 'any' ? 'Any quality' : `${minQuality}+`}</Text>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Live TV settings"
          onPress={() => { tap(); setSettingsOpen(true); }}
          style={({ pressed }) => [styles.settingsButton, pressed && { opacity: 0.65 }]}
        >
          <Icon name="options-outline" size={18} color={colors.white} />
          <Text style={styles.settingsLabel}>Settings</Text>
        </Pressable>
      </View>

      <LiveGuide
        key={profile ? JSON.stringify([profile.preferences.liveCountry, profile.preferences.liveIncludeInternational, profile.preferences.liveLocation, profile.preferences.liveLanguage, profile.preferences.liveMinQuality, profile.preferences.liveHiddenGenres]) : 'guide'}
        onPlay={play}
      />

      {settingsOpen && profile ? (
        <LiveSettings preferences={profile.preferences} profileId={profile.id} close={() => setSettingsOpen(false)} />
      ) : null}
    </Screen>
  );
}

const LANGUAGES: Array<{ value: LiveLanguage; label: string }> = [
  { value: 'en', label: 'English' }, { value: 'es', label: 'Spanish' }, { value: 'all', label: 'Both' },
];
const QUALITIES: Array<{ value: LiveMinQuality; label: string; hint: string }> = [
  { value: '1080p', label: '1080p', hint: 'Only Full HD or better' },
  { value: '720p', label: '720p', hint: 'HD or better' },
  { value: 'any', label: 'Any', hint: 'Every channel that plays' },
];

/** Per-profile Live TV settings: channel language, minimum quality, and categories. */
function LiveSettings({ preferences, profileId, close }: {
  preferences: PlaybackPreferences; profileId: string; close(): void;
}) {
  const api = useArrflix();
  const { updateProfile } = useSession();
  const [genres, setGenres] = useState<string[]>([]);
  const [country, setCountry] = useState(preferences.liveCountry);
  const [choosingCountry, setChoosingCountry] = useState(false);
  const [international, setInternational] = useState(preferences.liveIncludeInternational);
  const [location, setLocation] = useState(preferences.liveLocation ?? { city: '', region: '', postalCode: '' });
  const [language, setLanguage] = useState(preferences.liveLanguage);
  const [minQuality, setMinQuality] = useState(preferences.liveMinQuality);
  const [hidden, setHidden] = useState(preferences.liveHiddenGenres);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api.liveHome(controller.signal)
      .then(({ genres }) => { if (!controller.signal.aborted) setGenres(genres); })
      .catch(() => {});
    return () => controller.abort();
  }, [api]);

  const isHidden = (genre: string) => hidden.some((entry) => entry.toLowerCase() === genre.toLowerCase());

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const { profile } = await api.updatePreferences(profileId, {
        liveCountry: country, liveIncludeInternational: international,
        liveLocation: location.city.trim() || location.region.trim() || location.postalCode.trim() ? location : null, liveLanguage: language, liveMinQuality: minQuality, liveHiddenGenres: hidden });
      updateProfile(profile);
      close();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible transparent animationType="slide" onRequestClose={close}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.sheetBackdrop}>
        <SafeAreaView edges={['bottom']} style={styles.sheet} accessibilityViewIsModal>
          <View style={styles.sheetHeader}>
            <Text style={text.heading} accessibilityRole="header">Live TV settings</Text>
            <IconButton icon="close" label="Close" onPress={close} />
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetBody}>
            <Text style={styles.sectionLabel}>Country</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={`Country, ${LIVE_COUNTRIES[country]}`}
              accessibilityState={{ expanded: choosingCountry }} onPress={() => { tap(); setChoosingCountry((value) => !value); }}
              style={[styles.input, styles.countryButton]}>
              <Text style={text.label}>{LIVE_COUNTRIES[country]}</Text>
              <Icon name={choosingCountry ? 'chevron-up' : 'chevron-down'} size={18} color={colors.muted} />
            </Pressable>
            {choosingCountry ? (
              <View style={styles.chips} accessibilityRole="radiogroup">
                {Object.entries(LIVE_COUNTRIES).map(([code, name]) => (
                  <Pressable key={code} accessibilityRole="radio" accessibilityState={{ selected: country === code }}
                    onPress={() => { tap(); setCountry(code); setChoosingCountry(false); }}
                    style={[styles.chip, country === code && styles.chipOn]}>
                    <Text style={[styles.chipLabel, country === code && styles.chipLabelOn]}>{name}</Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            <TextInput
              value={location.city} onChangeText={(city) => setLocation((value) => ({ ...value, city }))}
              placeholder="City (optional)" placeholderTextColor={colors.muted} accessibilityLabel="City"
              autoComplete="postal-address-locality" maxLength={60} style={styles.input}
            />
            <View style={styles.inputRow}>
              <TextInput
                value={location.region} onChangeText={(region) => setLocation((value) => ({ ...value, region }))}
                placeholder={country === 'us' ? 'State' : country === 'ca' ? 'Province' : 'Region'} placeholderTextColor={colors.muted}
                accessibilityLabel={country === 'us' ? 'State or territory' : country === 'ca' ? 'Province or territory' : 'Region'}
                autoComplete="postal-address-region" maxLength={60} style={[styles.input, styles.flex]}
              />
              <TextInput
                value={location.postalCode} onChangeText={(postalCode) => setLocation((value) => ({ ...value, postalCode }))}
                placeholder={country === 'us' ? 'ZIP code' : 'Postal code'} placeholderTextColor={colors.muted}
                accessibilityLabel={country === 'us' ? 'ZIP code' : 'Postal code'} autoCapitalize="characters"
                keyboardType={country === 'us' ? 'number-pad' : 'default'} autoComplete="postal-code" maxLength={12} style={[styles.input, styles.flex]}
              />
            </View>
            <Text style={styles.hint}>Your area’s local stations show first, marked Local, even without guide listings or below your minimum quality.</Text>
            <Pressable
              accessibilityRole="switch"
              accessibilityState={{ checked: international }}
              onPress={() => { tap(); setInternational((value) => !value); }}
              style={styles.toggleRow}
            >
              <View style={styles.flex}>
                <Text style={text.label}>Include international news</Text>
                <Text style={styles.hint}>Other countries’ news channels the lineup carries, such as CBC News in the US.</Text>
              </View>
              <Icon name={international ? 'checkbox' : 'square-outline'} size={24} color={international ? colors.red : colors.muted} />
            </Pressable>
            <Text style={styles.sectionLabel}>Channel language</Text>
            <Segmented<LiveLanguage> options={LANGUAGES} value={language} onChange={setLanguage} />
            <Text style={styles.sectionLabel}>Minimum quality</Text>
            <Segmented<LiveMinQuality> options={QUALITIES} value={minQuality} onChange={setMinQuality} />
            <Text style={styles.hint}>
              {QUALITIES.find((option) => option.value === minQuality)?.hint}. The guide shows channels with an available stream that meets your minimum.
            </Text>
            {genres.length ? (
              <>
                <Text style={styles.sectionLabel}>Categories</Text>
                <View style={styles.chips}>
                  {genres.map((genre) => {
                    const shown = !isHidden(genre);
                    return (
                      <Pressable
                        key={genre}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: shown }}
                        onPress={() => {
                          tap();
                          setHidden((current) => (shown ? [...current, genre] : current.filter((entry) => entry.toLowerCase() !== genre.toLowerCase())));
                        }}
                        style={[styles.chip, shown && styles.chipOn]}
                      >
                        <Text style={[styles.chipLabel, shown && styles.chipLabelOn]}>{genre}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </>
            ) : null}
          </ScrollView>
          {error ? <Text style={[text.error, styles.sheetError]} accessibilityRole="alert">{error}</Text> : null}
          <View style={styles.sheetFooter}>
            <Button label="Cancel" onPress={close} style={styles.flex} />
            <Button label={saving ? 'Saving…' : 'Save'} variant="light" disabled={saving} onPress={() => void save()} style={styles.flex} />
          </View>
        </SafeAreaView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function Segmented<T extends string>({ options, value, onChange }: {
  options: Array<{ value: T; label: string }>; value: T; onChange(value: T): void;
}) {
  return (
    <View style={styles.segmented} accessibilityRole="radiogroup">
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="radio"
            accessibilityState={{ selected: active }}
            onPress={() => { tap(); onChange(option.value); }}
            style={[styles.segment, active && styles.segmentOn]}
          >
            <Text style={[styles.segmentLabel, active && styles.segmentLabelOn]}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 12 },
  headingRow: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 },
  headingText: { flex: 1 },
  headerIcon: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 11, backgroundColor: '#E5091426' },
  title: { color: colors.white, fontSize: 21, fontWeight: '800' },
  lineupLabel: { color: colors.muted, fontSize: 12 },
  settingsButton: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 11, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.panel },
  settingsLabel: { color: colors.white, fontSize: 13, fontWeight: '700' },
  sheetBackdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: '#000000A6' },
  sheet: { alignSelf: 'center', width: '100%', maxWidth: 560, maxHeight: '94%', backgroundColor: colors.panel, borderTopLeftRadius: 20, borderTopRightRadius: 20 },
  sheetHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 18, paddingTop: 12 },
  sheetBody: { paddingHorizontal: 18, paddingBottom: 12, gap: 10 },
  sectionLabel: { color: colors.white, fontSize: 15, fontWeight: '700', marginTop: 12 },
  hint: { color: colors.muted, fontSize: 13, lineHeight: 18 },
  segmented: { flexDirection: 'row', gap: 4, padding: 4, borderRadius: 10, backgroundColor: '#0000004D' },
  segment: { flex: 1, minHeight: 42, borderRadius: 7, alignItems: 'center', justifyContent: 'center' },
  segmentOn: { backgroundColor: colors.white },
  segmentLabel: { color: colors.white, fontSize: 14, fontWeight: '700' },
  segmentLabelOn: { color: colors.background },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { minHeight: 44, paddingHorizontal: 13, borderRadius: 22, borderWidth: 1, borderColor: '#FFFFFF33', justifyContent: 'center' },
  chipOn: { backgroundColor: colors.white, borderColor: colors.white },
  chipLabel: { color: colors.muted, fontSize: 13, fontWeight: '700' },
  chipLabelOn: { color: colors.background },
  sheetFooter: { flexDirection: 'row', gap: 10, paddingHorizontal: 18, paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  sheetError: { paddingHorizontal: 18, paddingVertical: 6 },
  flex: { flex: 1 },
  input: { minHeight: 46, borderRadius: 8, borderWidth: 1, borderColor: '#FFFFFF33', backgroundColor: '#0000004D', color: colors.white, fontSize: 15, paddingHorizontal: 12 },
  countryButton: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  inputRow: { flexDirection: 'row', gap: 8 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8 },
});
