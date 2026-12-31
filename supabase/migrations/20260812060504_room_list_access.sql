-- Keep the existing RPC signatures. Both list paths share the same caller
-- check and projection. A NULL cursor requests the full membership list.
CREATE OR REPLACE FUNCTION public.get_rooms_delta(
  p_user_id UUID,
  p_since TIMESTAMPTZ
)
RETURNS TABLE (
  room_id UUID,
  room_type TEXT,
  room_name TEXT,
  room_avatar TEXT,
  last_message_content TEXT,
  last_message_at TIMESTAMPTZ,
  last_message_sender TEXT,
  last_message_type TEXT,
  unread_count BIGINT,
  bookmarked_at TIMESTAMPTZ
) AS $$
BEGIN
  IF auth.uid() IS NULL OR p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Room list requires the signed-in user' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT
    r.id AS room_id,
    r.type AS room_type,
    CASE WHEN r.type = 'direct'
      THEN COALESCE(r.name, peer.display_name, peer.username)
      ELSE r.name
    END AS room_name,
    CASE WHEN r.type = 'direct'
      THEN COALESCE(r.avatar_url, peer.avatar_url)
      ELSE r.avatar_url
    END AS room_avatar,
    lm.content AS last_message_content,
    lm.created_at AS last_message_at,
    p.display_name AS last_message_sender,
    lm.type AS last_message_type,
    COALESCE(uc.cnt, 0) AS unread_count,
    rp.bookmarked_at
  FROM public.room_participants rp
  JOIN public.rooms r ON r.id = rp.room_id
  LEFT JOIN public.room_reads rr
    ON rr.room_id = rp.room_id AND rr.user_id = rp.user_id
  LEFT JOIN LATERAL (
    SELECT pr.display_name, pr.username, pr.avatar_url
    FROM public.room_participants rp2
    JOIN public.profiles pr ON pr.id = rp2.user_id
    WHERE rp2.room_id = r.id
      AND rp2.user_id <> p_user_id
      AND r.type = 'direct'
    LIMIT 1
  ) peer ON TRUE
  LEFT JOIN LATERAL (
    SELECT
      CASE WHEN msg.deleted_at IS NOT NULL THEN NULL ELSE msg.content END AS content,
      msg.created_at,
      msg.updated_at,
      msg.sender_id,
      msg.type
    FROM public.messages msg
    WHERE msg.room_id = r.id
    ORDER BY msg.created_at DESC
    LIMIT 1
  ) lm ON TRUE
  LEFT JOIN public.profiles p ON p.id = lm.sender_id
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS cnt
    FROM public.messages m
    WHERE m.room_id = r.id
      AND m.created_at > COALESCE(rr.last_read_at, rp.last_read_at)
      AND m.sender_id <> p_user_id
  ) uc ON TRUE
  WHERE rp.user_id = p_user_id
    -- "changed since": new/edited last message, read-state move, or bookmark
    AND (
      p_since IS NULL
      OR lm.created_at > p_since
      OR lm.updated_at > p_since
      OR rr.last_read_at > p_since
      OR rp.last_read_at > p_since
      OR rp.bookmarked_at > p_since
    )
  ORDER BY rp.bookmarked_at DESC NULLS LAST, lm.created_at DESC NULLS LAST;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = '';

CREATE OR REPLACE FUNCTION public.get_user_rooms(p_user_id UUID)
RETURNS TABLE (
  room_id UUID,
  room_type TEXT,
  room_name TEXT,
  room_avatar TEXT,
  last_message_content TEXT,
  last_message_at TIMESTAMPTZ,
  last_message_sender TEXT,
  last_message_type TEXT,
  unread_count BIGINT,
  bookmarked_at TIMESTAMPTZ
) AS $$
  SELECT * FROM public.get_rooms_delta(p_user_id, NULL);
$$ LANGUAGE sql SECURITY INVOKER SET search_path = '';

REVOKE ALL ON FUNCTION public.get_rooms_delta(UUID, TIMESTAMPTZ) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_user_rooms(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_rooms_delta(UUID, TIMESTAMPTZ) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_rooms(UUID) TO authenticated;
