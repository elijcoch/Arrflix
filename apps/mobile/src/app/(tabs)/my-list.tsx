import { StyleSheet, Text } from 'react-native';
import { PosterGrid } from '../../components/Catalog';
import { Empty, Loading, Screen, text } from '../../components/ui';
import { fromSaved } from '../../lib/media';
import { useArrflix } from '../../lib/session';
import { useResource } from '../../lib/useResource';

export default function MyListScreen() {
  const api = useArrflix();
  const { data, error, refreshing, refresh } = useResource(api.myList);
  const empty = error ? <Empty title="Couldn’t load My List" message={error} action={refresh} /> : !data
    ? <Loading label="Loading My List" /> : <Empty title="Your list is empty" message="Save a movie or show from its details screen to find it here." />;
  return (
    <Screen>
      <Text style={[text.title, styles.title]} accessibilityRole="header">My List</Text>
      <PosterGrid
        items={data?.items.map(fromSaved) ?? []}
        empty={empty}
        footer={error && data?.items.length ? <Empty title="Couldn’t refresh My List" message={error} action={refresh} /> : undefined}
        refreshing={refreshing}
        onRefresh={refresh}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({ title: { marginHorizontal: 16, marginVertical: 10 } });
