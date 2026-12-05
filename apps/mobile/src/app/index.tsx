import { Redirect } from 'expo-router';
import { useSession } from '../lib/session';

/**
 * The app's start address (arrflix:///). Sends you to the right screen for where you are:
 * sign-in, the profile picker, or Home.
 */
export default function Start() {
  const { signedIn, profile } = useSession();
  if (!signedIn) return <Redirect href="/sign-in" />;
  if (!profile) return <Redirect href="/profiles" />;
  return <Redirect href="/home" />;
}
