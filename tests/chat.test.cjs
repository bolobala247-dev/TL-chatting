const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { compileFunction } = require("node:vm");
const ts = require("typescript");

// Run the actual TypeScript stores with Zustand, replacing only their native
// and network dependencies. No device, backend credentials or writes to disk.
const compiled = new Map();
function load(file, mocks = {}) {
  if (!compiled.has(file)) {
    const filename = `src/${file}${file.endsWith(".tsx") ? "" : ".ts"}`;
    const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
      fileName: filename,
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    compiled.set(file, compileFunction(outputText, ["exports", "require"], { filename }));
  }
  const exports = {};
  compiled.get(file)(exports, (id) => mocks[id] ?? require(id));
  return exports;
}

const constants = load("lib/constants");
const { mergeMessageWindow } = load("db/repositories/merge");
const row = (id, day = 1) => ({
  id, room_id: "room", created_at: new Date(2026, 0, day).toISOString(),
});
const room = (id) => ({ room_id: id, unread_count: 1, bookmarked_at: null });

function stores() {
  const pages = [];
  const cacheService = {
    getRooms: async () => [],
    getRoomMessages: async () => [],
    saveRooms() {}, saveMessages() {}, deleteMessage() {},
    saveMessagePage: (_room, rows) => pages.push(rows),
  };
  const messageService = {};
  const roomService = {};
  const mocks = {
    "expo-image": {},
    "@/src/lib/constants": constants,
    "@/src/services/cacheService": { cacheService },
    "@/src/services/messageService": { messageService },
    "@/src/services/roomService": { roomService },
  };
  const { useChatStore } = load("stores/chatStore", mocks);
  const { useRoomStore } = load("stores/roomStore", mocks);
  return { chat: useChatStore.getState, list: useRoomStore.getState,
    pages, cacheService, messageService, roomService };
}

test("page refresh preserves a live insert, optimistic send and concurrent delete", async () => {
  const { chat, pages, messageService } = stores();
  const fetch = Promise.withResolvers();
  messageService.getMessages = () => fetch.promise;
  const pending = chat().fetchMessages("room");
  chat().addMessage(row("live", 2));
  chat().addOptimisticMessage(row("temp-local", 3));
  chat().removeMessage("deleted", "room");
  fetch.resolve([row("deleted"), row("existing")]);
  await pending;
  assert.deepEqual(chat().messages.room.map(m => m.id), ["temp-local", "live", "existing"]);
  assert.deepEqual(pages[0].map(m => m.id), ["live", "existing"]);
  chat().addMessage(row("real", 3));
  chat().replaceOptimisticMessage("temp-local", row("real", 3));
  assert.deepEqual(chat().messages.room.map(m => m.id), ["real", "live", "existing"]);
});

test("ACK before a slow empty snapshot stays visible and cached", async () => {
  const { chat, pages, messageService } = stores();
  chat().addOptimisticMessage(row("temp-1"));
  messageService.getMessages = async () => [];
  const pending = chat().fetchMessages("room");
  chat().replaceOptimisticMessage("temp-1", row("real"));
  await pending;
  assert.deepEqual(chat().messages.room, [row("real")]);
  assert.deepEqual(pages, [[row("real")]]);
});

test("old page and hydration cannot restore a previous account after reset", async () => {
  const { chat, pages, messageService, cacheService } = stores();
  const cached = Promise.withResolvers();
  cacheService.getRoomMessages = () => cached.promise;
  messageService.getMessages = async () => [row("old")];
  const pending = chat().fetchMessages("room");
  chat().reset();
  cached.resolve([row("stale")]);
  await pending;
  assert.deepEqual(chat().messages, {});
  assert.deepEqual(pages, []);
});

test("late cache does not resurrect a room after a successful empty refresh", async () => {
  const { list, cacheService, roomService } = stores();
  const cached = Promise.withResolvers();
  cacheService.getRooms = () => cached.promise;
  roomService.getUserRooms = async () => [];
  await list().fetchRooms("me");
  cached.resolve([room("gone")]);
  await cached.promise;
  assert.deepEqual(list().rooms, []);
});

test("only the newest room refresh can replace the list", async () => {
  const { list, roomService } = stores();
  const first = Promise.withResolvers();
  roomService.getUserRooms = () => first.promise;
  const pending = list().fetchRooms("me");
  roomService.getUserRooms = async () => [room("new")];
  await list().fetchRooms("me");
  first.resolve([room("old")]);
  await pending;
  assert.deepEqual(list().rooms, [room("new")]);
});

test("late sender lookup and old read watermark do not regress the preview or badge", () => {
  const { list } = stores();
  list().applyRoomsDelta([room("room")]);
  list().updateRoomLastMessage("room", "new", "A", row("new", 2).created_at, "text");
  list().updateRoomLastMessage("room", "old", "B", row("old").created_at, "text");
  list().clearUnread("room", row("old").created_at);
  assert.equal(list().rooms[0].last_message_content, "new");
  assert.equal(list().rooms[0].unread_count, 1);
  list().clearUnread("room", row("new", 2).created_at);
  assert.equal(list().rooms[0].unread_count, 0);
});

test("failed pin rolls back just the pin, not concurrent messages", async (t) => {
  t.mock.method(console, "error", () => {});
  const { list, roomService } = stores();
  list().applyRoomsDelta([room("room")]);
  roomService.setRoomBookmark = async () => { throw new Error("offline"); };
  const pending = list().toggleBookmark("room", "me");
  list().incrementUnread("room");
  await pending;
  assert.deepEqual(list().rooms, [{ ...room("room"), unread_count: 2 }]);
});

test("reaction and vote removals replace local embeds, raw events preserve them", () => {
  const local = { ...row("id"), message_reactions: [{ emoji: "👍" }], poll_votes: [{ option_index: 1 }] };
  const remote = { ...row("id"), message_reactions: [], poll_votes: [] };
  assert.deepEqual(mergeMessageWindow([local], [remote], 20), [remote]);
  assert.deepEqual(mergeMessageWindow([local], [row("id")], 20), [local]);
});

test("drafts and queued failures stay separate across accounts, including after reload", () => {
  const storage = new Map();
  const mocks = { "@react-native-async-storage/async-storage": { __esModule: true, default: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  } } };
  const { useDraftStore, draftKey } = load("stores/draftStore", mocks);
  const me = draftKey("me", "room");
  const other = draftKey("other", "room");
  const drafts = useDraftStore.getState();
  drafts.setDraft("room", "legacy");
  drafts.setDraft(me, "typing");
  drafts.rememberFailed(me, "first");
  drafts.rememberFailed(me, "second");
  const reloaded = load("stores/draftStore", mocks).useDraftStore.getState;
  assert.equal(reloaded().drafts[other], undefined);
  assert.equal(reloaded().takeFailed(other), undefined);
  assert.equal(reloaded().takeFailed(me), "first");
  assert.equal(reloaded().takeFailed(me), "second");
  assert.equal(reloaded().takeFailed(me), undefined);
  assert.equal(reloaded().drafts[me].text, "typing");
});

