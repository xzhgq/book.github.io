type GoogleTokenResponse = { access_token?: string; error?: string; error_description?: string };
type GoogleTokenClient = { requestAccessToken: (options?: { prompt?: string }) => void };
type GoogleIdentity = {
  accounts: {
    oauth2: {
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

function loadGoogleIdentity(): Promise<void> {
  if (window.google?.accounts.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Google 授權程式載入失敗。')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.id = SCRIPT_ID;
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Google 授權程式載入失敗，請檢查網路連線。'));
    document.head.appendChild(script);
  });
}

export function preloadGoogleIdentity(): void { void loadGoogleIdentity().catch(() => undefined); }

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

export async function backupLibraryToGoogleDrive(token: string, json: string): Promise<string | null> {
  const storageKey = 'cloud-manuscript-drive';
  let folderId: string | null = null;
  let backupId = localStorage.getItem(`${storageKey}-backup`);

  {
    const query = encodeURIComponent(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const found = await driveRequest<{ files: DriveFile[] }>(
      `https://www.googleapis.com/drive/v3/files?q=${query}&spaces=drive&pageSize=10&fields=files(id,name)`, token,
    );
    folderId = found.files?.[0]?.id || null;
    if (!folderId) {
      const folder = await driveRequest<DriveFile>('https://www.googleapis.com/drive/v3/files?fields=id', token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
      });
      folderId = folder.id;
    }
    if (folderId) localStorage.setItem(`${storageKey}-folder`, folderId);
  }

  if (!backupId) {
    const file = await driveRequest<DriveFile>('https://www.googleapis.com/drive/v3/files?fields=id', token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: BACKUP_NAME, mimeType: 'application/json', parents: folderId ? [folderId] : [] }),
    });
    backupId = file.id;
  }

  try {
    await driveRequest<DriveFile>(`https://www.googleapis.com/upload/drive/v3/files/${backupId}?uploadType=media`, token, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: json,
    });
  } catch (error) {
    if ((error as Error & { status?: number }).status !== 404) throw error;
    localStorage.removeItem(`${storageKey}-backup`);
    const file = await driveRequest<DriveFile>('https://www.googleapis.com/drive/v3/files?fields=id', token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: BACKUP_NAME, mimeType: 'application/json', parents: folderId ? [folderId] : [] }),
    });
    backupId = file.id;
    await driveRequest<DriveFile>(`https://www.googleapis.com/upload/drive/v3/files/${backupId}?uploadType=media`, token, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: json,
    });
  }
  localStorage.setItem(`${storageKey}-backup`, backupId);
  return `https://drive.google.com/drive/u/0/folders/${folderId || ''}`;
}
