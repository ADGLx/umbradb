//! Answers at earlier heights: a table followed through several heights (records appended inside a block, across a
//! block's edge, into a new block, cells changed in place, then changed again) answers every earlier height with the
//! bytes a table built whole at that height gives, and with the bytes patch 0005's `respond_earlier` gives on
//! upstream's server over the current cells with the same changes and states; a replaced block's state let go is made
//! again, byte for byte, by the first answer that needs it, stays for the next ones, and is never used when its masks are
//! not those the block was served with; and a table on each answer backend, the GPU's among them, answers its earlier
//! heights on the CPU, as a whole build. How many calls make states at a time is tested in `past_places.rs`.
//!
//! `past_time` measures a call at an earlier height beside the same call at the latest one, the 10M table only with
//! `UMBRADB_IPIR_SP_LARGE=1`. Ignored by default: it wants an idle machine.
//!
//!   cargo test --release -p ipir-sp-core --test past -- --ignored --nocapture

mod common;

use common::*;
use ipir_sp::native::{packing_state_to_bytes, NativeCellChange};
use ipir_sp_client::{profile::RING, TableSetup};
use ipir_sp_core::{
    set_past_places, CellBefore, ErrorKind, PastBlock, PastCall, Run, Snapshot, Table, CPU,
};
use reinspiring::native::NativePreprocessed;
use std::collections::BTreeMap;
use std::sync::Arc;

const ROWS: usize = 2048;
const CAPACITY: usize = 3;

/// A block's state written as patch 0005 stores it, to compare two of them.
fn stored(pre: &NativePreprocessed) -> Vec<u8> {
    let setup = TableSetup::new(ROWS, RING).unwrap().into_native();
    packing_state_to_bytes(&setup, pre, b"test/stored").unwrap()
}

/// A run's cells, from `salt`.
fn run_cells(len: usize, salt: u32) -> Vec<u16> {
    (0..len).map(|i| cell(i, salt) | 1).collect()
}

/// One height: the cells the table holds after it (every block of the capacity), the blocks it serves, the cells it
/// wrote with their values before, and the blocks it replaced.
struct Height {
    cells: Vec<u16>,
    served: usize,
    written: Vec<CellBefore>,
    replaced: Vec<(usize, Arc<PastBlock>)>,
}

/// The table, followed one height at a time from writes given as (row, table column, cells).
struct Followed {
    table: Table,
    heights: Vec<Height>,
}

impl Followed {
    fn start() -> Self {
        Self::start_on(None)
    }

    /// As [`Followed::start`], the table placed on the backend named (which must take it), or built on the CPU.
    fn start_on(backend: Option<&str>) -> Self {
        // The tests of this process run side by side: none is refused for the states another makes.
        set_past_places(usize::MAX);
        // Block 0 holds cells in its first 1,000 columns; the rest of the table is zeros.
        let mut cells = vec![0u16; ROWS * CAPACITY * RING];
        for col in 0..1000 {
            for row in 0..ROWS {
                cells[col * ROWS + row] = cell(col * ROWS + row, 19);
            }
        }
        let table = match backend {
            Some(name) => table_on(name, ROWS, CAPACITY, &cells[..ROWS * RING]),
            None => {
                Table::build(ROWS, CAPACITY, blocks(ROWS, &cells[..ROWS * RING]), cpu())
                    .unwrap()
                    .0
            }
        };
        Self {
            table,
            heights: vec![Height {
                cells,
                served: 1,
                written: Vec::new(),
                replaced: Vec::new(),
            }],
        }
    }

    fn now(&self) -> &Height {
        self.heights.last().unwrap()
    }