test("an isolated realtime write cannot move the cursor past an offline gap", async () => {
  const cursors = [];
  const write = Promise.withResolvers();
  const repositories = {
    messages: { upsertMany: () => write.promise },
    syncState: { set: async (_, patch) => cursors.push(patch.last_synced_at) },
  };
  const { cacheService } = load("services/cacheService", {
    "@/src/services/databaseService": { databaseService: { repositories } },
    "@/src/services/searchIndexer": { searchIndexer: { apply() {} } },
    "@/src/db/repositories/merge": { mergeMessageWindow },
    "@/src/lib/diagnostics": {},
  });
  cacheService.saveMessages([{ ...row("live"), updated_at: "2026-01-05" }]);
  cacheService.saveMessages([{ ...row("gap"), updated_at: "2026-01-04" }], { completeDelta: true });
  assert.deepEqual(cursors, []);
  write.resolve();
  await write.promise;
  assert.deepEqual(cursors, ["2026-01-04"]);
});

test("one auth subscription restores the session without blocking on the profile and ignores stale results", async () => {
  let notify;
  let unsubscribed = 0;
  let wipes = 0;
  let resets = 0;
  const pending = Promise.withResolvers();
  const query = { select: () => query, eq: () => query, single: () => pending.promise };
  const supabase = {
    from: () => query,
    auth: {
      onAuthStateChange: (callback) => {
        notify = callback;
        return { data: { subscription: { unsubscribe() { unsubscribed++; } } } };
      },
    },
  };
  const store = { getState: () => ({ reset() { resets++; } }) };
  const anchors = anchorStore();
  const { useJumpStore } = load("stores/jumpStore", { "@/src/lib/constants": constants });
  const stats = openStats();
  let cancelled = 0, presenceResets = 0;
  const { useAuthStore } = load("stores/authStore", {
    "@/src/services/prefetchService": { prefetchService: { cancelAll() { cancelled++; } } },
    "@/src/services/presenceService": { presenceService: { reset() { presenceResets++; } } },
    "@/src/stores/roomOpenStats": { useRoomOpenStats: stats },
    "@/src/stores/scrollAnchorStore": anchors,
    "expo-linking": {},
    "@/src/lib/constants": constants,
    "@/src/lib/supabase": { supabase },
    "@/src/i18n": {},
    "@/src/services/notificationService": {},
    "@/src/services/profileService": {},
    "@/src/services/cacheService": { cacheService: { async wipe() { wipes++; } } },
    "@/src/services/outboxService": {},
    "@/src/services/mediaService": { mediaService: { async wipe() {} } },
    "@/src/stores/chatStore": { useChatStore: store },
    "@/src/stores/roomStore": { useRoomStore: store },
    "@/src/stores/privacyStore": { usePrivacyStore: store },
    "@/src/stores/jumpStore": { useJumpStore },
  });
  const auth = useAuthStore.getState;
  const stop = auth().initialize();
  notify("INITIAL_SESSION", { user: { id: "A" } });
  assert.equal(auth().initialized, true);
  const request = auth().fetchProfile();
  stats.getState().recordOpen("private");
  notify("TOKEN_REFRESHED", { user: { id: "A" } });
  assert.equal(wipes, 0);
  assert.deepEqual(stats.getState().topRoomIds(1), ["private"]);
  assert.equal(cancelled, 1);
  anchors.useScrollAnchorStore.getState().setAnchor(anchorRow());
  assert.ok(anchors.useScrollAnchorStore.getState().anchors.room);
  useJumpStore.getState().pushHistory("room", "bottom");
  useJumpStore.getState().setHighlight("room", "old");
  notify("SIGNED_OUT", null);
  notify("SIGNED_IN", { user: { id: "B" } });
  pending.resolve({ data: { id: "A" } });
  await request;
  assert.equal(auth().profile, null);
  assert.equal(auth().user.id, "B");
  assert.equal(anchors.useScrollAnchorStore.getState().ownerId, "B");
  assert.deepEqual(anchors.useScrollAnchorStore.getState().anchors, {});
  assert.equal(wipes, 1);
  assert.equal(cancelled, 3);
  assert.equal(presenceResets, 3);
  assert.equal(stats.getState().ownerId, "B");
  assert.deepEqual(stats.getState().stats, {});
  assert.equal(resets, 3);
  assert.deepEqual(useJumpStore.getState().historyByRoom, {});
  assert.deepEqual(useJumpStore.getState().highlightByRoom, {});
  stop();
  assert.equal(unsubscribed, 1);
});

test("a delayed room delta cannot enter the next account", async () => {
  const auth = { user: { id: "A" }, accountVersion: 1 };
  const delta = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { list, chat, cacheService, roomService } = stores();
  cacheService.getSyncState = async () => ({ last_synced_at: "2026-01-01" });
  roomService.getRoomsDelta = () => {
    started.resolve();
    return delta.promise;
  };
  const { syncService } = load("services/syncService", {
    "@/src/lib/constants": constants,
    "@/src/lib/diagnostics": { diag: { count() {}, gauge() {}, observe() {} } },
    "@/src/services/cacheService": { cacheService },
    "@/src/services/roomService": { roomService },
    "@/src/services/messageService": {},
    "@/src/stores/authStore": { useAuthStore: { getState: () => auth } },
    "@/src/stores/chatStore": { useChatStore: { getState: chat } },
    "@/src/stores/roomStore": { useRoomStore: { getState: list } },
  });
  const sync = syncService.syncNow("rooms");
  await started.promise;
  auth.accountVersion++;
  auth.user = { id: "B" };
  delta.resolve([room("A-only")]);
  await sync;
  assert.deepEqual(list().rooms, []);
});

test("a failed fetch is distinct from an empty chat, retry preserves cached history", async () => {
  const { chat, messageService } = stores();
  messageService.getMessages = async () => { throw new Error("offline"); };
  await chat().fetchMessages("room");
  assert.equal(chat().failedPage.room, null);
  assert.equal(chat().loadingByRoom.room, false);
  chat().addMessage(row("latest", 2));
  const cursor = row("latest", 2).created_at;
  await chat().fetchMessages("room", cursor);
  assert.equal(chat().failedPage.room, cursor);
  messageService.getMessages = async () => [row("history")];
  await chat().fetchMessages("room", chat().failedPage.room);
  assert.equal(chat().failedPage.room, undefined);
  assert.deepEqual(chat().messages.room.map(m => m.id), ["latest", "history"]);
});

