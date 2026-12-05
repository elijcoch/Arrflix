import { requireOptionalNativeModule } from 'expo';
import type { VideoPlayer } from 'expo-video';
import { useEffect } from 'react';
import { Platform } from 'react-native';

type AudioEffects = { setDynamicRangeCompression?(player: VideoPlayer, enabled: boolean): Promise<boolean> };

const native = Platform.OS === 'android' ? requireOptionalNativeModule<AudioEffects>('ArrflixAccess') : null;

/**
 * "Reduce loud sounds" on Android: a compressor and limiter on the player's own audio session
 * (Android 9 and later). Re-applied when a new source loads; released when the player closes.
 */
export function useDynamicRangeCompression(player: VideoPlayer, enabled: boolean, sourceKey?: unknown) {
  useEffect(() => {
    if (!native?.setDynamicRangeCompression) return;
    void native.setDynamicRangeCompression(player, enabled).catch(() => false);
  }, [player, enabled, sourceKey]);
  useEffect(() => () => {
    void native?.setDynamicRangeCompression?.(player, false).catch(() => false);
  }, [player]);
}