    /// A height writing `writes`, each inside one block; the blocks past the served ones it reaches are served.
    fn height(&mut self, writes: &[(usize, usize, Vec<u16>)]) {
        let mut by_block: BTreeMap<usize, Vec<Run<'_>>> = BTreeMap::new();
        for (row, col, cells) in writes {
            let block = col / RING;
            assert_eq!(
                block,
                (col + cells.len() - 1) / RING,
                "a run inside one block"
            );
            by_block.entry(block).or_default().push(Run {
                row: *row,
                col: *col,
                cells,
            });
        }
        let mut cells = self.now().cells.clone();
        let mut written = Vec::new();
        let mut ids = Vec::new();
        for (&block, runs) in &by_block {
            let prepared = self.table.prepare_block(block, None, runs).unwrap();
            assert_eq!(prepared.replaced.len(), runs.len());
            for (run, before) in runs.iter().zip(&prepared.replaced) {
                assert_eq!(before.len(), run.cells.len());
                for (i, (&value, &was)) in run.cells.iter().zip(before).enumerate() {
                    let at = (run.col + i) * ROWS + run.row;
                    assert_eq!(
                        was,
                        self.now().cells[at],
                        "a replaced cell is the cell as served"
                    );
                    written.push(CellBefore {
                        row: run.row as u32,
                        col: (run.col + i) as u32,
                        before: was,
                    });
                    cells[at] = value;
                }
            }
            ids.push(prepared.id);
        }
        let served = self.table.serve(&ids).unwrap();
        let replaced = served
            .previous
            .into_iter()
            .map(|block| {
                let past = self.table.keep_past(block).unwrap();
                (past.index(), Arc::new(past))
            })
            .collect();
        self.heights.push(Height {
            cells,
            served: served.served,
            written,
            replaced,
        });
    }

    /// What answers height `g` now: the blocks served then, the replaced block valid then for each block that changed
    /// since, and every cell written since, once, with its value then (the earliest kept after `g`).
    fn past_parts(&self, g: usize) -> (usize, Vec<Arc<PastBlock>>, Vec<CellBefore>) {
        let blocks = self.heights[g].served;
        let mut states: BTreeMap<usize, Arc<PastBlock>> = BTreeMap::new();
        let mut changes: BTreeMap<(u32, u32), u16> = BTreeMap::new();
        for height in &self.heights[g + 1..] {
            for (index, past) in height.replaced.iter().filter(|(index, _)| *index < blocks) {
                states.entry(*index).or_insert_with(|| past.clone());
            }
            for c in &height.written {
                changes.entry((c.row, c.col)).or_insert(c.before);
            }
        }
        let changes = changes
            .into_iter()
            .map(|((row, col), before)| CellBefore { row, col, before })
            .collect();
        (blocks, states.into_values().collect(), changes)
    }

    /// [`Followed::past_parts`], taken by the table.
    fn past_call(&self, snapshot: &Snapshot, g: usize) -> PastCall {
        let (blocks, states, changes) = self.past_parts(g);
        self.table
            .take_past(snapshot.clone(), blocks, &states, changes)
    }

    /// The answers a table built whole at height `g` gives `call`, and its blocks' masks.
    fn whole(&self, g: usize, call: &[u8]) -> (Vec<u8>, Vec<Vec<u8>>) {
        let cells = blocks(ROWS, self.served_cells(g));
        let (table, masks) = Table::build(ROWS, self.heights[g].served, cells, cpu()).unwrap();
        (table.respond(call).unwrap().bytes, masks)
    }

    /// The cells of height `g`'s served blocks.
    fn served_cells(&self, g: usize) -> &[u16] {
        &self.heights[g].cells[..self.heights[g].served * ROWS * RING]
    }
}

/// Requests of two rows, written at the heights below, laid end to end.
fn two_requests(n: u64) -> Vec<u8> {
    [3usize, 7]
        .iter()
        .flat_map(|&row| request(ROWS, row, n))
        .collect()
}

