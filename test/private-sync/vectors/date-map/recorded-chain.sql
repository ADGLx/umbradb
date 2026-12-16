-- The recorded chain of the date map vectors (`mainnet-shielded.json`, `mainnet-dust.json`), read from an UmbraDB
-- database in one read-only transaction: for each day j of a sync module's files, the first block whose time is on or
-- after T0 + 86,400 j, found by a binary search on the blocks' primary key, and the module's two counters before it,
-- counted one day of events at a time on the primary key of each kind's table.
--
--   psql -v ON_ERROR_STOP=1 -v first=<height> -v last=<height> -v k0=<event kind> -v k1=<event kind> \
--     -f recorded-chain.sql
--
-- T0 is the time of block `first`; the counters count the events of kinds k0 and k1 at heights from `first`. A kind is
-- counted in the table that stores it, which the module named beside it writes:
--   zswap-output           core_ledger_state.zswap_outputs        core-ledger-state (item ledger-events)
--   zswap-input            core_ledger_state.zswap_inputs         core-ledger-state (item ledger-events)
--   dust-spend-processed   core_dust_spends.spends                core-dust-spends (item dust-spends)
--   dust-initial-utxo      core_dust_generations.first_coins      core-dust-generations (item dust-generations)
-- The Dust tables hold the Dust events of ledger 9 and later only: ledger 8's are stored in no table.
--
-- It refuses, with an exception and no row printed after it:
--   - a kind not in the list above;
--   - a kind whose table the database lacks (its module was never run);
--   - a height of `first` to `last` that no configuration entry of the kind's module covers (core_chain.config), so
--     its events there were not stored;
--   - for a Dust kind, a height of `first` to `last` under ledger 8 (core_block_commit.runtimes);
--   - a `first` or `last` with no stored block, or `last` below `first`.
--
-- It prints one NOTICE per row:
--   block|<height>|<time>|<k0 before>|<k1 before>   the first block, the block before and the block at each day's
--                                                   start, and block `last`: every block whose counters a writer
--                                                   needs (a block between two of them crosses no day's start)
--   pointer|<j>|<k0 before>|<k1 before>             pointer j, the counters before the first block of day j
-- Times are seconds since 1970-01-01 UTC, rounded down.
BEGIN READ ONLY;
SELECT set_config('datemap.first', :'first', true), set_config('datemap.last', :'last', true),
       set_config('datemap.k0', :'k0', true), set_config('datemap.k1', :'k1', true);
DO $$
DECLARE
  first_height bigint := current_setting('datemap.first')::bigint;
  last_height bigint := current_setting('datemap.last')::bigint;
  k0 text := current_setting('datemap.k0');
  k1 text := current_setting('datemap.k1');
  -- Each kind's table, its module's item, and whether it holds ledger 9's events only.
  kinds jsonb := '{
    "zswap-output": {"table": "core_ledger_state.zswap_outputs", "item": "ledger-events", "dust": false},
    "zswap-input": {"table": "core_ledger_state.zswap_inputs", "item": "ledger-events", "dust": false},
    "dust-spend-processed": {"table": "core_dust_spends.spends", "item": "dust-spends", "dust": true},
    "dust-initial-utxo": {"table": "core_dust_generations.first_coins", "item": "dust-generations", "dust": true}
  }';
  kind text;
  spec jsonb;
  reach bigint;
  entry record;
  count0 text;
  count1 text;
  t0 bigint;
  last_time bigint;
  j bigint := 1;
  boundary bigint;
  lo bigint;
  hi bigint;
  mid bigint;
  at_time bigint;
  previous bigint;
  before0 bigint := 0;
  before1 bigint := 0;
  day0 bigint;
  day1 bigint;
  block0 bigint;
  block1 bigint;
