// Optional Firebase Google-login sync.
//
// Local-first rules:
// - The app is fully usable signed out. This module does not download the
//   Firebase SDK at startup unless the user previously enabled sync.
// - Primary sign-in is email + an app-specific password. The password is
//   sent only to Firebase over HTTPS and is never stored by this app or in
//   localStorage; Firebase stores it hashed. Google popup sign-in remains
//   as a desktop fallback. Redirect sign-in is not used: it fails in
//   storage-partitioned environments such as an installed iOS PWA.
// - IndexedDB remains the device's source of truth. Firestore copies live
//   only under users/{uid}/routes|rides|checks, where the deployed rules
//   allow just that signed-in user to read/write.
// - Deletes are tombstones (see core.js), merges are by id + updatedAt,
//   and signing out never deletes local data.
import { db } from "./db.js?v=23";
import { mergeSyncRecords, normalizeSyncRecord } from "./core.js?v=23";

// Public web configuration (not a private key). Access control comes from
// Firebase Authentication, the authorized-domain list, and Firestore rules.
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyBk9H9BXIlZMJWDIqbhBsNn_Q4HYhh02kQ",
  authDomain: "roadbike-route-navi.firebaseapp.com",
  projectId: "roadbike-route-navi",
  storageBucket: "roadbike-route-navi.firebasestorage.app",
  messagingSenderId: "612402606503",
  appId: "1:612402606503:web:1e16031879f105211e8682",
};
const FIREBASE_VERSION = "13.5.1";
const COLLECTIONS = ["routes", "rides", "checks"];
const ENABLED_KEY = "roadbike-route-navi:firebase-sync-enabled";
const REDIRECT_KEY = "roadbike-route-navi:firebase-redirect-pending";
const LAST_UID_KEY = "roadbike-route-navi:firebase-last-uid";
const MAX_FIRESTORE_DOC_BYTES = 950_000; // Firestore limit is 1 MiB.

function storageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* private mode etc.: sync still works for this session */ }
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sanitizeForFirestore(value) {
  if (Array.isArray(value)) return value.map((item) => item === undefined ? null : sanitizeForFirestore(item));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = sanitizeForFirestore(item);
    }
    return out;
  }
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  return value;
}

function byteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function thinArray(values, stride) {
  if (!Array.isArray(values) || values.length <= 2 || stride <= 1) return values;
  const out = values.filter((_, index) => index % stride === 0);
  if (out[out.length - 1] !== values[values.length - 1]) out.push(values[values.length - 1]);
  return out;
}

// A long ride track (or an unusually dense route geometry) can approach
// Firestore's 1 MiB document limit. Thin only the cloud copy; the full
// local record stays on this device and mergeSyncRecords preserves it.
function fitCloudRecord(collection, record) {
  let out = sanitizeForFirestore(normalizeSyncRecord(record));
  if (!out || out.deleted || byteLength(out) <= MAX_FIRESTORE_DOC_BYTES) return out;
  for (let stride = 2; stride <= 64 && byteLength(out) > MAX_FIRESTORE_DOC_BYTES; stride *= 2) {
    out = { ...out };
    if (collection === "rides" && Array.isArray(out.track)) {
      out.track = thinArray(out.track, stride);
      out.cloudTrackThinned = true;
    }
    if (collection === "routes") {
      if (Array.isArray(out.geometry)) out.geometry = thinArray(out.geometry, stride);
      if (Array.isArray(out.elevationProfile)) {
        out.elevationProfile = thinArray(out.elevationProfile, stride);
      }
      out.cloudGeometryThinned = true;
    }
  }
  if (byteLength(out) > MAX_FIRESTORE_DOC_BYTES) {
    throw new Error("同期データが大きすぎるため送信できませんでした。端末内のデータは残っています。JSON書き出しで保管してください。");
  }
  return out;
}