test("a failed reply propagates to the composer and removes only its own placeholder", async () => {
  const React = require("react");
  const { renderToString } = require("react-dom/server");
  const { chat, list, messageService } = stores();
  const auth = { user: { id: "me" }, accountVersion: 1 };
  const { useMessages } = load("hooks/useMessages", {
    "expo-crypto": {},
    "@/src/lib/constants": constants,
    "@/src/services/messageService": { messageService },
    "@/src/services/reactionService": {},
    "@/src/services/pollService": {},
    "@/src/services/roomService": {},
    "@/src/services/syncService": {},
    "@/src/services/outboxService": {},
    "@/src/services/mediaService": { mediaService: { isEnabled: () => true } },
    "@/src/services/cacheService": { cacheService: { canQueue: () => false } },
    "@/src/stores/roomOpenStats": {},
    "@/src/stores/authStore": { useAuthStore: Object.assign(select => select(auth), { getState: () => auth }) },
    "@/src/stores/chatStore": { useChatStore: select => select(chat()) },
    "@/src/stores/roomStore": { useRoomStore: select => select(list()) },
    "./useRealtime": { useRealtimeMessages() {} },
  });
  let send, sendAlbum;
  function Composer() {
    ({ sendMessage: send, sendAlbum } = useMessages("room"));
    return null;
  }
  renderToString(React.createElement(Composer));
  chat().addMessage(row("parent"));
  const ack = Promise.withResolvers();
  let payload;
  messageService.sendMessage = (message) => {
    payload = message;
    return ack.promise;
  };
  const pending = send(" reply ", [], "parent");
  assert.equal(payload.reply_to, "parent");
  assert.equal(payload.content, "reply");
  assert.equal(chat().messages.room[0].reply_to, "parent");
  ack.reject(new Error("offline"));
  await assert.rejects(pending, /offline/);
  assert.deepEqual(chat().messages.room, [row("parent")]);

  // The media worker exists, but this account cannot use its SQLite queue.
  messageService.sendAlbumMessage = async () => row("legacy");
  await sendAlbum(["first.jpg", "second.jpg"]);
  assert.ok(chat().messages.room.some(message => message.id === "legacy"));
});

async function testDatabase(t) {
  const { DatabaseSync } = require("node:sqlite");
  const { mkdtempSync, unlinkSync, rmdirSync } = require("node:fs");
  const dir = mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "talo-"));
  const path = dir + "/queue.db";
  let sql = new DatabaseSync(path);
  t.after(() => { sql.close(); unlinkSync(path); rmdirSync(dir); });
  const db = {
    execAsync: async q => sql.exec(q),
    getFirstAsync: async (q, args = []) => sql.prepare(q).get(...args),
    getAllAsync: async (q, args = []) => sql.prepare(q).all(...args),
    runAsync: async (q, args = []) => sql.prepare(q).run(...args),
    prepareAsync: async q => ({
      executeAsync: async args => sql.prepare(q).run(...args),
      finalizeAsync: async () => {},
    }),
    async withExclusiveTransactionAsync(fn) {
      sql.exec("BEGIN EXCLUSIVE");
      try { await fn(db); sql.exec("COMMIT"); }
      catch (err) { sql.exec("ROLLBACK"); throw err; }
    },
  };
  const migrations = load("db/migrations", { "@/src/lib/constants": constants });
  const { createRepositories } = load("db/repositories/sqlite", { "../migrations": migrations });
  await migrations.runMigrations(db);
  return { db, migrations, createRepositories, repositories: createRepositories(db), reopen() {
    sql.close();
    sql = new DatabaseSync(path);
  } };
}

test("Wave 1: SQLite restart, page replacement, pruning, album handoff and ACK", async t => {
  const { db, migrations, repositories, reopen } = await testDatabase(t);
  const { messages, uploadQueue, outbox } = repositories;
  const msg = { ...row("text"), sender_id: "me", content: "hello", type: "text",
    reply_to: null, media_url: null, thread_id: null, deleted_at: null, deleted_by: null,
    pinned_at: null, pinned_by: null, updated_at: null };
  await outbox.enqueue(msg, msg.created_at);
  await outbox.markFailed(msg.id, "offline", false);
  const album = { ...msg, id: "album", type: "image", content: null };
  const tasks = [0,1].map(position => ({
    id: "task"+position, position, kind: "image", local_uri: "file:///photo"+position,
    mime: "image/jpeg", bytes: 42, width: 1, height: 1, duration_ms: null, thumb: null,
  }));
  await uploadQueue.enqueueMessageWithUploads(album, tasks);
  await uploadQueue.markUploading("task0");
  await uploadQueue.markUploaded("task1", "path1", "https://example.org/1");
  await messages.replaceNewestWindow("room", []);
  await messages.pruneRoom("room", 0);
  reopen();
  await migrations.runMigrations(db);
  assert.equal(await messages.hasUnsent("room"), true);
  const rows = await messages.getPageByRoom("room", 1);
  assert.deepEqual(rows.map(m => m.outbox_status), ["pending","failed"]);
  await uploadQueue.revertUploadingToQueued();
  assert.deepEqual((await uploadQueue.listActive()).map(task => task.id), ["task0"]);
  assert.deepEqual(await uploadQueue.listCompletableMessageIds(), []);
  await uploadQueue.markUploaded("task0", "path0", "https://example.org/0");
  assert.deepEqual(await uploadQueue.listCompletableMessageIds(), ["album"]);
  const attachments = (await uploadQueue.listForMessage("album")).map(task => ({ url: task.remote_url }));
  await uploadQueue.completeMessage("album", attachments);
  const queued = await outbox.listAll();
  assert.equal(queued.length, 2);
  assert.equal(queued[1].message.media_url, "https://example.org/0");
  assert.equal(queued[1].message.attachments[1].url, "https://example.org/1");
  await outbox.markSent("album", queued[1].message);
  await outbox.remove("text");
  assert.equal(await messages.hasUnsent("room"), false);
  assert.deepEqual(await outbox.listAll(), []);
  assert.deepEqual(await uploadQueue.listSentMessageIds(), ["album"]);
});

test("Wave 1: worker wake waits for commit, storage failure rolls back optimistic bubble", async () => {
  const { chat, cacheService } = stores();
  const commit = Promise.withResolvers();
  cacheService.enqueueOutbox = () => commit.promise;
  const pending = chat().enqueueOptimistic(row("local"));
  assert.equal(chat().messages.room[0].outbox_status, "pending");
  commit.reject(new Error("disk full"));
  await assert.rejects(pending, /disk full/);
  assert.deepEqual(chat().messages.room, []);
});

test("Wave 1: RPC retries keep their UUID and never replay another owner's row", async () => {
  const msg = { ...row("stable"), sender_id: "me", type: "text", content: "hello", reply_to: "parent" };
  const items = [msg, { ...msg, id: "foreign", sender_id: "other" }]
    .map(message => ({ message, attempts: 0, state: "pending" }));
  const calls = [];
  const acknowledged = [];
  const cacheService = {
    listOutboxAll: async () => items,
    markOutboxSent: async id => acknowledged.push(id),
  };
  const messageService = {
    async sendMessageIdempotent(payload) {
      calls.push(payload);
      return { ...payload, sender_id: "me" };
    },
  };
  let online = false;
  const { outboxService } = load("services/outboxService", {
    "@/src/services/connectivity": { connectivity: { isOnline: () => online } },
    "@/src/lib/constants": { ...constants, FEATURE_OFFLINE_OUTBOX: true },
    "@/src/services/databaseService": { databaseService: { isReady: true, ownerId: "me", repositories: {} } },
    "@/src/services/cacheService": { cacheService },
    "@/src/services/messageService": { messageService },
    "@/src/stores/chatStore": { useChatStore: { getState: stores().chat } },
    "@/src/lib/diagnostics": { diag: { gauge() {}, count() {}, observe() {} } },
  });
  await outboxService.resume();
  assert.deepEqual(calls, []);
  online = true;
  await outboxService.resume();
  await outboxService.resume();
  assert.deepEqual(acknowledged, ["stable", "stable"]);
  assert.deepEqual(calls.map(c => [c.id, c.reply_to]), [["stable", "parent"], ["stable", "parent"]]);
});