BEGIN
  IF last_height < first_height THEN
    RAISE EXCEPTION 'last % is below first %', last_height, first_height;
  END IF;
  SELECT floor(extract(epoch FROM block_time))::bigint INTO t0 FROM core_block_commit.blocks WHERE height = first_height;
  SELECT floor(extract(epoch FROM block_time))::bigint INTO last_time FROM core_block_commit.blocks WHERE height = last_height;
  IF t0 IS NULL OR last_time IS NULL THEN
    RAISE EXCEPTION 'no stored block at %', CASE WHEN t0 IS NULL THEN first_height ELSE last_height END;
  END IF;
  FOREACH kind IN ARRAY ARRAY[k0, k1] LOOP
    spec := kinds -> kind;
    IF spec IS NULL THEN
      RAISE EXCEPTION 'kind %: not a kind this script counts (it counts %)', kind,
        (SELECT string_agg(k, ', ' ORDER BY k) FROM jsonb_object_keys(kinds) k);
    END IF;
    IF to_regclass(spec ->> 'table') IS NULL THEN
      RAISE EXCEPTION 'kind %: the database has no table % (its module never ran)', kind, spec ->> 'table';
    END IF;
    -- The entries providing the kind's item must cover every height of the range: walk them in start order.
    reach := first_height;
    FOR entry IN SELECT k.start, k.stop FROM core_chain.config k WHERE spec ->> 'item' = ANY (k.provides) ORDER BY k.start LOOP
      EXIT WHEN entry.start > reach;
      IF entry.stop IS NULL THEN reach := last_height + 1;
      ELSIF entry.stop >= reach THEN reach := entry.stop + 1;
      END IF;
    END LOOP;
    IF reach <= last_height THEN
      RAISE EXCEPTION 'kind %: no configuration entry providing % covers height %, so its events there are not stored',
        kind, spec ->> 'item', reach;
    END IF;
    IF (spec ->> 'dust')::boolean AND EXISTS (
      SELECT 1 FROM core_block_commit.runtimes r
      WHERE (r.height > first_height AND r.height <= last_height
          OR r.height = (SELECT max(height) FROM core_block_commit.runtimes WHERE height <= first_height))
        AND substring(r.ledger_version FROM '^v([0-9]+)')::int < 9
    ) THEN
      RAISE EXCEPTION 'kind %: heights % to % include ledger 8 blocks, whose Dust events no table holds', kind,
        first_height, last_height;
    END IF;
  END LOOP;
  -- The count of a kind's events at heights [$1, $2), on its table's primary key (height first).
  count0 := format('SELECT count(*) FROM %s WHERE height >= $1 AND height < $2', kinds -> k0 ->> 'table');
  count1 := format('SELECT count(*) FROM %s WHERE height >= $1 AND height < $2', kinds -> k1 ->> 'table');
  RAISE NOTICE 'block|%|%|0|0', first_height, t0;
  RAISE NOTICE 'pointer|0|0|0';
  previous := first_height;
  LOOP
    boundary := t0 + 86400 * j;
    EXIT WHEN boundary > last_time;
    lo := previous;
    hi := last_height;
    WHILE lo < hi LOOP
      mid := (lo + hi) / 2;
      SELECT floor(extract(epoch FROM block_time))::bigint INTO at_time FROM core_block_commit.blocks WHERE height = mid;
      IF at_time >= boundary THEN hi := mid; ELSE lo := mid + 1; END IF;
    END LOOP;
    -- lo is the first block at or after the boundary; the counters grow by the events of [previous, lo).
    IF lo > previous THEN
      EXECUTE count0 INTO day0 USING previous, lo;
      EXECUTE count1 INTO day1 USING previous, lo;
      EXECUTE count0 INTO block0 USING lo - 1, lo;
      EXECUTE count1 INTO block1 USING lo - 1, lo;
      before0 := before0 + day0;
      before1 := before1 + day1;
      IF lo - 1 > previous THEN
        SELECT floor(extract(epoch FROM block_time))::bigint INTO at_time FROM core_block_commit.blocks WHERE height = lo - 1;
        RAISE NOTICE 'block|%|%|%|%', lo - 1, at_time, before0 - block0, before1 - block1;
      END IF;
      SELECT floor(extract(epoch FROM block_time))::bigint INTO at_time FROM core_block_commit.blocks WHERE height = lo;
      RAISE NOTICE 'block|%|%|%|%', lo, at_time, before0, before1;
    END IF;
    RAISE NOTICE 'pointer|%|%|%', j, before0, before1;
    previous := lo;
    j := j + 1;
  END LOOP;
  IF last_height > previous THEN
    EXECUTE count0 INTO day0 USING previous, last_height;
    EXECUTE count1 INTO day1 USING previous, last_height;
    RAISE NOTICE 'block|%|%|%|%', last_height, last_time, before0 + day0, before1 + day1;
  END IF;
END $$;
COMMIT;
