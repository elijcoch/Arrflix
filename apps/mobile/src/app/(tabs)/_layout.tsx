import { Tabs } from 'expo-router';
import { useEffect, useState } from 'react';
import { Icon, colors, type IconName } from '../../components/ui';
import { useSession } from '../../lib/session';

function tabIcon(name: IconName) {
  return ({ focused, size }: { focused: boolean; size: number }) => (
    <Icon name={name} color={focused ? colors.white : colors.muted} size={size} />
  );
}

export default function TabsLayout() {
  const { api, profile } = useSession();
  const profileId = profile?.id;
  const isKids = profile?.isKids;
  const [liveProfileId, setLiveProfileId] = useState<string>();
  useEffect(() => {
    if (!api || !profileId || isKids) return;
    const controller = new AbortController();
    api.liveStatus(controller.signal)
      .then(({ available }) => { if (!controller.signal.aborted) setLiveProfileId(available ? profileId : undefined); })
      .catch(() => { if (!controller.signal.aborted) setLiveProfileId(undefined); });
    return () => controller.abort();
  }, [api, isKids, profileId]);
  const liveAvailable = Boolean(profileId && profileId === liveProfileId && !isKids);

  return (
    <Tabs screenOptions={{
      headerShown: false,
      tabBarActiveTintColor: colors.white,
      tabBarInactiveTintColor: colors.muted,
      tabBarStyle: { backgroundColor: colors.panel, borderTopColor: colors.border },
      sceneStyle: { backgroundColor: colors.background },
      // Keep scrolled rows where they were when switching tabs.
      freezeOnBlur: true,
    }}>
      <Tabs.Screen name="home" options={{ title: 'Home', tabBarIcon: tabIcon('home-outline') }} />
      <Tabs.Screen name="browse" options={{ title: 'Browse', tabBarIcon: tabIcon('film-outline') }} />
      <Tabs.Screen name="live" options={{ title: 'Live TV', href: liveAvailable ? undefined : null, tabBarIcon: tabIcon('radio-outline') }} />
      <Tabs.Screen name="search" options={{ title: 'Search', tabBarIcon: tabIcon('search-outline') }} />
      <Tabs.Screen name="my-list" options={{ title: 'My List', tabBarIcon: tabIcon('bookmark-outline') }} />
      <Tabs.Screen name="settings" options={{ title: 'Profile', tabBarIcon: tabIcon('person-circle-outline') }} />
    </Tabs>
  );
}
