-- Private database broadcasts. Keep postgres_changes available during rollout.
DROP POLICY IF EXISTS user_broadcast_read ON realtime.messages;
CREATE POLICY user_broadcast_read ON realtime.messages
  FOR SELECT TO authenticated
  USING (
    extension = 'broadcast'
    AND topic = (SELECT realtime.topic())
    AND (SELECT realtime.topic()) = 'user:' || (SELECT auth.uid())::text
  );

-- PostgreSQL may evaluate the existing voice-call UUID cast before its
-- prefix test (22P02 on user topics). Extract only a complete UUID so calls.id remains indexable.
-- Bind both policies to the row too: permissive SELECT policies are ORed.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'realtime'
             AND tablename = 'messages' AND policyname = 'voice_call_broadcast_read') THEN
    ALTER POLICY voice_call_broadcast_read ON realtime.messages USING (
      topic = (SELECT realtime.topic()) AND EXISTS (
        SELECT 1 FROM public.calls c
        WHERE c.id = substring((SELECT realtime.topic()) FROM
          '^voice-call:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$')::uuid
          AND (SELECT auth.uid()) IN (c.caller_id, c.callee_id)
      )
    );
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'realtime'
             AND tablename = 'messages' AND policyname = 'voice_call_broadcast_write') THEN
    ALTER POLICY voice_call_broadcast_write ON realtime.messages WITH CHECK (
      topic = (SELECT realtime.topic()) AND EXISTS (
        SELECT 1 FROM public.calls c
        WHERE c.id = substring((SELECT realtime.topic()) FROM
          '^voice-call:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$')::uuid
          AND (SELECT auth.uid()) IN (c.caller_id, c.callee_id)
      )
    );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.broadcast_user_event()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  event_name text;
  body jsonb;
  recipient uuid;
BEGIN
  IF TG_TABLE_NAME = 'messages' THEN
    IF TG_OP = 'INSERT' THEN
      event_name := 'new_message';
      body := jsonb_build_object(
        'room_id', NEW.room_id, 'message_id', NEW.id,
        'content', CASE WHEN NEW.deleted_at IS NULL THEN NEW.content END,
        'sender_id', NEW.sender_id,
        'sender_name', (SELECT COALESCE(p.display_name, p.username)
                        FROM public.profiles p WHERE p.id = NEW.sender_id),
        'type', NEW.type, 'created_at', NEW.created_at
      );
    ELSE
      event_name := 'message_recalled';
      -- The room list identifies the last preview by creation time.
      body := jsonb_build_object(
        'room_id', NEW.room_id, 'message_id', NEW.id, 'created_at', NEW.created_at,
        'deleted_at', NEW.deleted_at, 'deleted_by', NEW.deleted_by, 'updated_at', NEW.updated_at
      );
    END IF;

    -- Include the sender's other devices.
    FOR recipient IN SELECT rp.user_id FROM public.room_participants rp
                     WHERE rp.room_id = NEW.room_id
    LOOP
      PERFORM realtime.send(body, event_name, 'user:' || recipient::text, true);
    END LOOP;
  ELSE
    IF TG_TABLE_NAME = 'room_participants' THEN
      event_name := 'membership_changed';
      IF TG_OP = 'DELETE' THEN
        recipient := OLD.user_id;
        body := jsonb_build_object('room_id', OLD.room_id, 'operation', TG_OP);
      ELSE
        recipient := NEW.user_id;
        body := jsonb_build_object('room_id', NEW.room_id, 'operation', TG_OP);
      END IF;
    ELSE
      event_name := 'read_advanced';
      recipient := NEW.user_id;
      body := jsonb_build_object('room_id', NEW.room_id, 'last_read_at', NEW.last_read_at);
    END IF;
    PERFORM realtime.send(body, event_name, 'user:' || recipient::text, true);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Delivery is best effort. Never abort the source write or log its payload.
  RAISE WARNING 'User broadcast failed for % % (SQLSTATE %)', TG_TABLE_NAME, TG_OP, SQLSTATE;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.broadcast_user_event() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS broadcast_new_message ON public.messages;
CREATE TRIGGER broadcast_new_message AFTER INSERT ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.broadcast_user_event();

DROP TRIGGER IF EXISTS broadcast_message_recalled ON public.messages;
CREATE TRIGGER broadcast_message_recalled AFTER UPDATE ON public.messages
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION public.broadcast_user_event();

DROP TRIGGER IF EXISTS broadcast_membership_changed ON public.room_participants;
CREATE TRIGGER broadcast_membership_changed AFTER INSERT OR DELETE ON public.room_participants
  FOR EACH ROW EXECUTE FUNCTION public.broadcast_user_event();

DROP TRIGGER IF EXISTS broadcast_read_advanced ON public.room_reads;
CREATE TRIGGER broadcast_read_advanced AFTER INSERT OR UPDATE ON public.room_reads
  FOR EACH ROW EXECUTE FUNCTION public.broadcast_user_event();