function firestoreDocId(id) {
  const bytes = new TextEncoder().encode(String(id));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `id_${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

function friendlyError(err) {
  const code = String(err?.code || "");
  if (code.includes("permission-denied")) {
    return "同期が許可されませんでした。ログイン中のアカウントとFirestoreのルールを確認してください。";
  }
  if (code.includes("unavailable") || code.includes("network")) {
    return "通信できないため同期を保留しました。オンラインに戻ったら再試行できます。";
  }
  if (code.includes("unauthorized-domain")) {
    return "このドメインはFirebaseの承認済みドメインに登録されていません。";
  }
  if (code.includes("invalid-email") || code.includes("missing-email")) {
    return "メールアドレスの形式を確認してください。";
  }
  if (code.includes("weak-password")) {
    return "パスワードは8文字以上にしてください。";
  }
  if (code.includes("email-already-in-use")) {
    return "このメールアドレスは登録済みの可能性があります。「ログイン」から入るか、パスワードを忘れた場合は再設定メールを使ってください。";
  }
  if (code.includes("invalid-credential") || code.includes("wrong-password") ||
      code.includes("user-not-found") || code.includes("invalid-login-credentials")) {
    // Deliberately generic: do not reveal whether the account exists.
    return "メールアドレスまたはパスワードが正しくありません。入力内容を確認してください。初めての場合は「新規登録（アカウント作成）」から登録してください。";
  }
  if (code.includes("too-many-requests")) {
    return "試行回数が多いため、一時的に制限されています。少し待ってからもう一度お試しください。";
  }
  if (code.includes("operation-not-allowed")) {
    return "メールアドレス＋パスワード方式がまだ有効になっていません。時間をおいてもう一度お試しください。";
  }
  if (code.includes("user-disabled")) {
    return "このアカウントは利用できません。";
  }
  if (code.includes("popup-closed") || code.includes("cancelled-popup")) {
    return "ログインがキャンセルされました。";
  }
  return err?.message || "同期に失敗しました。端末内のデータは残っています。";
}

export function createSyncManager({ onState = () => {}, onDataChanged = () => {}, toast = () => {} } = {}) {
  const restoringSession = !!storageGet(ENABLED_KEY);
  const state = {
    // If sync was enabled before (e.g. before an app update), start in
    // "loading" so the UI never flashes "未ログイン" / a login button
    // while Firebase restores the persisted session.
    status: restoringSession ? "loading" : "signed-out",
    user: null,
    message: restoringSession
      ? "ログイン状態を確認しています…"
      : "未ログインです。ログインしなくても全機能を使えます。",
    lastSyncAt: null,
    pending: false,
  };

  let sdk = null;
  let sdkPromise = null;
  let auth = null;
  let firestore = null;
  let authReadyPromise = null;
  let resolveAuthReady = null;
  let unsubscribers = [];
  let remoteCache = new Map();
  let remoteReadyPromise = null;
  let resolveRemoteReady = null;
  let syncPromise = null;
  let syncTimer = null;
  let dirtyDuringSync = false;
  let accountCheckUid = null;
  let authGeneration = 0;

  function emit(patch = {}) {
    Object.assign(state, patch);
    onState({ ...state, user: state.user ? { ...state.user } : null });
  }

  function stopListeners() {
    for (const unsubscribe of unsubscribers) {
      try { unsubscribe(); } catch { /* ignore */ }
    }
    unsubscribers = [];
    remoteCache = new Map();
    remoteReadyPromise = null;
    resolveRemoteReady = null;
  }

  async function ensureFirebase() {
    if (sdk) return sdk;
    if (sdkPromise) return sdkPromise;
    emit({ status: "loading", message: storageGet(ENABLED_KEY) ? "ログイン状態を確認しています…" : "ログインを準備しています…" });
    sdkPromise = (async () => {
      const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
      const [appMod, authMod, firestoreMod] = await Promise.all([
        import(`${base}/firebase-app.js`),
        import(`${base}/firebase-auth.js`),
        import(`${base}/firebase-firestore.js`),
      ]);
      const app = appMod.initializeApp(FIREBASE_CONFIG);
      // Durable persistence from the very first initialization, so an app
      // update / service-worker reload never loses the session. Do NOT
      // call setPersistence() after getAuth(): switching the persistence
      // backend after initialization can drop the restored user and force
      // a fresh sign-in on every version update.
      try {
        auth = authMod.initializeAuth(app, {
          persistence: [authMod.indexedDBLocalPersistence, authMod.browserLocalPersistence],
          popupRedirectResolver: authMod.browserPopupRedirectResolver,
        });
      } catch {
        // Auth was already initialized (e.g. hot reload): reuse it.
        auth = authMod.getAuth(app);
      }
      firestore = firestoreMod.getFirestore(app);
      sdk = { appMod, authMod, firestoreMod, app };

      authReadyPromise = new Promise((resolve) => { resolveAuthReady = resolve; });
      let firstAuthEvent = true;
      authMod.onAuthStateChanged(auth, (user) => {
        void handleAuthUser(user).finally(() => {
          if (firstAuthEvent) {
            firstAuthEvent = false;
            resolveAuthReady?.(user);
          }
        });
      }, (err) => {
        emit({ status: "error", message: friendlyError(err) });
        if (firstAuthEvent) {
          firstAuthEvent = false;
          resolveAuthReady?.(null);
        }
      });

      // Wait until the persisted session has been restored before any
      // signed-out judgement is made.
      try { await auth.authStateReady?.(); } catch { /* listener still reports */ }

      return sdk;
    })();
    try {
      return await sdkPromise;
    } catch (err) {
      sdkPromise = null;
      emit({ status: "error", message: `ログインを読み込めませんでした。${friendlyError(err)}` });
      throw err;
    }
  }

  async function handleAuthUser(user) {
    if (!user) {
      authGeneration += 1;
      stopListeners();
      accountCheckUid = null;
      emit({
        status: "signed-out",
        user: null,
        pending: state.pending,
        message: storageGet(ENABLED_KEY)
          ? "ログイン状態を確認できませんでした。もう一度ログインしてください。"
          : "未ログインです。ログインしなくても全機能を使えます。",
      });
      return;
    }

    const publicUser = {
      uid: user.uid,
      displayName: user.displayName || "",
      email: user.email || "",
      provider: user.providerData?.[0]?.providerId || "",
    };

    // Guard against uploading this device's routes/history into a
    // different person's account after an account switch.
    const lastUid = storageGet(LAST_UID_KEY);
    if (lastUid && lastUid !== user.uid && accountCheckUid !== user.uid) {
      accountCheckUid = user.uid;
      const ok = window.confirm(
        "前回と違うアカウントでログインしています。\n" +
        "この端末の保存ルート・走行履歴・歩道チェックを、このアカウントへ同期しますか？\n" +
        "キャンセルすると同期せずにログアウトします。端末内のデータは消えません。"
      );
      if (!ok) {
        storageSet(ENABLED_KEY, null);
        await sdk.authMod.signOut(auth);
        toast("同期せずにログアウトしました。端末内のデータは残っています。", 6000);
        return;
      }
    }
    accountCheckUid = user.uid;
    storageSet(LAST_UID_KEY, user.uid);
    storageSet(ENABLED_KEY, "1");
    emit({
      status: state.pending ? "pending" : "syncing",
      user: publicUser,
      message: "ログインしました。保存ルート・走行履歴・歩道チェックを同期しています…",
    });
    startListeners(user.uid);
    scheduleSync(0);
  }

  function startListeners(uid) {
    stopListeners();
    const { collection, onSnapshot } = sdk.firestoreMod;
    const serverReady = new Set();
    remoteReadyPromise = new Promise((resolve) => { resolveRemoteReady = resolve; });
    for (const name of COLLECTIONS) {
      const ref = collection(firestore, "users", uid, name);
      const unsubscribe = onSnapshot(ref, (snapshot) => {
        // Do not treat an initial empty cache snapshot as the cloud
        // state: uploading local records before the server snapshot
        // arrives could overwrite newer records from another device.
        if (snapshot.metadata.fromCache && !serverReady.has(name)) return;
        remoteCache.set(name, snapshot.docs
          .map((docSnap) => normalizeSyncRecord(docSnap.data()))
          .filter(Boolean));
        if (!serverReady.has(name)) {
          serverReady.add(name);
          if (serverReady.size === COLLECTIONS.length) {
            resolveRemoteReady?.();
            scheduleSync(0);
          }
        } else {
          // Another device changed something (or our own write echoed).
          // Merge is idempotent, so scheduling a sync is safe.
          scheduleSync(350);
        }
      }, (err) => {
        emit({ status: "error", pending: true, message: friendlyError(err) });
      });
      unsubscribers.push(unsubscribe);
    }
  }

  function scheduleSync(delay = 700) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { void syncNow().catch(() => {}); }, delay);
  }

  async function syncNow() {
    if (!state.user) {
      if (storageGet(ENABLED_KEY)) {
        await ensureFirebase();
        await authReadyPromise;
      }
      if (!state.user) {
        emit({ status: "signed-out", message: "同期するにはログインしてください。" });
        return false;
      }
    }
    if (syncPromise) {
      dirtyDuringSync = true;
      return syncPromise;
    }

    const syncUid = state.user.uid;
    const syncGeneration = authGeneration;
    syncPromise = (async () => {
      if (!navigator.onLine) {
        emit({
          status: "pending",
          pending: true,
          message: "オフラインのため同期を保留しました。端末内には保存済みです。オンラインに戻ったら自動で同期します。",
        });
        syncPromise = null;
        return false;
      }
      emit({ status: "syncing", message: "同期しています…" });
      try {
        if (remoteReadyPromise) {
          await Promise.race([
            remoteReadyPromise,
            new Promise((_, reject) => setTimeout(
              () => reject(new Error("クラウドのデータを読み取れませんでした。通信状態を確認して再試行してください。")),
              20000
            )),
          ]);
        }

        let localChanged = false;
        const uploads = [];
        for (const name of COLLECTIONS) {
          const local = (await db.all(name)).map(normalizeSyncRecord).filter(Boolean);
          const remote = remoteCache.get(name) || [];
          const merged = mergeSyncRecords(local, remote);

          const localById = new Map(local.map((record) => [record.id, canonical(record)]));
          for (const record of merged) {
            if (localById.get(record.id) !== canonical(record)) {
              await db.put(name, record);
              localChanged = true;
            }
          }

          const remoteById = new Map(remote.map((record) => [record.id, canonical(record)]));
          for (const record of merged) {
            const cloudRecord = fitCloudRecord(name, record);
            if (remoteById.get(record.id) !== canonical(cloudRecord)) {
              uploads.push({ name, record: cloudRecord });
            }
          }
        }

        if (localChanged) await onDataChanged();
        if (syncGeneration !== authGeneration || state.user?.uid !== syncUid) return false;

        if (uploads.length && !navigator.onLine) {
          emit({
            status: "pending",
            pending: true,
            message: "オフラインのため同期を保留しました。端末内には保存済みです。オンラインに戻ったら自動で同期します。",
          });
          return false;
        }

        if (uploads.length) {
          const { doc, writeBatch } = sdk.firestoreMod;
          for (let i = 0; i < uploads.length; i += 400) {
            const batch = writeBatch(firestore);
            for (const { name, record } of uploads.slice(i, i + 400)) {
              batch.set(doc(firestore, "users", syncUid, name, firestoreDocId(record.id)), record);
            }
            await batch.commit();
          }
          // Optimistically reflect our writes so the listener echo does
          // not look like a new remote change.
          for (const name of COLLECTIONS) {
            const byId = new Map((remoteCache.get(name) || []).map((record) => [record.id, record]));
            for (const upload of uploads.filter((item) => item.name === name)) {
              byId.set(upload.record.id, upload.record);
            }
            remoteCache.set(name, [...byId.values()]);
          }
        }

        emit({
          status: "synced",
          pending: false,
          lastSyncAt: new Date().toISOString(),
          message: "同期済みです。パソコンとスマホで同じアカウントにログインすると、保存ルート・走行履歴・歩道チェックが揃います。",
        });
        return true;
      } catch (err) {
        const offline = !navigator.onLine;
        emit({
          status: offline ? "pending" : "error",
          pending: true,
          message: friendlyError(err),
        });
        return false;
      } finally {
        syncPromise = null;
        if (dirtyDuringSync) {
          dirtyDuringSync = false;
          scheduleSync(250);
        }
      }
    })();
    return syncPromise;
  }

  function markDirty() {
    emit({
      pending: true,
      status: state.user ? (navigator.onLine ? "pending" : "pending") : state.status,
      message: state.user
        ? (navigator.onLine
          ? "変更を同期します…"
          : "オフラインのため同期を保留しました。端末内には保存済みです。")
        : state.message,
    });
    if (state.user) scheduleSync(700);
  }

  function normalizeEmail(email) {
    return String(email || "").trim();
  }

  function validateEmailPassword(email, password, { register = false } = {}) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("メールアドレスの形式を確認してください。");
    }
    if (!password) throw new Error("パスワードを入力してください。");
    if (register && password.length < 8) {
      throw new Error("パスワードは8文字以上にしてください。");
    }
  }

  function reportAuthError(err) {
    const message = friendlyError(err);
    emit({ status: "error", user: null, message });
    toast(message, 7000);
    return false;
  }

  // Email + app-specific password: the primary method, and the one that
  // works inside an installed iOS PWA. The password goes only to Firebase
  // over HTTPS; this app never stores it.
  async function loginWithEmail(email, password) {
    const normalized = normalizeEmail(email);
    try {
      validateEmailPassword(normalized, password);
      await ensureFirebase();
      if (state.user) { await syncNow(); return true; }
      emit({ status: "loading", message: "ログインしています…" });
      await sdk.authMod.signInWithEmailAndPassword(auth, normalized, password);
      storageSet(ENABLED_KEY, "1");
      return true;
    } catch (err) {
      return reportAuthError(err);
    }
  }

  async function registerWithEmail(email, password) {
    const normalized = normalizeEmail(email);
    try {
      validateEmailPassword(normalized, password, { register: true });
      await ensureFirebase();
      if (state.user) { await syncNow(); return true; }
      emit({ status: "loading", message: "アカウントを作成しています…" });
      await sdk.authMod.createUserWithEmailAndPassword(auth, normalized, password);
      storageSet(ENABLED_KEY, "1");
      toast("アカウントを作成してログインしました。");
      return true;
    } catch (err) {
      return reportAuthError(err);
    }
  }

  async function sendPasswordReset(email) {
    const normalized = normalizeEmail(email);
    try {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
        throw new Error("再設定メールを送るメールアドレスを入力してください。");
      }
      await ensureFirebase();
      emit({ status: "loading", message: "パスワード再設定メールを送信しています…" });
      await sdk.authMod.sendPasswordResetEmail(auth, normalized);
    } catch (err) {
      const code = String(err?.code || "");
      // Do not reveal whether the address is registered.
      if (!code.includes("user-not-found") && !code.includes("invalid-credential")) {
        return reportAuthError(err);
      }
    }
    const message = "登録されているメールアドレスの場合、パスワード再設定メールを送信しました。受信トレイ（迷惑メールフォルダも）を確認してください。";
    emit({ status: state.user ? state.status : "signed-out", message });
    toast(message, 7000);
    return true;
  }

  // Google sign-in is a desktop fallback only, popup-only. Redirect
  // sign-in fails with "missing initial state" in storage-partitioned
  // environments (installed iOS PWA), so it is never used.
  async function login() {
    const standalone = window.matchMedia?.("(display-mode: standalone)")?.matches ||
      window.navigator.standalone === true;
    if (standalone) {
      const message = "ホーム画面アプリではGoogleログインが使えません。メールアドレス＋このアプリ専用パスワードでログインしてください。";
      emit({ status: "error", message });
      toast(message, 7000);
      return false;
    }
    try {
      await ensureFirebase();
      if (state.user) { await syncNow(); return true; }
      const provider = new sdk.authMod.GoogleAuthProvider();
      // No prompt:"select_account": if Google is already signed in, return
      // without an account chooser. Switching accounts is done by logging
      // out first.
      emit({ status: "loading", message: "Googleのログイン画面を開いています…" });
      await sdk.authMod.signInWithPopup(auth, provider);
      storageSet(ENABLED_KEY, "1");
      return true;
    } catch (err) {
      const code = String(err?.code || "");
      if (["auth/popup-blocked", "auth/operation-not-supported-in-this-environment",
        "auth/web-storage-unsupported"].includes(code)) {
        const message = "Googleログインを開けませんでした。メールアドレス＋このアプリ専用パスワードでログインしてください。";
        emit({ status: "error", message });
        toast(message, 7000);
        return false;
      }
      return reportAuthError(err);
    }
  }

  async function logout() {
    if (!sdk || !auth) {
      storageSet(ENABLED_KEY, null);
      storageSet(REDIRECT_KEY, null);
      emit({ status: "signed-out", user: null, message: "ログアウトしました。端末内のデータは残っています。" });
      return;
    }
    const hadPending = state.pending;
    authGeneration += 1;
    stopListeners();
    storageSet(ENABLED_KEY, null);
    storageSet(REDIRECT_KEY, null);
    await sdk.authMod.signOut(auth);
    emit({
      status: "signed-out",
      user: null,
      pending: hadPending,
      message: hadPending
        ? "ログアウトしました。未同期の変更も端末内に残っていて、次にログインしたときに同期できます。"
        : "ログアウトしました。端末内のデータは残っています。",
    });
    toast("ログアウトしました。端末内のデータは残っています。");
  }

  async function init() {
    window.addEventListener("online", () => {
      if (state.user) scheduleSync(0);
      else if (storageGet(ENABLED_KEY)) void ensureFirebase().catch(() => {});
    });
    window.addEventListener("offline", () => {
      if (state.user) {
        emit({
          status: "pending",
          pending: true,
          message: "オフラインです。変更は端末内に保存され、オンラインに戻ったら同期します。",
        });
      }
    });
    // Legacy redirect sign-in is no longer used; drop its flag so a stale
    // pending redirect can never affect startup.
    storageSet(REDIRECT_KEY, null);
    emit({});
    // Data saving: only restore a previous session. A signed-out first
    // visit downloads no Firebase SDK at all.
    if (storageGet(ENABLED_KEY)) {
      try {
        await ensureFirebase();
        await authReadyPromise;
      } catch {
        // Status already explains the failure; local features keep working.
      }
    }
  }

  return { init, login, loginWithEmail, registerWithEmail, sendPasswordReset, logout, syncNow, markDirty, getState: () => ({ ...state }) };
}