test("Wave 1: web bypasses media, native checks ownership before reading and hands off once", async t => {
  const databaseService = { repositories: null, ownerId: null };
  const tasks = [];
  const completed = [];
  const { chat } = stores();
  const bucket = {
    upload: async () => ({ error: null }),
    getPublicUrl: path => ({ data: { publicUrl: "https://example.org/" + path } }),
  };
  const cacheService = {
    enqueueUploads: async (_, batch) => tasks.push(...batch),
    listActiveUploads: async () => tasks.filter(t => !t.remote_url),
    listUploadsForMessage: async () => tasks,
    markUploadUploading: async () => {},
    markUploadUploaded: async (id, path, url) => {
      tasks.find(t => t.id === id).remote_url = url;
    },
    getUploadCompletion: async () => ({
      total: tasks.length, uploaded: tasks.filter(t => t.remote_url).length, failed: 0,
    }),
    completeUploadsForMessage: async (_, photos) => { completed.push(photos); return true; },
  };
  let online = false, reads = 0, wakes = 0;
  const mocks = {
    "expo-crypto": require("node:crypto"),
    "@/src/services/connectivity": { connectivity: { isOnline: () => online } },
    "expo-file-system": { File: class { async arrayBuffer() { reads++; return new ArrayBuffer(1); } } },
    "expo-file-system/legacy": { documentDirectory: null },
    "@/src/lib/constants": constants,
    "@/src/lib/supabase": { supabase: { storage: { from: () => bucket } } },
    "@/src/lib/diagnostics": { diag: { enabled: () => false, count() {}, observe() {}, gauge() {} } },
    "@/src/lib/imagePipeline": { processImage: async (_, dir, i) => ({
      uri: dir + i + ".jpg", mime: "image/jpeg", bytes: 1,
    }) },
    "@/src/services/cacheService": { cacheService },
    "@/src/services/databaseService": { databaseService },
    "@/src/services/outboxService": { outboxService: { poke() { wakes++; } } },
    "@/src/stores/chatStore": { useChatStore: { getState: chat } },
  };
  assert.equal(load("services/mediaService", mocks).mediaService.isEnabled(), false);
  mocks["expo-file-system/legacy"] = {
    documentDirectory: "file:///docs/",
    getInfoAsync: async () => ({ exists: true }),
    makeDirectoryAsync: async () => {},
  };
  const { mediaService } = load("services/mediaService", mocks);
  assert.equal(mediaService.isEnabled(), false);
  databaseService.repositories = {};
  databaseService.ownerId = "me";
  assert.equal(mediaService.isEnabled(), true);
  const album = { ...row("album"), sender_id: "me", outbox_status: "pending" };
  chat().addOptimisticMessage(album);
  await mediaService.enqueueMediaMessage(album, [{ kind: "image" }, { kind: "image" }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 0);
  online = true;
  mediaService.poke();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.equal(wakes, 1);
  assert.equal(completed.length, 1);
  assert.deepEqual(completed[0].map(a => a.url), [
    "https://example.org/room/album/0.jpg", "https://example.org/room/album/1.jpg",
  ]);
  assert.equal(chat().uploadProgress.album, undefined);

  // Simulate a stale queue entry pointing outside the current staging directory.
  const invalid = { ...tasks[0], remote_url: null, local_uri: "file:///other/private.jpg" };
  tasks.splice(0, tasks.length, invalid);
  let failed;
  cacheService.markUploadFailed = async id => {
    failed = id;
    tasks.length = 0;
  };
  mocks["@/src/lib/diagnostics"].diag.event = () => {};
  t.mock.method(console, "error", () => {});
  mediaService.poke();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(failed, invalid.id);
  assert.equal(reads, 2);
  assert.equal(wakes, 1);
});

test("web reconnect wakes both workers and syncs once, stale completion cannot clear offline", async t => {
  const browser = Object.assign(new EventTarget(), { navigator: { onLine: false } });
  global.window = browser;
  t.after(() => { delete global.window; });
  const { connectivity } = load("services/connectivity", {
    "react-native": { Platform: { OS: "web" } },
  });
  const calls = [];
  const pending = Promise.withResolvers();
  let cleanup;
  const { useConnectivityMonitor } = load("hooks/useConnectivity", {
    react: { useEffect(fn) { cleanup = fn(); } },
    "@/src/services/connectivity": { connectivity },
    "@/src/services/mediaService": { mediaService: { poke: () => calls.push("media") } },
    "@/src/services/outboxService": { outboxService: { poke: () => calls.push("outbox") } },
    "@/src/services/prefetchService": { prefetchService: {
      pause: () => calls.push("pause"), resume: () => calls.push("resume"),
    } },
    "@/src/services/syncService": { syncService: {
      syncNow(scope) { calls.push(scope); return pending.promise; },
    } },
  });
  useConnectivityMonitor("me");
  assert.equal(connectivity.status(), "waiting_network");
  assert.equal(connectivity.isOnline(), false);
  browser.dispatchEvent(new Event("online"));
  browser.dispatchEvent(new Event("online"));
  assert.equal(connectivity.status(), "updating");
  assert.deepEqual(calls, ["pause", "resume", "outbox", "media", "rooms", "active-room"]);
  browser.dispatchEvent(new Event("offline"));
  pending.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connectivity.status(), "waiting_network");
  browser.dispatchEvent(new Event("online"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connectivity.status(), "online");
  cleanup();
  const count = calls.length;
  browser.dispatchEvent(new Event("offline"));
  assert.equal(calls.length, count);
});

test("native NetInfo tolerates unknown reachability, refreshes on foreground and cleans up", async () => {
  let emit, foreground, refreshes = 0, recoveries = 0;
  const { connectivity } = load("services/connectivity", {
    "react-native": { Platform: { OS: "ios" }, AppState: {
      addEventListener(_, fn) { foreground = fn; return { remove() { foreground = null; } }; },
    } },
    "@react-native-community/netinfo": { default: {
      addEventListener(fn) { emit = fn; return () => { emit = null; }; },
      async refresh() { refreshes++; },
    } },
  });
  const stop = connectivity.start(() => {}, async () => { recoveries++; });
  emit({ isConnected: null, isInternetReachable: null });
  assert.equal(connectivity.status(), "connecting");
  emit({ isConnected: true, isInternetReachable: null });
  assert.equal(connectivity.status(), "online");
  assert.equal(recoveries, 0);
  connectivity.setSocketDown(true);
  assert.equal(connectivity.status(), "connecting");
  assert.equal(connectivity.isOnline(), true);
  emit({ isConnected: true, isInternetReachable: false });
  assert.equal(connectivity.status(), "waiting_network");
  connectivity.setSocketDown(false);
  foreground("active");
  assert.equal(refreshes, 1);
  emit({ isConnected: true, isInternetReachable: true });
  assert.equal(recoveries, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connectivity.status(), "online");
  stop();
  assert.equal(emit, null);
  assert.equal(foreground, null);
});

test("chronological rows group adjacent senders through 120s, split at local midnight", () => {
  const { buildMessageRows } = load("lib/messageRows");
  const start = new Date(2026, 0, 1, 23, 56).getTime();
  const message = (id, seconds, sender_id = "me") => Object.freeze({
    id, type: "text", sender_id, created_at: new Date(start + seconds * 1000).toISOString(),
  });
  const input = Object.freeze([
    message("other", 370, "peer"), message("late", 369), message("nextDay", 248),
    message("last", 239), message("middle", 120), message("first", 0),
  ]);
  const rows = buildMessageRows(input);
  assert.deepEqual(rows.map(r => [r.message.id, r.showDate, r.isFirstInGroup, r.isLastInGroup]), [
    ["first", true, true, false],
    ["middle", false, false, false],
    ["last", false, false, true],
    ["nextDay", true, true, true],
    ["late", false, true, true],
    ["other", false, true, true],
  ]);
  assert.equal(rows[0].message, input.at(-1));
  for (const boundary of [{ type: "system" }, { deleted_at: "deleted" }, { created_at: null }]) {
    const split = buildMessageRows([message("b", 20), { ...message("break", 10), ...boundary }, message("a", 0)]);
    assert.ok(split.every(r => r.isFirstInGroup && r.isLastInGroup));
  }
});

test("message menu routes reactions, saves and ownership actions, including expiry while open", t => {
  const now = 1_800_000_000_000;
  const clock = t.mock.method(Date, "now", () => now);
  let panel = "quick";
  const { MessageActions } = load("components/chat/MessageActions.tsx", {
    react: {
      lazy: () => "EmojiPicker", Suspense: "Suspense", useEffect() {},
      useState: initial => initial === "quick" ? [panel, value => { panel = value; }] : [initial],
    },
    "react-native": {
      View: "View", Pressable: "Pressable", Text: "Text", Modal: "Modal", ScrollView: "ScrollView",
      useWindowDimensions: () => ({ width: 390, height: 844 }),
    },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
    "react-i18next": { useTranslation: () => ({ t: key => key }) },
    "@/src/stores/authStore": { useAuthStore: select => select({ user: { id: "me" } }) },
    "@/src/lib/constants": constants,
    "@/src/components/ui/Icon": { Icon: "Icon" },
    "@/src/components/ui/Emoji": { Emoji: "Emoji" },
    "@/src/theme": { useThemeColors: () => ({}) },
  });
  const calls = [];
  const props = {
    visible: true, isSaved: false, onClose() {},
    message: { id: "m", sender_id: "me", type: "text", created_at: new Date(now - 10).toISOString() },
    onEdit: () => calls.push("edit"), onViewReceipts: () => calls.push("seen"),
    onDelete: () => calls.push("recall"), onReport: () => calls.push("report"),
    onSave: (_, save) => calls.push(save), onReact: (_, emoji) => calls.push(emoji),
  };
  function controls() {
    const buttons = {};
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node?.props) return;
      const { children, accessibilityLabel, onPress, onPick } = node.props;
      if (node.type === "EmojiPicker") buttons.pick = onPick;
      if (onPress) buttons[accessibilityLabel ?? children.at(-1).props.children] = onPress;
      visit(children);
    }
    visit(MessageActions(props));
    return buttons;
  }
  controls()["actions.save"]();
  props.isSaved = true;
  controls()["actions.unsave"]();
  controls()["actions.addReaction"]();
  controls().pick("🌊");
  panel = "quick";
  controls()["actions.more"]();
  const own = controls();
  assert.equal(own["report.action"], undefined);
  own["receipts.viewSeen"]();
  own["actions.recall"]();
  own["common:actions.edit"]();
  clock.mock.mockImplementation(() => now + constants.EDIT_MESSAGE_WINDOW_MS);
  own["common:actions.edit"]();
  assert.equal(controls()["common:actions.edit"], undefined);
  clock.mock.mockImplementation(() => now);
  props.message.created_at = "invalid";
  assert.equal(controls()["common:actions.edit"], undefined);
  props.message.created_at = new Date(now + 5000).toISOString();
  controls()["common:actions.edit"]();
  props.message.sender_id = "peer";
  const peer = controls();
  for (const key of ["actions.recall", "common:actions.edit", "receipts.viewSeen"]) {
    assert.equal(peer[key], undefined);
  }
  peer["report.action"]();
  assert.deepEqual(calls, [true, false, "🌊", "seen", "recall", "edit", "edit", "report"]);
  props.message.outbox_status = "pending";
  assert.deepEqual(controls(), {});
});

