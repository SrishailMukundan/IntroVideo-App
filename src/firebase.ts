import { getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  UserCredential,
} from 'firebase/auth';
import { doc, getDocFromServer, getFirestore } from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import driveOAuthConfig from '../drive-oauth-config.json';

export const DRIVE_TARGET_ACCOUNT_EMAIL = 'hinduheritagehall@gmail.com';
export const GOOGLE_DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.file'] as const;

const app = initializeApp(firebaseConfig);
const configuredDatabaseId = (
  firebaseConfig as { firestoreDatabaseId?: string }
).firestoreDatabaseId;
export const db = configuredDatabaseId
  ? getFirestore(app, configuredDatabaseId)
  : getFirestore(app);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

// Dedicated named Firebase Auth instance for Google Drive OAuth (provisioned on gen-lang-client-0707775979)
const DRIVE_APP_NAME = 'hhh-google-drive-oauth';
function getDriveAuth() {
  const existing = getApps().find((a) => a.name === DRIVE_APP_NAME);
  const driveApp = existing || initializeApp(driveOAuthConfig, DRIVE_APP_NAME);
  return getAuth(driveApp);
}

// Strict in-memory-only Google Drive connection state (NEVER persisted to localStorage/sessionStorage)
export type DriveBackupMode = 'server_permanent' | 'admin_session' | 'client' | 'disconnected';

export interface DriveConnectionState {
  connected: boolean;
  mode: DriveBackupMode;
  accountEmail: string;
  expiresAtMs: number;
  folderId: string;
  folderUrl: string;
  folderName: string;
  isPermanentServerBackup: boolean;
}

let cachedDriveAccessToken: string | null = null;
let cachedDriveAccountEmail = '';
let cachedDriveTokenExpiresAtMs = 0;
let cachedDriveFolderId = '';
let cachedDriveFolderUrl = '';
let cachedDriveFolderName = '';
let serverDriveConnected = false;
let serverDriveMode: DriveBackupMode = 'disconnected';
let serverDriveFolderId = '';
let serverDriveFolderUrl = '';
let serverDriveFolderName = '';
let serverDrivePermanent = false;
const driveListeners = new Set<(state: DriveConnectionState) => void>();

function notifyDriveListeners() {
  const snapshot = getDriveConnectionStatus();
  driveListeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch {
      // Ignore subscriber errors
    }
  });
}

export function getDriveConnectionStatus(): DriveConnectionState {
  if (serverDriveConnected) {
    return {
      connected: true,
      mode: serverDriveMode,
      accountEmail: DRIVE_TARGET_ACCOUNT_EMAIL,
      expiresAtMs: 0,
      folderId: serverDriveFolderId || cachedDriveFolderId,
      folderUrl: serverDriveFolderUrl || cachedDriveFolderUrl,
      folderName: serverDriveFolderName || cachedDriveFolderName,
      isPermanentServerBackup: serverDrivePermanent,
    };
  }
  const clientValid = Boolean(
    cachedDriveAccessToken && Date.now() < cachedDriveTokenExpiresAtMs - 30_000
  );
  return {
    connected: clientValid,
    mode: clientValid ? 'client' : 'disconnected',
    accountEmail: clientValid ? cachedDriveAccountEmail : '',
    expiresAtMs: clientValid ? cachedDriveTokenExpiresAtMs : 0,
    folderId: clientValid ? cachedDriveFolderId : '',
    folderUrl: clientValid ? cachedDriveFolderUrl : '',
    folderName: clientValid ? cachedDriveFolderName : '',
    isPermanentServerBackup: false,
  };
}

export function isDriveBackupAvailable(): boolean {
  return getDriveConnectionStatus().connected;
}

export function getCachedDriveAccessToken(): string | null {
  if (!cachedDriveAccessToken || Date.now() >= cachedDriveTokenExpiresAtMs - 30_000) {
    return null;
  }
  return cachedDriveAccessToken;
}

export function setServerDriveConnectionStatus(status: {
  connected: boolean;
  mode: DriveBackupMode;
  folderId?: string;
  folderUrl?: string;
  folderName?: string;
  isPermanentServerBackup?: boolean;
}): void {
  serverDriveConnected = Boolean(status.connected);
  serverDriveMode = status.connected ? status.mode : 'disconnected';
  serverDriveFolderId = status.folderId || '';
  serverDriveFolderUrl = status.folderUrl || '';
  serverDriveFolderName = status.folderName || '';
  serverDrivePermanent = Boolean(status.isPermanentServerBackup);
  notifyDriveListeners();
}

