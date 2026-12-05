import { Tabs } from 'expo-router';
import { Icon, colors, type IconName } from '../../components/ui';

function tabIcon(name: IconName) {
  return ({ focused, size }: { focused: boolean; size: number }) => (
    <Icon name={name} color={focused ? colors.white : colors.muted} size={size} />
  );
}

export default function TabsLayout() {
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
      <Tabs.Screen name="search" options={{ title: 'Search', tabBarIcon: tabIcon('search-outline') }} />
      <Tabs.Screen name="my-list" options={{ title: 'My List', tabBarIcon: tabIcon('bookmark-outline') }} />
      <Tabs.Screen name="settings" options={{ title: 'Profile', tabBarIcon: tabIcon('person-circle-outline') }} />
    </Tabs>
  );
}