function anchorStore(storage = new Map()) {
  return load("stores/scrollAnchorStore", {
    "@/src/lib/constants": constants,
    "@react-native-async-storage/async-storage": { __esModule: true, default: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    } },
  });
}

function anchorRow() {
  return { roomId: "room", messageId: "old", createdAt: row("old").created_at,
    updatedAt: Date.now(), atBottom: false, offsetRatio: 0 };
}

test("Wave 2: real SQLite FTS and LIKE reject removed rooms, recalls and delayed repair", async t => {
  const { migrations, db, repositories, createRepositories } = await testDatabase(t);
  const { messages, rooms } = repositories;
  let search = repositories.search;
  const databaseService = { repositories };
  const mocks = {
    "@/src/lib/constants": constants,
    "@/src/services/databaseService": { databaseService },
    "@/src/lib/diagnostics": { diag: { count() {}, observe() {}, event() {}, enabled: () => false } },
  };
  const { searchIndexer } = load("services/searchIndexer", mocks);
  const msg = { ...row("m"), type: "text", content: "Báo cáo", sender_id: "me",
    deleted_at: null, deleted_by: null, media_url: null, reply_to: null, thread_id: null,
    pinned_at: null, pinned_by: null, updated_at: null };
  const other = { ...msg, id: "n", room_id: "other" };
  const query = (text, roomId) => search.search({ query: text, roomId, kind: "message",
    weights: { bm25: 1, recency: 1, room: 1 }, snippetTokens: 8, minTokenLen: 2, limit: 20 });
  await rooms.replaceAll(["room", "other"].map(id => ({ ...room(id), last_message_at: null })));
  await messages.upsertMany([msg, other]);
  await searchIndexer.repair();
  assert.equal((await query("Báo")).path, "like");
  assert.equal(await migrations.ensureSearchFtsSchema(db), true);
  search = createRepositories(db).search;
  await searchIndexer.repair();
  assert.equal((await query("bao")).path, "fts");
  assert.equal((await query("bao")).hits.length, 2);
  assert.equal((await query("B", "room")).hits.length, 1);
  await messages.upsertMany([{ ...msg, content: null, deleted_at: new Date().toISOString() }]);
  await messages.upsertMany([msg]);
  await searchIndexer.apply([msg]);
  assert.equal(await search.count(), 1);
  assert.equal((await query("bao", "room")).hits.length, 0);
  const { list, cacheService, roomService } = stores();
  cacheService.forgetRoom = id => rooms.deleteById(id);
  roomService.deleteConversation = async () => {};
  list().applyRoomsDelta([room("other")]);
  await list().deleteConversation("other");
  list().applyRoomsDelta([room("other")]);
  assert.equal(list().rooms.length, 0);
  await searchIndexer.apply([other]);
  await searchIndexer.repair();
  assert.equal(await search.count(), 0);
  assert.equal((await query("bao")).hits.length, 0);
  const fresh = { ...msg, id: "fresh" };
  await messages.upsertMany([fresh]);
  await searchIndexer.apply([fresh]);
  await rooms.replaceAll([]);
  assert.equal(await search.count(), 0);
  assert.equal((await db.getFirstAsync("SELECT count(*) n FROM message_fts WHERE message_fts MATCH 'bao'")).n, 0);
});

