const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { PGlite } = require("@electric-sql/pglite");

test("private user broadcasts scope delivery, authorize subscribers and tolerate missing send", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const [a,b,c,room,id] = [1,2,3,4,5].map(n => "00000000-0000-4000-8000-00000000000" + n);
  const migration = name => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
  await db.exec(`
    CREATE ROLE authenticated;
    CREATE ROLE anon;
    CREATE SCHEMA auth;
    CREATE SCHEMA realtime;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS
      $$ SELECT current_setting('test.uid', true)::uuid $$;
    CREATE FUNCTION realtime.topic() RETURNS text LANGUAGE sql AS
      $$ SELECT current_setting('realtime.topic', true) $$;
    CREATE TABLE realtime.messages(topic text, extension text, event text, payload jsonb, private boolean);
    ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
    CREATE FUNCTION realtime.send(jsonb,text,text,boolean) RETURNS void LANGUAGE sql AS
      $$ INSERT INTO realtime.messages VALUES ($3,'broadcast',$2,$1,$4) $$;
    CREATE TABLE calls(id uuid, caller_id uuid, callee_id uuid);
    INSERT INTO calls VALUES ('${id}','${a}','${b}');
    GRANT USAGE ON SCHEMA auth, realtime TO authenticated;
    GRANT SELECT ON realtime.messages, calls TO authenticated;
    GRANT INSERT ON realtime.messages TO authenticated;
    CREATE TABLE profiles(id uuid, display_name text, username text);
    CREATE TABLE room_participants(room_id uuid, user_id uuid);
    CREATE TABLE room_reads(room_id uuid, user_id uuid, last_read_at timestamptz);
    CREATE TABLE messages(id uuid, room_id uuid, sender_id uuid, content text, type text,
      created_at timestamptz, updated_at timestamptz, deleted_at timestamptz, deleted_by uuid);
    INSERT INTO profiles VALUES ('${a}','Alice','aa'), ('${b}',null,'bob');
    INSERT INTO room_participants VALUES ('${id}','${c}');
  `);
  const voice = migration("20260812042236_voice_call_reliability");
  await db.exec(voice.slice(voice.indexOf('DROP POLICY IF EXISTS "voice_call_broadcast_read"')));
  const sql = migration("20260812060505_user_broadcast");
  await db.exec(sql);
  await db.exec(sql);
  const events = async () => (await db.query("SELECT * FROM realtime.messages ORDER BY topic")).rows;
  await db.exec(`
    INSERT INTO room_participants VALUES ('${room}','${a}'), ('${room}','${b}');
    DELETE FROM room_participants WHERE user_id = '${c}';
  `);
  const expected = (user, event, payload) => ({
    topic: "user:" + user, extension: "broadcast", event, payload, private: true
  });
  assert.deepEqual(await events(), [a,b,c].map(user => expected(user, "membership_changed",
    { room_id: user === c ? id : room, operation: user === c ? "DELETE" : "INSERT" })));
  await db.exec(`
    TRUNCATE realtime.messages;
    INSERT INTO messages VALUES ('${id}','${room}','${a}','hello','text','2026-01-01');
    UPDATE messages SET content = 'edit';
  `);
  const created_at = "2026-01-01T00:00:00+00:00";
  const deleted_at = "2026-01-02T00:00:00+00:00";
  assert.deepEqual(await events(), [a,b].map(user => expected(user, "new_message", {
    room_id: room, message_id: id, content: "hello", sender_id: a, sender_name: "Alice", type: "text", created_at
  })));
  await db.exec(`
    TRUNCATE realtime.messages;
    UPDATE messages SET deleted_at = '2026-01-02', updated_at = '2026-01-02', deleted_by = '${a}';
    UPDATE messages SET deleted_at = '2026-01-03';
  `);
  assert.deepEqual(await events(), [a,b].map(user => expected(user, "message_recalled", {
    room_id: room, message_id: id, created_at, deleted_at, deleted_by: a, updated_at: deleted_at
  })));
  await db.exec(`
    TRUNCATE realtime.messages;
    INSERT INTO room_reads VALUES ('${room}','${b}','2026-01-01');
    UPDATE room_reads SET last_read_at = '2026-01-02';
  `);
  assert.deepEqual((await events()).sort((x,y) => x.payload.last_read_at.localeCompare(y.payload.last_read_at)),
    [created_at,deleted_at].map(last_read_at => expected(b, "read_advanced", {room_id: room, last_read_at})));
  await db.exec(`
    TRUNCATE realtime.messages;
    INSERT INTO messages VALUES (gen_random_uuid(),'${room}','${b}','secret','text',now(),now(),now(),'${b}');
    INSERT INTO realtime.messages VALUES ('user:${a}','presence'), ('voice-call:${id}','broadcast');
    SET ROLE authenticated;
    SET test.uid = '${a}';
    SET realtime.topic = 'user:${a}';
  `);
  const publish = topic => db.query("INSERT INTO realtime.messages VALUES ($1, 'broadcast')", [topic]);
  await assert.rejects(publish("user:" + a), { code: "42501" });
  const own = await events();
  assert.equal(own.length, 1);
  assert.equal(own[0].topic, "user:" + a);
  assert.equal(own[0].payload.sender_name, "bob");
  assert.equal(own[0].payload.content, null);
  await db.exec(`SET realtime.topic = 'user:${b}'`);
  assert.deepEqual(await events(), []);
  await db.exec(`SET realtime.topic = 'voice-call:${id}'`);
  assert.deepEqual((await events()).map(e => e.topic), ["voice-call:" + id]);
  await publish("voice-call:" + id);
  await db.exec(`SET test.uid = '${c}'`);
  assert.deepEqual(await events(), []);
  await assert.rejects(publish("voice-call:" + id), { code: "42501" });
  await db.exec(`
    RESET ROLE;
    DROP FUNCTION realtime.send(jsonb,text,text,boolean);
    INSERT INTO messages VALUES (gen_random_uuid(),'${room}','${b}','saved');
    UPDATE messages SET deleted_at = now() WHERE content = 'saved';
  `);
  assert.equal((await db.query("SELECT * FROM messages WHERE content = 'saved' AND deleted_at IS NOT NULL")).rows.length, 1);
});