#[test]
fn every_earlier_height_is_answered_as_a_whole_build_and_as_upstream() {
    let mut t = Followed::start();
    // 1: a record appended inside block 0.
    t.height(&[(3, 1000, run_cells(49, 1))]);
    // 2: a record across block 0's edge, its second part opening block 1.
    t.height(&[(7, RING - 8, run_cells(8, 2)), (7, RING, run_cells(41, 3))]);
    // 3: cells changed in place, in the record of height 1 and in the cells of the start.
    t.height(&[(3, 1010, run_cells(4, 4)), (100, 50, run_cells(4, 5))]);
    // 4: the same cells changed again, and a record appended into block 1.
    t.height(&[(3, 1010, run_cells(4, 6)), (7, RING + 41, run_cells(49, 7))]);
    // 5: a record into a new block, block 2, and one more change of block 0.
    t.height(&[
        (9, 2 * RING + 10, run_cells(49, 8)),
        (100, 52, run_cells(2, 9)),
    ]);

    // Two of three replaced blocks let go: the first answer that needs one makes it again.
    let mut let_go = Vec::new();
    for (h, height) in t.heights.iter().enumerate() {
        for (i, (index, past)) in height.replaced.iter().enumerate() {
            if (h + i) % 3 != 0 {
                let_go.push((past.clone(), stored(&past.state().unwrap())));
                assert!(past.let_go(), "height {h}, block {index}");
                assert!(!past.info().loaded && past.info().bytes == 0);
            }
        }
    }

    let latest = t.heights.len() - 1;
    let now = upstream(ROWS, t.served_cells(latest));
    let snapshot = t.table.snapshot();
    for g in 0..latest {
        let call = two_requests(g as u64);
        let (expected, masks) = t.whole(g, &call);
        let changes: Vec<NativeCellChange> = t
            .past_parts(g)
            .2
            .iter()
            .map(|c| NativeCellChange {
                row: c.row,
                col: c.col,
                before: c.before,
            })
            .collect();
        let past = t.past_call(&snapshot, g);
        let answered = t.table.respond_past(&call, past).unwrap();
        assert_eq!(
            answered.bytes, expected,
            "height {g}: the answers of a whole build"
        );
        assert_eq!(answered.count, 2);
        assert_eq!(answered.generation, snapshot.generation());
        // Upstream's server over the current cells, the same changes, each changed block's state of then.
        let then = upstream(ROWS, t.served_cells(g));
        let changed: Vec<usize> = (g + 1..=latest)
            .flat_map(|h| t.heights[h].replaced.iter().map(|(index, _)| *index))
            .collect();
        let chosen: Vec<_> = (0..t.heights[g].served)
            .map(|b| changed.contains(&b).then(|| then.packing_state(b).unwrap()))
            .collect();
        let theirs: Vec<u8> = call
            .chunks_exact(ipir_sp_client::profile::request_bytes(ROWS))
            .flat_map(|r| now.respond_earlier(r, &changes, &chosen).unwrap().0)
            .collect();
        assert_eq!(answered.bytes, theirs, "height {g}: patch 0005's answer");
        // The answers decode to the rows as they were.
        let published: Vec<u8> = {
            let mut file = ipir_sp_core::MASKS_MAGIC.to_vec();
            file.extend(ipir_sp_core::setup_id(ROWS).unwrap());
            masks.iter().for_each(|m| file.extend(&m[..MASK_PART]));
            masks.iter().for_each(|m| file.extend(&m[MASK_PART..]));
            file
        };
        decode_two(t.served_cells(g), &published, &answered.bytes, g as u64);
    }
    // Each state made again is the one its block was served with, made once however many heights it answers.
    assert!(let_go.len() > 3);
    for (past, before) in let_go {
        let info = past.info();
        assert!(info.made == 1 && info.loaded && info.bytes > 0, "{info:?}");
        assert!(
            stored(&past.state().unwrap()) == before,
            "the state made again"
        );
    }
}

