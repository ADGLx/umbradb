//! A table on a device that compiles column blocks, followed through a run of changes beside a table on the CPU: blocks
//! compiled alone after writes into them, blocks prepared (as runs, or from new cells) and served together, a block
//! past the served ones. After each change the two have the same masks file, blocks (cells, masks, matrix words, stored
//! state), answers (the device's answered on it), answers at every earlier height and past states, kept and made again.
//!
//! Used by the stand-in's tests (`device_compile.rs`) and by each device backend that compiles (`metal_build.rs`;
//! `cuda` in `device_compile.rs`).
#![allow(dead_code)]

use crate::common::*;
use ipir_sp::native::{packing_state_to_bytes, NativePublicSetup};
use ipir_sp_client::{profile::RING, TableSetup};
use ipir_sp_core::device::words;
use ipir_sp_core::{
    set_past_places, AnswerBackend, CellBefore, PastBlock, PastCall, Run, Snapshot, Table, CPU,
};
use reinspiring::native::NativePreprocessed;
use std::collections::BTreeMap;
use std::sync::Arc;

pub const ROWS: usize = 2048;
pub const CAPACITY: usize = 4;

pub fn setup() -> NativePublicSetup {
    TableSetup::new(ROWS, RING).unwrap().into_native()
}

/// A block's state written as patch 0005 stores it, under one label.
pub fn stored(pre: &NativePreprocessed) -> Vec<u8> {
    packing_state_to_bytes(&setup(), pre, b"test/stored").unwrap()
}

/// A run's cells, from `salt` (odd, so never all zeros).
pub fn run_cells(len: usize, salt: u32) -> Vec<u16> {
    (0..len).map(|i| cell(i, salt) | 1).collect()
}

/// A table of `CAPACITY` blocks serving `served` blocks of cells from `salt`, on `placement`.
pub fn placed_table(placement: &[Arc<dyn AnswerBackend>], served: usize, salt: u32) -> Table {
    let cells = cells(ROWS, served * RING, salt);
    Table::build_placed(ROWS, CAPACITY, blocks(ROWS, &cells), placement)
        .unwrap()
        .0
}

/// A table on the CPU and one on `device` (backend `name`, which takes it), from the same cells; the device's built and
/// on the device (a call answered there).
pub fn pair(
    device: &Arc<dyn AnswerBackend>,
    name: &str,
    served: usize,
    salt: u32,
) -> (Table, Table) {
    let on_cpu = placed_table(&[cpu()], served, salt);
    let on_device = placed_table(&[device.clone(), cpu()], served, salt);
    assert_eq!(
        on_device.backend(),
        name,
        "{:?}",
        on_device.info().backend_reason
    );
    let (call, _) = call_of(ROWS, 1, u64::from(salt));
    assert_eq!(on_device.respond(&call).unwrap().backend, name);
    (on_cpu, on_device)
}

/// The two tables serve the same blocks, byte for byte, and answer `call` with the same bytes, the device's answered
/// on it (backend `name`).
pub fn assert_same(on_cpu: &Table, on_device: &Table, call: &[u8], name: &str) {
    let (a, b) = (on_cpu.info(), on_device.info());
    assert_eq!(
        (a.served, a.generation, a.packing_bytes, &a.pending),
        (b.served, b.generation, b.packing_bytes, &b.pending),
        "the tables' state"
    );
    assert!(
        on_cpu.published_masks() == on_device.published_masks(),
        "the masks file"
    );
    let (va, vb) = (on_cpu.view(), on_device.view());
    for (x, y) in va.blocks().iter().zip(vb.blocks()) {
        let i = x.index();
        assert_eq!(i, y.index());
        assert!(x.cells() == y.cells(), "block {i}: cells");
        assert!(x.masks() == y.masks(), "block {i}: masks");
        assert!(
            words(x).unwrap() == words(y).unwrap(),
            "block {i}: the compiled matrix's words"
        );
        assert_eq!(
            x.preprocessed().matrix_storage(),
            y.preprocessed().matrix_storage()
        );
        assert!(
            stored(x.preprocessed()) == stored(y.preprocessed()),
            "block {i}: the stored state"
        );
    }
    let expected = on_cpu.respond(call).unwrap();
    let answered = on_device.respond(call).unwrap();
    assert_eq!(answered.backend, name, "{:?}", answered.warnings);
    assert!(answered.warnings.is_empty(), "{:?}", answered.warnings);
    assert!(answered.bytes == expected.bytes, "the answers");
    assert_eq!(answered.generation, expected.generation);
}

/// One height of the run: the cells written with their values before, and the blocks it replaced on each table.
pub struct Height {
    pub served: usize,
    pub written: Vec<CellBefore>,
    pub replaced: [Vec<(usize, Arc<PastBlock>)>; 2],
}

