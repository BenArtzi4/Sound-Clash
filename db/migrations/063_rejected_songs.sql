-- 063_rejected_songs.sql
-- Durable operator records for future catalog curation rejections.

BEGIN;

CREATE TABLE IF NOT EXISTS public.rejected_songs (
  artist      text NOT NULL,
  title       text NOT NULL,
  rejected_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (artist, title)
);

ALTER TABLE public.rejected_songs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rejected_songs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.rejected_songs TO service_role;

COMMIT;