/// Every request of a call goes through one pass over the table: calls of every grouping of the packed kernel (four
/// requests at a time, then two, then one) and the longest call give, at each earlier height, the bytes patch 0005's
/// `respond_earlier` gives one request after another, whether the replaced blocks' states are in memory or made again.
#[test]
fn a_call_of_any_size_at_an_earlier_height_is_answered_as_its_requests_one_after_another() {
    let mut t = Followed::start();
    t.height(&[(3, 1000, run_cells(49, 1))]);
    // Block 1 is added, and block 0 changes in place in a row one of the requests asks for.
    t.height(&[(7, RING, run_cells(49, 2)), (980, 50, run_cells(4, 3))]);
    t.height(&[(980, 52, run_cells(4, 4)), (9, RING + 49, run_cells(49, 5))]);
    let latest = t.heights.len() - 1;
    let now = upstream(ROWS, t.served_cells(latest));
    let snapshot = t.table.snapshot();
    for g in 0..latest {
        let then = upstream(ROWS, t.served_cells(g));
        let served = t.heights[g].served;
        let states: Vec<_> = (0..served)
            .map(|block| Some(then.packing_state(block).unwrap()))
            .collect();
        for (count, let_go) in [1usize, 2, 5, 7, 32]
            .into_iter()
            .flat_map(|count| [(count, false), (count, true)])
        {
            let replaced = (t.heights.iter()).flat_map(|height| &height.replaced);
            if let_go {
                for (_, past) in replaced {
                    past.let_go();
                }
            }
            let call: Vec<u8> = (0..count)
                .flat_map(|i| request(ROWS, (i * 977 + 3) % ROWS, (100 * count + i) as u64))
                .collect();
            let past = t.past_call(&snapshot, g);
            let changes: Vec<NativeCellChange> = (t.past_parts(g).2.iter())
                .map(|c| NativeCellChange {
                    row: c.row,
                    col: c.col,
                    before: c.before,
                })
                .collect();
            let answered = t.table.respond_past(&call, past).unwrap();
            let theirs: Vec<u8> = call
                .chunks_exact(call.len() / count)
                .flat_map(|r| now.respond_earlier(r, &changes, &states).unwrap().0)
                .collect();
            assert_eq!(answered.count, count);
            assert!(
                answered.bytes == theirs,
                "height {g}, a call of {count}, let go {let_go}: patch 0005's answers"
            );
        }
    }
}

/// Checks the answers to `two_requests(n)` decode to rows 3 and 7 of `cells`.
fn decode_two(cells: &[u16], masks: &[u8], answers: &[u8], n: u64) {
    use ipir_sp_client::{Client, TableSetup};
    let cols = cells.len() / ROWS;
    let client = Client::new(TableSetup::new(ROWS, cols).unwrap(), masks).unwrap();
    let each = ipir_sp_client::profile::response_bytes(cols);
    for (answer, row) in answers.chunks_exact(each).zip([3usize, 7]) {
        let state = client
            .request_from_randomness(row, randomness(ROWS, row, n))
            .unwrap();
        assert_eq!(
            client.decode(&state, answer).unwrap(),
            row_of(ROWS, cells, row),
            "row {row}"
        );
    }
}

#[test]
fn a_changed_block_without_its_state_is_refused_and_a_cell_left_out_differs() {
    let mut t = Followed::start();
    t.height(&[(3, 1000, run_cells(49, 1))]);
    t.height(&[(3, 1010, run_cells(4, 2))]);
    let snapshot = t.table.snapshot();
    let call = two_requests(9);
    let (expected, _) = t.whole(0, &call);
    let (blocks, states, changes) = t.past_parts(0);
    let take = |blocks: usize, states: &[Arc<PastBlock>], changes: &[CellBefore]| {
        t.table
            .take_past(snapshot.clone(), blocks, states, changes.to_vec())
    };
    let refused = |taken: PastCall, with: &str| {
        let error = t.table.start_past(&call, taken).err().unwrap();
        assert_eq!(error.kind(), ErrorKind::Invalid);
        assert!(error.message().contains(with), "{error}");
    };

    // Block 0 changed since height 0: its state now is refused for it.
    refused(take(blocks, &[], &changes), "column block 0 changed since");
    // A cell named twice, a block given twice, a block count out of range: refused.
    let twice = [&changes[..], &changes[..1]].concat();
    refused(take(blocks, &states, &twice), "named twice");
    let both = [states[0].clone(), states[0].clone()];
    refused(take(blocks, &both, &changes), "two states");
    refused(take(2, &states, &changes), "answers 1 to 1 column blocks");
    refused(take(0, &states, &changes), "answers 1 to 1 column blocks");
    // Another table's block, or its served blocks: refused.
    let mut other = Followed::start();
    other.height(&[(3, 1000, run_cells(49, 1))]);
    let theirs = [other.heights[1].replaced[0].1.clone()];
    refused(take(blocks, &theirs, &changes), "another table's");
    let snapshot_of_other = other.table.snapshot();
    let taken = t
        .table
        .take_past(snapshot_of_other, blocks, &states, changes.clone());
    refused(taken, "another table's");

    // One cell left out of the take-back gives other bytes.
    let mut short = changes.clone();
    short.remove(7);
    let past = take(blocks, &states, &short);
    assert_ne!(t.table.respond_past(&call, past).unwrap().bytes, expected);

    // A call the scheme refuses is refused as the current answer refuses it, and starts nothing.
    let mut bad = call.clone();
    bad[5] ^= 1;
    states[0].let_go();
    let error = t
        .table
        .respond_past(&bad, take(blocks, &states, &changes))
        .err()
        .unwrap();
    assert_eq!(error.kind(), ErrorKind::Refused);
    let info = states[0].info();
    assert!(!info.loaded && !info.making && info.made == 0, "{info:?}");
    let past = take(blocks, &states, &changes);
    assert_eq!(t.table.respond_past(&call, past).unwrap().bytes, expected);
}