/// The two tables followed through a run of changes, one height at a time, the same change made on both.
pub struct Followed {
    pub tables: [Table; 2],
    /// The device's backend name.
    pub name: String,
    /// Every cell of the capacity, column-major, as written.
    pub cells: Vec<u16>,
    pub heights: Vec<Height>,
}

impl Followed {
    pub fn start(device: &Arc<dyn AnswerBackend>, name: &str) -> Self {
        // The tests of a process run side by side: none is refused for the states another makes.
        set_past_places(usize::MAX);
        let (on_cpu, on_device) = pair(device, name, 2, 511);
        let mut cells = vec![0u16; ROWS * CAPACITY * RING];
        cells[..ROWS * 2 * RING].copy_from_slice(&crate::common::cells(ROWS, 2 * RING, 511));
        Self {
            tables: [on_cpu, on_device],
            name: name.to_string(),
            cells,
            heights: vec![Height {
                served: 2,
                written: Vec::new(),
                replaced: [Vec::new(), Vec::new()],
            }],
        }
    }

    /// Writes `run` along `row` from table column `col` on both tables, and notes what it replaced.
    fn write(&mut self, written: &mut Vec<CellBefore>, row: usize, col: usize, run: &[u16]) {
        for t in &self.tables {
            t.write(row, col, run).unwrap();
        }
        for (i, &value) in run.iter().enumerate() {
            let at = (col + i) * ROWS + row;
            written.push(CellBefore {
                row: row as u32,
                col: (col + i) as u32,
                before: self.cells[at],
            });
            self.cells[at] = value;
        }
    }

    /// A height: `writes` (row, table column, cells) written, then `compiled` compiled alone, then each of `prepared`
    /// (a block and its runs, or its new cells) prepared and all served together.
    #[allow(clippy::type_complexity)]
    pub fn height(
        &mut self,
        writes: &[(usize, usize, Vec<u16>)],
        compiled: &[usize],
        prepared: &[(usize, Vec<(usize, usize, Vec<u16>)>, Option<Vec<u16>>)],
    ) {
        let mut written = Vec::new();
        let mut replaced: [Vec<(usize, Arc<PastBlock>)>; 2] = [Vec::new(), Vec::new()];
        for (row, col, run) in writes {
            self.write(&mut written, *row, *col, run);
        }
        for &index in compiled {
            for (side, t) in self.tables.iter().enumerate() {
                let done = t.compile_block(index).unwrap();
                assert!(done.warnings.is_empty(), "{:?}", done.warnings);
                assert!(!done.dropped);
                if let Some(previous) = done.previous {
                    replaced[side].push((index, Arc::new(t.keep_past(previous).unwrap())));
                }
            }
        }
        if !prepared.is_empty() {
            let mut ids: [Vec<u64>; 2] = [Vec::new(), Vec::new()];
            for (index, runs, new) in prepared {
                let given: Vec<Run<'_>> = runs
                    .iter()
                    .map(|(row, col, cells)| Run {
                        row: *row,
                        col: *col,
                        cells,
                    })
                    .collect();
                for (side, t) in self.tables.iter().enumerate() {
                    let p = t.prepare_block(*index, new.as_deref(), &given).unwrap();
                    ids[side].push(p.id);
                }
                // The cells the set serves, and what each run replaced.
                let start = index * RING * ROWS;
                // A block not served yet is answered at no earlier height: its cells before need no note.
                let answered = *index < self.tables[0].served();
                if let Some(new) = new.as_ref().filter(|_| answered) {
                    for (i, &value) in new.iter().enumerate() {
                        let col = index * RING + i / ROWS;
                        let row = i % ROWS;
                        if self.cells[start + i] != value {
                            written.push(CellBefore {
                                row: row as u32,
                                col: col as u32,
                                before: self.cells[start + i],
                            });
                        }
                    }
                }
                if let Some(new) = new {
                    self.cells[start..start + RING * ROWS].copy_from_slice(new);
                }
                for (row, col, cells) in runs {
                    for (i, &value) in cells.iter().enumerate() {
                        let at = (col + i) * ROWS + row;
                        written.push(CellBefore {
                            row: *row as u32,
                            col: (col + i) as u32,
                            before: self.cells[at],
                        });
                        self.cells[at] = value;
                    }
                }
            }
            for (side, t) in self.tables.iter().enumerate() {
                let set = t.serve(&ids[side]).unwrap();
                assert!(set.warnings.is_empty(), "{:?}", set.warnings);
                for block in set.previous {
                    replaced[side].push((block.index(), Arc::new(t.keep_past(block).unwrap())));
                }
            }
        }
        // A cell written twice in one height keeps its first value before.
        let mut once: BTreeMap<(u32, u32), u16> = BTreeMap::new();
        for c in written {
            once.entry((c.row, c.col)).or_insert(c.before);
        }
        self.heights.push(Height {
            served: self.tables[0].served(),
            written: once
                .into_iter()
                .map(|((row, col), before)| CellBefore { row, col, before })
                .collect(),
            replaced,
        });
    }

