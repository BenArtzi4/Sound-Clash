-- Keep the two-argument overload during rollout so already-open team tabs
-- can still buzz. Updated tabs always send the round UUID they displayed.
BEGIN;

CREATE OR REPLACE FUNCTION public.buzz_in(
  p_game_code char(6),
  p_team_id uuid,
  p_round_id uuid
)
RETURNS TABLE(locked boolean, locked_team_id uuid, locked_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_locked_at timestamptz;
BEGIN
  -- Postgres rechecks the round predicate if a concurrent advance wins the
  -- row lock first. A separate preflight read would leave that race open.
  UPDATE active_games ag
     SET buzzed_team_id = p_team_id,
         locked_at = now()
   WHERE ag.game_code = p_game_code
     AND ag.status = 'playing'
     AND ag.current_round_id = p_round_id
     AND ag.buzzed_team_id IS NULL
     AND EXISTS (
       SELECT 1 FROM game_teams gt
        WHERE gt.id = p_team_id AND gt.game_code = p_game_code
     )
  RETURNING ag.locked_at INTO v_locked_at;

  IF FOUND THEN
    RETURN QUERY SELECT true, p_team_id, v_locked_at;
  ELSE
    -- Only report a winner for the requested round, including on a lost race.
    RETURN QUERY
    SELECT false,
           CASE WHEN ag.current_round_id = p_round_id THEN ag.buzzed_team_id END,
           CASE WHEN ag.current_round_id = p_round_id THEN ag.locked_at END
      FROM active_games ag
     WHERE ag.game_code = p_game_code;
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.buzz_in(char, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.buzz_in(char, uuid, uuid) TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