#[test]
fn a_state_made_again_stays_for_the_next_answers_until_it_is_let_go() {
    let mut t = Followed::start();
    t.height(&[(3, 1000, run_cells(49, 1))]);
    t.height(&[(3, 1010, run_cells(4, 2))]);
    let snapshot = t.table.snapshot();
    let call = two_requests(6);
    let (expected, _) = t.whole(0, &call);
    let answer = |t: &Followed| {
        let past = t.past_call(&snapshot, 0);
        t.table.respond_past(&call, past).unwrap().bytes
    };
    let past = t.heights[1].replaced[0].1.clone();
    let later = t.heights[2].replaced[0].1.clone();
    assert!(past.let_go() && later.let_go());
    assert!(!past.let_go(), "nothing left to let go");

    for _ in 0..3 {
        assert_eq!(answer(&t), expected);
    }
    let info = past.info();
    assert!(
        info.loaded && !info.making && info.bytes > 0 && info.made == 1 && !info.made_in.is_zero(),
        "{info:?}"
    );
    // The state of another height is not made.
    assert_eq!(later.info().made, 0);

    // Let go again: made again, once.
    assert!(past.let_go());
    assert_eq!(answer(&t), expected);
    assert_eq!(answer(&t), expected);
    assert_eq!(past.info().made, 2);

    // Taken while in memory, then let go: the answer uses it, and makes nothing.
    let taken = t.past_call(&snapshot, 0);
    assert!(past.let_go());
    assert_eq!(t.table.respond_past(&call, taken).unwrap().bytes, expected);
    assert!(past.info().made == 2 && !past.info().loaded);

    // The block released after the call was taken: the answer is made.
    let taken = t.past_call(&snapshot, 0);
    t.heights[1].replaced.clear();
    drop(past);
    assert_eq!(t.table.respond_past(&call, taken).unwrap().bytes, expected);
}

#[test]
fn a_state_made_with_other_masks_fails_the_answer_and_is_not_kept() {
    let mut t = Followed::start();
    t.height(&[(3, 1000, run_cells(49, 1))]);
    let snapshot = t.table.snapshot();
    let call = two_requests(5);
    let past = t.heights[1].replaced[0].1.clone();
    assert!(past.let_go());
    // The cells of the height are not those the block was served with: one is left out of the take-back.
    let (blocks, states, changes) = t.past_parts(0);
    let taken = t
        .table
        .take_past(snapshot.clone(), blocks, &states, changes[1..].to_vec());
    let error = t.table.respond_past(&call, taken).err().unwrap();
    assert_eq!(error.kind(), ErrorKind::Failed);
    assert!(error.message().contains("other masks"), "{error}");
    let info = past.info();
    assert!(!info.loaded && !info.making && info.made == 0, "{info:?}");
    // The next answer starts again.
    let taken = t.past_call(&snapshot, 0);
    let (expected, _) = t.whole(0, &call);
    assert_eq!(t.table.respond_past(&call, taken).unwrap().bytes, expected);
}

