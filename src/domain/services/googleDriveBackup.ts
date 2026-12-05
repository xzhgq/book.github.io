type GoogleTokenResponse = { access_token?: string; error?: string; error_description?: string };
type GoogleTokenClient = { requestAccessToken: (options?: { prompt?: string }) => void };
type GoogleIdentity = {
  accounts: {
    oauth2: {
      revoke: (token: string, callback?: () => void) => void;
      initTokenClient: (options: {
        client_id: string;
        scope: string;
        callback: (response: GoogleTokenResponse) => void;
        error_callback?: (error: { type?: string; message?: string }) => void;
      }) => GoogleTokenClient;
    };
  };
};

declare global {
  interface Window { google?: GoogleIdentity }
}

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = '雲朵手稿備份';
const BACKUP_NAME = '雲朵手稿-全部作品備份.json';
const SCRIPT_ID = 'google-identity-services';

let googleIdentityPromise: Promise<void> | null = null;

function loadGoogleIdentity(): Promise<void> {
  if (window.google?.accounts.oauth2) return Promise.resolve();
  if (googleIdentityPromise) return googleIdentityPromise;
  const pending: Promise<void> = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.id = SCRIPT_ID;
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    const timeout = window.setTimeout(() => {
      reject(new Error('Google 授權程式載入逾時，請檢查網路或內容封鎖設定後重試。'));
    }, 12000);
    script.onload = () => {
      window.clearTimeout(timeout);
      window.google?.accounts.oauth2
        ? resolve()
        : reject(new Error('Google 授權程式載入不完整，請重新整理頁面後重試。'));
    };
    script.onerror = () => {
      window.clearTimeout(timeout);
      reject(new Error('Google 授權程式載入失敗，請檢查網路連線後重試。'));
    };
    document.getElementById(SCRIPT_ID)?.remove();
    document.head.appendChild(script);
  }).catch((error: unknown) => {
    googleIdentityPromise = null;
    document.getElementById(SCRIPT_ID)?.remove();
    throw error;
  });
  googleIdentityPromise = pending;
  return pending;
}

export function preloadGoogleIdentity(): Promise<void> { return loadGoogleIdentity(); }

function requestGoogleAccessToken(clientId: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = window.google?.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      callback: (response) => {
        if (response.error || !response.access_token) {
          reject(new Error(response.error_description || response.error || 'Google 帳號授權未完成。'));
          return;
        }
        resolve(response.access_token);
      },
      error_callback: (error) => reject(new Error(error.message || 'Google 授權視窗無法開啟。')),
    });
    if (!client) {
      reject(new Error('Google 授權服務尚未準備完成，請稍後再試。'));
      return;
    }
    client.requestAccessToken({ prompt: 'select_account' });
  });
}

async function driveRequest<T>(url: string, token: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    const error = new Error(detail?.error?.message || `Google Drive 操作失敗（${response.status}）。`);
    Object.assign(error, { status: response.status });
    throw error;
  }
  if (response.status === 204) return {} as T;
  return response.json() as Promise<T>;
}

type DriveFile = { id: string; name?: string; webViewLink?: string };

export function authorizeGoogleDrive(clientId: string): Promise<string> {
  if (!clientId.trim()) return Promise.reject(new Error('網站尚未設定 Google OAuth Client ID，暫時無法使用 Google 雲端備份。'));
  if (!window.google?.accounts.oauth2) return Promise.reject(new Error('Google 授權服務仍在載入，請稍後再按一次。'));
  return requestGoogleAccessToken(clientId);
}

const GOOGLE_TOKEN_KEY = 'cloud-manuscript-google-drive-token';

export function hasGoogleDriveConnection(): boolean {
  try { return Boolean(window.sessionStorage.getItem(GOOGLE_TOKEN_KEY)); }
  catch { return false; }
}

export function disconnectGoogleDrive(): Promise<void> {
  const token = (() => {
    try { return window.sessionStorage.getItem(GOOGLE_TOKEN_KEY); }
    catch { return null; }
  })();
  if (!token) return Promise.reject(new Error('目前沒有可撤銷的工作階段授權。若要完全移除應用程式存取權，請前往 Google 帳戶的第三方連線設定。'));
  return new Promise((resolve, reject) => {
    const revoke = window.google?.accounts.oauth2.revoke;
    if (!revoke) {
      try { window.sessionStorage.removeItem(GOOGLE_TOKEN_KEY); } catch { /* storage unavailable */ }
      reject(new Error('Google 授權服務尚未載入，請重新整理頁面後再解除連結。'));
      return;
    }
    revoke(token, () => {
      try { window.sessionStorage.removeItem(GOOGLE_TOKEN_KEY); } catch { /* storage unavailable */ }
      resolve();
    });
  });
}

export async function backupLibraryToGoogleDrive(token: string, json: string): Promise<string | null> {
  try { window.sessionStorage.setItem(GOOGLE_TOKEN_KEY, token); } catch { /* session storage may be unavailable */ }
  const folderQuery = encodeURIComponent(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const folders = await driveRequest<{ files: DriveFile[] }>(
    `https://www.googleapis.com/drive/v3/files?q=${folderQuery}&spaces=drive&pageSize=10&fields=files(id,name)`, token,
  );
  let folderId = folders.files?.[0]?.id || null;
  if (!folderId) {
    const folder = await driveRequest<DriveFile>('https://www.googleapis.com/drive/v3/files?fields=id', token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    });
    folderId = folder.id;
  }

  const backupQuery = encodeURIComponent(`name='${BACKUP_NAME}' and '${folderId}' in parents and trashed=false`);
  const backups = await driveRequest<{ files: DriveFile[] }>(
    `https://www.googleapis.com/drive/v3/files?q=${backupQuery}&spaces=drive&pageSize=10&fields=files(id,name)`, token,
  );
  let backupId = backups.files?.[0]?.id || null;
  if (!backupId) {
    const file = await driveRequest<DriveFile>('https://www.googleapis.com/drive/v3/files?fields=id', token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: BACKUP_NAME, mimeType: 'application/json', parents: [folderId] }),
    });
    backupId = file.id;
  }

  await driveRequest<DriveFile>(`https://www.googleapis.com/upload/drive/v3/files/${backupId}?uploadType=media`, token, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: json,
  });
  return `https://drive.google.com/drive/u/0/folders/${folderId}`;
}
