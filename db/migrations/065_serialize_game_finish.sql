-- Match the per-game advisory lock used by verdicts and round advances.
-- Acquire it before reading game state or taking row locks.
BEGIN;

CREATE OR REPLACE FUNCTION public.award_bonus(
  p_game_code char(6),
  p_team_id uuid,
  p_points integer DEFAULT 4
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
  v_team_game text;
  v_new_total integer;
BEGIN
  IF COALESCE(p_points, 0) <= 0 THEN
    RAISE EXCEPTION 'bonus_points_non_positive' USING ERRCODE = 'P0001';
  END IF;

  PERFORM pg_advisory_xact_lock(194784, hashtext(p_game_code::text));

  SELECT status INTO v_status FROM active_games WHERE game_code = p_game_code;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'game_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status = 'ended' THEN
    RAISE EXCEPTION 'game_already_ended' USING ERRCODE = 'P0001';
  END IF;

  SELECT game_code INTO v_team_game FROM game_teams WHERE id = p_team_id;
  IF NOT FOUND OR v_team_game IS DISTINCT FROM p_game_code THEN
    RAISE EXCEPTION 'team_not_in_game' USING ERRCODE = 'P0002';
  END IF;

  UPDATE game_teams
     SET score = score + p_points
   WHERE id = p_team_id
  RETURNING score INTO v_new_total;

  RETURN v_new_total;
END $$;

CREATE OR REPLACE FUNCTION public.end_game(p_game_code char(6))
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ended_at timestamptz;
  v_status text;
BEGIN
  PERFORM pg_advisory_xact_lock(194784, hashtext(p_game_code::text));

  SELECT status INTO v_status FROM active_games WHERE game_code = p_game_code;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'game_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status = 'ended' THEN
    RAISE EXCEPTION 'game_already_ended' USING ERRCODE = 'P0001';
  END IF;

  -- Keep the lock across the snapshot and status update so they commit together.
  PERFORM archive_game(p_game_code::text);

  UPDATE active_games
     SET status = 'ended',
         ended_at = now()
   WHERE game_code = p_game_code
   RETURNING ended_at INTO v_ended_at;

  RETURN v_ended_at;
END $$;

CREATE OR REPLACE FUNCTION public.cleanup_expired_games()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_game_code text;
  v_count integer := 0;
BEGIN
  FOR v_game_code IN
    SELECT game_code FROM active_games WHERE expires_at < now()
     ORDER BY hashtext(game_code), game_code
  LOOP
    PERFORM pg_advisory_xact_lock(194784, hashtext(v_game_code));

    -- An extension may have committed while the sweep waited. Hold the row
    -- through archive and delete so a game cannot be archived then extended.
    PERFORM 1 FROM active_games
     WHERE game_code = v_game_code AND expires_at < now()
       FOR NO KEY UPDATE;
    IF FOUND THEN
      PERFORM archive_game(v_game_code);
      DELETE FROM active_games WHERE game_code = v_game_code;
      v_count := v_count + 1;
    END IF;
  END LOOP;

  RETURN v_count;
END $$;

COMMIT;