    /// The call answering height `g` on table `side`: the blocks served then, the replaced block valid then for each
    /// block that changed since, every cell written since with its value then.
    fn past_call(&self, side: usize, g: usize, snapshot: Snapshot) -> PastCall {
        let blocks = self.heights[g].served;
        let mut states = Vec::new();
        let mut taken = Vec::new();
        let mut changes: BTreeMap<(u32, u32), u16> = BTreeMap::new();
        for h in g + 1..self.heights.len() {
            for (index, past) in &self.heights[h].replaced[side] {
                if *index < blocks && !taken.contains(index) {
                    taken.push(*index);
                    states.push(past.clone());
                }
            }
            for c in &self.heights[h].written {
                changes.entry((c.row, c.col)).or_insert(c.before);
            }
        }
        let changes = changes
            .into_iter()
            .map(|((row, col), before)| CellBefore { row, col, before })
            .collect();
        self.tables[side].take_past(snapshot, blocks, &states, changes)
    }

    /// The tables are the same now, and answer every earlier height the same.
    pub fn check(&self, n: u64) {
        let (call, _) = call_of(ROWS, 4, n);
        assert_same(&self.tables[0], &self.tables[1], &call, &self.name);
        let latest = self.heights.len() - 1;
        let snapshots = [self.tables[0].snapshot(), self.tables[1].snapshot()];
        for g in 0..latest {
            let answered: Vec<Vec<u8>> = (0..2)
                .map(|side| {
                    let past = self.past_call(side, g, snapshots[side].clone());
                    let answers = self.tables[side].respond_past(&call, past).unwrap();
                    assert_eq!(answers.backend, CPU);
                    answers.bytes
                })
                .collect();
            assert!(
                answered[0] == answered[1],
                "height {g} answered from height {latest}"
            );
        }
    }

    /// The states both tables keep of the replaced blocks are the same bytes, and so are the states made again once they
    /// are let go, by the answers at every earlier height, which are the same too.
    pub fn check_kept(&self, n: u64) {
        let states = || -> Vec<Vec<u8>> {
            self.heights
                .iter()
                .flat_map(|height| height.replaced[0].iter().zip(&height.replaced[1]))
                .map(|((index, a), (_, b))| {
                    let (a, b) = (stored(&a.state().unwrap()), stored(&b.state().unwrap()));
                    assert!(a == b, "block {index}: the state kept");
                    a
                })
                .collect()
        };
        let kept = states();
        let needed: Vec<_> = (0..self.heights.len() - 1)
            .flat_map(|g| self.states_at(g))
            .collect();
        for past in &needed {
            past.let_go();
            assert!(past.state().is_none());
        }
        self.check(n);
        for past in &needed {
            assert!(past.info().made >= 1);
        }
        assert!(states() == kept, "the states made again");
    }

    /// The replaced blocks valid at height `g`, of both tables.
    fn states_at(&self, g: usize) -> Vec<Arc<PastBlock>> {
        let mut states: BTreeMap<(usize, usize), Arc<PastBlock>> = BTreeMap::new();
        for height in &self.heights[g + 1..] {
            for (side, replaced) in height.replaced.iter().enumerate() {
                for (index, past) in replaced.iter().filter(|(i, _)| *i < self.heights[g].served) {
                    states.entry((side, *index)).or_insert_with(|| past.clone());
                }
            }
        }
        states.into_values().collect()
    }
}

/// The run of changes on a table placed on `device` (backend `name`) beside one on the CPU, each height checked: seven
/// blocks compiled after the build (three alone, four prepared and served in sets of two), then the past states.
pub fn run_of_changes(device: &Arc<dyn AnswerBackend>, name: &str) -> Followed {
    let mut t = Followed::start(device, name);
    t.check(510);
    // 1: a block compiled alone after writes into it.
    t.height(
        &[
            (5, 100, run_cells(40, 1)),
            (ROWS - 1, 2047, run_cells(1, 2)),
        ],
        &[0],
        &[],
    );
    t.check(511);
    // 2: a record across block 1, prepared as runs, served with a new block past the served ones, prepared from cells.
    t.height(
        &[],
        &[],
        &[
            (1, vec![(7, RING + 10, run_cells(49, 3))], None),
            (2, Vec::new(), Some(cells(ROWS, RING, 512))),
        ],
    );
    t.check(512);
    // 3: writes into block 2 compiled alone, then blocks 0 and 1 changed again and served together, and block 3 opened
    //    by a block compiled alone.
    t.height(
        &[
            (9, 2 * RING + 3, run_cells(30, 4)),
            (100, 3 * RING, run_cells(8, 5)),
        ],
        &[2, 3],
        &[
            (0, vec![(3, 1000, run_cells(49, 6))], None),
            (
                1,
                vec![
                    (3, RING + 1000, run_cells(12, 7)),
                    (4, RING + 2000, run_cells(40, 8)),
                ],
                None,
            ),
        ],
    );
    t.check(513);
    t
}
