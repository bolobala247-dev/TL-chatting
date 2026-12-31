// Run only in an in-memory PostgreSQL instance. See docs/stability-plan.vi.md.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { PGlite } = require("@electric-sql/pglite");

test("room list migration preserves the RPCs and scopes both to the current user", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const me = "00000000-0000-4000-8000-000000000001";
  const peer = "00000000-0000-4000-8000-000000000002";
  const room = "00000000-0000-4000-8000-000000000003";
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS
      $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
    CREATE TABLE rooms (id uuid, type text, name text, avatar_url text);
    CREATE TABLE profiles (id uuid, display_name text, username text, avatar_url text);
    CREATE TABLE room_participants (room_id uuid, user_id uuid, last_read_at timestamptz, bookmarked_at timestamptz);
    CREATE TABLE room_reads (room_id uuid, user_id uuid, last_read_at timestamptz);
    CREATE TABLE messages (room_id uuid, sender_id uuid, content text, type text, created_at timestamptz, updated_at timestamptz, deleted_at timestamptz);
    INSERT INTO rooms VALUES ('${room}', 'direct', null, null);
    INSERT INTO profiles VALUES ('${peer}', 'Peer', null, null);
    INSERT INTO room_participants VALUES
      ('${room}', '${me}', '2026-01-01', null), ('${room}', '${peer}', '2026-01-01', null);
    INSERT INTO messages VALUES ('${room}', '${peer}', 'edited', 'text', '2026-01-02', '2026-01-04', null);
  `);
  const migration = (name) => readFileSync(`supabase/migrations/${name}.sql`, "utf8");
  // Install the two old signatures, as on an existing installation.
  for (const name of ["00014_room_display_and_group_edit", "00017_incremental_sync"]) {
    const sql = migration(name).match(/CREATE OR REPLACE FUNCTION public\.get_(?:user_rooms|rooms_delta)\([\s\S]*?\$\$ LANGUAGE plpgsql SECURITY DEFINER;/);
    await db.exec(sql[0]);
  }
  const patch = migration("20260812060504_room_list_access");
  await db.exec(patch);
  await db.exec(patch);
  const full = (id) => db.query("SELECT * FROM public.get_user_rooms($1)", [id]);
  const delta = (id, since) => db.query("SELECT * FROM public.get_rooms_delta($1, $2)", [id, since]);
  await db.exec("SET ROLE anon");
  await assert.rejects(full(me), { code: "42501" });
  await assert.rejects(delta(me, null), { code: "42501" });
  await db.exec("SET ROLE authenticated");
  await assert.rejects(full(me), { code: "42501" });
  await db.exec(`SET test.uid = '${me}'`);
  await assert.rejects(full(peer), { code: "42501" });
  await assert.rejects(delta(peer, null), { code: "42501" });
  const { rows } = await full(me);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].room_name, "Peer");
  assert.equal(rows[0].last_message_content, "edited");
  assert.equal(Number(rows[0].unread_count), 1);
  assert.deepEqual((await delta(me, "2026-01-03")).rows, rows);
  assert.deepEqual((await delta(me, "2026-01-05")).rows, []);
});

test("Wave 1: upgrading RPC 00018 to 00019 keeps one row per client UUID", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS
      $$ SELECT '00000000-0000-4000-8000-000000000001'::uuid $$;
    CREATE TABLE messages (id uuid primary key, room_id uuid, sender_id uuid, content text,
      type text, metadata jsonb, reply_to uuid, created_at timestamptz, attachments jsonb, media_url text);
  `);
  const migration = (name) => readFileSync(`supabase/migrations/${name}.sql`, "utf8");
  await db.exec(migration("00018_send_message_idempotent"));
  const media = migration("00019_media_pipeline");
  await db.exec(media.slice(0, media.indexOf("UPDATE storage.buckets")));
  const roomId = "00000000-0000-4000-8000-000000000002";
  const id = "00000000-0000-4000-8000-000000000003";
  const url = "https://example.org/photo";
  const send = () => db.query(`SELECT * FROM send_message_idempotent(
    $1, $2, '', 'image', p_attachments => $3, p_media_url => $4)`,
    [id, roomId, JSON.stringify([{url}]), url]);
  const first = await send();
  assert.equal(first.rows[0].attachments[0].url, url);
  assert.deepEqual((await send()).rows, first.rows);
  assert.equal((await db.query("SELECT id FROM messages")).rows.length, 1);
  const reply = await db.query(`SELECT * FROM send_message_idempotent(
    gen_random_uuid(), $1, 'hello', 'text', p_reply_to => $2)`, [roomId, id]);
  assert.equal(reply.rows[0].reply_to, id);
});
