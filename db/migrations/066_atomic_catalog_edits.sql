-- Save one catalog song and all its genre links in one transaction.
-- Spec: docs/rpc-functions.md, save_catalog_song.

BEGIN;

CREATE OR REPLACE FUNCTION public.save_catalog_song(
  p_song_id      uuid,
  p_title        text,
  p_artist       text,
  p_youtube_id   text,
  p_start_time   integer,
  p_release_year integer,
  p_genre_ids    uuid[]
)
RETURNS TABLE (
  id             uuid,
  title          text,
  artist         text,
  youtube_id     text,
  start_time     integer,
  release_year   integer,
  unavailable_at timestamptz,
  is_soundtrack  boolean,
  genres         jsonb
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_song_id uuid;
BEGIN
  IF COALESCE(cardinality(p_genre_ids), 0) = 0 THEN
    RAISE EXCEPTION 'genre_ids must include at least one genre' USING ERRCODE = '22023';
  END IF;

  IF p_song_id IS NULL THEN
    INSERT INTO public.songs (title, artist, youtube_id, start_time, release_year)
    VALUES (p_title, p_artist, p_youtube_id, p_start_time, p_release_year)
    RETURNING songs.id INTO v_song_id;
  ELSE
    -- Decide whether to clear the verdict using the video on the row being updated.
    UPDATE public.songs s
       SET title = p_title,
           artist = p_artist,
           youtube_id = p_youtube_id,
           start_time = p_start_time,
           release_year = p_release_year,
           unavailable_at = CASE WHEN s.youtube_id::text = p_youtube_id THEN s.unavailable_at END
     WHERE s.id = p_song_id
    RETURNING s.id INTO v_song_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'song % not found', p_song_id USING ERRCODE = 'P0002';
    END IF;

    DELETE FROM public.song_genres sg WHERE sg.song_id = v_song_id;
  END IF;

  INSERT INTO public.song_genres (song_id, genre_id)
  SELECT v_song_id, selected.genre_id FROM unnest(p_genre_ids) AS selected(genre_id);

  RETURN QUERY
  SELECT s.id, s.title, s.artist, s.youtube_id::text, s.start_time, s.release_year,
         s.unavailable_at, bool_or(g.slug IN ('soundtracks', 'israeli-soundtracks')),
         jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name, 'slug', g.slug) ORDER BY g.slug)
    FROM public.songs s
    JOIN public.song_genres sg ON sg.song_id = s.id
    JOIN public.genres g ON g.id = sg.genre_id
   WHERE s.id = v_song_id
   GROUP BY s.id;
END $$;

REVOKE EXECUTE ON FUNCTION public.save_catalog_song(uuid, text, text, text, integer, integer, uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_catalog_song(uuid, text, text, text, integer, integer, uuid[])
  TO service_role;

COMMIT;