test("Wave 2: offline preview, online complete RPC pages and web without SQLite", async () => {
  let online = false;
  const calls = [];
  const databaseService = { repositories: {
    search: { search: async () => ({ hits: [{ message_id: "cached", room_id: "room" }], path: "fts" }) },
    rooms: { getAll: async () => [room("room")] }, participants: { getByRoom: async () => [] },
  } };
  const { searchService } = load("services/searchService", {
    "@/src/lib/constants": constants,
    "@/src/services/databaseService": { databaseService },
    "@/src/services/connectivity": { connectivity: { isOnline: () => online } },
    "@/src/lib/diagnostics": { diag: { count() {}, observe() {} } },
    "@/src/lib/supabase": { supabase: { rpc: async (name, args) => {
      calls.push([name, args.p_before]);
      return { data: [row("uncached")] };
    } } },
  });
  const search = options => searchService.searchMessages("abc", "message", options);
  assert.equal((await search())[0].id, "cached");
  assert.equal(calls.length, 0);
  online = true;
  let preview;
  assert.deepEqual(await search({ onLocal: rows => { preview = rows; } }), [row("uncached")]);
  assert.equal(preview[0].id, "cached");
  databaseService.repositories = null;
  assert.deepEqual(await search({ before: "cursor" }), [row("uncached")]);
  assert.deepEqual(calls, [["search_messages", undefined], ["search_messages", "cursor"]]);
});

test("Wave 2: persisted anchor maps through dates, missing reply resolves remotely, stale jump is ignored", async () => {
  const storage = new Map();
  const store = anchorStore(storage).useScrollAnchorStore.getState();
  store.setOwner("A");
  store.setAnchor(anchorRow());
  const { useScrollAnchorStore, isRestorable } = anchorStore(storage);
  const anchor = useScrollAnchorStore.getState().anchors.room;
  assert.ok(isRestorable(anchor));
  assert.ok(!isRestorable({ ...anchor, updatedAt: 1 }));
  const saved = [];
  const rows = [row("today", 3), row("yesterday", 2), row("old")];
  const { renderedIndex, loadJumpWindow } = load("hooks/useScrollManager", {
    "react-native": {}, "expo-router": {}, "@/src/lib/constants": constants,
    "@/src/services/cacheService": { cacheService: {
      getMessageTimestamp: async () => undefined,
      getRoomMessagesAround: async () => rows.slice(0, 1),
      saveMessages: data => saved.push(data),
    } },
    "@/src/services/messageService": { messageService: {
      getMessageTimestamp: async () => anchor.createdAt, getMessagesAround: async () => rows,
    } },
    "@/src/lib/jumpBus": {}, "@/src/stores/authStore": {}, "@/src/stores/chatStore": {},
    "@/src/stores/jumpStore": {}, "@/src/stores/roomStore": {}, "@/src/stores/scrollAnchorStore": {},
  });
  const target = { roomId: "room", messageId: anchor.messageId, source: "reply" };
  const result = await loadJumpWindow(target, () => true);
  const rendered = load("lib/messageRows").buildMessageRows(result);
  for (const row of rows) {
    const item = rendered[renderedIndex(result, row.id)];
    assert.equal(item.message.id, row.id);
    assert.equal(item.showDate, true);
  }
  assert.deepEqual(await loadJumpWindow(target, () => false), []);
  assert.equal(saved.length, 1);
  useScrollAnchorStore.getState().setOwner("B");
  assert.deepEqual(anchorStore(storage).useScrollAnchorStore.getState().anchors, {});
});

test("Wave 2: delta updates a detached recall without moving the target, bottom keeps new arrivals", () => {
  const { chat, cacheService } = stores();
  cacheService.pruneRoom = () => {};
  cacheService.mergeMessages = mergeMessageWindow;
  const { syncService } = load("services/syncService", {
    "@/src/lib/constants": constants, "@/src/lib/diagnostics": { diag: { count() {}, observe() {} } },
    "@/src/services/cacheService": { cacheService }, "@/src/services/roomService": {},
    "@/src/services/messageService": {}, "@/src/stores/authStore": {},
    "@/src/stores/chatStore": { useChatStore: { getState: chat } }, "@/src/stores/roomStore": {},
  });
  chat().setRoomMessages("room", [row("latest", 3)]);
  chat().setHistory("room", [row("target", 2), row("old")]);
  syncService.applyServerMessages("room", [row("new", 4), { ...row("old"), deleted_at: "now" }]);
  assert.deepEqual(chat().history.room.map(m => m.id), ["target", "old"]);
  assert.equal(chat().history.room[1].deleted_at, "now");
  chat().setHistory("room");
  assert.equal(chat().history.room, undefined);
  assert.equal(chat().messages.room[0].id, "new");
});

function openStats(storage = new Map()) {
  return load("stores/roomOpenStats", {
    "@/src/lib/constants": constants,
    "@react-native-async-storage/async-storage": { __esModule: true, default: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    } },
  }).useRoomOpenStats;
}

