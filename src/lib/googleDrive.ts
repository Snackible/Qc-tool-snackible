/**
 * Picking label files from Google Drive, in the browser: Google's own file picker, signed in as the person using the app.
 * It asks only for the drive.file permission, so the app can read the files the person picks and nothing else in their Drive.
 *
 * Needs, from the Google Cloud project:
 *   NEXT_PUBLIC_GOOGLE_CLIENT_ID       — an OAuth "Web application" client ID, with this site's URL as an authorised origin
 *   NEXT_PUBLIC_GOOGLE_API_KEY         — an API key allowed to use the Google Picker API
 *   NEXT_PUBLIC_GOOGLE_PROJECT_NUMBER  — the project number (Cloud console home page), so picked files are shared with this app
 * and the Google Picker API and Google Drive API enabled.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const CLIENT_ID = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID ?? "";
const API_KEY = process.env.NEXT_PUBLIC_GOOGLE_API_KEY ?? "";
const PROJECT_NUMBER = process.env.NEXT_PUBLIC_GOOGLE_PROJECT_NUMBER ?? "";
const SCOPE = "https://www.googleapis.com/auth/drive.file";
const LABEL_TYPES = ["application/pdf", "image/png", "image/jpeg", "image/webp"];

export const driveConfigured = Boolean(CLIENT_ID && API_KEY && PROJECT_NUMBER);

const scripts = new Map<string, Promise<void>>();
function loadScript(src: string): Promise<void> {
  let p = scripts.get(src);
  if (!p) {
    p = new Promise<void>((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        scripts.delete(src);
        reject(new Error("Couldn't load Google's sign-in. Check the connection and try again."));
      };
      document.head.appendChild(s);
    });
    scripts.set(src, p);
  }
  return p;
}

let token: { value: string; expires: number } | null = null;

/** An access token for the signed-in person; Google shows its sign-in/consent popup the first time. */
async function accessToken(): Promise<string> {
  if (token && Date.now() < token.expires - 60_000) return token.value;
  await loadScript("https://accounts.google.com/gsi/client");
  const g = (window as Any).google;
  return new Promise<string>((resolve, reject) => {
    const client = g.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: SCOPE,
      callback: (res: Any) => {
        if (res.error || !res.access_token) return reject(new Error(res.error_description || "Google sign-in was cancelled."));
        token = { value: res.access_token, expires: Date.now() + Number(res.expires_in ?? 3600) * 1000 };
        resolve(res.access_token);
      },
      error_callback: (err: Any) =>
        reject(
          new Error(
            err?.type === "popup_closed"
              ? "Google sign-in was cancelled."
              : err?.type === "popup_failed_to_open"
                ? "The browser blocked Google's sign-in window. Allow pop-ups for this site and try again."
                : "Google sign-in failed."
          )
        ),
    });
    client.requestAccessToken({ prompt: token ? "" : undefined });
  });
}

async function loadPicker(): Promise<Any> {
  await loadScript("https://apis.google.com/js/api.js");
  const gapi = (window as Any).gapi;
  await new Promise<void>((resolve, reject) => gapi.load("picker", { callback: resolve, onerror: () => reject(new Error("Couldn't load the Google Drive picker.")) }));
  return (window as Any).google.picker;
}

type Picked = { id: string; name: string; mimeType: string };

/** Opens the Drive picker; resolves with the chosen files (empty if the person closes it). */
async function pick(oauthToken: string): Promise<Picked[]> {
  const picker = await loadPicker();
  return new Promise<Picked[]>((resolve) => {
    const view = new picker.DocsView(picker.ViewId.DOCS).setMimeTypes(LABEL_TYPES.join(",")).setIncludeFolders(true).setSelectFolderEnabled(false);
    new picker.PickerBuilder()
      .addView(view)
      .addView(new picker.DocsView(picker.ViewId.DOCS).setMimeTypes(LABEL_TYPES.join(",")).setEnableDrives(true).setIncludeFolders(true))
      .enableFeature(picker.Feature.MULTISELECT_ENABLED)
      .enableFeature(picker.Feature.SUPPORT_DRIVES)
      .setOAuthToken(oauthToken)
      .setDeveloperKey(API_KEY)
      .setAppId(PROJECT_NUMBER)
      .setTitle("Choose label files")
      .setCallback((data: Any) => {
        if (data.action === picker.Action.PICKED) {
          resolve((data.docs ?? []).map((d: Any) => ({ id: d.id, name: d.name, mimeType: d.mimeType })));
        } else if (data.action === picker.Action.CANCEL) {
          resolve([]);
        }
      })
      .build()
      .setVisible(true);
  });
}

async function download(f: Picked, oauthToken: string): Promise<File> {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}?alt=media&supportsAllDrives=true`, {
    headers: { Authorization: `Bearer ${oauthToken}` },
  });
  if (!res.ok) throw new Error(`Couldn't download "${f.name}" from Drive (${res.status}).`);
  const blob = await res.blob();
  return new File([blob], f.name, { type: f.mimeType || blob.type });
}

/** Lets the person pick label files from their Google Drive and returns them as ordinary Files. */
export async function pickFromDrive(onDownloading?: (names: string[]) => void): Promise<File[]> {
  const t = await accessToken();
  const picked = await pick(t);
  if (!picked.length) return [];
  onDownloading?.(picked.map((p) => p.name));
  return Promise.all(picked.map((p) => download(p, t)));
}