/// A replaced block holds no cells, and the state made again changes nothing the table follows the chain with: its kept
/// hints, their counts and its prepared blocks.
#[test]
fn making_a_state_leaves_the_hints_and_the_prepared_blocks_as_they_were() {
    let mut t = Followed::start();
    t.height(&[(3, 1000, run_cells(49, 1))]);
    t.height(&[(3, 1010, run_cells(4, 2))]);
    let cells = t.table.snapshot().blocks()[0].clone();
    let runs = [Run {
        row: 9,
        col: 5,
        cells: &[1, 2],
    }];
    let prepared = t.table.prepare_block(0, None, &runs).unwrap();
    let hints = || {
        let info = t.table.hints_info();
        format!("{info:?} {}", sha256_words(&t.table.kept_hints(0).unwrap()))
    };
    let before = hints();
    let snapshot = t.table.snapshot();
    let call = two_requests(3);
    for g in [0, 1] {
        t.heights[g + 1].replaced[0].1.let_go();
        let past = t.past_call(&snapshot, g);
        let (expected, _) = t.whole(g, &call);
        assert_eq!(t.table.respond_past(&call, past).unwrap().bytes, expected);
    }
    assert_eq!(hints(), before);
    // The prepared block is still there, and is the one a table that made no state would serve.
    assert!(Arc::ptr_eq(&t.table.snapshot().blocks()[0], &cells));
    assert_eq!(t.table.serve(&[prepared.id]).unwrap().served, 1);
}

fn sha256_words(columns: &[Vec<u64>]) -> String {
    let words = columns.iter().flatten();
    let bytes: Vec<u8> = words.flat_map(|word| word.to_le_bytes()).collect();
    sha256_hex(&bytes)
}

/// On each answer backend that passed the probe of the tests' process (the GPU among them where it did, required with
/// `UMBRADB_IPIR_SP_GPU_REQUIRED=1`), a table followed through the heights answers every earlier height on the CPU with
/// the bytes of a table built whole at that height, some states made again, with no device time and no
/// change of placement; the table stays on its backend, which answers the latest height with the CPU's bytes.
#[test]
fn a_table_on_each_backend_answers_every_earlier_height_on_the_cpu() {
    for name in present() {
        let mut t = Followed::start_on(Some(&name));
        t.height(&[(3, 1000, run_cells(49, 1))]);
        t.height(&[(7, RING - 8, run_cells(8, 2)), (7, RING, run_cells(41, 3))]);
        t.height(&[(3, 1010, run_cells(4, 4)), (100, 50, run_cells(4, 5))]);
        t.height(&[
            (9, 2 * RING + 10, run_cells(49, 8)),
            (100, 52, run_cells(2, 9)),
        ]);
        // Every other replaced block's state let go: the answers make it again.
        for (h, height) in t.heights.iter().enumerate() {
            for (i, (_, past)) in height.replaced.iter().enumerate() {
                if (h + i) % 2 == 0 {
                    assert!(past.let_go());
                }
            }
        }
        let latest = t.heights.len() - 1;
        let snapshot = t.table.snapshot();
        for g in 0..latest {
            let call = two_requests(g as u64);
            let past = t.past_call(&snapshot, g);
            let answered = t.table.respond_past(&call, past).unwrap();
            assert_eq!(
                answered.bytes,
                t.whole(g, &call).0,
                "{name}, height {g}: the answers of a whole build"
            );
            assert_eq!(
                (
                    answered.backend.as_str(),
                    answered.device_ms,
                    answered.placement.as_deref()
                ),
                (CPU, None, None),
                "{name}, height {g}"
            );
            assert!(answered.warnings.is_empty(), "{:?}", answered.warnings);
        }
        // The table stays on its backend, which answers the latest height with the CPU's bytes.
        assert_eq!(t.table.backend(), name);
        assert_eq!(t.table.info().backend_reason, None);
        let call = two_requests(99);
        let now = t.table.respond(&call).unwrap();
        assert_eq!(
            (now.backend.as_str(), now.placement.as_deref()),
            (name.as_str(), None)
        );
        assert!(now.warnings.is_empty(), "{:?}", now.warnings);
        assert_eq!(now.bytes, cpu_answers(&t.table, &call));
        assert_eq!(now.bytes, t.whole(latest, &call).0);
    }
}