test("Wave 3: room frequency survives a reload only for its owner", async () => {
  const disk = new Map();
  const stats = openStats(disk);
  stats.getState().setOwner("A");
  stats.getState().recordOpen("private");
  const restored = openStats(disk);
  assert.deepEqual(restored.getState().topRoomIds(1), ["private"]);
  const pending = Promise.withResolvers();
  const late = openStats({ get: () => pending.promise, set() {} });
  late.getState().setOwner("B");
  pending.resolve(disk.get("talo-room-open-stats"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(late.getState().stats, {});
  restored.getState().setOwner("B");
  assert.deepEqual(openStats(disk).getState().stats, {});
  restored.getState().recordOpen("b-room");
  restored.getState().setOwner(null);
  assert.deepEqual(openStats(disk).getState().stats, {});
});

test("Wave 2: text, album and poll leave history before sending; passive restore waits for live", async () => {
  const { sendFromLive, shouldWaitForLive, renderedIndex } = load("hooks/useScrollManager", {
    "react-native": {}, "expo-router": {}, "@/src/lib/constants": constants,
    "@/src/services/cacheService": {}, "@/src/services/messageService": {},
    "@/src/lib/jumpBus": {}, "@/src/stores/authStore": {}, "@/src/stores/chatStore": {},
    "@/src/stores/jumpStore": {}, "@/src/stores/roomStore": {}, "@/src/stores/scrollAnchorStore": {},
  });
  const { chat } = stores();
  assert.equal(shouldWaitForLive(null, 0), true);
  assert.equal(shouldWaitForLive(anchorRow(), 0), false);
  const live = [row("new", 3), row("anchor", 2)];
  chat().setRoomMessages("room", live);
  assert.equal(shouldWaitForLive(null, live.length), false);
  assert.equal(renderedIndex(live, "anchor"), 0);
  const bottom = () => chat().setHistory("room");
  for (const args of [["text", [], "parent"], [["image.jpg"]], ["question", ["a", "b"]]]) {
    chat().setHistory("room", [row("old")]);
    const send = async (...received) => {
      assert.equal(chat().history.room, undefined);
      assert.deepEqual(received, args);
      assert.equal(chat().messages.room, live);
    };
    await sendFromLive(send, true, bottom)(...args);
    assert.equal(sendFromLive(send, false, bottom), send);
  }
});

function appLifecycle() {
  const listeners = new Set();
  return {
    currentState: "active",
    addEventListener(_, cb) { listeners.add(cb); return { remove: () => listeners.delete(cb) }; },
    change(state) { this.currentState = state; for (const cb of listeners) cb(state); },
  };
}

test("Wave 3: offline, gestures and account changes fence deferred and running prefetch", async () => {
  const app = appLifecycle();
  const deferred = [];
  let online = false;
  const stats = openStats();
  stats.getState().setOwner("A");
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const written = [];
  const { prefetchService: prefetch } = load("services/prefetchService", {
    "react-native": { AppState: app, InteractionManager: {
      runAfterInteractions: fn => deferred.push(fn),
    } },
    "expo-image": {},
    "@/src/lib/constants": constants,
    "@/src/lib/diagnostics": { diag: { count() {}, observe() {}, gauge() {} } },
    "@/src/services/connectivity": { connectivity: { isOnline: () => online } },
    "@/src/stores/roomOpenStats": { useRoomOpenStats: stats },
    "@/src/stores/roomStore": { useRoomStore: { getState: () => ({ rooms: [room("room")] }) } },
    "@/src/stores/chatStore": { useChatStore: { getState: stores().chat } },
    "@/src/services/cacheService": { cacheService: {
      canQueue: () => true, getRoomMessages: async () => [], saveMessages: rows => written.push(rows),
    } },
    "@/src/services/messageService": { messageService: {
      getMessages: (_, __, signal) => { started.resolve(signal); return pending.promise; },
    } },
  });
  let runs = 0;
  const task = { key: "one", scope: "list", tier: "HIGH", run: async () => { runs++; } };
  prefetch.schedule(task);
  assert.equal(deferred.length, 0);
  online = true;
  prefetch.resume();
  prefetch.noteActivity();
  deferred.shift()();
  assert.equal(runs, 0);
  prefetch.cancelAll();
  prefetch.schedule(task);
  online = false;
  deferred.shift()();
  assert.equal(runs, 0);
  online = true;
  prefetch.warmRoom("room", { tier: "CRITICAL" });
  const signal = await started.promise;
  prefetch.cancelAll();
  stats.getState().setOwner("B");
  assert.equal(signal.aborted, true);
  pending.resolve([row("private")]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(written, []);
  prefetch.schedule(task);
  prefetch.cancelScope("list");
  deferred.shift()();
  assert.equal(runs, 0);
  prefetch.schedule(task);
  deferred.shift()();
  assert.equal(runs, 1);
  prefetch.cancelAll();
});

test("Wave 3: foreground heartbeat and peer checks continue past 75s outside a shared room", t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 100000 });
  const app = appLifecycle();
  const cleanups = [];
  const beats = [], checks = [];
  const presence = load("stores/presenceStore");
  const auth = { user: { id: "B" }, accountVersion: 2 };
  const hooks = load("hooks/usePresence", {
    react: { useEffect(fn) { cleanups.push(fn()); }, useState: v => [v, () => {}], useCallback: fn => fn },
    "react-native": { AppState: app },
    "@/src/lib/constants": constants,
    "@/src/stores/authStore": { useAuthStore: Object.assign(fn => fn(auth), { getState: () => auth }) },
    "@/src/stores/presenceStore": presence,
    "@/src/stores/privacyStore": { usePrivacyStore: { getState: () => ({ fetchSettings() {} }) } },
    "@/src/services/privacyService": { privacyService: {
      heartbeat: async id => beats.push([id, Date.now()]),
      getPeerProfile: async id => checks.push(id),
    } },
  });
  hooks.usePresenceHeartbeat(true);
  hooks.usePeerPresence("A");
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(10000);
    assert.ok(Date.now() - beats.at(-1)[1] < 75000);
  }
  assert.equal(beats.length, 3);
  assert.equal(checks.length, 4);
  app.change("background");
  t.mock.timers.tick(100000);
  assert.equal(beats.length, 3);
  assert.equal(checks.length, 4);
  app.change("active");
  assert.equal(beats.length, 4);
  presence.usePresenceStore.getState().setFromMetas([{ user_id: "A", state: "online" }]);
  presence.usePresenceStore.getState().reset();
  assert.equal(checks.length, 6);
  cleanups.forEach(stop => stop());
});

test("Wave 3: presence requires confirmed everyone, revokes immediately and ignores stale channels", async () => {
  const app = appLifecycle();
  const pending = Promise.withResolvers();
  const { usePrivacyStore } = load("stores/privacyStore", {
    "@/src/services/privacyService": { privacyService: {
      getSettings: async id => ({ user_id: id, online_visibility: "contacts" }),
      updateSettings: (user_id, updates) => updates.online_visibility === "everyone"
        ? pending.promise : Promise.resolve({ user_id, ...updates }),
    } },
  });
  const { usePresenceStore } = load("stores/presenceStore");
  const { presenceService } = load("services/presenceService", {
    "react-native": { AppState: app },
    "expo-crypto": require("node:crypto"),
    "@/src/lib/constants": constants,
    "@/src/stores/privacyStore": { usePrivacyStore },
    "@/src/stores/presenceStore": { usePresenceStore },
  });
  const tracks = [];
  let emit, untracks = 0;
  const channel = {
    on(_, __, fn) { emit = fn; return this; },
    async track(meta) { tracks.push(meta); return "ok"; },
    async untrack() { untracks++; },
    presenceState: () => ({ peer: [{ user_id: "B", device_id: "device", state: "online" }] }),
  };
  presenceService.bindRoomChannel(channel);
  presenceService.onSubscribed(channel, "room", "A");
  assert.equal(usePresenceStore.getState().statusOf("B"), "online");
  const privacy = usePrivacyStore.getState();
  await privacy.fetchSettings("A");
  const save = privacy.updateSettings("A", { online_visibility: "everyone" });
  assert.equal(tracks.length, 0);
  pending.resolve({ user_id: "A", online_visibility: "everyone" });
  await save;
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].last_active_at, undefined);
  app.change("background");
  assert.equal(untracks, 1);
  app.change("active");
  assert.equal(tracks.length, 2);
  await privacy.updateSettings("A", { online_visibility: "nobody" });
  assert.equal(untracks, 2);
  presenceService.reset();
  emit();
  assert.equal(usePresenceStore.getState().statusOf("B"), "offline");
  assert.equal(tracks.length, 2);
});

