-- =============================================================================
-- ScholarAgent — 010 Hebrew lexical text
--
-- content_tsv was to_tsvector('simple', content). The simple configuration
-- keeps clitics, niqqud, and Hebrew punctuation inside the lexeme, so המלגה
-- does not meet מלגה and a pointed word does not meet its unpointed form.
--
-- hebrew_lexical_text folds those without stemming plurals or verbs. The
-- generated column stores the surface lexeme at weight A and a stripped
-- clitic at weight D. The chunk text itself is not rewritten.
--
-- 001–009 are unchanged. Postgres 16 cannot alter a generated expression in
-- place, so the column and its GIN index are recreated. Policies key off
-- classification_level and the table GRANT already covers every column.
-- =============================================================================

SET ROLE scholaragent_migrator;

CREATE OR REPLACE FUNCTION public.hebrew_lexical_walk(input text, mode text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $fn$
DECLARE
  raw text := input;
  marks text := '';
  codepoint int;
  i int := 1;
  n int;
  ch text;
  span text;
  span_end int;
  normalized text;
  word text;
  rest text;
  rest2 text;
  first_ch text;
  surface_words text;
  stem_words text;
  full_words text;
  full_out text := '';
  stem_out text := '';
  hebrew_class text := '^[' || chr(1488) || '-' || chr(1514) || ']+$';
  prefixes text := 'בהוכלמש';
BEGIN
  IF input IS NULL THEN
    RETURN NULL;
  END IF;
  IF mode NOT IN ('full', 'surface', 'stems') THEN
    RAISE EXCEPTION 'unknown hebrew lexical mode %', mode;
  END IF;

  -- U+0591–U+05BD, then U+05BF, U+05C1–U+05C2, U+05C4–U+05C5, U+05C7.
  -- Maqaf is U+05BE and is not deleted here.
  FOR codepoint IN 1425..1469 LOOP
    marks := marks || chr(codepoint);
  END LOOP;
  marks := marks || chr(1471) || chr(1473) || chr(1474) || chr(1476) || chr(1477) || chr(1479);
  raw := translate(raw, marks, '');
  raw := replace(raw, chr(1472), ' ');
  raw := replace(raw, chr(1475), ' ');

  n := char_length(raw);
  WHILE i <= n LOOP
    ch := substring(raw FROM i FOR 1);
    IF ch < chr(1488) OR ch > chr(1514) THEN
      IF mode <> 'stems' THEN
        full_out := full_out || ch;
      END IF;
      i := i + 1;
      CONTINUE;
    END IF;

    span_end := i;
    WHILE span_end <= n LOOP
      ch := substring(raw FROM span_end FOR 1);
      EXIT WHEN ch < chr(1488) OR ch > chr(1514);
      span_end := span_end + 1;
    END LOOP;
    WHILE span_end <= n LOOP
      ch := substring(raw FROM span_end FOR 1);
      EXIT WHEN ch <> '''' AND ch <> '"' AND ch <> '׳' AND ch <> '״' AND ch <> chr(1470) AND ch <> '-';
      IF span_end + 1 <= n
         AND substring(raw FROM span_end + 1 FOR 1) >= chr(1488)
         AND substring(raw FROM span_end + 1 FOR 1) <= chr(1514) THEN
        span_end := span_end + 1;
        WHILE span_end <= n LOOP
          ch := substring(raw FROM span_end FOR 1);
          EXIT WHEN ch < chr(1488) OR ch > chr(1514);
          span_end := span_end + 1;
        END LOOP;
      ELSE
        EXIT;
      END IF;
    END LOOP;

    span := substring(raw FROM i FOR span_end - i);
    i := span_end;

    normalized := regexp_replace(span, '[''׳״"]', '', 'g');
    normalized := replace(normalized, chr(1470), ' ');
    normalized := replace(normalized, '-', ' ');

    surface_words := '';
    stem_words := '';
    full_words := '';
    IF btrim(normalized) <> '' THEN
      FOREACH word IN ARRAY regexp_split_to_array(btrim(normalized), '\s+') LOOP
        IF word = '' THEN
          CONTINUE;
        END IF;
        IF surface_words = '' THEN
          surface_words := word;
        ELSE
          surface_words := surface_words || ' ' || word;
        END IF;
        IF full_words = '' THEN
          full_words := word;
        ELSE
          full_words := full_words || ' ' || word;
        END IF;

        first_ch := substring(word FROM 1 FOR 1);
        IF char_length(word) >= 4
           AND word ~ hebrew_class
           AND position(first_ch IN prefixes) > 0 THEN
          rest := substring(word FROM 2);
          IF char_length(rest) >= 3 THEN
            stem_words := CASE WHEN stem_words = '' THEN rest ELSE stem_words || ' ' || rest END;
            full_words := full_words || ' ' || rest;
            IF first_ch = 'ו'
               AND char_length(rest) >= 4
               AND position(substring(rest FROM 1 FOR 1) IN prefixes) > 0 THEN
              rest2 := substring(rest FROM 2);
              IF char_length(rest2) >= 3 THEN
                stem_words := stem_words || ' ' || rest2;
                full_words := full_words || ' ' || rest2;
              END IF;
            END IF;
          END IF;
        END IF;
      END LOOP;
    END IF;

    IF mode = 'stems' THEN
      IF stem_words <> '' THEN
        IF stem_out <> '' THEN
          stem_out := stem_out || ' ';
        END IF;
        stem_out := stem_out || stem_words;
      END IF;
    ELSIF mode = 'full' THEN
      full_out := full_out || full_words;
    ELSE
      full_out := full_out || surface_words;
    END IF;
  END LOOP;

  IF mode = 'stems' THEN
    RETURN stem_out;
  END IF;
  RETURN full_out;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.hebrew_lexical_text(input text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT public.hebrew_lexical_walk($1, 'full');
$$;

CREATE OR REPLACE FUNCTION public.hebrew_lexical_vector(input text)
RETURNS tsvector
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT setweight(to_tsvector('simple', public.hebrew_lexical_walk($1, 'surface')), 'A')
      || setweight(to_tsvector('simple', public.hebrew_lexical_walk($1, 'stems')), 'D');
$$;

COMMENT ON FUNCTION public.hebrew_lexical_text(text) IS
  'Hebrew lexical form shared with the query normalizer. Does not stem plurals.';

REVOKE ALL ON FUNCTION public.hebrew_lexical_walk(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.hebrew_lexical_text(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.hebrew_lexical_vector(text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.hebrew_lexical_walk(text, text) TO scholaragent_app;
GRANT EXECUTE ON FUNCTION public.hebrew_lexical_text(text) TO scholaragent_app;
GRANT EXECUTE ON FUNCTION public.hebrew_lexical_vector(text) TO scholaragent_app;

DROP INDEX IF EXISTS public.knowledge_base_content_tsv_gin_idx;

ALTER TABLE public.knowledge_base DROP COLUMN content_tsv;

ALTER TABLE public.knowledge_base
  ADD COLUMN content_tsv tsvector
  GENERATED ALWAYS AS (public.hebrew_lexical_vector(coalesce(content, ''))) STORED;

CREATE INDEX knowledge_base_content_tsv_gin_idx
  ON public.knowledge_base
  USING gin (content_tsv);

DO $check$
BEGIN
  IF public.hebrew_lexical_text('המלגה') IS DISTINCT FROM 'המלגה מלגה' THEN
    RAISE EXCEPTION 'hebrew_lexical_text did not expand המלגה.';
  END IF;
  IF public.hebrew_lexical_text('והמלגה') IS DISTINCT FROM 'והמלגה המלגה מלגה' THEN
    RAISE EXCEPTION 'hebrew_lexical_text did not expand והמלגה.';
  END IF;
  IF public.hebrew_lexical_text('הבן') IS DISTINCT FROM 'הבן' THEN
    RAISE EXCEPTION 'hebrew_lexical_text stripped a stem shorter than 3 letters.';
  END IF;
  IF NOT has_function_privilege('scholaragent_app', 'public.hebrew_lexical_text(text)', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_app', 'public.hebrew_lexical_vector(text)', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_app', 'public.hebrew_lexical_walk(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'scholaragent_app must EXECUTE the hebrew lexical functions.';
  END IF;
  IF (
    SELECT attgenerated
      FROM pg_attribute
     WHERE attrelid = 'public.knowledge_base'::regclass
       AND attname = 'content_tsv'
  ) IS DISTINCT FROM 's' THEN
    RAISE EXCEPTION 'content_tsv must be a stored generated column.';
  END IF;
END
$check$;

INSERT INTO schema_migrations (version) VALUES ('010_hebrew_lexical')
  ON CONFLICT (version) DO NOTHING;

RESET ROLE;
