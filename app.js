(() => {
  "use strict";

  const DB_NAME = "kotoba-personal";
  const DB_VERSION = 1;
  const STORE_NAME = "library";
  const WORDS_KEY = "words-v1";
  const LOCAL_FALLBACK_KEY = "kotoba-personal-words-v1";
  const RUNTIME_SUPABASE_CONFIG_KEY = "kotoba-supabase-config-v1";
  const SUPABASE_SESSION_KEY = "kotoba-supabase-session-v1";
  const DIRECTIONS = ["jpToCn", "cnToJp"];
  const PARTS_OF_SPEECH = [
    "名词",
    "代词",
    "イ形",
    "ナ形",
    "他动",
    "自动",
    "一类动词",
    "二类动词",
    "三类动词",
    "副词",
    "助词",
    "感叹词",
    "接续词",
    "连体词",
    "接头词",
    "接尾词",
  ];
  const DAY_MS = 24 * 60 * 60 * 1000;
  const MINUTE_MS = 60 * 1000;

  const state = {
    words: [],
    tombstones: [],
    view: "review",
    editingId: null,
    reviewDirection: "mixed",
    reviewMode: "scheduled",
    searchQuery: "",
    session: null,
    modal: null,
    pendingImport: null,
    pendingDeleteId: null,
    authMode: "signin",
    authBusy: false,
    authError: "",
    authNotice: "",
    authEmail: "",
    sync: {
      configured: false,
      session: null,
      user: null,
      status: "local",
      lastSyncedAt: null,
      error: "",
    },
    isLoading: true,
  };

  let databasePromise = null;
  let syncTimer = null;
  let syncInFlight = null;
  let syncPending = false;

  function openDatabase() {
    if (!("indexedDB" in window)) return Promise.resolve(null);
    if (databasePromise) return databasePromise;

    databasePromise = new Promise((resolve) => {
      let request;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (_error) {
        resolve(null);
        return;
      }

      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          database.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    });

    return databasePromise;
  }

  async function idbGet(key) {
    const database = await openDatabase();
    if (!database) return null;

    return new Promise((resolve) => {
      try {
        const transaction = database.transaction(STORE_NAME, "readonly");
        const request = transaction.objectStore(STORE_NAME).get(key);
        request.onsuccess = () => resolve(request.result ?? null);
        request.onerror = () => resolve(null);
      } catch (_error) {
        resolve(null);
      }
    });
  }

  async function idbSet(key, value) {
    const database = await openDatabase();
    if (!database) return false;

    return new Promise((resolve) => {
      try {
        const transaction = database.transaction(STORE_NAME, "readwrite");
        transaction.objectStore(STORE_NAME).put(value, key);
        transaction.oncomplete = () => resolve(true);
        transaction.onerror = () => resolve(false);
        transaction.onabort = () => resolve(false);
      } catch (_error) {
        resolve(false);
      }
    });
  }

  function normalizeTombstone(rawTombstone) {
    if (!rawTombstone || typeof rawTombstone !== "object") return null;
    const id = oneLine(rawTombstone.id, 100);
    const deletedAt = finiteNumber(rawTombstone.deletedAt, 0);
    if (!id || deletedAt <= 0) return null;
    return { id, deletedAt };
  }

  async function loadLibrary() {
    let raw = await idbGet(WORDS_KEY);
    if (!raw) {
      try {
        raw = localStorage.getItem(LOCAL_FALLBACK_KEY);
      } catch (_error) {
        raw = null;
      }
    }
    if (!raw) return { words: [], tombstones: [] };

    try {
      const payload = JSON.parse(raw);
      const rawWords = Array.isArray(payload) ? payload : payload.words;
      const rawTombstones = Array.isArray(payload) ? [] : payload.tombstones;
      return {
        words: Array.isArray(rawWords) ? rawWords.map(normalizeWord).filter(Boolean) : [],
        tombstones: Array.isArray(rawTombstones)
          ? rawTombstones.map(normalizeTombstone).filter(Boolean)
          : [],
      };
    } catch (_error) {
      return { words: [], tombstones: [] };
    }
  }

  async function persistWords({ sync = true } = {}) {
    const payload = JSON.stringify({
      app: "kotoba",
      version: 2,
      savedAt: new Date().toISOString(),
      words: state.words,
      tombstones: state.tombstones,
    });

    let saved = false;
    try {
      saved = await idbSet(WORDS_KEY, payload);
    } catch (_error) {
      saved = false;
    }

    try {
      localStorage.setItem(LOCAL_FALLBACK_KEY, payload);
      saved = true;
    } catch (_error) {
      // IndexedDB may still have succeeded in private or storage-constrained modes.
    }

    if (sync) scheduleCloudSync();
    return saved;
  }

  function uid() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }

  function finiteNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
  }

  function oneLine(value, maximum = 120) {
    return String(value ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maximum);
  }

  function multiLine(value, maximum = 2000) {
    return String(value ?? "")
      .replace(/\r\n?/g, "\n")
      .trim()
      .slice(0, maximum);
  }

  function createCard(dueAt = Date.now()) {
    return {
      dueAt,
      intervalDays: 0,
      ease: 2.35,
      reps: 0,
      lapses: 0,
      lastReviewedAt: null,
    };
  }

  function normalizeCard(rawCard, fallbackDueAt) {
    const raw = rawCard && typeof rawCard === "object" ? rawCard : {};
    const lastReviewedAt = finiteNumber(raw.lastReviewedAt, 0);
    return {
      dueAt: finiteNumber(raw.dueAt, fallbackDueAt),
      intervalDays: clamp(finiteNumber(raw.intervalDays, 0), 0, 3650),
      ease: clamp(finiteNumber(raw.ease, 2.35), 1.3, 3.2),
      reps: Math.max(0, Math.round(finiteNumber(raw.reps, 0))),
      lapses: Math.max(0, Math.round(finiteNumber(raw.lapses, 0))),
      lastReviewedAt: lastReviewedAt > 0 ? lastReviewedAt : null,
    };
  }

  function normalizePartsOfSpeech(value) {
    const values = Array.isArray(value)
      ? value
      : String(value ?? "")
          .split(/[、,，]/)
          .map((item) => item.trim());
    const selected = new Set(values.map((item) => oneLine(item, 30)));
    return PARTS_OF_SPEECH.filter((part) => selected.has(part));
  }

  function normalizeWord(rawWord) {
    if (!rawWord || typeof rawWord !== "object") return null;

    const term = oneLine(rawWord.term, 120);
    const meaning = multiLine(rawWord.meaning, 800);
    if (!term) return null;

    const now = Date.now();
    const createdAt = finiteNumber(rawWord.createdAt, now);
    const rawCards = rawWord.cards && typeof rawWord.cards === "object" ? rawWord.cards : {};

    return {
      id: oneLine(rawWord.id, 100) || uid(),
      term,
      reading: oneLine(rawWord.reading, 160),
      partOfSpeech: normalizePartsOfSpeech(
        rawWord.partOfSpeech ?? rawWord.part_of_speech,
      ),
      meaning,
      example: multiLine(rawWord.example, 3000),
      notes: multiLine(rawWord.notes, 3000),
      createdAt,
      updatedAt: finiteNumber(rawWord.updatedAt, createdAt),
      cards: {
        jpToCn: normalizeCard(rawCards.jpToCn, createdAt),
        cnToJp: normalizeCard(rawCards.cnToJp, createdAt),
      },
    };
  }

  function escapeHTML(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function icon(name, size = 20) {
    return `<svg class="icon" width="${size}" height="${size}" aria-hidden="true"><use href="#icon-${name}"></use></svg>`;
  }

  function startOfToday(now = Date.now()) {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
  }

  function formatDateLabel(date = new Date()) {
    const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    return `${date.getMonth() + 1}月${date.getDate()}日 · ${weekdays[date.getDay()]}`;
  }

  function formatRelativeDue(dueAt, now = Date.now()) {
    if (dueAt <= now) return "现在";

    const minutes = Math.ceil((dueAt - now) / MINUTE_MS);
    if (minutes < 60) return `${Math.max(1, minutes)} 分钟后`;

    const hours = Math.ceil(minutes / 60);
    if (hours < 24) return `${hours} 小时后`;

    const days = Math.ceil(hours / 24);
    if (days <= 7) return `${days} 天后`;

    const date = new Date(dueAt);
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }

  function formatFileDate(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function directionLabel(direction) {
    if (direction === "jpToCn") return "日语 → 中文";
    if (direction === "cnToJp") return "中文 → 日语";
    return "混合";
  }

  function getSupabaseConfig() {
    const baked =
      window.KOTOBA_CONFIG && typeof window.KOTOBA_CONFIG === "object"
        ? window.KOTOBA_CONFIG
        : {};
    let runtime = {};
    try {
      runtime = JSON.parse(localStorage.getItem(RUNTIME_SUPABASE_CONFIG_KEY) || "null") || {};
    } catch (_error) {
      runtime = {};
    }

    const supabaseUrl = oneLine(runtime.supabaseUrl || baked.supabaseUrl, 300).replace(
      /\/+$/,
      "",
    );
    const supabaseAnonKey = oneLine(runtime.supabaseAnonKey || baked.supabaseAnonKey, 2000);

    if (!/^https?:\/\//i.test(supabaseUrl) || !supabaseAnonKey) return null;
    return { supabaseUrl, supabaseAnonKey };
  }

  function loadStoredSession() {
    try {
      const raw = localStorage.getItem(SUPABASE_SESSION_KEY);
      if (!raw) return null;
      const session = JSON.parse(raw);
      if (
        !session ||
        typeof session.accessToken !== "string" ||
        typeof session.refreshToken !== "string" ||
        !session.user?.id
      ) {
        return null;
      }
      return {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        expiresAt: finiteNumber(session.expiresAt, 0),
        user: {
          id: oneLine(session.user.id, 100),
          email: oneLine(session.user.email, 300),
        },
        lastSyncedAt: finiteNumber(session.lastSyncedAt, 0) || null,
      };
    } catch (_error) {
      return null;
    }
  }

  function persistStoredSession() {
    try {
      if (!state.sync.session) {
        localStorage.removeItem(SUPABASE_SESSION_KEY);
        return;
      }
      localStorage.setItem(
        SUPABASE_SESSION_KEY,
        JSON.stringify({
          ...state.sync.session,
          lastSyncedAt: state.sync.lastSyncedAt,
        }),
      );
    } catch (_error) {
      // The in-memory session still works until the page is closed.
    }
  }

  function normalizeAuthSession(data, fallbackUser = null) {
    if (!data?.access_token || !data?.refresh_token) {
      throw new Error("登录响应不完整");
    }
    const user = data.user || fallbackUser;
    if (!user?.id) throw new Error("登录响应缺少账号信息");

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: finiteNumber(
        data.expires_at,
        Math.floor(Date.now() / 1000) + finiteNumber(data.expires_in, 3600),
      ),
      user: {
        id: oneLine(user.id, 100),
        email: oneLine(user.email, 300),
      },
    };
  }

  function applyAuthSession(data, fallbackUser = null) {
    const session = normalizeAuthSession(data, fallbackUser || state.sync.user);
    state.sync.session = session;
    state.sync.user = session.user;
    state.sync.status = "syncing";
    state.sync.error = "";
    state.sync.lastSyncedAt = null;
    persistStoredSession();
  }

  function clearAuthSession() {
    state.sync.session = null;
    state.sync.user = null;
    state.sync.lastSyncedAt = null;
    state.sync.error = "";
    state.sync.status = state.sync.configured ? "signed-out" : "local";
    persistStoredSession();
  }

  async function supabaseRequest(
    path,
    { method = "GET", body, auth = true, retry = true, prefer = "" } = {},
  ) {
    const config = getSupabaseConfig();
    if (!config) throw new Error("Supabase 尚未配置");

    if (auth) {
      await ensureFreshSupabaseSession();
    }

    const session = state.sync.session;
    const token =
      auth && session?.accessToken ? session.accessToken : config.supabaseAnonKey;
    const headers = {
      apikey: config.supabaseAnonKey,
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (prefer) headers.Prefer = prefer;

    let response;
    try {
      response = await fetch(`${config.supabaseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (_error) {
      const networkError = new Error("无法连接 Supabase，请检查网络");
      networkError.isNetworkError = true;
      throw networkError;
    }

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_error) {
        data = text;
      }
    }

    if (!response.ok) {
      if (response.status === 401 && auth && retry && state.sync.session?.refreshToken) {
        await refreshSupabaseSession();
        return supabaseRequest(path, {
          method,
          body,
          auth,
          retry: false,
          prefer,
        });
      }

      const error = new Error(
        data?.msg ||
          data?.message ||
          data?.error_description ||
          data?.error ||
          `请求失败（${response.status}）`,
      );
      error.status = response.status;
      error.code = data?.error_code || data?.code || "";
      throw error;
    }

    return data;
  }

  async function refreshSupabaseSession() {
    const session = state.sync.session;
    if (!session?.refreshToken) throw new Error("登录已失效，请重新登录");

    const data = await supabaseRequest("/auth/v1/token?grant_type=refresh_token", {
      method: "POST",
      body: { refresh_token: session.refreshToken },
      auth: false,
    });
    applyAuthSession(data, session.user);
  }

  async function ensureFreshSupabaseSession() {
    const session = state.sync.session;
    if (!session) return;
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (!session.expiresAt || session.expiresAt > nowSeconds + 90) return;
    await refreshSupabaseSession();
  }

  async function signInWithPassword(email, password) {
    const data = await supabaseRequest("/auth/v1/token?grant_type=password", {
      method: "POST",
      body: { email, password },
      auth: false,
    });
    applyAuthSession(data);
  }

  async function signUpWithPassword(email, password) {
    const redirectTo = new URL("./", location.href).href;
    const data = await supabaseRequest(
      `/auth/v1/signup?redirect_to=${encodeURIComponent(redirectTo)}`,
      {
        method: "POST",
        body: { email, password },
        auth: false,
      },
    );
    if (data?.access_token) {
      applyAuthSession(data);
      return { needsConfirmation: false };
    }
    return { needsConfirmation: true };
  }

  async function signOutSupabase() {
    const config = getSupabaseConfig();
    const session = state.sync.session;
    if (config && session?.accessToken) {
      try {
        await fetch(`${config.supabaseUrl}/auth/v1/logout`, {
          method: "POST",
          headers: {
            apikey: config.supabaseAnonKey,
            Authorization: `Bearer ${session.accessToken}`,
          },
        });
      } catch (_error) {
        // Local sign-out should still succeed while offline.
      }
    }
    clearAuthSession();
  }

  function translateAuthError(error) {
    const code = String(error?.code || "").toLowerCase();
    const message = String(error?.message || "").toLowerCase();
    if (error?.isNetworkError || message.includes("failed to fetch")) {
      return "无法连接 Supabase，请检查网络";
    }
    if (code === "invalid_credentials" || message.includes("invalid login credentials")) {
      return "邮箱或密码不正确";
    }
    if (code === "email_not_confirmed" || message.includes("email not confirmed")) {
      return "邮箱尚未验证，请先打开验证邮件";
    }
    if (
      code === "user_already_exists" ||
      message.includes("already registered") ||
      message.includes("already been registered")
    ) {
      return "这个邮箱已经注册，请直接登录";
    }
    if (
      code === "weak_password" ||
      message.includes("password should be at least") ||
      message.includes("password is too short")
    ) {
      return "密码至少需要 6 位";
    }
    if (
      code.includes("rate_limit") ||
      error?.status === 429 ||
      message.includes("rate limit")
    ) {
      return "操作太频繁，请稍后再试";
    }
    return error?.message || "登录失败，请稍后再试";
  }

  function formatRelativePast(timestamp) {
    if (!timestamp) return "";
    const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (seconds < 60) return "刚刚";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} 分钟前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    const days = Math.floor(hours / 24);
    if (days <= 7) return `${days} 天前`;
    const date = new Date(timestamp);
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }

  function cloudStatusInfo() {
    if (!state.sync.configured) {
      return { label: "尚未连接 Supabase", tone: "muted" };
    }
    if (!state.sync.session) {
      return {
        label: state.sync.error || "未登录",
        tone: state.sync.error ? "error" : "muted",
      };
    }
    if (state.sync.status === "syncing") {
      return { label: "正在同步…", tone: "busy" };
    }
    if (state.sync.status === "offline") {
      return { label: "当前离线，联网后自动同步", tone: "warning" };
    }
    if (state.sync.status === "error") {
      return { label: state.sync.error || "同步失败", tone: "error" };
    }
    if (state.sync.lastSyncedAt) {
      return {
        label: `已同步 · ${formatRelativePast(state.sync.lastSyncedAt)}`,
        tone: "synced",
      };
    }
    return { label: "已连接云端", tone: "synced" };
  }

  function renderCloudSyncPanel() {
    const status = cloudStatusInfo();
    const signedIn = Boolean(state.sync.session);
    const configured = state.sync.configured;

    return `
      <div class="cloud-sync-panel" id="cloudSyncPanel">
        <div class="cloud-sync-heading">
          <span class="modal-option-icon cloud-icon">${icon("cloud", 19)}</span>
          <span class="cloud-sync-copy">
            <strong>Supabase 云同步</strong>
            <span class="cloud-sync-status is-${status.tone}">
              ${escapeHTML(status.label)}
            </span>
          </span>
          ${
            signedIn
              ? `<span class="cloud-account-email">${escapeHTML(state.sync.user?.email || "")}</span>`
              : ""
          }
        </div>
        ${
          !configured
            ? ""
            : signedIn
              ? `
                <div class="cloud-sync-actions">
                  <button
                    type="button"
                    class="secondary-button"
                    data-sync-now
                    ${state.sync.status === "syncing" ? "disabled" : ""}
                  >
                    ${icon("refresh-cw", 17)}
                    <span>${state.sync.status === "syncing" ? "同步中…" : "立即同步"}</span>
                  </button>
                  <button type="button" class="secondary-button" data-sign-out>
                    ${icon("log-out", 17)}
                    <span>退出</span>
                  </button>
                </div>
              `
              : `
                <button type="button" class="secondary-button cloud-login-button" data-open-auth>
                  ${icon("log-in", 17)}
                  <span>登录 / 注册</span>
                </button>
              `
        }
      </div>
    `;
  }

  function refreshCloudSyncPanel() {
    if (state.modal !== "backup") return;
    const panel = document.getElementById("cloudSyncPanel");
    if (panel) panel.outerHTML = renderCloudSyncPanel();
  }

  function mergeTombstones(records) {
    const map = new Map();
    records.forEach((record) => {
      const normalized = normalizeTombstone(record);
      if (!normalized) return;
      const existing = map.get(normalized.id);
      if (!existing || normalized.deletedAt > existing.deletedAt) {
        map.set(normalized.id, normalized);
      }
    });
    return [...map.values()];
  }

  function addTombstones(ids, deletedAt = Date.now()) {
    state.tombstones = mergeTombstones([
      ...state.tombstones,
      ...[...ids].map((id) => ({ id, deletedAt })),
    ]);
  }

  function recordFromWord(word) {
    return {
      kind: "word",
      id: word.id,
      version: Math.max(0, finiteNumber(word.updatedAt, word.createdAt || 0)),
      word,
    };
  }

  function recordFromTombstone(tombstone) {
    return {
      kind: "deleted",
      id: tombstone.id,
      version: finiteNumber(tombstone.deletedAt, 0),
    };
  }

  function recordFromRemoteRow(row) {
    const id = oneLine(row?.id, 100);
    if (!id) return null;
    const deletedAt = finiteNumber(row.deleted_at, 0);
    if (deletedAt > 0) {
      return { kind: "deleted", id, version: deletedAt };
    }

    const createdAt = finiteNumber(row.created_at, Date.now());
    const word = normalizeWord({
      ...row,
      id,
      createdAt,
      updatedAt: finiteNumber(row.updated_at, createdAt),
    });
    if (!word) return null;
    return recordFromWord(word);
  }

  function recordToRemoteRow(record, userId) {
    if (record.kind === "deleted") {
      return {
        id: record.id,
        user_id: userId,
        term: "",
        reading: "",
        meaning: "",
        example: "",
        notes: "",
        part_of_speech: [],
        cards: {},
        created_at: 0,
        updated_at: record.version,
        deleted_at: record.version,
      };
    }

    return {
      id: record.id,
      user_id: userId,
      term: record.word.term,
      reading: record.word.reading,
      meaning: record.word.meaning,
      example: record.word.example,
      notes: record.word.notes,
      part_of_speech: record.word.partOfSpeech,
      cards: record.word.cards,
      created_at: record.word.createdAt,
      updated_at: record.word.updatedAt,
      deleted_at: null,
    };
  }

  function mergeLibraryWithRemote(localWords, localTombstones, remoteRows, userId) {
    const merged = new Map();
    localWords.forEach((word) => merged.set(word.id, recordFromWord(word)));
    localTombstones.forEach((tombstone) => {
      const record = recordFromTombstone(tombstone);
      if (record.version > (merged.get(record.id)?.version || 0)) {
        merged.set(record.id, record);
      }
    });

    let changed = false;
    remoteRows.forEach((row) => {
      const remoteRecord = recordFromRemoteRow(row);
      if (!remoteRecord) return;
      const localRecord = merged.get(remoteRecord.id);
      if (!localRecord || remoteRecord.version > localRecord.version) {
        merged.set(remoteRecord.id, remoteRecord);
        changed = true;
      }
    });

    const words = [];
    const tombstones = [];
    merged.forEach((record) => {
      if (record.kind === "deleted") {
        tombstones.push({ id: record.id, deletedAt: record.version });
      } else {
        words.push(record.word);
      }
    });
    words.sort((a, b) => b.createdAt - a.createdAt);

    return {
      words,
      tombstones: mergeTombstones(tombstones),
      changed,
      rows: [...merged.values()].map((record) => recordToRemoteRow(record, userId)),
    };
  }

  async function upsertCloudRows(rows) {
    const chunkSize = 300;
    for (let index = 0; index < rows.length; index += chunkSize) {
      await supabaseRequest("/rest/v1/words?on_conflict=id", {
        method: "POST",
        body: rows.slice(index, index + chunkSize),
        prefer: "resolution=merge-duplicates,return=minimal",
      });
    }
  }

  async function performCloudSync() {
    const session = state.sync.session;
    if (!getSupabaseConfig() || !session?.user?.id) {
      state.sync.status = state.sync.configured ? "signed-out" : "local";
      return false;
    }
    if (!navigator.onLine) {
      state.sync.status = "offline";
      refreshCloudSyncPanel();
      return false;
    }

    state.sync.status = "syncing";
    state.sync.error = "";
    refreshCloudSyncPanel();

    try {
      const remoteRows = await supabaseRequest(
        "/rest/v1/words?select=id,user_id,term,reading,part_of_speech,meaning,example,notes,cards,created_at,updated_at,deleted_at&order=updated_at.asc",
      );
      if (!Array.isArray(remoteRows)) throw new Error("云端数据格式异常");

      const merged = mergeLibraryWithRemote(
        state.words,
        state.tombstones,
        remoteRows,
        session.user.id,
      );
      state.words = merged.words;
      state.tombstones = merged.tombstones;
      await persistWords({ sync: false });
      await upsertCloudRows(merged.rows);

      state.sync.status = "synced";
      state.sync.lastSyncedAt = Date.now();
      state.sync.error = "";
      persistStoredSession();
      refreshCloudSyncPanel();

      if (merged.changed && !state.session && !state.modal && state.view !== "add") {
        render();
      }
      return true;
    } catch (error) {
      if (error?.status === 401) {
        clearAuthSession();
        state.sync.error = "登录已过期，请重新登录";
        state.sync.status = "signed-out";
      } else if (error?.isNetworkError || !navigator.onLine) {
        state.sync.status = "offline";
        state.sync.error = "";
      } else {
        state.sync.status = "error";
        state.sync.error = error?.message || "同步失败";
      }
      refreshCloudSyncPanel();
      throw error;
    }
  }

  async function cloudSyncNow() {
    if (!state.sync.session || !getSupabaseConfig()) return false;
    if (syncInFlight) {
      syncPending = true;
      return syncInFlight;
    }

    syncInFlight = (async () => {
      let result = false;
      do {
        syncPending = false;
        result = await performCloudSync();
      } while (syncPending && state.sync.session);
      return result;
    })();

    try {
      return await syncInFlight;
    } finally {
      syncInFlight = null;
      if (syncPending && state.sync.session) scheduleCloudSync(100);
    }
  }

  function scheduleCloudSync(delay = 450) {
    if (!state.sync.configured || !state.sync.session) return;
    window.clearTimeout(syncTimer);
    syncTimer = window.setTimeout(() => {
      cloudSyncNow().catch(() => {});
    }, delay);
  }

  function buildDueQueue(words, direction, now = Date.now()) {
    const directions = direction === "mixed" ? DIRECTIONS : [direction];
    const queues = directions.map((cardDirection) =>
      words
        .flatMap((word) => {
          const card = word.cards?.[cardDirection];
          if (!card || card.dueAt > now) return [];
          return [
            {
              wordId: word.id,
              direction: cardDirection,
              dueAt: card.dueAt,
              createdAt: word.createdAt,
            },
          ];
        })
        .sort((a, b) => a.dueAt - b.dueAt || a.createdAt - b.createdAt),
    );

    if (queues.length === 1) return queues[0];

    const result = [];
    let lastWordId = null;
    let lastDirection = null;

    while (queues[0].length || queues[1].length) {
      const candidates = queues
        .map((queue, index) => ({ queue, index }))
        .filter(({ queue }) => queue.length > 0);
      candidates.sort((a, b) => {
        const aItem = a.queue[0];
        const bItem = b.queue[0];
        const aScore =
          (aItem.wordId === lastWordId ? 2 : 0) + (aItem.direction === lastDirection ? 1 : 0);
        const bScore =
          (bItem.wordId === lastWordId ? 2 : 0) + (bItem.direction === lastDirection ? 1 : 0);
        return aScore - bScore || a.index - b.index;
      });

      const picked = candidates[0].queue.shift();
      result.push(picked);
      lastWordId = picked.wordId;
      lastDirection = picked.direction;
    }

    return result;
  }

  function shuffleItems(items) {
    const result = [...items];
    for (let index = result.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(Math.random() * (index + 1));
      [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
    }
    return result;
  }

  function buildPracticeQueue(words, direction) {
    const directions = direction === "mixed" ? DIRECTIONS : [direction];
    const items = words.flatMap((word) =>
      directions.flatMap((cardDirection) => {
        const card = word.cards?.[cardDirection];
        if (!card) return [];
        return [
          {
            wordId: word.id,
            direction: cardDirection,
            dueAt: card.dueAt,
            createdAt: word.createdAt,
          },
        ];
      }),
    );
    return shuffleItems(items);
  }

  function getNextDue(words, direction, now = Date.now()) {
    const directions = direction === "mixed" ? DIRECTIONS : [direction];
    const dueTimes = words.flatMap((word) =>
      directions
        .map((cardDirection) => word.cards?.[cardDirection]?.dueAt)
        .filter((dueAt) => Number.isFinite(dueAt) && dueAt > now),
    );
    return dueTimes.length ? Math.min(...dueTimes) : null;
  }

  function countReviewedToday(words, now = Date.now()) {
    const today = startOfToday(now);
    return words.reduce((total, word) => {
      return (
        total +
        DIRECTIONS.filter((direction) => {
          const reviewedAt = word.cards?.[direction]?.lastReviewedAt;
          return Number.isFinite(reviewedAt) && reviewedAt >= today;
        }).length
      );
    }, 0);
  }

  function isKnownWord(word) {
    return DIRECTIONS.every((direction) => {
      const card = word.cards?.[direction];
      return card && card.reps >= 3 && card.intervalDays >= 14;
    });
  }

  function wordStatus(word, now = Date.now()) {
    const cards = DIRECTIONS.map((direction) => word.cards?.[direction]).filter(Boolean);
    if (cards.length && cards.every((card) => card.reps === 0)) {
      return { key: "new", label: "新词" };
    }
    if (cards.some((card) => card.dueAt <= now)) {
      return { key: "due", label: "待复习" };
    }
    if (cards.length && cards.every((card) => card.reps >= 3 && card.intervalDays >= 14)) {
      return { key: "known", label: "熟悉" };
    }
    return { key: "learning", label: "学习中" };
  }

  function renderBrandBar(action = "") {
    return `
      <div class="topbar">
        <div class="brand-lockup">
          <span class="brand-mark" aria-hidden="true">C</span>
          <span class="brand-name">CC 的单词本</span>
        </div>
        ${action || `<span class="today-label">${escapeHTML(formatDateLabel())}</span>`}
      </div>
    `;
  }

  function renderBottomNav() {
    const items = [
      { view: "review", label: "复习", icon: "book-open" },
      { view: "add", label: "录入", icon: "plus" },
      { view: "library", label: "词库", icon: "library" },
    ];

    return `
      <nav class="bottom-nav" aria-label="主导航">
        ${items
          .map(
            (item) => `
              <button
                type="button"
                class="nav-item"
                data-nav="${item.view}"
                ${state.view === item.view ? 'aria-current="page"' : ""}
              >
                ${icon(item.icon, 22)}
                <span>${item.label}</span>
              </button>
            `,
          )
          .join("")}
      </nav>
    `;
  }

  function renderReviewPage() {
    const now = Date.now();
    const isPractice = state.reviewMode === "practice";
    const scheduledQueue = buildDueQueue(state.words, state.reviewDirection, now);
    const practiceQueue = isPractice
      ? buildPracticeQueue(state.words, state.reviewDirection)
      : [];
    const queue = isPractice ? practiceQueue : scheduledQueue;
    const queueWordCount = new Set(queue.map((item) => item.wordId)).size;
    const newCount = scheduledQueue.filter((item) => {
      const word = state.words.find((entry) => entry.id === item.wordId);
      return word?.cards?.[item.direction]?.reps === 0;
    }).length;
    const reviewedToday = countReviewedToday(state.words, now);
    const knownCount = state.words.filter(isKnownWord).length;
    const nextDue =
      !isPractice && queue.length === 0
        ? getNextDue(state.words, state.reviewDirection, now)
        : null;
    const heroLabel = isPractice ? "本轮词卡" : "今日待复习";
    const heroMeta = isPractice
      ? `${queueWordCount} 个单词 · ${queue.length} 张卡`
      : `${queueWordCount} 个单词 · ${newCount} 张新卡`;
    const heroButtonText = isPractice
      ? queue.length
        ? "开始背诵"
        : "词库为空"
      : queue.length
        ? "开始复习"
        : "今日已完成";

    const emptyState = `
      <section class="empty-state">
        <span class="empty-icon">${icon("book-open", 30)}</span>
        <h2>还没有单词</h2>
        <p>把背完后没记住的词录进来。</p>
        <button type="button" class="primary-button" data-nav="add">
          ${icon("plus", 19)}
          <span>录入单词</span>
        </button>
      </section>
    `;

    return `
      <div class="page">
        ${renderBrandBar()}
        <h1 class="page-title">复习</h1>

        ${
          state.words.length === 0
            ? emptyState
            : `
              <div class="review-controls">
                <div
                  class="segmented mode-segmented"
                  role="group"
                  aria-label="复习模式"
                >
                  <button
                    type="button"
                    class="segment"
                    data-review-mode="scheduled"
                    aria-pressed="${!isPractice}"
                  >按计划复习</button>
                  <button
                    type="button"
                    class="segment"
                    data-review-mode="practice"
                    aria-pressed="${isPractice}"
                  >反复背诵</button>
                </div>
                <div class="segmented" role="group" aria-label="复习方向">
                  ${[
                    ["mixed", "混合"],
                    ["jpToCn", "日 → 中"],
                    ["cnToJp", "中 → 日"],
                  ]
                    .map(
                      ([value, label]) => `
                        <button
                          type="button"
                          class="segment"
                          data-direction="${value}"
                          aria-pressed="${state.reviewDirection === value}"
                        >${label}</button>
                      `,
                    )
                    .join("")}
                </div>
              </div>

              <section
                class="review-hero"
                aria-label="${isPractice ? "反复背诵" : "今日复习"}"
              >
                <p class="due-label">${heroLabel}</p>
                <div class="due-row">
                  <p class="due-number">${queue.length}<span class="due-unit">张</span></p>
                  <p class="due-meta">${heroMeta}</p>
                </div>
                <button
                  type="button"
                  class="primary-button"
                  data-start-review
                  ${queue.length === 0 ? "disabled" : ""}
                >
                  ${icon(isPractice ? "rotate-ccw" : queue.length ? "book-open" : "check", 19)}
                  <span>${heroButtonText}</span>
                </button>
              </section>

              ${
                nextDue
                  ? `
                    <div class="next-due">
                      ${icon("calendar", 17)}
                      <span>下次复习：<strong>${escapeHTML(formatRelativeDue(nextDue, now))}</strong></span>
                    </div>
                  `
                  : ""
              }

              <section class="stats-grid" aria-label="学习统计">
                <div class="stat">
                  <span class="stat-value">${state.words.length}</span>
                  <span class="stat-label">词库单词</span>
                </div>
                <div class="stat">
                  <span class="stat-value">${reviewedToday}</span>
                  <span class="stat-label">今日已复习</span>
                </div>
                <div class="stat">
                  <span class="stat-value">${knownCount}</span>
                  <span class="stat-label">已经熟悉</span>
                </div>
              </section>

              ${renderRecentWords(now)}
            `
        }
      </div>
      ${renderBottomNav()}
    `;
  }

  function renderRecentWords(now) {
    const recent = [...state.words].sort((a, b) => b.createdAt - a.createdAt).slice(0, 3);
    if (!recent.length) return "";

    return `
      <h2 class="section-heading">最近录入</h2>
      <div class="recent-list">
        ${recent
          .map((word) => {
            const status = wordStatus(word, now);
            return `
              <button type="button" class="recent-row" data-edit="${escapeHTML(word.id)}">
                <span class="recent-word">
                  <span class="recent-term">${escapeHTML(word.term)}</span>
                  <span class="recent-meaning">${escapeHTML(word.meaning)}</span>
                </span>
                <span class="recent-status ${status.key === "due" || status.key === "new" ? "is-due" : ""}">
                  ${status.label}
                </span>
              </button>
            `;
          })
          .join("")}
      </div>
    `;
  }

  function renderAddPage() {
    const editingWord = state.editingId
      ? state.words.find((word) => word.id === state.editingId)
      : null;
    const isEditing = Boolean(editingWord);

    if (state.editingId && !editingWord) {
      state.editingId = null;
    }
    const selectedParts = normalizePartsOfSpeech(editingWord?.partOfSpeech);
    const posSummary = selectedParts.length
      ? selectedParts.join("、")
      : "请选择词性（可多选）";

    return `
      <div class="page">
        ${
          isEditing
            ? `
              <div class="topbar">
                <button
                  type="button"
                  class="icon-button"
                  data-nav="library"
                  aria-label="返回词库"
                  title="返回词库"
                >${icon("arrow-left", 21)}</button>
                <span class="today-label">${escapeHTML(formatDateLabel())}</span>
                <span class="session-spacer" aria-hidden="true"></span>
              </div>
            `
            : renderBrandBar()
        }

        <h1 class="page-title">${isEditing ? "编辑单词" : "录入单词"}</h1>

        <form id="wordForm" class="form-sheet" novalidate>
          <div class="form-field">
            <label class="field-label" for="termInput">
              <span>日语单词</span>
              <span class="required-mark" aria-hidden="true">*</span>
            </label>
            <input
              class="field-input"
              id="termInput"
              name="term"
              type="text"
              lang="ja"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              maxlength="120"
              placeholder="例：木漏れ日"
              value="${escapeHTML(editingWord?.term ?? "")}"
            />
          </div>

          <div class="form-field">
            <label class="field-label" for="readingInput">
              <span>读音（平假名）</span>
              <span class="required-mark" aria-hidden="true">*</span>
            </label>
            <input
              class="field-input"
              id="readingInput"
              name="reading"
              type="text"
              lang="ja"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              maxlength="160"
              placeholder="例：こもれび"
              value="${escapeHTML(editingWord?.reading ?? "")}"
            />
          </div>

          <div class="form-field">
            <span class="field-label" id="posLabel">词性</span>
            <div class="multi-select" data-pos-select>
              <button
                type="button"
                class="multi-select-trigger"
                data-pos-trigger
                aria-labelledby="posLabel"
                aria-haspopup="true"
                aria-expanded="false"
              >
                <span
                  class="pos-summary ${selectedParts.length ? "" : "is-placeholder"}"
                  data-pos-summary
                  title="${escapeHTML(selectedParts.join("、"))}"
                >${escapeHTML(posSummary)}</span>
                ${icon("chevron-down", 18)}
              </button>
              <div class="pos-menu" id="posMenu" data-pos-menu hidden>
                ${PARTS_OF_SPEECH.map((part) => {
                  const inputId = `pos-${PARTS_OF_SPEECH.indexOf(part)}`;
                  return `
                    <label class="pos-option" for="${inputId}">
                      <input
                        id="${inputId}"
                        type="checkbox"
                        name="partOfSpeech"
                        value="${part}"
                        data-pos-option
                        ${selectedParts.includes(part) ? "checked" : ""}
                      />
                      <span>${part}</span>
                    </label>
                  `;
                }).join("")}
              </div>
            </div>
          </div>

          <div class="form-field">
            <label class="field-label" for="meaningInput">
              <span>中文释义</span>
              <span class="required-mark" aria-hidden="true">*</span>
            </label>
            <textarea
              class="field-textarea"
              id="meaningInput"
              name="meaning"
              lang="zh-CN"
              rows="3"
              maxlength="800"
              placeholder="例：从树叶间透下来的阳光"
            >${escapeHTML(editingWord?.meaning ?? "")}</textarea>
          </div>

          <div class="form-field">
            <label class="field-label" for="exampleInput">
              <span>例句</span>
            </label>
            <textarea
              class="field-textarea"
              id="exampleInput"
              name="example"
              rows="3"
              maxlength="3000"
              placeholder="例：木々の間から漏れる日の光。"
            >${escapeHTML(editingWord?.example ?? "")}</textarea>
          </div>

          <div class="form-field">
            <label class="field-label" for="notesInput">
              <span>备注</span>
            </label>
            <textarea
              class="field-textarea notes"
              id="notesInput"
              name="notes"
              rows="5"
              maxlength="3000"
              placeholder="易混词、自己的记忆方法、补充说明……"
            >${escapeHTML(editingWord?.notes ?? "")}</textarea>
          </div>

          <p class="form-error" id="formError" role="alert" hidden></p>

          <div class="form-actions">
            <button type="submit" class="primary-button">
              ${icon("check", 19)}
              <span>${isEditing ? "保存修改" : "保存单词"}</span>
            </button>
            ${
              isEditing
                ? `
                  <button type="button" class="danger-button" data-open-delete>
                    ${icon("trash", 18)}
                    <span>删除单词</span>
                  </button>
                `
                : ""
            }
          </div>
        </form>
      </div>
      ${isEditing ? "" : renderBottomNav()}
    `;
  }

  function filteredWords() {
    const query = state.searchQuery.trim().toLowerCase();
    const sorted = [...state.words].sort((a, b) => b.createdAt - a.createdAt);
    if (!query) return sorted;

    return sorted.filter((word) =>
      [
        word.term,
        word.reading,
        word.partOfSpeech?.join(" "),
        word.meaning,
        word.example,
        word.notes,
      ].some((value) =>
        String(value ?? "")
          .toLowerCase()
          .includes(query),
      ),
    );
  }

  function buildLibraryResults() {
    if (state.words.length === 0) {
      return {
        count: "0 个单词",
        html: `<div class="inline-empty">词库还是空的</div>`,
      };
    }

    const words = filteredWords();
    const query = state.searchQuery.trim();
    const count = query ? `${words.length} / ${state.words.length} 个单词` : `${words.length} 个单词`;

    if (words.length === 0) {
      return {
        count,
        html: `<div class="inline-empty">没有找到“${escapeHTML(query)}”</div>`,
      };
    }

    const now = Date.now();
    return {
      count,
      html: `
        <div class="word-list">
          ${words
            .map((word) => {
              const status = wordStatus(word, now);
              return `
                <button type="button" class="word-row" data-edit="${escapeHTML(word.id)}">
                  <span class="word-main">
                    <span class="word-heading">
                      <span class="word-term">${escapeHTML(word.term)}</span>
                      ${
                        word.reading
                          ? `<span class="word-reading">${escapeHTML(word.reading)}</span>`
                          : ""
                      }
                    </span>
                    <span class="word-meaning">${escapeHTML(word.meaning)}</span>
                    ${
                      word.partOfSpeech?.length
                        ? `
                          <span class="word-tags">
                            ${word.partOfSpeech
                              .map((part) => `<span class="pos-chip">${escapeHTML(part)}</span>`)
                              .join("")}
                          </span>
                        `
                        : ""
                    }
                    ${
                      word.example
                        ? `
                          <span class="word-notes">
                            <span class="word-detail-label">例句</span>
                            ${escapeHTML(word.example)}
                          </span>
                        `
                        : ""
                    }
                    ${
                      word.notes
                        ? `
                          <span class="word-notes">
                            <span class="word-detail-label">备注</span>
                            ${escapeHTML(word.notes)}
                          </span>
                        `
                        : ""
                    }
                  </span>
                  <span class="word-side">
                    <span class="status-badge status-${status.key}">${status.label}</span>
                    ${icon("chevron-right", 17)}
                  </span>
                </button>
              `;
            })
            .join("")}
        </div>
      `,
    };
  }

  function renderLibraryPage() {
    const results = buildLibraryResults();
    const backupAction = `
      <button type="button" class="icon-text-button" data-open-backup>
        ${icon(state.sync.configured ? "cloud" : "database", 17)}
        <span>${state.sync.configured ? "同步" : "备份"}</span>
      </button>
    `;

    return `
      <div class="page">
        ${renderBrandBar(backupAction)}
        <h1 class="page-title">词库</h1>

        <div class="search-box">
          ${icon("search", 19)}
          <label class="sr-only" for="librarySearch">搜索单词</label>
          <input
            class="search-input"
            id="librarySearch"
            type="search"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            placeholder="搜索单词、读音、词性、释义或例句"
            value="${escapeHTML(state.searchQuery)}"
          />
        </div>

        <p class="library-count" id="libraryCount">${escapeHTML(results.count)}</p>
        <div id="libraryResults">${results.html}</div>
      </div>
      ${renderBottomNav()}
    `;
  }

  function renderSession() {
    if (state.session?.complete) return renderCompletion();

    const session = state.session;
    const item = session?.cards?.[session.index];
    const word = item ? state.words.find((entry) => entry.id === item.wordId) : null;
    if (!session || !item || !word) {
      state.session = null;
      return renderReviewPage();
    }

    const isJapanesePrompt = item.direction === "jpToCn";
    const prompt = isJapanesePrompt ? word.term : word.meaning;
    const placeholder = isJapanesePrompt ? "输入中文意思" : "输入日语单词";
    const progress = Math.round(((session.index + 1) / session.cards.length) * 100);

    let feedback = "";
    let answerRows = "";

    if (session.answered) {
      if (session.isCorrect === true) {
        feedback = `
          <div class="answer-feedback is-correct">
            ${icon("check", 18)}
            <span>输入一致</span>
          </div>
        `;
      } else if (session.isCorrect === false) {
        feedback = `
          <div class="answer-feedback is-different">
            ${icon("circle-alert", 18)}
            <span>与标准答案不一致</span>
          </div>
        `;
      } else {
        feedback = `
          <div class="answer-feedback is-reference">
            ${icon("circle-help", 18)}
            <span>参考答案</span>
          </div>
        `;
      }

      answerRows = `
        <dl class="answer-list">
          <div class="answer-row">
            <dt>你的输入</dt>
            <dd>${session.typed ? escapeHTML(session.typed) : "未填写"}</dd>
          </div>
          ${
            item.direction === "cnToJp"
              ? `
                <div class="answer-row">
                  <dt>标准答案</dt>
                  <dd class="term-answer">${escapeHTML(word.term)}</dd>
                </div>
              `
              : `
                <div class="answer-row">
                  <dt>参考答案</dt>
                  <dd>${escapeHTML(word.meaning)}</dd>
                </div>
              `
          }
          ${
            word.reading
              ? `
                <div class="answer-row">
                  <dt>读音</dt>
                  <dd>${escapeHTML(word.reading)}</dd>
                </div>
              `
              : ""
          }
          ${
            word.partOfSpeech?.length
              ? `
                <div class="answer-row">
                  <dt>词性</dt>
                  <dd>${escapeHTML(word.partOfSpeech.join("、"))}</dd>
                </div>
              `
              : ""
          }
          ${
            word.example
              ? `
                <div class="answer-row">
                  <dt>例句</dt>
                  <dd>${escapeHTML(word.example)}</dd>
                </div>
              `
              : ""
          }
          ${
            word.notes
              ? `
                <div class="answer-row">
                  <dt>备注</dt>
                  <dd>${escapeHTML(word.notes)}</dd>
                </div>
              `
              : ""
          }
        </dl>
      `;
    }

    return `
      <main class="session-screen">
        <header class="session-topbar">
          <button
            type="button"
            class="icon-button"
            data-session-close
            aria-label="结束复习"
            title="结束复习"
          >${icon("x", 22)}</button>
          <div class="session-title">
            <span class="session-direction">
              ${session.mode === "practice" ? "反复背诵 · " : ""}${directionLabel(item.direction)}
            </span>
            <span class="session-count">${session.index + 1} / ${session.cards.length}</span>
          </div>
          <span class="session-spacer" aria-hidden="true"></span>
        </header>

        <div class="progress-track" aria-hidden="true">
          <span class="progress-value" style="width: ${progress}%"></span>
        </div>

        <section class="review-stage">
          <article class="flashcard">
            <p class="prompt-label">${isJapanesePrompt ? "日语 → 中文" : "中文 → 日语"}</p>
            <div class="prompt-text ${isJapanesePrompt ? "" : "is-chinese"}">
              ${escapeHTML(prompt)}
            </div>

            ${
              session.answered
                ? `
                  ${feedback}
                  ${answerRows}
                `
                : `
                  <form id="answerForm" class="answer-form" novalidate>
                    <label class="sr-only" for="answerInput">输入答案</label>
                    <input
                      class="answer-input"
                      id="answerInput"
                      name="answer"
                      type="text"
                      lang="${isJapanesePrompt ? "zh-CN" : "ja"}"
                      autocomplete="off"
                      autocapitalize="off"
                      autocorrect="off"
                      spellcheck="false"
                      enterkeyhint="done"
                      placeholder="${placeholder}"
                    />
                    <button type="submit" class="primary-button">
                      ${icon("check", 19)}
                      <span>提交答案</span>
                    </button>
                  </form>
                `
            }
          </article>
        </section>

        ${
          session.answered
            ? `
              <footer class="rating-bar" aria-label="选择掌握程度">
                <button type="button" class="grade-button grade-again" data-grade="again">
                  ${icon("rotate-ccw", 17)}
                  <span>忘记了</span>
                </button>
                <button type="button" class="grade-button grade-hard" data-grade="hard">
                  ${icon("circle-help", 17)}
                  <span>模糊</span>
                </button>
                <button type="button" class="grade-button grade-good" data-grade="good">
                  ${icon("check", 17)}
                  <span>记住了</span>
                </button>
              </footer>
            `
            : ""
        }
      </main>
    `;
  }

  function renderCompletion() {
    const summary = state.session.summary;
    const total = summary.again + summary.hard + summary.good;
    const isPractice = state.session.mode === "practice";
    const wrongCount = state.session.wrongItems?.length || 0;

    return `
      <main class="session-screen completion-screen">
        <div class="completion-content">
          <span class="completion-mark">${icon("check", 34)}</span>
          <p class="completion-kicker">本轮完成</p>
          <h1 class="completion-title">${total} 张已${isPractice ? "背诵" : "复习"}</h1>
          <div class="completion-stats">
            <div class="stat">
              <span class="stat-value">${summary.again}</span>
              <span class="stat-label">忘记了</span>
            </div>
            <div class="stat">
              <span class="stat-value">${summary.hard}</span>
              <span class="stat-label">模糊</span>
            </div>
            <div class="stat">
              <span class="stat-value">${summary.good}</span>
              <span class="stat-label">记住了</span>
            </div>
          </div>
          ${
            isPractice
              ? `
                <div class="completion-actions">
                  ${
                    wrongCount
                      ? `
                        <button
                          type="button"
                          class="primary-button"
                          data-practice-wrong
                        >
                          ${icon("rotate-ccw", 18)}
                          <span>只重练 ${wrongCount} 张错词卡</span>
                        </button>
                      `
                      : ""
                  }
                  <button
                    type="button"
                    class="${wrongCount ? "secondary-button" : "primary-button"}"
                    data-practice-all
                  >
                    ${icon("refresh-cw", 18)}
                    <span>全部再来一轮</span>
                  </button>
                  <button type="button" class="text-button" data-session-close>
                    返回复习
                  </button>
                </div>
              `
              : `
                <button type="button" class="primary-button" data-session-close>
                  <span>返回复习</span>
                </button>
              `
          }
        </div>
      </main>
    `;
  }

  function renderModal() {
    if (!state.modal) return "";

    if (state.modal === "backup") {
      return `
        <div class="modal-backdrop" data-modal-backdrop>
          <section
            class="modal-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="modalTitle"
          >
            <header class="modal-header">
              <h2 class="modal-title" id="modalTitle">同步与备份</h2>
              <button
                type="button"
                class="icon-button"
                data-close-modal
                data-modal-focus
                aria-label="关闭"
                title="关闭"
              >${icon("x", 21)}</button>
            </header>
            ${renderCloudSyncPanel()}
            <p class="modal-copy modal-copy-tight">
              离线时继续使用本机数据；登录后会自动合并到 Supabase。
            </p>
            <div class="modal-options">
              <button type="button" class="modal-option" data-export>
                <span class="modal-option-icon">${icon("download", 19)}</span>
                <span class="modal-option-copy">
                  <span class="modal-option-title">导出备份</span>
                  <span class="modal-option-desc">保存为 JSON 文件</span>
                </span>
              </button>
              <button type="button" class="modal-option" data-trigger-import>
                <span class="modal-option-icon">${icon("upload", 19)}</span>
                <span class="modal-option-copy">
                  <span class="modal-option-title">导入备份</span>
                  <span class="modal-option-desc">恢复单词和复习进度</span>
                </span>
              </button>
              <button
                type="button"
                class="modal-option is-danger"
                data-open-clear
                ${state.words.length === 0 ? "disabled" : ""}
              >
                <span class="modal-option-icon">${icon("trash", 19)}</span>
                <span class="modal-option-copy">
                  <span class="modal-option-title">清空词库</span>
                  <span class="modal-option-desc">删除全部单词和学习记录</span>
                </span>
              </button>
            </div>
            <input
              class="sr-only"
              id="importFile"
              type="file"
              accept="application/json,.json"
              tabindex="-1"
            />
            <p class="modal-note">建议定期导出备份，换手机或清除浏览器数据前尤其重要。</p>
          </section>
        </div>
      `;
    }

    if (state.modal === "account") {
      const isSignUp = state.authMode === "signup";
      return `
        <div class="modal-backdrop" data-modal-backdrop>
          <section
            class="modal-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="modalTitle"
          >
            <header class="modal-header">
              <h2 class="modal-title" id="modalTitle">
                ${isSignUp ? "注册云端账号" : "登录云端"}
              </h2>
              <button
                type="button"
                class="icon-button"
                data-close-account
                aria-label="返回"
                title="返回"
              >${icon("x", 21)}</button>
            </header>
            <p class="modal-copy">
              ${
                isSignUp
                  ? "使用邮箱和密码创建账号，验证后即可在多台设备间同步。"
                  : "登录后会把本机单词与云端数据合并，冲突时保留较新的修改。"
              }
            </p>
            <form id="authForm" class="auth-form" novalidate>
              <div class="form-field">
                <label class="field-label" for="authEmail">邮箱</label>
                <input
                  class="field-input"
                  id="authEmail"
                  name="email"
                  type="email"
                  inputmode="email"
                  autocomplete="email"
                  autocapitalize="off"
                  spellcheck="false"
                  maxlength="300"
                  placeholder="name@example.com"
                  value="${escapeHTML(state.authEmail)}"
                  data-modal-focus
                />
              </div>
              <div class="form-field">
                <label class="field-label" for="authPassword">密码</label>
                <input
                  class="field-input"
                  id="authPassword"
                  name="password"
                  type="password"
                  autocomplete="${isSignUp ? "new-password" : "current-password"}"
                  minlength="6"
                  maxlength="200"
                  placeholder="${isSignUp ? "至少 6 位" : "输入密码"}"
                />
              </div>
              ${
                state.authError
                  ? `<p class="form-error" role="alert">${escapeHTML(state.authError)}</p>`
                  : ""
              }
              ${
                state.authNotice
                  ? `<p class="auth-notice" role="status">${escapeHTML(state.authNotice)}</p>`
                  : ""
              }
              <button
                type="submit"
                class="primary-button"
                ${state.authBusy ? "disabled" : ""}
              >
                ${state.authBusy ? "请稍候…" : isSignUp ? "注册并同步" : "登录并同步"}
              </button>
            </form>
            <button
              type="button"
              class="text-button auth-mode-switch"
              data-auth-mode="${isSignUp ? "signin" : "signup"}"
            >
              ${isSignUp ? "已有账号，返回登录" : "还没有账号，创建一个"}
            </button>
          </section>
        </div>
      `;
    }

    if (state.modal === "importConfirm") {
      const count = state.pendingImport?.length ?? 0;
      return `
        <div class="modal-backdrop" data-modal-backdrop>
          <section
            class="modal-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="modalTitle"
          >
            <header class="modal-header">
              <h2 class="modal-title" id="modalTitle">导入备份</h2>
            </header>
            <p class="modal-copy">
              找到 ${count} 个单词。导入后将替换当前词库里的 ${state.words.length} 个单词。
            </p>
            <div class="modal-footer">
              <button type="button" class="secondary-button" data-close-modal data-modal-focus>
                取消
              </button>
              <button type="button" class="primary-button" data-confirm-import>
                确认导入
              </button>
            </div>
          </section>
        </div>
      `;
    }

    if (state.modal === "clearConfirm") {
      return `
        <div class="modal-backdrop" data-modal-backdrop>
          <section
            class="modal-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="modalTitle"
          >
            <header class="modal-header">
              <h2 class="modal-title" id="modalTitle">清空词库</h2>
            </header>
            <p class="modal-copy">全部 ${state.words.length} 个单词和复习记录都会被删除，且无法撤销。</p>
            <div class="modal-footer">
              <button type="button" class="secondary-button" data-close-modal data-modal-focus>
                取消
              </button>
              <button type="button" class="danger-button" data-confirm-clear>
                确认清空
              </button>
            </div>
          </section>
        </div>
      `;
    }

    if (state.modal === "deleteConfirm") {
      const word = state.words.find((entry) => entry.id === state.pendingDeleteId);
      if (!word) return "";
      return `
        <div class="modal-backdrop" data-modal-backdrop>
          <section
            class="modal-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="modalTitle"
          >
            <header class="modal-header">
              <h2 class="modal-title" id="modalTitle">删除单词</h2>
            </header>
            <p class="modal-copy">
              「${escapeHTML(word.term)}」及其两个复习方向都会被删除，且无法撤销。
            </p>
            <div class="modal-footer">
              <button type="button" class="secondary-button" data-close-modal data-modal-focus>
                取消
              </button>
              <button type="button" class="danger-button" data-confirm-delete>
                确认删除
              </button>
            </div>
          </section>
        </div>
      `;
    }

    return "";
  }

  function renderTabView() {
    if (state.view === "add") return renderAddPage();
    if (state.view === "library") return renderLibraryPage();
    return renderReviewPage();
  }

  function render() {
    const app = document.getElementById("app");
    if (!app) return;

    if (state.isLoading) return;

    const content = state.session ? renderSession() : renderTabView();
    app.innerHTML = `<div class="app-frame">${content}${renderModal()}</div>`;
    document.body.classList.toggle("modal-open", Boolean(state.modal));
    afterRender();
  }

  function afterRender() {
    requestAnimationFrame(() => {
      if (state.modal) {
        const focusTarget = document.querySelector("[data-modal-focus]");
        if (focusTarget) focusTarget.focus({ preventScroll: true });
        return;
      }

      if (state.session && !state.session.complete && !state.session.answered) {
        const input = document.getElementById("answerInput");
        if (input) input.focus({ preventScroll: true });
      }
    });
  }

  function navigate(view) {
    clearToast();
    state.view = view;
    state.modal = null;
    state.pendingImport = null;
    state.pendingDeleteId = null;
    if (view !== "add") state.editingId = null;
    render();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function openEdit(wordId) {
    const word = state.words.find((entry) => entry.id === wordId);
    if (!word) return;
    clearToast();
    state.view = "add";
    state.editingId = word.id;
    state.session = null;
    state.modal = null;
    render();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function clearToast() {
    document.querySelectorAll(".toast").forEach((toast) => toast.remove());
  }

  function showToast(message) {
    clearToast();
    const toast = document.createElement("div");
    toast.className = "toast";
    toast.setAttribute("role", "status");
    toast.textContent = message;
    document.body.append(toast);

    window.setTimeout(() => {
      toast.classList.add("is-leaving");
      window.setTimeout(() => toast.remove(), 200);
    }, 2400);
  }

  function showFormError(form, message, fieldName) {
    const error = form.querySelector("#formError");
    if (error) {
      error.textContent = message;
      error.hidden = false;
    }

    form.querySelectorAll("[aria-invalid='true']").forEach((field) => {
      field.removeAttribute("aria-invalid");
    });

    if (fieldName) {
      const field = form.elements.namedItem(fieldName);
      if (field && typeof field.focus === "function") {
        field.setAttribute("aria-invalid", "true");
        field.focus();
      }
    }
  }

  function isHiraganaReading(value) {
    const compact = String(value ?? "").replace(/[\s\u3000]+/g, "");
    return compact.length > 0 && /^[ぁ-ゖゝゞー・]+$/u.test(compact);
  }

  function syncPosSelect(root) {
    const form = root?.id === "wordForm" ? root : root?.closest?.("#wordForm");
    if (!form) return;
    const selected = normalizePartsOfSpeech(
      [...form.querySelectorAll("[data-pos-option]:checked")].map((input) => input.value),
    );
    const summary = form.querySelector("[data-pos-summary]");
    if (!summary) return;
    summary.textContent = selected.length ? selected.join("、") : "请选择词性（可多选）";
    summary.classList.toggle("is-placeholder", selected.length === 0);
    summary.title = selected.join("、");
  }

  function closePosMenus(exceptSelect = null) {
    document.querySelectorAll("[data-pos-select]").forEach((select) => {
      if (select === exceptSelect) return;
      const menu = select.querySelector("[data-pos-menu]");
      const trigger = select.querySelector("[data-pos-trigger]");
      if (menu) menu.hidden = true;
      if (trigger) trigger.setAttribute("aria-expanded", "false");
    });
  }

  async function handleWordSubmit(form) {
    const data = new FormData(form);
    const term = oneLine(data.get("term"), 120);
    const reading = oneLine(data.get("reading"), 160);
    const partOfSpeech = normalizePartsOfSpeech(data.getAll("partOfSpeech"));
    const meaning = multiLine(data.get("meaning"), 800);
    const example = multiLine(data.get("example"), 3000);
    const notes = multiLine(data.get("notes"), 3000);

    if (!term) {
      showFormError(form, "请填写日语单词。", "term");
      return;
    }
    if (!reading) {
      showFormError(form, "请填写平假名读音。", "reading");
      return;
    }
    if (!isHiraganaReading(reading)) {
      showFormError(form, "读音请填写平假名，例如：こもれび。", "reading");
      return;
    }
    if (!meaning) {
      showFormError(form, "请填写中文释义。", "meaning");
      return;
    }

    const now = Date.now();
    const existing = state.editingId
      ? state.words.find((word) => word.id === state.editingId)
      : null;

    if (existing) {
      existing.term = term;
      existing.reading = reading;
      existing.partOfSpeech = partOfSpeech;
      existing.meaning = meaning;
      existing.example = example;
      existing.notes = notes;
      existing.updatedAt = now;
    } else {
      state.words.unshift({
        id: uid(),
        term,
        reading,
        partOfSpeech,
        meaning,
        example,
        notes,
        createdAt: now,
        updatedAt: now,
        cards: {
          jpToCn: createCard(now),
          cnToJp: createCard(now),
        },
      });
    }

    const saved = await persistWords();
    const message = saved ? "已保存" : "已保存，但浏览器存储失败";

    if (existing) {
      state.editingId = null;
      state.view = "library";
      render();
      showToast(saved ? "单词已更新" : message);
      return;
    }

    form.reset();
    syncPosSelect(form);
    closePosMenus();
    const error = form.querySelector("#formError");
    if (error) error.hidden = true;
    showToast(message);
    const termInput = document.getElementById("termInput");
    if (termInput) termInput.focus();
  }

  function startSessionWithCards(cards, mode) {
    if (!cards.length) return;

    clearToast();
    state.session = {
      mode,
      cards: [...cards],
      baseCards: mode === "practice" ? [...cards] : null,
      wrongItems: [],
      index: 0,
      answered: false,
      typed: "",
      isCorrect: null,
      locked: false,
      summary: { again: 0, hard: 0, good: 0 },
    };
    state.modal = null;
    render();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function startReview() {
    const cards =
      state.reviewMode === "practice"
        ? buildPracticeQueue(state.words, state.reviewDirection)
        : buildDueQueue(state.words, state.reviewDirection);
    startSessionWithCards(cards, state.reviewMode);
  }

  function startPracticeRound(onlyWrong = false) {
    const session = state.session;
    if (!session?.complete || session.mode !== "practice") return;
    const source = onlyWrong ? session.wrongItems : session.baseCards;
    if (!source?.length) return;
    startSessionWithCards(shuffleItems(source), "practice");
  }

  function closeSession() {
    clearToast();
    state.session = null;
    state.modal = null;
    state.view = "review";
    render();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function normalizeJapaneseAnswer(value) {
    return String(value ?? "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\s\u3000]+/g, "")
      .replace(/[。．.、，,！!？?…]/g, "");
  }

  function submitAnswer() {
    const session = state.session;
    if (!session || session.complete || session.answered) return;

    const input = document.getElementById("answerInput");
    const typed = input ? input.value.trim() : "";
    const item = session.cards[session.index];
    const word = state.words.find((entry) => entry.id === item?.wordId);
    if (!item || !word) return;

    session.typed = typed;
    session.answered = true;
    session.isCorrect =
      item.direction === "cnToJp"
        ? normalizeJapaneseAnswer(typed) === normalizeJapaneseAnswer(word.term)
        : null;
    render();
  }

  function scheduleCard(card, rating, now) {
    const next = {
      ...card,
      reps: Math.max(0, card.reps || 0) + 1,
      lastReviewedAt: now,
    };

    if (rating === "again") {
      next.lapses = Math.max(0, card.lapses || 0) + 1;
      next.intervalDays = 0;
      next.ease = Math.max(1.3, (card.ease || 2.35) - 0.2);
      next.dueAt = now + 10 * MINUTE_MS;
      return next;
    }

    if (rating === "hard") {
      const currentInterval = Math.max(0.5, card.intervalDays || 0);
      next.intervalDays =
        (card.reps || 0) === 0
          ? 0.5
          : clamp(currentInterval * 1.2, 0.5, 365);
      next.ease = Math.max(1.3, (card.ease || 2.35) - 0.15);
      next.dueAt = now + Math.round(next.intervalDays * DAY_MS);
      return next;
    }

    const currentInterval = Math.max(0, card.intervalDays || 0);
    next.ease = Math.min(3.2, (card.ease || 2.35) + 0.05);
    next.intervalDays =
      (card.reps || 0) === 0 || currentInterval <= 0
        ? 1
        : clamp(Math.round(currentInterval * (card.ease || 2.35)), 1, 365);
    next.dueAt = now + Math.round(next.intervalDays * DAY_MS);
    return next;
  }

  async function gradeCurrent(rating) {
    const session = state.session;
    if (
      !session ||
      session.complete ||
      !session.answered ||
      session.locked ||
      !["again", "hard", "good"].includes(rating)
    ) {
      return;
    }

    session.locked = true;
    const item = session.cards[session.index];
    const word = state.words.find((entry) => entry.id === item?.wordId);
    if (!item || !word) {
      closeSession();
      return;
    }

    session.summary[rating] += 1;
    if (session.mode === "practice") {
      if (rating !== "good") {
        const key = `${item.wordId}:${item.direction}`;
        const alreadyAdded = session.wrongItems.some(
          (wrongItem) => `${wrongItem.wordId}:${wrongItem.direction}` === key,
        );
        if (!alreadyAdded) session.wrongItems.push(item);
      }
    } else {
      const now = Date.now();
      word.cards[item.direction] = scheduleCard(word.cards[item.direction], rating, now);
      word.updatedAt = now;
      const saved = await persistWords();
      if (!saved) showToast("复习结果写入失败");
    }

    if (session.index + 1 >= session.cards.length) {
      state.session = {
        complete: true,
        mode: session.mode,
        summary: session.summary,
        wrongItems: session.wrongItems,
        baseCards: session.baseCards,
      };
    } else {
      session.index += 1;
      session.answered = false;
      session.typed = "";
      session.isCorrect = null;
      session.locked = false;
    }
    render();
  }

  function updateLibraryResults() {
    const input = document.getElementById("librarySearch");
    if (!input) return;
    state.searchQuery = input.value;
    const results = buildLibraryResults();
    const resultsElement = document.getElementById("libraryResults");
    const countElement = document.getElementById("libraryCount");
    if (resultsElement) resultsElement.innerHTML = results.html;
    if (countElement) countElement.textContent = results.count;
  }

  function exportBackup() {
    const payload = {
      app: "kotoba",
      version: 3,
      exportedAt: new Date().toISOString(),
      words: state.words,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `kotoba-backup-${formatFileDate()}.json`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1200);
    showToast("备份文件已生成");
  }

  async function handleImportFile(file) {
    if (!file) return;

    try {
      const text = await file.text();
      const payload = JSON.parse(text);
      const candidateWords = Array.isArray(payload) ? payload : payload.words;
      if (!Array.isArray(candidateWords)) throw new Error("missing words");

      const words = candidateWords.map(normalizeWord).filter((word) => word && word.meaning);
      if (!words.length) throw new Error("no valid words");

      state.pendingImport = words;
      state.modal = "importConfirm";
      clearToast();
      render();
    } catch (_error) {
      state.modal = "backup";
      showToast("无法读取这个备份文件");
    }
  }

  async function confirmImport() {
    if (!state.pendingImport?.length) return;
    const count = state.pendingImport.length;
    const now = Date.now();
    const incomingIds = new Set(state.pendingImport.map((word) => word.id));
    const removedIds = state.words
      .map((word) => word.id)
      .filter((id) => !incomingIds.has(id));
    addTombstones(removedIds, now);
    state.tombstones = state.tombstones.filter((tombstone) => !incomingIds.has(tombstone.id));
    state.words = state.pendingImport.map((word) => ({
      ...word,
      updatedAt: Math.max(word.updatedAt || 0, now),
    }));
    state.pendingImport = null;
    state.modal = null;
    state.session = null;
    state.editingId = null;
    state.searchQuery = "";
    state.view = "library";
    const saved = await persistWords();
    render();
    showToast(saved ? `已导入 ${count} 个单词` : "已导入，但浏览器存储失败");
  }

  async function confirmClear() {
    addTombstones(
      state.words.map((word) => word.id),
      Date.now(),
    );
    state.words = [];
    state.pendingImport = null;
    state.pendingDeleteId = null;
    state.editingId = null;
    state.session = null;
    state.modal = null;
    state.searchQuery = "";
    state.view = "review";
    const saved = await persistWords();
    render();
    showToast(saved ? "词库已清空" : "已清空，但浏览器存储失败");
  }

  async function confirmDelete() {
    if (!state.pendingDeleteId) return;
    const deletedId = state.pendingDeleteId;
    addTombstones([deletedId], Date.now());
    state.words = state.words.filter((word) => word.id !== deletedId);
    state.pendingDeleteId = null;
    state.editingId = null;
    state.modal = null;
    state.view = "library";
    const saved = await persistWords();
    render();
    showToast(saved ? "单词已删除" : "已删除，但浏览器存储失败");
  }

  function openAccountModal(mode = "signin") {
    clearToast();
    state.modal = "account";
    state.authMode = mode;
    state.authError = "";
    state.authNotice = "";
    state.authBusy = false;
    render();
  }

  function closeAccountModal() {
    if (state.authBusy) return;
    state.modal = "backup";
    state.authBusy = false;
    state.authError = "";
    state.authNotice = "";
    render();
  }

  async function handleAuthSubmit(form) {
    const data = new FormData(form);
    const email = oneLine(data.get("email"), 300).toLowerCase();
    const password = String(data.get("password") || "");
    state.authEmail = email;
    state.authError = "";
    state.authNotice = "";

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      state.authError = "请输入有效的邮箱地址";
      render();
      return;
    }
    if (password.length < 6) {
      state.authError = "密码至少需要 6 位";
      render();
      return;
    }

    const mode = state.authMode;
    state.authBusy = true;
    render();

    try {
      if (mode === "signup") {
        const result = await signUpWithPassword(email, password);
        if (result.needsConfirmation) {
          state.authBusy = false;
          state.authMode = "signin";
          state.authNotice = "验证邮件已发送，完成邮箱验证后返回这里登录。";
          render();
          return;
        }
      } else {
        await signInWithPassword(email, password);
      }
    } catch (error) {
      state.authBusy = false;
      state.authError = translateAuthError(error);
      render();
      return;
    }

    state.authBusy = false;
    state.authError = "";
    state.authNotice = "";
    state.modal = "backup";
    state.sync.status = "syncing";
    render();
    showToast(mode === "signup" ? "账号已创建，正在同步" : "登录成功，正在同步");

    try {
      await cloudSyncNow();
      showToast("云同步完成");
    } catch (error) {
      showToast(state.sync.error || error?.message || "云端同步失败");
    }
  }

  async function handleManualSync() {
    if (!state.sync.session || state.sync.status === "syncing") return;
    try {
      const synced = await cloudSyncNow();
      showToast(synced ? "云同步完成" : state.sync.status === "offline" ? "当前离线" : "暂未同步");
    } catch (error) {
      showToast(state.sync.error || error?.message || "云同步失败");
    }
  }

  async function handleSignOut() {
    await signOutSupabase();
    if (state.modal === "backup") render();
    showToast("已退出登录，本地单词仍然保留");
  }

  function closeModal() {
    clearToast();
    state.modal = null;
    state.pendingImport = null;
    state.pendingDeleteId = null;
    state.authBusy = false;
    state.authError = "";
    state.authNotice = "";
    render();
  }

  function handleClick(event) {
    const backdrop = event.target.closest?.("[data-modal-backdrop]");
    if (backdrop && event.target === backdrop) {
      if (state.modal === "account") closeAccountModal();
      else closeModal();
      return;
    }

    if (!event.target.closest?.("[data-pos-select]")) {
      closePosMenus();
    }

    const element = event.target.closest?.(
      "[data-nav], [data-review-mode], [data-direction], [data-start-review], [data-edit], [data-session-close], [data-grade], [data-open-backup], [data-close-modal], [data-export], [data-trigger-import], [data-open-clear], [data-confirm-clear], [data-open-delete], [data-confirm-delete], [data-confirm-import], [data-open-auth], [data-close-account], [data-auth-mode], [data-sync-now], [data-sign-out], [data-pos-trigger], [data-practice-wrong], [data-practice-all]",
    );
    if (!element) return;

    if (element.hasAttribute("data-nav")) {
      navigate(element.dataset.nav);
      return;
    }
    if (element.hasAttribute("data-review-mode")) {
      state.reviewMode = element.dataset.reviewMode;
      render();
      return;
    }
    if (element.hasAttribute("data-direction")) {
      state.reviewDirection = element.dataset.direction;
      render();
      return;
    }
    if (element.hasAttribute("data-start-review")) {
      startReview();
      return;
    }
    if (element.hasAttribute("data-edit")) {
      openEdit(element.dataset.edit);
      return;
    }
    if (element.hasAttribute("data-session-close")) {
      closeSession();
      return;
    }
    if (element.hasAttribute("data-practice-wrong")) {
      startPracticeRound(true);
      return;
    }
    if (element.hasAttribute("data-practice-all")) {
      startPracticeRound(false);
      return;
    }
    if (element.hasAttribute("data-grade")) {
      gradeCurrent(element.dataset.grade);
      return;
    }
    if (element.hasAttribute("data-pos-trigger")) {
      const select = element.closest("[data-pos-select]");
      const menu = select?.querySelector("[data-pos-menu]");
      if (!select || !menu) return;
      if (menu.hidden) {
        closePosMenus(select);
        menu.hidden = false;
        element.setAttribute("aria-expanded", "true");
      } else {
        menu.hidden = true;
        element.setAttribute("aria-expanded", "false");
      }
      return;
    }
    if (element.hasAttribute("data-open-backup")) {
      clearToast();
      state.modal = "backup";
      render();
      return;
    }
    if (element.hasAttribute("data-open-auth")) {
      openAccountModal("signin");
      return;
    }
    if (element.hasAttribute("data-close-account")) {
      closeAccountModal();
      return;
    }
    if (element.hasAttribute("data-auth-mode")) {
      state.authMode = element.dataset.authMode;
      state.authError = "";
      state.authNotice = "";
      render();
      return;
    }
    if (element.hasAttribute("data-sync-now")) {
      handleManualSync();
      return;
    }
    if (element.hasAttribute("data-sign-out")) {
      handleSignOut();
      return;
    }
    if (element.hasAttribute("data-close-modal")) {
      closeModal();
      return;
    }
    if (element.hasAttribute("data-export")) {
      exportBackup();
      return;
    }
    if (element.hasAttribute("data-trigger-import")) {
      document.getElementById("importFile")?.click();
      return;
    }
    if (element.hasAttribute("data-open-clear")) {
      state.modal = "clearConfirm";
      render();
      return;
    }
    if (element.hasAttribute("data-confirm-clear")) {
      confirmClear();
      return;
    }
    if (element.hasAttribute("data-open-delete")) {
      state.pendingDeleteId = state.editingId;
      state.modal = "deleteConfirm";
      render();
      return;
    }
    if (element.hasAttribute("data-confirm-delete")) {
      confirmDelete();
      return;
    }
    if (element.hasAttribute("data-confirm-import")) {
      confirmImport();
    }
  }

  function handleSubmit(event) {
    if (event.target.id === "wordForm") {
      event.preventDefault();
      handleWordSubmit(event.target);
      return;
    }

    if (event.target.id === "answerForm") {
      event.preventDefault();
      submitAnswer();
      return;
    }

    if (event.target.id === "authForm") {
      event.preventDefault();
      handleAuthSubmit(event.target);
    }
  }

  function handleInput(event) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;

    if (target.id === "librarySearch") {
      updateLibraryResults();
      return;
    }

    if (target.closest?.("#wordForm")) {
      if (target.hasAttribute("aria-invalid")) target.removeAttribute("aria-invalid");
      const form = target.closest("#wordForm");
      if (form && !form.querySelector("[aria-invalid='true']")) {
        const error = form.querySelector("#formError");
        if (error) error.hidden = true;
      }
    }
  }

  function handleChange(event) {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.matches("[data-pos-option]")) {
      syncPosSelect(target.closest("#wordForm"));
      return;
    }
    if (
      target instanceof HTMLInputElement &&
      target.id === "importFile" &&
      target.files?.[0]
    ) {
      const file = target.files[0];
      target.value = "";
      handleImportFile(file);
    }
  }

  function handleKeydown(event) {
    if (event.key === "Escape") {
      if (document.querySelector("[data-pos-menu]:not([hidden])")) {
        closePosMenus();
        return;
      }
      if (state.modal) {
        if (state.modal === "account") closeAccountModal();
        else closeModal();
        return;
      }
      if (state.session) {
        closeSession();
        return;
      }
      if (state.view === "add" && state.editingId) {
        navigate("library");
      }
      return;
    }

    if (
      state.session &&
      !state.session.complete &&
      state.session.answered &&
      !state.session.locked &&
      ["1", "2", "3"].includes(event.key)
    ) {
      const activeTag = document.activeElement?.tagName;
      if (activeTag === "INPUT" || activeTag === "TEXTAREA") return;
      const rating = { "1": "again", "2": "hard", "3": "good" }[event.key];
      gradeCurrent(rating);
    }
  }

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    const isLocal =
      location.hostname === "localhost" ||
      location.hostname === "127.0.0.1" ||
      location.hostname === "[::1]";
    if (location.protocol !== "https:" && !isLocal) return;

    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }

  async function initialize() {
    registerServiceWorker();
    const config = getSupabaseConfig();
    state.sync.configured = Boolean(config);
    const storedSession = config ? loadStoredSession() : null;
    if (storedSession) {
      state.sync.session = storedSession;
      state.sync.user = storedSession.user;
      state.sync.lastSyncedAt = storedSession.lastSyncedAt;
      state.sync.status = navigator.onLine ? "syncing" : "offline";
    } else {
      state.sync.status = config ? "signed-out" : "local";
    }

    const library = await loadLibrary();
    state.words = library.words;
    state.tombstones = library.tombstones;
    state.isLoading = false;
    render();

    if (storedSession) {
      cloudSyncNow().catch(() => {});
    }
  }

  document.addEventListener("click", handleClick);
  document.addEventListener("submit", handleSubmit);
  document.addEventListener("input", handleInput);
  document.addEventListener("change", handleChange);
  document.addEventListener("keydown", handleKeydown);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !state.session && !state.modal && state.view === "review") {
      render();
    }
    if (!document.hidden && state.sync.session) {
      scheduleCloudSync(120);
    }
  });
  window.addEventListener("offline", () => {
    if (state.sync.session) {
      state.sync.status = "offline";
      refreshCloudSyncPanel();
    }
  });
  window.addEventListener("online", () => {
    if (state.sync.session) scheduleCloudSync(120);
  });

  initialize().catch(() => {
    state.words = [];
    state.tombstones = [];
    state.isLoading = false;
    render();
    showToast("读取词库失败，已打开空词库");
  });
})();
