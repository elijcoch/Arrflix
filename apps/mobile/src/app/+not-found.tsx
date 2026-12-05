import { Redirect } from 'expo-router';

/** Any address the app doesn't know (an old link, a stale screen) goes back to the start. */
export default function NotFound() {
  return <Redirect href="/" />;
}
