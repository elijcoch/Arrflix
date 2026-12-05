import { useEffect, type RefObject } from 'react';

/**
 * Dynamic range compression for the browser players ("reduce loud sounds"): the video's audio
 * runs through a Web Audio compressor, makeup gain and a peak limiter, so dialogue is easier to
 * hear and loud scenes don't jump out.
 *
 * Web Audio can only read media the page may access: the players load media with
 * `crossOrigin="anonymous"` (or through Arrflix's own relays and MSE), which keeps it readable.
 * Safari's native HLS playback is the exception (it plays silence through Web Audio), so callers
 * pass `allowed: false` there and the audio is left untouched.
 */

type Graph = {
  context: AudioContext;
  source: MediaElementAudioSourceNode;
  compressor: DynamicsCompressorNode;
  makeup: GainNode;
  limiter: DynamicsCompressorNode;
};

// A media element can feed only one source node ever, so the graph lives as long as the element.
const graphs = new WeakMap<HTMLMediaElement, Graph>();

function createGraph(media: HTMLMediaElement): Graph | null {
  const AudioContextClass = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioContextClass) return null;
  try {
    const context = new AudioContextClass({ latencyHint: 'playback' });
    const source = context.createMediaElementSource(media);
    // Gentle, TV-style "night mode": 4:1 above -30 dBFS with a soft knee…
    const compressor = context.createDynamicsCompressor();
    compressor.threshold.value = -30;
    compressor.knee.value = 12;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.3;
    // …then bring the overall level back up (about +5 dB)…
    const makeup = context.createGain();
    makeup.gain.value = 1.8;
    // …and catch any peaks the makeup gain pushes toward clipping.
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = -1.5;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.1;
    compressor.connect(makeup).connect(limiter).connect(context.destination);
    const graph = { context, source, compressor, makeup, limiter };
    graphs.set(media, graph);
    return graph;
  } catch {
    return null;
  }
}

function route(graph: Graph, compress: boolean) {
  graph.source.disconnect();
  graph.source.connect(compress ? graph.compressor : graph.context.destination);
}

/** Whether Web Audio can process this browser's native HLS playback (not Safari's). */
export function webAudioHandlesNativeHls(): boolean {
  const ua = navigator.userAgent;
  return !(/iPad|iPhone|iPod/.test(ua) || (/Safari\//.test(ua) && !/Chrome|Chromium|CriOS|Edg|Firefox|FxiOS|Android/.test(ua)));
}

/**
 * Compress `ref`'s audio while `enabled`. The audio graph is only created once playback starts
 * (browsers need a user gesture for audio) and never when `allowed` is false; after that,
 * turning compression off routes the audio straight through.
 */
export function useDynamicRangeCompression(ref: RefObject<HTMLMediaElement | null>, enabled: boolean, allowed = true) {
  useEffect(() => {
    const media = ref.current;
    if (!media) return;
    const apply = () => {
      let graph = graphs.get(media);
      if (!graph) {
        if (!enabled || !allowed) return;
        graph = createGraph(media) ?? undefined;
        if (!graph) return;
      }
      route(graph, enabled && allowed);
      if (graph.context.state === 'suspended') void graph.context.resume().catch(() => undefined);
    };
    if (graphs.has(media) || !media.paused) apply();
    media.addEventListener('play', apply);
    return () => media.removeEventListener('play', apply);
  }, [ref, enabled, allowed]);
}