export function setCachedDriveFolderInfo(
  folderId: string,
  folderUrl: string,
  mode?: DriveBackupMode,
  folderName?: string
): void {
  cachedDriveFolderId = folderId;
  cachedDriveFolderUrl = folderUrl;
  if (folderName) cachedDriveFolderName = folderName;
  if (mode === 'server_permanent' || mode === 'admin_session') {
    serverDriveConnected = true;
    serverDriveMode = mode;
    serverDriveFolderId = folderId;
    serverDriveFolderUrl = folderUrl;
    if (folderName) serverDriveFolderName = folderName;
    serverDrivePermanent = mode === 'server_permanent';
  }
  notifyDriveListeners();
}

export function clearDriveAccessToken(): void {
  cachedDriveAccessToken = null;
  cachedDriveAccountEmail = '';
  cachedDriveTokenExpiresAtMs = 0;
  cachedDriveFolderId = '';
  cachedDriveFolderUrl = '';
  if (!serverDrivePermanent) {
    serverDriveConnected = false;
    serverDriveMode = 'disconnected';
    serverDriveFolderId = '';
    serverDriveFolderUrl = '';
  }
  notifyDriveListeners();
  const existingDriveApp = getApps().find((a) => a.name === DRIVE_APP_NAME);
  if (existingDriveApp) {
    void signOut(getAuth(existingDriveApp)).catch(() => {
      // Ignore secondary sign-out errors
    });
  }
}

export function subscribeDriveConnection(
  listener: (state: DriveConnectionState) => void
): () => void {
  driveListeners.add(listener);
  listener(getDriveConnectionStatus());
  return () => {
    driveListeners.delete(listener);
  };
}

function captureDriveTokenFromCredential(result: UserCredential): string | null {
  const credential = GoogleAuthProvider.credentialFromResult(result);
  const token = credential?.accessToken?.trim() || null;
  if (token) {
    cachedDriveAccessToken = token;
    cachedDriveAccountEmail = (result.user.email || '').trim().toLowerCase();
    // Google OAuth access tokens typically last 3600s; use 55 minutes conservatively
    cachedDriveTokenExpiresAtMs = Date.now() + 55 * 60 * 1000;
    cachedDriveFolderId = '';
    cachedDriveFolderUrl = '';
    notifyDriveListeners();
  }
  return token;
}

export async function signInWithStudioGoogle(): Promise<UserCredential> {
  return signInWithPopup(auth, googleProvider);
}

export async function connectGoogleDriveAccount(
  targetEmail: string = DRIVE_TARGET_ACCOUNT_EMAIL,
  forceAccountPicker: boolean = false
): Promise<{ accessToken: string; accountEmail: string }> {
  const driveAuth = getDriveAuth();
  const driveProvider = new GoogleAuthProvider();
  GOOGLE_DRIVE_SCOPES.forEach((scope) => driveProvider.addScope(scope));
  const expectedEmail = (targetEmail || DRIVE_TARGET_ACCOUNT_EMAIL).trim().toLowerCase();
  const customParams: Record<string, string> = {
    prompt: forceAccountPicker ? 'select_account consent' : 'consent',
  };
  if (expectedEmail) {
    customParams.login_hint = expectedEmail;
  }
  driveProvider.setCustomParameters(customParams);

  const result = await signInWithPopup(driveAuth, driveProvider);
  const signedInEmail = (result.user.email || '').trim().toLowerCase();
  if (expectedEmail && signedInEmail && signedInEmail !== expectedEmail) {
    clearDriveAccessToken();
    throw new Error(
      `Please select ${expectedEmail} for Google Drive backups (you selected ${signedInEmail}). All studio videos must be backed up to ${expectedEmail}.`
    );
  }

  const token = captureDriveTokenFromCredential(result);
  if (!token) {
    throw new Error(
      'Google did not return a Google Drive access token. Please allow Google Drive file access when signing in.'
    );
  }
  return {
    accessToken: token,
    accountEmail: signedInEmail || expectedEmail,
  };
}

// Clear in-memory Google Drive token automatically if the user signs out of the Studio
onAuthStateChanged(auth, (firebaseUser) => {
  if (!firebaseUser) {
    clearDriveAccessToken();
  }
});

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

void testConnection();
