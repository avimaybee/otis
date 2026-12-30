import type { FirebaseApp } from 'firebase/app';
import type { Auth } from 'firebase/auth';

export interface ClientAuthConfig {
  isConfigured: boolean;
  app: FirebaseApp | null;
  auth: Auth | null;
}

/**
 * Synchronous env check with zero Firebase SDK import cost, so signed-in
 * users never download the ~115 kB Firebase Auth SDK.
 */
export function isFirebaseConfigured(): boolean {
  return Boolean(import.meta.env.VITE_FIREBASE_API_KEY && import.meta.env.VITE_FIREBASE_PROJECT_ID);
}

/**
 * Lazily loads the Firebase App + Auth SDKs on demand.
 */
export async function getClientAuth(): Promise<ClientAuthConfig> {
  const apiKey = import.meta.env.VITE_FIREBASE_API_KEY;
  const projectId = import.meta.env.VITE_FIREBASE_PROJECT_ID;

  if (!apiKey || !projectId) {
    return { isConfigured: false, app: null, auth: null };
  }

  const [{ initializeApp, getApps }, { getAuth }] = await Promise.all([
    import('firebase/app'),
    import('firebase/auth'),
  ]);

  const app =
    getApps().length === 0
      ? initializeApp({
          apiKey,
          authDomain:
            import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || `${projectId}.firebaseapp.com`,
          projectId,
          appId: import.meta.env.VITE_FIREBASE_APP_ID,
        })
      : (getApps()[0] as FirebaseApp);

  const auth = getAuth(app);
  return { isConfigured: true, app, auth };
}

/**
 * Triggers Google Sign-in popup using dynamically loaded Firebase Auth SDK and returns the ID token.
 */
export async function signInWithGoogle(): Promise<string> {
  const [{ auth, isConfigured }, { GoogleAuthProvider, signInWithPopup }] = await Promise.all([
    getClientAuth(),
    import('firebase/auth'),
  ]);
  if (!isConfigured || !auth) {
    throw new Error(
      'Firebase is not configured. Set VITE_FIREBASE_API_KEY and VITE_FIREBASE_PROJECT_ID in .env.',
    );
  }

  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });

  const credential = await signInWithPopup(auth, provider);
  return await credential.user.getIdToken();
}

/**
 * Signs out from Firebase client SDK (only loads SDK when configured).
 */
export async function clientSignOut(): Promise<void> {
  if (!isFirebaseConfigured()) return;
  const [{ auth, isConfigured }, { signOut: firebaseSignOut }] = await Promise.all([
    getClientAuth(),
    import('firebase/auth'),
  ]);
  if (isConfigured && auth) {
    await firebaseSignOut(auth);
  }
}