function roomFeed(enabled) {
  const state = stores();
  const auth = { user: { id: "me" }, accountVersion: 0 };
  const channels = [], removed = [], sockets = [], sync = [], queries = [], fetches = [];
  let cleanup, foreground;
  state.roomService.getUserRooms = async id => { fetches.push(id); return [room("room")]; };
  state.list().applyRoomsDelta([room("room")]);
  const supabase = {
    from(table) { queries.push(table); throw Error("unexpected lookup"); },
    removeChannel(feed) { removed.push(feed); },
    channel(topic, options) {
      const feed = {
        topic, options, handlers: new Map(), state: "joined",
        on(kind, filter, fn) {
          this.handlers.set([kind, filter.event, filter.table].join("/"), fn);
          return this;
        },
        subscribe(fn) { this.status = fn; return this; },
        emit(event, payload) { this.handlers.get("broadcast/" + event + "/")({ payload }); },
      };
      channels.push(feed);
      return feed;
    },
  };
  const { useRealtimeRooms } = load("hooks/useRealtime", {
    react: { useEffect(fn) { cleanup = fn(); } },
    "react-native": { AppState: { addEventListener(_, fn) {
      foreground = fn;
      return { remove() { foreground = undefined; } };
    } } },
    "@/src/lib/constants": { ...constants, FEATURE_USER_BROADCAST: enabled },
    "@/src/lib/supabase": { supabase },
    "@/src/stores/authStore": { useAuthStore: Object.assign(fn => fn(auth), { getState: () => auth }) },
    "@/src/stores/chatStore": { useChatStore: { getState: state.chat } },
    "@/src/stores/roomStore": { useRoomStore: { getState: state.list } },
    "@/src/services/connectivity": { connectivity: { setSocketDown: down => sockets.push(down) } },
    "@/src/services/syncService": { syncService: { syncNow: key => sync.push(key) } },
    "@/src/services/outboxService": { outboxService: { poke() {} } },
    "@/src/services/mediaService": { mediaService: { poke() {} } },
    "@/src/services/prefetchService": { prefetchService: { poke() {} } },
    "@/src/services/presenceService": {},
  });
  useRealtimeRooms();
  return { ...state, auth, channels, removed, sockets, sync, queries, fetches,
    mount: useRealtimeRooms, cleanup: () => cleanup(), foreground: () => foreground("active") };
}

test("private feed uses joined names, private read watermarks and full membership sync", async () => {
  const h = roomFeed(true);
  const [feed] = h.channels;
  assert.equal(h.channels.length, 1);
  assert.equal(feed.topic, "user:me");
  assert.deepEqual(feed.options, { config: { private: true } });
  assert.equal(feed.handlers.size, 4);
  const preview = () => h.list().rooms[0];
  const event = { room_id: "room", message_id: "m", sender_id: "peer", sender_name: "Alice",
    content: "hello", type: "text", created_at: row("m", 2).created_at };
  feed.emit("new_message", event);
  assert.equal(preview().last_message_sender, "Alice");
  assert.equal(preview().unread_count, 2);
  feed.emit("read_advanced", { room_id: "room", last_read_at: row("m").created_at });
  assert.equal(preview().unread_count, 2);
  feed.emit("read_advanced", { room_id: "room", last_read_at: event.created_at });
  assert.equal(preview().unread_count, 0);
  feed.emit("new_message", { ...event, message_id: "own", sender_id: "me", sender_name: null });
  assert.equal(preview().unread_count, 0);
  assert.deepEqual(h.queries, []);
  feed.emit("membership_changed", { room_id: "room", operation: "DELETE" });
  await Promise.resolve();
  assert.deepEqual(h.fetches, ["me"]);
  h.cleanup();
});

test("private recall patches live, detached history, disk-only messages and search", async t => {
  const h = roomFeed(true);
  const [feed] = h.channels;
  const { repositories } = await testDatabase(t);
  const { messages, rooms } = repositories;
  const m = { ...row("m"), sender_id: "peer", type: "text", content: "secret", media_url: null,
    reply_to: null, thread_id: null, deleted_at: null, deleted_by: null, updated_at: null,
    pinned_at: null, pinned_by: null };
  const old = { ...m, ...row("old", 0) };
  await rooms.replaceAll([{ ...room("room"), last_message_content: m.content, last_message_at: m.created_at }]);
  await messages.upsertMany([m, old]);
  const mocks = {
    "@/src/lib/constants": constants,
    "@/src/services/databaseService": { databaseService: { repositories } },
    "@/src/lib/diagnostics": { diag: { count() {}, observe() {}, event() {}, enabled: () => false } },
  };
  const { searchIndexer } = load("services/searchIndexer", mocks);
  await searchIndexer.repair();
  assert.equal(await repositories.search.count(), 2);
  const { cacheService } = load("services/cacheService", { ...mocks,
    "@/src/services/searchIndexer": { searchIndexer }, "@/src/db/repositories/merge": { mergeMessageWindow } });
  h.cacheService.recallMessage = cacheService.recallMessage;
  let write;
  const recall = messages.recall;
  messages.recall = event => (write = recall(event));
  h.chat().setRoomMessages("room", [m]);
  h.chat().setHistory("room", [m]);
  feed.emit("new_message", { ...m, message_id: "m", sender_name: "Alice" });
  for (const target of [old, m]) {
    feed.emit("message_recalled", { room_id: "room", message_id: target.id, created_at: target.created_at,
      deleted_at: "2026-02-01", deleted_by: "peer", updated_at: "2026-02-01" });
    await write;
    assert.equal(h.list().rooms[0].last_message_content, target === old ? "secret" : null);
  }
  await messages.upsertMany([old, m]);
  const disk = await messages.getPageByRoom("room", 5);
  assert.equal(disk.length, 2);
  for (const msg of [...disk, h.chat().messages.room[0], h.chat().history.room[0]]) {
    assert.equal(msg.deleted_at, "2026-02-01");
    assert.equal(msg.sender_id, "peer");
    assert.equal(msg.content, null);
  }
  assert.equal((await rooms.getAll())[0].last_message_content, null);
  assert.equal(await repositories.search.count(), 0);
  h.cleanup();
});

test("private feed recovers after drops and ignores callbacks across account changes", () => {
  const h = roomFeed(true);
  const [first] = h.channels;
  first.status("CHANNEL_ERROR");
  first.status("SUBSCRIBED");
  h.foreground();
  assert.deepEqual(h.sockets, [true, false]);
  assert.deepEqual(h.sync, ["rooms", "rooms", "active-room"]);
  h.auth.user = { id: "second" };
  h.auth.accountVersion++;
  first.emit("membership_changed", {});
  h.cleanup();
  h.mount();
  first.emit("membership_changed", {});
  first.status("TIMED_OUT");
  assert.deepEqual(h.fetches, []);
  assert.equal(h.channels[1].topic, "user:second");
  h.cleanup();
  assert.deepEqual(h.removed, h.channels);
  const fallback = roomFeed(false);
  assert.equal(fallback.channels[0].topic, "global:messages");
  assert.ok(fallback.channels[0].handlers.has("postgres_changes/UPDATE/messages"));
  fallback.cleanup();
});

test("a timed out feed is removed before subscribing to the same topic again", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = roomFeed(true);
  const [first] = h.channels;
  first.status("TIMED_OUT");
  t.mock.timers.tick(3000);
  assert.deepEqual(h.removed, [first]);
  await Promise.resolve();
  const second = h.channels[1];
  assert.equal(second.topic, first.topic);
  first.emit("membership_changed", {});
  assert.deepEqual(h.fetches, []);
  second.status("SUBSCRIBED");
  assert.deepEqual(h.sync, ["rooms"]);
  h.cleanup();
});
