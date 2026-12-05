import { upcomingReleaseLabel, type MediaDetails, type MediaType, type WatchHistoryItem } from '@arrflix/shared';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Artwork, Shelf } from '../../../components/Catalog';
import { Image } from 'expo-image';
import { Button, Empty, IconButton, Loading, Progress, colors, tap, text } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { canResume, playerHref, readEpisodeParams, readTitleParams, tmdbImage, watchedFraction } from '../../../lib/media';
import { useArrflix } from '../../../lib/session';
import { useResource } from '../../../lib/useResource';

type TargetEpisode = { season: number; episode: number };

export default function TitleScreen() {
  const params = useLocalSearchParams<{ type: string; id: string; season?: string; episode?: string }>();
  const title = readTitleParams(params);
  return title ? <TitleDetails key={`${title.type}-${title.id}`} {...title} target={readEpisodeParams(params)} />
    : <TitleFrame><Empty title="Title unavailable" /></TitleFrame>;
}

function TitleFrame({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  return (
    <SafeAreaView edges={['left', 'right', 'bottom']} style={styles.frame}>
      <ScrollView showsVerticalScrollIndicator={false}>{children}</ScrollView>
      <View style={styles.close}>
        <IconButton icon="close" label="Close details" onPress={() => {
          if (router.canGoBack()) router.back();
          else router.replace('/home');
        }} />
      </View>
    </SafeAreaView>
  );
}

function TitleDetails({ id, type, target }: { id: number; type: MediaType; target: TargetEpisode | null }) {
  const api = useArrflix();
  const router = useRouter();
  const load = useCallback(async (signal: AbortSignal) => {
    const [title, history, list] = await Promise.all([api.details(type, id, signal), api.titleHistory(type, id, signal), api.myList(signal)]);
    return { title, history: history.items, saved: list.items.some((item) => item.mediaType === type && item.tmdbId === id) };
  }, [api, id, type]);
  const { data, error, refresh } = useResource(load);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [localSaved, setLocalSaved] = useState<boolean>();
  const busy = useRef(false);

  if (error && !data) return <TitleFrame><Empty title="Couldn’t load this title" message={error} action={refresh} /></TitleFrame>;
  if (!data) return <TitleFrame><Loading label="Loading title" /></TitleFrame>;
  const { title, history } = data;
  const saved = localSaved ?? data.saved;
  const movieResume = canResume(history[0]);
  // For shows, the main button continues where this profile left off (or the episode it was opened
  // for), otherwise starts the first episode of the first regular season.
  const firstSeason = (title.seasons ?? []).filter((season) => season.episodeCount > 0)
    .find((season) => season.seasonNumber > 0)?.seasonNumber ?? title.seasons?.[0]?.seasonNumber;
  const resumeEntry = history.find((entry) => entry.season !== null && entry.episode !== null && canResume(entry));
  const showTarget = type !== 'tv' ? null
    : target ? { ...target, resume: canResume(history.find((entry) => entry.season === target.season && entry.episode === target.episode)) }
      : resumeEntry ? { season: resumeEntry.season!, episode: resumeEntry.episode!, resume: true }
        : firstSeason !== undefined ? { season: firstSeason, episode: 1, resume: false } : null;
  const showProgress = showTarget?.resume
    ? history.find((entry) => entry.season === showTarget.season && entry.episode === showTarget.episode)
    : undefined;
  // Nothing can stream before release, so show the date instead of Play.
  const upcoming = upcomingReleaseLabel(title.releaseDate);

  async function toggleList() {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setSaveError('');
    try {
      if (saved) await api.removeFromList(type, id);
      else await api.addToList(title);
      setLocalSaved(!saved);
    } catch (failure) {
      setSaveError(errorMessage(failure));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  return (
    <TitleFrame>
      <Artwork uri={tmdbImage(title.backdropPath ?? title.posterPath, 'w1280')} style={styles.backdrop} />
      <View style={styles.body}>
        <Text accessibilityRole="header" style={text.title}>{title.title}</Text>
        <View style={styles.metadata}>
          {title.voteAverage > 0 ? (
            <Text style={styles.match} accessibilityLabel={`TMDB audience score ${Math.round(title.voteAverage * 10)} percent`}>
              {Math.round(title.voteAverage * 10)}% Match
            </Text>
          ) : null}
          {title.releaseDate ? <Text style={text.body}>{title.releaseDate.slice(0, 4)}</Text> : null}
          {title.contentRating ? <Text style={text.body}>{title.contentRating}</Text> : null}
          {title.runtime ? <Text style={text.body}>{title.runtime} min</Text> : null}
        </View>
        {upcoming ? <Button label={upcoming} icon="calendar" variant="light" disabled onPress={() => {}} /> : null}
        {upcoming ? <Button label="Search for an early copy" icon="search" onPress={() => router.push(type === 'movie' ? playerHref(title, undefined, undefined, 'title') : playerHref(title, 1, 1, 'title'))} /> : null}
        {type === 'movie' && !upcoming ? <Button label={movieResume ? 'Resume' : 'Play'} icon="play" variant="light" onPress={() => router.push(playerHref(title, undefined, undefined, 'title'))} /> : null}
        {type === 'movie' && movieResume ? <Progress value={watchedFraction(history[0])} /> : null}
        {showTarget && !upcoming ? (
          <Button
            label={`${showTarget.resume ? 'Resume' : 'Play'} S${showTarget.season} E${showTarget.episode}`}
            icon="play" variant="light"
            onPress={() => router.push(playerHref(title, showTarget.season, showTarget.episode, 'title'))}
          />
        ) : null}
        {showProgress ? <Progress value={watchedFraction(showProgress)} /> : null}
        <Button label={saved ? 'Remove from My List' : 'Add to My List'} icon={saved ? 'checkmark' : 'add'} disabled={saving} onPress={() => void toggleList()} />
        {saveError || error ? <Text style={text.error} accessibilityRole="alert">{saveError || error}</Text> : null}
        {title.overview ? <Text style={styles.overview}>{title.overview}</Text> : null}
        {title.genres?.length ? <Text style={text.body}>{title.genres.map((genre) => genre.name).join(' · ')}</Text> : null}
        {title.cast?.length ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.cast}>
            {title.cast.slice(0, 15).map((person) => (
              <View key={person.id} style={styles.person} accessible accessibilityLabel={`${person.name}${person.character ? ` as ${person.character}` : ''}`}>
                <View style={styles.headshot}>
                  {person.profilePath ? <Image source={{ uri: tmdbImage(person.profilePath, 'w185') }} contentFit="cover" style={StyleSheet.absoluteFill} /> : null}
                </View>
                <Text style={styles.personName} numberOfLines={2}>{person.name}</Text>
                {person.character ? <Text style={styles.personRole} numberOfLines={1}>{person.character}</Text> : null}
              </View>
            ))}
          </ScrollView>
        ) : null}
        {type === 'tv' ? <Episodes title={title} history={history} target={target} /> : null}
      </View>
      {title.recommendations?.length ? (
        <View style={styles.more}><Shelf title="More Like This" items={title.recommendations} /></View>
      ) : null}
    </TitleFrame>
  );
}

function Episodes({ title, history, target }: { title: MediaDetails; history: WatchHistoryItem[]; target: TargetEpisode | null }) {
  const api = useArrflix();
  const router = useRouter();
  const seasons = (title.seasons ?? []).filter((season) => season.episodeCount > 0);
  const recent = history.find((entry) => entry.season !== null && canResume(entry));
  const startingSeason = target?.season ?? recent?.season ?? seasons.find((season) => season.seasonNumber > 0)?.seasonNumber ?? seasons[0]?.seasonNumber;
  const [selected, setSelected] = useState<number | undefined>(startingSeason);
  const load = useCallback((signal: AbortSignal) =>
    selected === undefined ? Promise.resolve(null) : api.season(title.id, selected, signal), [api, title.id, selected]);
  const { data, error, refresh } = useResource(load);
  const episodes = data?.seasonNumber === selected ? data?.episodes : undefined;
  const progressFor = (number: number) => history.find((entry) => entry.season === selected && entry.episode === number);

  if (!seasons.length) return <Empty title="No episodes available" />;
  return (
    <View style={styles.episodes}>
      <Text style={text.heading} accessibilityRole="header">Episodes</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.seasons}>
        {seasons.map((season) => (
          <Pressable
            key={season.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: season.seasonNumber === selected }}
            onPress={() => { tap(); setSelected(season.seasonNumber); }}
            style={[styles.season, season.seasonNumber === selected && styles.selectedSeason]}
          >
            <Text style={text.label}>{season.name || `Season ${season.seasonNumber}`}</Text>
          </Pressable>
        ))}
      </ScrollView>
      {error ? <Empty title="Couldn’t load episodes" message={error} action={refresh} /> : !episodes ? <Loading label="Loading episodes" />
        : !episodes.length ? <Empty title="No episodes in this season" /> : episodes.map((episode) => {
          const progress = progressFor(episode.episodeNumber);
          return (
            <Pressable
              key={episode.id}
              accessibilityRole="button"
              accessibilityLabel={`Play episode ${episode.episodeNumber}, ${episode.name}`}
              style={({ pressed }) => [styles.episode, pressed && { opacity: 0.65 }]}
              onPress={() => { tap(); router.push(playerHref(title, episode.seasonNumber, episode.episodeNumber, 'title')); }}
            >
              <View style={styles.still}>
                <Artwork uri={tmdbImage(episode.stillPath, 'w342')} style={StyleSheet.absoluteFill} />
                {progress ? <View style={styles.episodeProgress}><Progress value={watchedFraction(progress)} /></View> : null}
              </View>
              <View style={styles.episodeBody}>
                <Text style={text.label}>{episode.episodeNumber}. {episode.name}</Text>
                {episode.runtime ? <Text style={text.body}>{episode.runtime} min</Text> : null}
              </View>
            </Pressable>
          );
        })}
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { flex: 1, backgroundColor: colors.background },
  close: { position: 'absolute', top: 13, right: 14 },
  backdrop: { width: '100%', aspectRatio: 1.65 },
  body: { padding: 18, gap: 12 },
  metadata: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 11 },
  match: { color: '#75DB94', fontSize: 15, fontWeight: '700' },
  overview: { color: colors.white, fontSize: 15, lineHeight: 23 },
  episodes: { gap: 10, paddingTop: 8 },
  seasons: { gap: 6 },
  season: { backgroundColor: colors.panel, borderRadius: 10, padding: 10, borderWidth: 1, borderColor: colors.border },
  selectedSeason: { backgroundColor: colors.raised, borderColor: colors.muted },
  episode: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: colors.panel, borderRadius: 10, overflow: 'hidden', minHeight: 66 },
  still: { width: 112, aspectRatio: 16 / 9, overflow: 'hidden' },
  episodeBody: { flex: 1, paddingVertical: 5, paddingRight: 8 },
  episodeProgress: { position: 'absolute', left: 5, right: 5, bottom: 5 },
  cast: { gap: 12, paddingVertical: 4 },
  person: { width: 76, gap: 4 },
  headshot: { width: 76, height: 76, borderRadius: 38, overflow: 'hidden', backgroundColor: colors.raised },
  personName: { color: colors.white, fontSize: 12, fontWeight: '600', textAlign: 'center' },
  personRole: { color: colors.muted, fontSize: 11, textAlign: 'center' },
  more: { paddingBottom: 30 },
});