#[test]
fn overlapping_runs_both_give_the_cells_as_served() {
    let (table, _) = Table::build(ROWS, 1, vec![cells(ROWS, RING, 5)], cpu()).unwrap();
    let served = table.snapshot().blocks()[0].cells().to_vec();
    let first: Vec<u16> = vec![11, 12, 13, 14];
    let second: Vec<u16> = vec![21, 22];
    let prepared = table
        .prepare_block(
            0,
            None,
            &[
                Run {
                    row: 4,
                    col: 100,
                    cells: &first,
                },
                Run {
                    row: 4,
                    col: 102,
                    cells: &second,
                },
            ],
        )
        .unwrap();
    let at = |col: usize| served[col * ROWS + 4];
    assert_eq!(
        prepared.replaced,
        vec![
            vec![at(100), at(101), at(102), at(103)],
            vec![at(102), at(103)]
        ]
    );
}

/// Times calls at an earlier height, one block of the table changed since (a 49-cell record appended), beside the same
/// calls at the latest height, in turns.
#[test]
#[ignore = "a measurement: about a minute, on an idle machine"]
fn past_time() {
    println!("rayon threads {}", rayon::current_num_threads());
    let large = std::env::var_os("UMBRADB_IPIR_SP_LARGE").is_some();
    let shapes = [
        ("small", 2048, 2),
        ("wide", 10240, 2),
        ("1M", 4096, 6),
        ("10M", 14336, 17),
    ];
    for (name, rows, served) in shapes.into_iter().filter(|s| large || s.0 != "10M") {
        let (table, _) = Table::build(
            rows,
            served,
            blocks(rows, &cells(rows, served * RING, 73)),
            cpu(),
        )
        .unwrap();
        let block = served - 1;
        let run = run_cells(49, 1);
        let col = block * RING + 100;
        let prepared = table
            .prepare_block(
                block,
                None,
                &[Run {
                    row: 3,
                    col,
                    cells: &run,
                }],
            )
            .unwrap();
        let changes: Vec<CellBefore> = (prepared.replaced[0].iter().enumerate())
            .map(|(i, &before)| CellBefore {
                row: 3,
                col: (col + i) as u32,
                before,
            })
            .collect();
        let replaced = table.serve(&[prepared.id]).unwrap().previous.remove(0);
        let past = [Arc::new(table.keep_past(replaced).unwrap())];
        let snapshot = table.snapshot();
        for count in [1, 2, 4, 8, 32] {
            let call: Vec<u8> = (0..count)
                .flat_map(|i| request(rows, (i * 977 + 3) % rows, 9 + i as u64))
                .collect();
            let (mut earlier, mut latest) = (Vec::new(), Vec::new());
            for round in 0..8 {
                let given = table.take_past(snapshot.clone(), served, &past, changes.clone());
                let t = std::time::Instant::now();
                table.respond_past(&call, given).unwrap();
                let a = t.elapsed().as_secs_f64() * 1e3;
                let t = std::time::Instant::now();
                table.respond_at(&snapshot, &call).unwrap();
                let b = t.elapsed().as_secs_f64() * 1e3;
                if round > 0 {
                    earlier.push(a);
                    latest.push(b);
                }
            }
            earlier.sort_by(f64::total_cmp);
            latest.sort_by(f64::total_cmp);
            println!(
                "{name} ({rows} × {}), call of {count}: earlier height {:.2} ms, latest {:.2} ms",
                served * RING,
                earlier[earlier.len() / 2],
                latest[latest.len() / 2]
            );
        }
    }
}
